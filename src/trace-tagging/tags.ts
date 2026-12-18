/**
 * Test attribution headers for trace coverage (plans/trace-coverage-box.md, section 5).
 *
 * When `TESTCHIMP_ENABLE_TRACE_TAGGING=1`, requests a test sends to the origins listed in
 * `TESTCHIMP_TRACE_TAG_ORIGINS` carry two headers: the TestChimp execution job id and the TestChimp test id of
 * the running test. The gateway in front of the system under test reads them from the root span (Dynatrace request
 * attributes or OpenTelemetry header capture), so production traces can be tied to the test that made them.
 *
 * Rules:
 * - Off by default. Nothing is added, and no request is intercepted, unless the flag is on and an origin matches.
 * - Only allowlisted origins receive the headers. Origins are exact (scheme, host and port); there are no wildcards.
 *   API redirects are followed hop by hop so a redirect off the allowlist drops the headers. Browser redirects
 *   cannot be: Playwright applies header overrides to every hop of a browser redirect (see the README).
 * - A header the test sets itself (per call, or through `extraHTTPHeaders`) always wins.
 * - Platform runs send the manifest job id and test id. Any other run (CI, local) sends only an execution id:
 *   `stableJourneyExecutionId(testInfo.testId, batchInvocationId, retry)`. The reporter ingests the attempt under the
 *   same id, and TestChimp resolves the test from it, so the runner never needs to know the TestChimp test id.
 *   Without a batch invocation id (no TestChimp reporter in the run) nothing is sent.
 * - Manifest ids belong to the test (retries send the same values); fallback ids belong to the attempt.
 * - Tagging never fails a test. Every hook falls back to the untouched request.
 */
import {
  deriveTestsFolder,
  derivePathsFromTestInfo,
  loadJobManifestEntries,
  readTestChimpBatchInvocationId,
  resolveManifestEntryFromRuntime,
  stableJourneyExecutionId,
} from '../utils';
import type { JobManifestEntry } from '../types';

export const EXECUTION_ID_HEADER = 'x-testchimp-execution-id';
export const TEST_ID_HEADER = 'x-testchimp-test-id';

/** Header values are ids: letters, digits and a few separators, at most 128 characters. */
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface TraceTagIdentity {
  /** TestChimp execution job id: manifest jobId, else the per-attempt id the reporter ingests under. */
  executionId?: string;
  /** TestChimp test id (manifest testId only). */
  testId?: string;
}

/** The fields of Playwright's TestInfo that tagging reads. */
export type TraceTagTestInfo = Parameters<typeof derivePathsFromTestInfo>[0] & { testId?: string; retry?: number };

/** Everything the fixtures need for one test, or undefined when there is nothing to do. */
export interface TraceTagging {
  /** Exact origins (for example `https://shop.example.com`) that receive the headers. */
  origins: ReadonlySet<string>;
  /** The headers to send, already resolved for this test. */
  headers: Readonly<Record<string, string>>;
  /** The identity behind the headers, also exposed to page scripts as `window.__TC_TRACE_IDENTITY`. */
  identity?: TraceTagIdentity;
  /** The test's `baseURL` fixture, used to resolve relative URLs for the request fixture. */
  baseURL?: string;
  /** The test's `extraHTTPHeaders` fixture. The request fixture sends them on every call, so a tag set there wins. */
  extraHTTPHeaders?: Readonly<Record<string, string>>;
}

/** Fixture values that shape tagging for one test (`baseURL`, `extraHTTPHeaders`). */
export interface TraceTagFixtureOptions {
  baseURL?: unknown;
  extraHTTPHeaders?: unknown;
}

let warnedNoOrigins = false;
let warnedNoIdentity = false;
let warnedRejected = false;

