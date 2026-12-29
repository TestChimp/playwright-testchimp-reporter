/**
 * Feature flag evaluation capture for Playwright (plans/feature-flag-coverage.md, Task 4).
 *
 * Three sources feed one per-test recorder:
 * - FRONTEND: the app reports through `@testchimp/flags/web`, which calls `globalThis.__TESTCHIMP_FLAGS__.record`.
 *   The init script defined here provides that global and forwards batches through a context binding.
 * - BACKEND: every response (page and `request` fixture) that carries `x-testchimp-flags`.
 * - FORCED: a mocked provider bootstrap (LaunchDarkly, PostHog, Statsig) or an explicit
 *   `testchimp.flags.force(...)` call.
 *
 * The recorder aggregates per (flag, arm, source, provider). At test end the aggregate is attached as
 * `testchimp-feature-flags`. The reporter ingests it with the same identity fields as API capture. Nothing is
 * attached when nothing was recorded.
 *
 * P0: capture never fails a test. Every hook is best-effort and bounded. Opt-out: TESTCHIMP_DISABLE_FLAG_CAPTURE=1.
 */
import type { APIRequestContext, BrowserContext, Route, TestInfo } from '@playwright/test';

/** Per-test attachment carrying the aggregated evaluations (JSON). */
export const FLAG_CAPTURE_ATTACHMENT_NAME = 'testchimp-feature-flags';
/** Response header a flag-echoing backend sends (see the `@testchimp/flags/server` header contract). */
export const FLAG_HEADER = 'x-testchimp-flags';
export const FLAG_TRUNCATED_HEADER = 'x-testchimp-flags-truncated';
/** Context binding the page-side buffer drains into. */
export const FLAG_BINDING_NAME = '__testchimpFlagBatch';
/** Browser global that `@testchimp/flags/web` reports into. Absent unless the fixture injected it. */
export const FLAG_GLOBAL_NAME = '__TESTCHIMP_FLAGS__';

export type FlagSource = 'FRONTEND' | 'BACKEND' | 'FORCED';

export interface FlagEvaluationRecord {
  flagKey: string;
  variantKey: string;
  providerId: string;
  source: FlagSource;
  count: number;
  firstSeenAtMillis: number;
  retryCount: number;
}

export interface DecodedFlagEntry {
  flagKey: string;
  variantKey: string;
  providerId: string;
}

const DEFAULT_PROVIDER = 'unknown';
const MAX_AGGREGATES = 500;
const MAX_BATCH_ITEMS = 500;
const MAX_HEADER_BYTES = 4096;
const DEFAULT_DRAIN_TIMEOUT_MS = 2000;

let warnedMalformedHeader = false;
let activeRecorder: FlagEvaluationRecorder | null = null;

function envFlag(name: string): boolean {
  const raw = (process.env[name] || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/** Flag capture is on by default. `TESTCHIMP_DISABLE_FLAG_CAPTURE=1` turns it off. */
export function isFlagCaptureEnabled(): boolean {
  return !envFlag('TESTCHIMP_DISABLE_FLAG_CAPTURE');
}

export function resolveFlagDrainTimeoutMs(): number {
  const raw = process.env.TESTCHIMP_FLAG_CAPTURE_DRAIN_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_DRAIN_TIMEOUT_MS;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) return DEFAULT_DRAIN_TIMEOUT_MS;
  return Math.max(100, Math.min(10_000, n));
}

/** Longest variant key kept. The server and `@testchimp/flags` truncate at the same length. */
export const MAX_VARIANT_LENGTH = 128;

/**
 * Normalize a variant value to the string the coverage model stores. Booleans become "true"/"false",
 * objects become JSON. Returns undefined when the value is not representable.
 */
export function normalizeVariant(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function debugMalformedHeaderOnce(): void {
  if (warnedMalformedHeader) return;
  warnedMalformedHeader = true;
  // eslint-disable-next-line no-console
  console.debug('[TestChimp] Ignoring malformed x-testchimp-flags header (logged once per run).');
}

/**
 * Decode `v1.<base64url(JSON array of {k, v, p})>`. Returns null for any malformed value, so the caller
 * can ignore it. A header over the 4096-byte cap is still decoded, because the server truncates it.
 */
export function decodeFlagHeader(raw: string | null | undefined): DecodedFlagEntry[] | null {
  if (!raw || !raw.startsWith('v1.')) return null;
  const body = raw.slice(3);
  if (!/^[A-Za-z0-9_-]*$/.test(body)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: DecodedFlagEntry[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as { k?: unknown; v?: unknown; p?: unknown };
    if (typeof e.k !== 'string' || e.k.length === 0) continue;
    const variantKey = normalizeVariant(e.v);
    if (variantKey === undefined) continue;
    out.push({
      flagKey: e.k,
      variantKey,
      providerId: typeof e.p === 'string' && e.p.length > 0 ? e.p : DEFAULT_PROVIDER,
    });
  }
  return out;
}

/**
 * Encode entries as the header contract requires. Used by tests and by Node test servers. Entries past the
 * 4096-byte cap are dropped, matching the server (which also sets `x-testchimp-flags-truncated`).
 */
export function encodeFlagHeader(entries: DecodedFlagEntry[]): { value: string; truncated: boolean } {
  const kept: Array<{ k: string; v: string; p: string }> = [];
  let truncated = false;
  for (const entry of entries) {
    const candidate = [...kept, { k: entry.flagKey, v: entry.variantKey, p: entry.providerId }];
    const encoded = `v1.${Buffer.from(JSON.stringify(candidate), 'utf8').toString('base64url')}`;
    if (Buffer.byteLength(encoded, 'utf8') > MAX_HEADER_BYTES) {
      truncated = true;
      break;
    }
    kept.push(candidate[candidate.length - 1]!);
  }
  return {
    value: `v1.${Buffer.from(JSON.stringify(kept), 'utf8').toString('base64url')}`,
    truncated,
  };
}

/**
 * Per-test aggregate of flag evaluations. One instance per test, shared by the page, context and request
 * fixtures so that every source lands in the same attachment.
 */
export class FlagEvaluationRecorder {
  private readonly aggregates = new Map<string, FlagEvaluationRecord>();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    readonly enabled: boolean = true,
    readonly retryCount: number = 0
  ) {}

  record(
    flagKey: string,
    variantKey: string,
    source: FlagSource,
    providerId: string = DEFAULT_PROVIDER,
    atMillis: number = Date.now()
  ): void {
    if (!this.enabled || !flagKey) return;
    const provider = providerId || DEFAULT_PROVIDER;
    variantKey = variantKey.length > MAX_VARIANT_LENGTH ? variantKey.slice(0, MAX_VARIANT_LENGTH) : variantKey;
    const key = `${flagKey}\u0000${variantKey}\u0000${source}\u0000${provider}`;
    const current = this.aggregates.get(key);
    if (current) {
      current.count += 1;
      current.firstSeenAtMillis = Math.min(current.firstSeenAtMillis, atMillis);
      return;
    }
    if (this.aggregates.size >= MAX_AGGREGATES) return;
    this.aggregates.set(key, {
      flagKey,
      variantKey,
      providerId: provider,
      source,
      count: 1,
      firstSeenAtMillis: atMillis,
      retryCount: this.retryCount,
    });
  }

  /** Page batches from `window.__TESTCHIMP_FLAGS__`. Each item is `{k, v, p, t}`. Malformed items are skipped. */
  recordFrontendBatch(batch: unknown): void {
    if (!this.enabled || !Array.isArray(batch)) return;
    for (const item of batch.slice(0, MAX_BATCH_ITEMS)) {
      if (!item || typeof item !== 'object') continue;
      const e = item as { k?: unknown; v?: unknown; p?: unknown; t?: unknown };
      if (typeof e.k !== 'string' || e.k.length === 0) continue;
      const variantKey = normalizeVariant(e.v);
      if (variantKey === undefined) continue;
      const provider = typeof e.p === 'string' && e.p.length > 0 ? e.p : DEFAULT_PROVIDER;
      const at = typeof e.t === 'number' && Number.isFinite(e.t) ? e.t : Date.now();
      this.record(e.k, variantKey, 'FRONTEND', provider, at);
    }
  }

  /** Decode a backend response header and record each entry as BACKEND. Returns false when it was malformed. */
  recordBackendHeader(raw: string | null | undefined): boolean {
    if (!this.enabled || !raw) return true;
    const decoded = decodeFlagHeader(raw);
    if (decoded === null) {
      debugMalformedHeaderOnce();
      return false;
    }
    for (const entry of decoded) {
      this.record(entry.flagKey, entry.variantKey, 'BACKEND', entry.providerId);
    }
    return true;
  }

  /** Track background work (header reads, binding batches) so teardown can wait for it, bounded. */
  track(work: Promise<void>): void {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }

  async drain(timeoutMs: number): Promise<void> {
    if (this.inFlight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.inFlight]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  snapshot(): FlagEvaluationRecord[] {
    return [...this.aggregates.values()].map((r) => ({ ...r }));
  }
}

/** Page-side buffer and global. Injected with addInitScript in every frame of the context. */
export function buildFlagInitScript(): string {
  return `(function () {
  var g = globalThis;
  if (g.${FLAG_GLOBAL_NAME}) return;
  var BINDING = ${JSON.stringify(FLAG_BINDING_NAME)};
  var MAX_ITEMS = ${MAX_BATCH_ITEMS};
  var MAX_QUEUE = 5000;
  var queue = [];
  var timer = null;
  function flush() {
    timer = null;
    if (queue.length === 0) return;
    var batch = queue.splice(0, MAX_ITEMS);
    try {
      var send = g[BINDING];
      if (typeof send === 'function') {
        var out = send(batch);
        if (out && typeof out.catch === 'function') out.catch(function () {});
      }
    } catch (e) {}
    if (queue.length > 0 && timer === null) timer = setTimeout(flush, 0);
  }
  function schedule() {
    if (timer === null) timer = setTimeout(flush, 50);
  }
  g.${FLAG_GLOBAL_NAME} = {
    v: 1,
    record: function (e) {
      try {
        if (!e || typeof e.k !== 'string' || e.k.length === 0) return;
        queue.push({
          k: e.k,
          v: e.v === undefined ? null : e.v,
          p: typeof e.p === 'string' ? e.p : 'unknown',
          t: Date.now()
        });
        if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
        schedule();
      } catch (err) {}
    },
    flush: flush
  };
  if (g.addEventListener) g.addEventListener('pagehide', flush);
  if (g.document && g.document.addEventListener) {
    g.document.addEventListener('visibilitychange', function () {
      if (g.document.visibilityState === 'hidden') flush();
    });
  }
})();`;
}

/**
 * Browser `Response` and `APIResponse` both have `headers()`, a synchronous map with lower-cased names. It is
 * read first because it costs nothing: `headerValue(name)` on a browser response is a CDP round trip, and that
 * ran on every response (about 45% overhead on a page-driven API loop). `headerValue` is only the fallback.
 */
type ResponseLike = {
  headerValue?: (name: string) => Promise<string | null>;
  headers?: () => Record<string, string>;
};

async function readFlagHeader(response: ResponseLike): Promise<string | null> {
  if (typeof response.headers === 'function') return response.headers()[FLAG_HEADER] ?? null;
  if (typeof response.headerValue === 'function') return response.headerValue(FLAG_HEADER);
  return null;
}

/** Read the echo header from a response and record it. Never throws. */
export function trackResponseHeader(recorder: FlagEvaluationRecorder, response: ResponseLike): void {
  if (!recorder.enabled) return;
  const work = (async () => {
    try {
      const raw = await readFlagHeader(response);
      if (raw) recorder.recordBackendHeader(raw);
    } catch {
      /* best-effort: a closed page or disposed response must not affect the test */
    }
  })();
  recorder.track(work);
}

type ContextLike = Pick<BrowserContext, 'exposeBinding' | 'addInitScript' | 'on'>;

const CONTEXT_ATTACHED = Symbol.for('testchimpFlagCaptureAttached');

/**
 * Wire one browser context: the page-side global and binding, response header reads for every page in
 * the context (popups included), and forced detection on context-level routes. Idempotent per context.
 */
export async function attachFlagCapture(context: ContextLike, recorder: FlagEvaluationRecorder): Promise<void> {
  if (!recorder.enabled) return;
  const marked = context as unknown as { [CONTEXT_ATTACHED]?: boolean };
  if (marked[CONTEXT_ATTACHED]) return;
  marked[CONTEXT_ATTACHED] = true;

  await context.exposeBinding(FLAG_BINDING_NAME, (_source, batch: unknown) => {
    recorder.recordFrontendBatch(batch);
  });
  await context.addInitScript({ content: buildFlagInitScript() });
  context.on('response', (response) => {
    trackResponseHeader(recorder, response);
  });
  instrumentRouting(context as unknown as RoutingTarget, recorder);
}

/** Attach the same forced-detection wiring to a page's own routes (page routes take precedence over context). */
export function attachFlagCapturePage(page: unknown, recorder: FlagEvaluationRecorder): void {
  if (!recorder.enabled || !page) return;
  instrumentRouting(page as RoutingTarget, recorder);
}

// ---- forced detection ------------------------------------------------------

export type ForcedFlag = { flagKey: string; variantKey: string; providerId: string };

type ProviderMatcher = {
  providerId: string;
  matches: (url: URL) => boolean;
  parse: (body: unknown, requestJson: unknown) => ForcedFlag[];
};

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function forcedEntries(
  providerId: string,
  map: Record<string, unknown> | null,
  variantOf: (key: string, entry: unknown) => string | undefined
): ForcedFlag[] {
  if (!map) return [];
  const out: ForcedFlag[] = [];
  for (const [key, entry] of Object.entries(map)) {
    if (!key || key.startsWith('$')) continue;
    const variantKey = variantOf(key, entry);
    if (variantKey !== undefined) out.push({ flagKey: key, variantKey, providerId });
  }
  return out;
}

/**
 * Provider bootstrap tables. Shapes come from each provider's documented responses (see the
 * README of `@testchimp/playwright`): LaunchDarkly evaluation objects keyed by flag key with `value`,
 * PostHog `/decide` `featureFlags` (or `/flags` `flags` with `variant`/`enabled`), and Statsig client
 * initialize `feature_gates`. Statsig keys are hashed unless the request asks for `hash: "none"`, so gates
 * are recorded only in that case.
 */
export const PROVIDER_MATCHERS: ProviderMatcher[] = [
  {
    providerId: 'launchdarkly',
    matches: (url) => url.hostname.endsWith('launchdarkly.com') && /\/sdk\/(evalx|eval)\//.test(url.pathname),
    parse: (body) =>
      forcedEntries('launchdarkly', asObject(body), (_key, entry) => {
        const obj = asObject(entry);
        const value = obj && 'value' in obj ? obj.value : entry;
        return normalizeVariant(value);
      }),
  },
  {
    providerId: 'posthog',
    matches: (url) => /\/(decide|flags)\/?$/.test(url.pathname),
    parse: (body) => {
      const root = asObject(body);
      if (!root) return [];
      if (asObject(root.featureFlags)) {
        return forcedEntries('posthog', asObject(root.featureFlags), (_key, value) => normalizeVariant(value));
      }
      return forcedEntries('posthog', asObject(root.flags), (_key, entry) => {
        const obj = asObject(entry);
        if (!obj) return undefined;
        if (typeof obj.variant === 'string' && obj.variant.length > 0) return obj.variant;
        return obj.enabled === true ? 'true' : 'false';
      });
    },
  },
  {
    providerId: 'statsig',
    matches: (url) => /\/v1\/initialize\/?$/.test(url.pathname),
    parse: (body, requestJson) => {
      const hash = asObject(requestJson)?.hash;
      if (hash !== 'none') return [];
      const gates = asObject(asObject(body)?.feature_gates);
      if (!gates) return [];
      const out: ForcedFlag[] = [];
      for (const gate of Object.values(gates)) {
        const obj = asObject(gate);
        if (!obj || typeof obj.name !== 'string' || typeof obj.value !== 'boolean') continue;
        out.push({ flagKey: obj.name, variantKey: String(obj.value), providerId: 'statsig' });
      }
      return out;
    },
  },
];

/** Forced flags a mocked provider response pins, or [] when the URL is not a known provider endpoint. */
export function forcedFlagsForMock(urlText: string, body: unknown, requestJson: unknown): ForcedFlag[] {
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    return [];
  }
  for (const matcher of PROVIDER_MATCHERS) {
    if (matcher.matches(url)) {
      return matcher.parse(body, requestJson);
    }
  }
  return [];
}

function fulfillBodyObject(options: { json?: unknown; body?: unknown } | undefined): unknown {
  if (!options) return undefined;
  if (options.json !== undefined) return options.json;
  let text: string | undefined;
  if (typeof options.body === 'string') text = options.body;
  else if (Buffer.isBuffer(options.body)) text = options.body.toString('utf8');
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const ROUTE_FORCED_WRAPPED = Symbol.for('testchimpFlagRouteForcedWrapped');

/**
 * Wrap `route.fulfill` once so a mocked provider bootstrap records its flags as FORCED. The original call
 * always runs with the same arguments, and its result or rejection passes through unchanged.
 */
export function wrapRouteForForcedFlags(route: Route, recorder: FlagEvaluationRecorder): void {
  if (!recorder.enabled) return;
  const marked = route as unknown as { [ROUTE_FORCED_WRAPPED]?: boolean };
  if (marked[ROUTE_FORCED_WRAPPED]) return;
  try {
    const originalFulfill = route.fulfill.bind(route);
    const wrapped = (options?: Parameters<Route['fulfill']>[0]) => {
      try {
        const urlText = route.request().url();
        const flags = forcedFlagsForMock(
          urlText,
          fulfillBodyObject(options as { json?: unknown; body?: unknown } | undefined),
          safeRequestJson(route)
        );
        for (const flag of flags) {
          recorder.record(flag.flagKey, flag.variantKey, 'FORCED', flag.providerId);
        }
      } catch {
        /* classification is best-effort */
      }
      return originalFulfill(options);
    };
    Object.defineProperty(route, 'fulfill', { configurable: true, writable: true, value: wrapped });
    Object.defineProperty(route, ROUTE_FORCED_WRAPPED, { configurable: true, value: true });
  } catch {
    /* never alter route handling */
  }
}

function safeRequestJson(route: Route): unknown {
  try {
    return route.request().postDataJSON();
  } catch {
    return undefined;
  }
}

type RoutingTarget = {
  route: (...args: unknown[]) => unknown;
  unroute: (...args: unknown[]) => unknown;
  [ROUTING_INSTRUMENTED]?: boolean;
};

const ROUTING_INSTRUMENTED = Symbol.for('testchimpFlagRoutingInstrumented');

/** Wrap `route` so each handler registered after attach gets forced detection. `unroute` keeps identity. */
function instrumentRouting(target: RoutingTarget, recorder: FlagEvaluationRecorder): void {
  if (!recorder.enabled || !target || typeof target.route !== 'function') return;
  if (target[ROUTING_INSTRUMENTED]) return;
  try {
    const originalRoute = target.route.bind(target);
    const originalUnroute = target.unroute.bind(target);
    const wrappedHandlers = new WeakMap<object, (route: Route, request: unknown) => unknown>();

    const routeWrapper = (url: unknown, handler: unknown, options?: unknown) => {
      if (typeof handler !== 'function') return originalRoute(url, handler, options);
      let wrapped = wrappedHandlers.get(handler);
      if (!wrapped) {
        wrapped = (route: Route, request: unknown) => {
          wrapRouteForForcedFlags(route, recorder);
          return (handler as (r: Route, q: unknown) => unknown)(route, request);
        };
        wrappedHandlers.set(handler, wrapped);
      }
      return originalRoute(url, wrapped, options);
    };
    const unrouteWrapper = (url: unknown, handler?: unknown) => {
      if (typeof handler !== 'function') return originalUnroute(url);
      return originalUnroute(url, wrappedHandlers.get(handler) ?? handler);
    };
    Object.defineProperty(target, 'route', { configurable: true, writable: true, value: routeWrapper });
    Object.defineProperty(target, 'unroute', { configurable: true, writable: true, value: unrouteWrapper });
    Object.defineProperty(target, ROUTING_INSTRUMENTED, { configurable: true, value: true });
  } catch {
    /* routing stays usable without forced detection */
  }
}

// ---- request fixture -------------------------------------------------------

const REQUEST_WRAPPED = Symbol.for('testchimpFlagRequestWrapped');
const REQUEST_METHODS = new Set(['fetch', 'get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

/**
 * Wrap the `request` fixture so each API response's echo header is recorded as BACKEND. Methods still
 * return the original promise results, and the inner calls keep `this` on the real context, so nothing is
 * counted twice.
 */
export function wrapApiRequestContext(request: APIRequestContext, recorder: FlagEvaluationRecorder): APIRequestContext {
  // Two installs chain two `request` fixtures; a second wrap would count every response twice.
  if (!recorder.enabled || (request as unknown as { [REQUEST_WRAPPED]?: boolean })[REQUEST_WRAPPED]) return request;
  return new Proxy(request, {
    get(target, prop) {
      if (prop === REQUEST_WRAPPED) return true;
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const bound = (value as (...args: unknown[]) => unknown).bind(target);
      if (typeof prop === 'string' && REQUEST_METHODS.has(prop)) {
        return async (...args: unknown[]) => {
          const response = (await bound(...args)) as ResponseLike;
          trackResponseHeader(recorder, response);
          return response;
        };
      }
      return bound;
    },
  }) as APIRequestContext;
}

// ---- explicit helper -------------------------------------------------------

/** The recorder of the test that is running in this worker process (tests in one worker run serially). */
export function setActiveFlagRecorder(recorder: FlagEvaluationRecorder | null): void {
  activeRecorder = recorder;
}

/**
 * Explicit forced arm for tests that pin a flag some other way (query string, cookie, local storage).
 * A no-op outside a TestChimp fixture or when capture is disabled. It never throws.
 */
function forceFlag(flagKey: string, variant: string | boolean | number, providerId?: string): void {
  try {
    const variantKey = normalizeVariant(variant);
    if (!flagKey || variantKey === undefined) return;
    activeRecorder?.record(flagKey, variantKey, 'FORCED', providerId || DEFAULT_PROVIDER);
  } catch {
    /* never fail the test */
  }
}

/** `testchimp.flags.force(flagKey, variant)` records a FORCED arm for the running test. */
export const testchimp = {
  flags: {
    force: forceFlag,
  },
};

// ---- attachment ------------------------------------------------------------

/** Serialize aggregated evaluations for `testInfo.attach`. Undefined when there is nothing to send. */
export function buildFlagAttachmentBody(records: FlagEvaluationRecord[]): Buffer | undefined {
  if (records.length === 0) return undefined;
  return Buffer.from(JSON.stringify({ version: 1, evaluations: records }), 'utf8');
}

/** Parse the attachment back (best-effort). Malformed content yields no records. */
export function parseFlagAttachment(raw: Buffer | string): FlagEvaluationRecord[] {
  try {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const parsed = JSON.parse(text) as { evaluations?: unknown };
    if (!parsed || !Array.isArray(parsed.evaluations)) return [];
    return parsed.evaluations.filter(
      (e): e is FlagEvaluationRecord =>
        !!e &&
        typeof e === 'object' &&
        typeof (e as FlagEvaluationRecord).flagKey === 'string' &&
        typeof (e as FlagEvaluationRecord).variantKey === 'string'
    );
  } catch {
    return [];
  }
}

/**
 * End-of-test flush: wait (bounded) for in-flight reads, then attach the aggregate when there is one.
 * Attaching nothing means the reporter makes no ingest call.
 */
export async function flushFlagCapture(recorder: FlagEvaluationRecorder, testInfo: TestInfo): Promise<void> {
  if (!recorder.enabled) return;
  await recorder.drain(resolveFlagDrainTimeoutMs());
  const body = buildFlagAttachmentBody(recorder.snapshot());
  if (!body) return;
  await testInfo.attach(FLAG_CAPTURE_ATTACHMENT_NAME, {
    body,
    contentType: 'application/json',
  });
}