function envFlag(name: string, env: NodeJS.ProcessEnv): boolean {
  const raw = (env[name] || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

/** Trace tagging is off unless `TESTCHIMP_ENABLE_TRACE_TAGGING` is 1, true or yes. */
export function isTraceTaggingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag('TESTCHIMP_ENABLE_TRACE_TAGGING', env);
}

/**
 * Parse `TESTCHIMP_TRACE_TAG_ORIGINS`: a comma-separated list of origins. Each entry must be a bare http or https
 * origin. Anything else (a path, a wildcard, a query, credentials) is returned in `rejected` and ignored, so a typo
 * never widens the allowlist.
 */
export function parseTraceTagOrigins(raw: string | undefined): { origins: Set<string>; rejected: string[] } {
  const origins = new Set<string>();
  const rejected: string[] = [];
  for (const entry of (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      rejected.push(entry);
      continue;
    }
    const hostOk = /^[a-z0-9._-]+$/i.test(url.hostname) || url.hostname.startsWith('[');
    const bare =
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      hostOk &&
      !url.username &&
      !url.password &&
      (url.pathname === '/' || url.pathname === '') &&
      !url.search &&
      !url.hash;
    if (!bare) {
      rejected.push(entry);
      continue;
    }
    origins.add(url.origin);
  }
  return { origins, rejected };
}

/** Keeps only ids that are safe to send as a header value. */
export function safeTraceId(value: string | undefined | null): string | undefined {
  const trimmed = (value ?? '').trim();
  return SAFE_ID.test(trimmed) ? trimmed : undefined;
}

/** The identity a manifest entry provides. Missing or unsafe values are left out. */
export function identityFromManifestEntry(entry: Pick<JobManifestEntry, 'jobId' | 'testId'> | undefined): TraceTagIdentity {
  const identity: TraceTagIdentity = {};
  const executionId = safeTraceId(entry?.jobId);
  const testId = safeTraceId(entry?.testId);
  if (executionId) identity.executionId = executionId;
  if (testId) identity.testId = testId;
  return identity;
}

/** The headers for an identity: only the ones it has. */
export function traceTagHeaders(identity: TraceTagIdentity): Record<string, string> {
  const headers: Record<string, string> = {};
  if (identity.executionId) headers[EXECUTION_ID_HEADER] = identity.executionId;
  if (identity.testId) headers[TEST_ID_HEADER] = identity.testId;
  return headers;
}

/**
 * Adds the tag headers that `existing` does not already set (header names compare case-insensitively).
 * Explicit headers from the test always win.
 */
export function mergeMissingHeaders(
  existing: Readonly<Record<string, string>> | undefined,
  tags: Readonly<Record<string, string>>
): Record<string, string> {
  const merged: Record<string, string> = { ...(existing ?? {}) };
  const present = new Set(Object.keys(merged).map((k) => k.toLowerCase()));
  for (const [name, value] of Object.entries(tags)) {
    if (!present.has(name.toLowerCase())) {
      merged[name] = value;
    }
  }
  return merged;
}

/** The origin of an absolute URL, or undefined when it is not an http or https URL. */
export function originOf(url: string | URL): string | undefined {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url;
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves a request URL (absolute, or relative to the test's baseURL) and returns the tag headers when its origin
 * is allowlisted. Anything else returns nothing.
 */
export function tagsForUrl(
  url: string,
  tagging: Pick<TraceTagging, 'origins' | 'headers' | 'baseURL'>
): Record<string, string> {
  let absolute: string | URL;
  try {
    absolute = new URL(url, tagging.baseURL);
  } catch {
    return {};
  }
  const origin = originOf(absolute);
  return origin && tagging.origins.has(origin) ? { ...tagging.headers } : {};
}

/**
 * Decides, for one test, whether tagging applies and what it sends. Returns undefined when the flag is off, when
 * no origin is allowlisted, or when the test has no identity to send. `fixtures` carries the test's `baseURL` and
 * `extraHTTPHeaders` fixture values, so `test.use` overrides apply.
 */
export function prepareTraceTagging(
  testInfo: TraceTagTestInfo,
  projectRootDir: string,
  env: NodeJS.ProcessEnv = process.env,
  fixtures: TraceTagFixtureOptions = {}
): TraceTagging | undefined {
  if (!isTraceTaggingEnabled(env)) return undefined;

  const { origins, rejected } = parseTraceTagOrigins(env.TESTCHIMP_TRACE_TAG_ORIGINS);
  if (rejected.length > 0 && !warnedRejected) {
    warnedRejected = true;
    // eslint-disable-next-line no-console
    console.warn(
      `[TestChimp] TESTCHIMP_TRACE_TAG_ORIGINS entries must be bare http(s) origins; ignored: ${rejected.join(', ')}`
    );
  }
  if (origins.size === 0) {
    if (!warnedNoOrigins) {
      warnedNoOrigins = true;
      // eslint-disable-next-line no-console
      console.warn('[TestChimp] Trace tagging is on but TESTCHIMP_TRACE_TAG_ORIGINS lists no origins; no headers are sent.');
    }
    return undefined;
  }

  const identity = resolveTraceTagIdentity(testInfo, projectRootDir, env);
  const headers = traceTagHeaders(identity);
  if (Object.keys(headers).length === 0) {
    if (!warnedNoIdentity) {
      warnedNoIdentity = true;
      // eslint-disable-next-line no-console
      console.warn(
        '[TestChimp] Trace tagging is on but there is no TestChimp batch invocation id; no headers are sent. ' +
          'Add the TestChimp reporter to the run (or set TESTCHIMP_BATCH_INVOCATION_ID).'
      );
    }
    return undefined;
  }

  const tagging: TraceTagging = { origins, headers, identity };
  if (typeof fixtures.baseURL === 'string' && fixtures.baseURL) tagging.baseURL = fixtures.baseURL;
  const extra = stringHeaders(fixtures.extraHTTPHeaders);
  if (extra) tagging.extraHTTPHeaders = extra;
  return tagging;
}

function stringHeaders(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const headers: Record<string, string> = {};
  for (const [name, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined && v !== null) headers[name] = String(v);
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * The identity for one running test: the manifest entry on platform runs (same resolution the ExploreChimp fixture
 * uses), else the per-attempt execution id the reporter ingests the attempt under.
 */
export function resolveTraceTagIdentity(
  testInfo: TraceTagTestInfo,
  projectRootDir: string,
  env: NodeJS.ProcessEnv = process.env
): TraceTagIdentity {
  const manifest = loadJobManifestEntries(projectRootDir);
  if (manifest.length > 0) {
    const testsFolder = deriveTestsFolder(projectRootDir);
    const dp = derivePathsFromTestInfo(testInfo, testsFolder, projectRootDir);
    const resolved = resolveManifestEntryFromRuntime(manifest, {
      folderPath: dp.folderPath,
      fileName: dp.fileName,
      suitePath: dp.suitePath,
      testName: dp.testName,
    });
    const fromManifest = identityFromManifestEntry(resolved?.entry);
    if (fromManifest.executionId) return fromManifest;
    if (fromManifest.testId) {
      const attempt = attemptIdentity(testInfo, projectRootDir, env);
      return attempt.executionId ? { ...attempt, testId: fromManifest.testId } : {};
    }
  }
  return attemptIdentity(testInfo, projectRootDir, env);
}

function attemptIdentity(testInfo: TraceTagTestInfo, projectRootDir: string, env: NodeJS.ProcessEnv): TraceTagIdentity {
  const pwTestId = (testInfo.testId ?? '').trim();
  const batchInvocationId =
    (env.TESTCHIMP_BATCH_INVOCATION_ID ?? '').trim() || readTestChimpBatchInvocationId(projectRootDir);
  if (!pwTestId || !batchInvocationId) return {};
  const executionId = safeTraceId(stableJourneyExecutionId(pwTestId, batchInvocationId, testInfo.retry ?? 0));
  return executionId ? { executionId } : {};
}

function hasTags(tagging: TraceTagging | undefined): tagging is TraceTagging {
  return !!tagging && tagging.origins.size > 0 && Object.keys(tagging.headers).length > 0;
}

/**
 * A URL pattern that matches only the allowlisted origins. A RegExp (unlike a predicate) is matched inside
 * Playwright, so requests to other origins are not sent to the route handler at all.
 */
export function originsUrlPattern(origins: Iterable<string>): RegExp {
  const alternatives = [...origins].map((origin) => origin.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));
  return new RegExp(`^(?:${alternatives.join('|')})(?:/|$)`);
}

/** Minimal surface of a Playwright browser context that tagging needs. */
export interface RoutableContext {
  route(
    url: RegExp,
    handler: (route: RoutedRequest, request: { url(): string; headers(): Record<string, string> }) => Promise<unknown>
  ): Promise<unknown>;
}

interface RoutedRequest {
  fallback(options?: { headers?: Record<string, string> }): Promise<unknown> | unknown;
}

/** The tagging of the test currently using each context. The route reads it per request, so a reused context follows the current test. */
const contextTagState = new WeakMap<object, { tagging: TraceTagging | undefined }>();

/**
 * Adds the tag headers to requests from a browser context to the allowlisted origins. Only those URLs are routed:
 * everything else passes through untouched. The route is added once per context; later calls (a context reused by
 * another test) switch it to the new test's ids. Call {@link detachTraceTagsFromContext} when the test ends.
 */
export async function attachTraceTagsToContext(context: RoutableContext, tagging: TraceTagging): Promise<boolean> {
  if (!hasTags(tagging)) return false;
  const key = context as unknown as object;
  const existing = contextTagState.get(key);
  if (existing) {
    existing.tagging = tagging;
    return true;
  }
  const state = { tagging: tagging as TraceTagging | undefined };
  contextTagState.set(key, state);

  try {
    await context.route(originsUrlPattern(tagging.origins), async (route, request) => {
      try {
        const current = state.tagging;
        const tags = current ? tagsForUrl(request.url(), current) : {};
        if (Object.keys(tags).length === 0) {
          await route.fallback();
          return;
        }
        await route.fallback({ headers: mergeMissingHeaders(request.headers(), tags) });
      } catch {
        // Never block the request on tagging: if the route call fails, fall back to the original request.
        try {
          await route.fallback();
        } catch {
          /* the request is already handled elsewhere */
        }
      }
    });
  } catch (err) {
    contextTagState.delete(key);
    throw err;
  }
  return true;
}

/** Stops tagging a context's requests with this test's ids. Requests made after the test ends go out untagged. */
export function detachTraceTagsFromContext(context: RoutableContext, tagging: TraceTagging): void {
  const state = contextTagState.get(context as unknown as object);
  if (state && state.tagging === tagging) state.tagging = undefined;
}

const REQUEST_METHODS = new Set(['fetch', 'get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Playwright's default `maxRedirects` for API requests. */
const DEFAULT_MAX_REDIRECTS = 20;

type RequestOptions = Record<string, unknown> & {
  headers?: Record<string, string>;
  method?: string;
  maxRedirects?: number;
  timeout?: number;
};

interface ResponseLike {
  status(): number;
  headers(): Record<string, string>;
  url(): string;
  dispose?(): Promise<void>;
}

type FetchFn = (url: string, options: RequestOptions) => Promise<unknown>;

/**
 * Wraps the `request` fixture so calls to allowlisted origins carry the tag headers. Explicit headers the test passes
 * (per call or through `extraHTTPHeaders`) win. Tagged calls follow redirects hop by hop: each hop gets the headers
 * only if its own origin is allowlisted. Other calls, and calls without a string URL, pass through unchanged.
 */
export function wrapRequestContextForTraceTags<T extends object>(request: T, tagging: TraceTagging): T {
  if (!hasTags(tagging)) return request;
  return new Proxy(request, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const bound = (value as (...args: unknown[]) => unknown).bind(target);
      if (typeof prop === 'string' && REQUEST_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          const [url, options] = args;
          if (typeof url !== 'string') return bound(...args);
          const opts = (options ?? {}) as RequestOptions;
          if (Object.keys(missingTags(url, opts.headers, tagging)).length === 0) return bound(...args);
          const fetch = Reflect.get(target, 'fetch', target) as unknown;
          if (typeof fetch !== 'function') return bound(url, { ...opts, headers: withTags(url, opts.headers, tagging) });
          const method = prop === 'fetch' ? opts.method ?? 'GET' : prop;
          return fetchFollowingRedirects((fetch as FetchFn).bind(target), url, opts, method.toUpperCase(), tagging);
        };
      }
      return bound;
    },
  }) as T;
}

/** The tag headers a URL should get that neither the call nor `extraHTTPHeaders` already sets. */
function missingTags(
  url: string,
  callHeaders: Readonly<Record<string, string>> | undefined,
  tagging: TraceTagging
): Record<string, string> {
  const tags = tagsForUrl(url, tagging);
  const present = new Set(
    [...Object.keys(tagging.extraHTTPHeaders ?? {}), ...Object.keys(callHeaders ?? {})].map((k) => k.toLowerCase())
  );
  for (const name of Object.keys(tags)) {
    if (present.has(name.toLowerCase())) delete tags[name];
  }
  return tags;
}

function withTags(url: string, callHeaders: Record<string, string> | undefined, tagging: TraceTagging): Record<string, string> {
  return { ...(callHeaders ?? {}), ...missingTags(url, callHeaders, tagging) };
}

function removeHeader(headers: Record<string, string>, name: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) delete headers[key];
  }
}

/**
 * Sends a tagged API request with `maxRedirects: 0` and follows redirects itself, re-deciding the tags for every hop.
 * Mirrors Playwright's own redirect handling: the caller's `maxRedirects` (default 20) bounds the hops, 303 (and
 * 301/302 after a POST) switch to GET without a body, a caller `cookie` header is not repeated, and `authorization`
 * is dropped when a hop changes origin.
 */
async function fetchFollowingRedirects(
  fetch: FetchFn,
  url: string,
  options: RequestOptions,
  method: string,
  tagging: TraceTagging
): Promise<unknown> {
  const limit = typeof options.maxRedirects === 'number' ? options.maxRedirects : DEFAULT_MAX_REDIRECTS;
  const deadline = typeof options.timeout === 'number' && options.timeout > 0 ? Date.now() + options.timeout : undefined;
  const callHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  let hopOptions: RequestOptions = { ...options };
  let hopUrl = url;

  for (let redirects = 0; ; redirects++) {
    const sent: RequestOptions = { ...hopOptions, method, headers: withTags(hopUrl, callHeaders, tagging), maxRedirects: 0 };
    if (deadline !== undefined) sent.timeout = Math.max(1, deadline - Date.now());
    const response = await fetch(hopUrl, sent);
    if (!isResponseLike(response) || limit === 0) return response;
    const location = response.headers()['location'];
    if (!REDIRECT_STATUSES.has(response.status()) || !location) return response;
    if (redirects >= limit) {
      await response.dispose?.().catch(() => undefined);
      throw new Error('Max redirect count exceeded');
    }

    const from = new URL(response.url());
    let next: URL;
    try {
      next = new URL(location, from);
    } catch {
      throw new Error(`uri requested responds with an invalid redirect URL: ${location}`);
    }
    await response.dispose?.().catch(() => undefined);

    removeHeader(callHeaders, 'cookie');
    if (next.origin !== from.origin) removeHeader(callHeaders, 'authorization');
    const status = response.status();
    hopOptions = { ...hopOptions };
    delete hopOptions.params;
    if (((status === 301 || status === 302) && method === 'POST') || (status === 303 && method !== 'GET' && method !== 'HEAD')) {
      method = 'GET';
      delete hopOptions.data;
      delete hopOptions.form;
      delete hopOptions.multipart;
      for (const name of ['content-encoding', 'content-language', 'content-length', 'content-location', 'content-type']) {
        removeHeader(callHeaders, name);
      }
    }
    hopUrl = next.toString();
  }
}

function isResponseLike(value: unknown): value is ResponseLike {
  const r = value as Partial<ResponseLike> | null;
  return !!r && typeof r.status === 'function' && typeof r.headers === 'function' && typeof r.url === 'function';
}

/** Minimal surface of a Playwright page that {@link exposeTraceIdentityToPage} needs. */
export interface IdentityPage {
  addInitScript(script: (identity: TraceTagIdentity) => void, arg: TraceTagIdentity): Promise<unknown>;
  evaluate(script: (identity: TraceTagIdentity) => void, arg: TraceTagIdentity): Promise<unknown>;
}

/**
 * Sets `window.__TC_TRACE_IDENTITY` in the page before any app script runs (and again on every navigation), so a
 * browser OpenTelemetry span processor can stamp `testchimp.execution.id` on browser-rooted traces. The request
 * header cannot reach those spans: it is added at the network layer, after the page created the span.
 */
export async function exposeTraceIdentityToPage(page: IdentityPage, tagging: TraceTagging): Promise<void> {
  const identity = tagging.identity;
  if (!identity?.executionId) return;
  const value: TraceTagIdentity = { executionId: identity.executionId };
  if (identity.testId) value.testId = identity.testId;
  const set = (v: TraceTagIdentity) => {
    (globalThis as unknown as { __TC_TRACE_IDENTITY?: TraceTagIdentity }).__TC_TRACE_IDENTITY = v;
  };
  await page.addInitScript(set, value);
  try {
    await page.evaluate(set, value);
  } catch {
    // The page may not have a document yet; the init script covers it.
  }
}

/** Test-only: forget the one-time warnings. */
export function resetTraceTaggingWarningsForTests(): void {
  warnedNoOrigins = false;
  warnedNoIdentity = false;
  warnedRejected = false;
}
