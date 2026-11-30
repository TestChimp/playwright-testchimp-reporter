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
 * - A header the test sets itself always wins.
 * - Only identities the run actually knows are sent. Without a manifest job id there is no execution id, and nothing
 *   is invented: a stable hash would not join to a TestChimp execution.
 * - Tagging never fails a test. Every hook falls back to the untouched request.
 */
import {
  deriveTestsFolder,
  derivePathsFromTestInfo,
  loadJobManifestEntries,
  resolveManifestEntryFromRuntime,
} from '../utils';
import type { JobManifestEntry } from '../types';

export const EXECUTION_ID_HEADER = 'x-testchimp-execution-id';
export const TEST_ID_HEADER = 'x-testchimp-test-id';

/** Header values are ids: letters, digits and a few separators, at most 128 characters. */
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface TraceTagIdentity {
  /** TestChimp execution job id (manifest jobId). */
  executionId?: string;
  /** TestChimp test id (manifest testId). */
  testId?: string;
}

/** Everything the fixtures need for one test, or undefined when there is nothing to do. */
export interface TraceTagging {
  /** Exact origins (for example `https://shop.example.com`) that receive the headers. */
  origins: ReadonlySet<string>;
  /** The headers to send, already resolved for this test. */
  headers: Readonly<Record<string, string>>;
  /** Used to resolve relative URLs for the request fixture. */
  baseURL?: string;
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
    const hostOk = /^[a-z0-9.-]+$/i.test(url.hostname) || url.hostname.startsWith('[');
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
 * Resolves a request URL (absolute, or relative to the project baseURL) and returns the tag headers when its origin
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
 * no origin is allowlisted, or when the test has no identity to send.
 */
export function prepareTraceTagging(
  testInfo: Parameters<typeof derivePathsFromTestInfo>[0],
  projectRootDir: string,
  env: NodeJS.ProcessEnv = process.env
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

  const identity = resolveTraceTagIdentity(testInfo, projectRootDir);
  const headers = traceTagHeaders(identity);
  if (Object.keys(headers).length === 0) {
    if (!warnedNoIdentity) {
      warnedNoIdentity = true;
      // eslint-disable-next-line no-console
      console.warn(
        '[TestChimp] Trace tagging is on but this test has no manifest entry (jobId or testId); no headers are sent. ' +
          'Platform runs write the manifest; local runs have no TestChimp execution to attribute traffic to.'
      );
    }
    return undefined;
  }

  const project = testInfo.project as { use?: { baseURL?: unknown } } | undefined;
  const baseURL = typeof project?.use?.baseURL === 'string' ? project.use.baseURL : undefined;
  return { origins, headers, baseURL };
}

/** Manifest lookup for one running test (same resolution the ExploreChimp fixture uses). */
export function resolveTraceTagIdentity(
  testInfo: Parameters<typeof derivePathsFromTestInfo>[0],
  projectRootDir: string
): TraceTagIdentity {
  const testsFolder = deriveTestsFolder(projectRootDir);
  const manifest = loadJobManifestEntries(projectRootDir);
  if (manifest.length === 0) return {};
  const dp = derivePathsFromTestInfo(testInfo, testsFolder, projectRootDir);
  const resolved = resolveManifestEntryFromRuntime(manifest, {
    folderPath: dp.folderPath,
    fileName: dp.fileName,
    suitePath: dp.suitePath,
    testName: dp.testName,
  });
  return identityFromManifestEntry(resolved?.entry);
}

/** Minimal surface of a Playwright browser context that tagging needs. */
export interface RoutableContext {
  route(
    url: (url: URL) => boolean,
    handler: (route: RoutedRequest, request: { headers(): Record<string, string> }) => Promise<unknown>
  ): Promise<unknown>;
}

interface RoutedRequest {
  fallback(options?: { headers?: Record<string, string> }): Promise<unknown> | unknown;
}

const taggedContexts = new WeakSet<object>();

/**
 * Adds the tag headers to requests from a browser context to the allowlisted origins. Only those URLs are routed:
 * everything else passes through untouched. Routes are added once per context.
 */
export async function attachTraceTagsToContext(context: RoutableContext, tagging: TraceTagging): Promise<boolean> {
  if (tagging.origins.size === 0 || Object.keys(tagging.headers).length === 0) return false;
  if (taggedContexts.has(context as unknown as object)) return false;
  taggedContexts.add(context as unknown as object);

  await context.route(
    (url) => tagging.origins.has(url.origin),
    async (route, request) => {
      try {
        const current = request.headers();
        const merged = mergeMissingHeaders(current, tagging.headers);
        await route.fallback({ headers: merged });
      } catch {
        // Never block the request on tagging: if the route call fails, fall back to the original request.
        try {
          await route.fallback();
        } catch {
          /* the request is already handled elsewhere */
        }
      }
    }
  );
  return true;
}

const REQUEST_METHODS = new Set(['fetch', 'get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

/**
 * Wraps the `request` fixture so calls to allowlisted origins carry the tag headers. Explicit headers the test passes
 * win. Other calls, and calls without a string URL, pass through unchanged.
 */
export function wrapRequestContextForTraceTags<T extends object>(request: T, tagging: TraceTagging): T {
  if (tagging.origins.size === 0 || Object.keys(tagging.headers).length === 0) return request;
  return new Proxy(request, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      const bound = (value as (...args: unknown[]) => unknown).bind(target);
      if (typeof prop === 'string' && REQUEST_METHODS.has(prop)) {
        return (...args: unknown[]) => bound(...withTagHeaders(args, tagging));
      }
      return bound;
    },
  }) as T;
}

function withTagHeaders(args: unknown[], tagging: TraceTagging): unknown[] {
  const [url, options] = args;
  if (typeof url !== 'string') return args;
  const tags = tagsForUrl(url, tagging);
  if (Object.keys(tags).length === 0) return args;
  const existing = (options as { headers?: Record<string, string> } | undefined)?.headers;
  const next = { ...((options as object | undefined) ?? {}), headers: mergeMissingHeaders(existing, tags) };
  return [url, next, ...args.slice(2)];
}

/** Test-only: forget the one-time warnings. */
export function resetTraceTaggingWarningsForTests(): void {
  warnedNoOrigins = false;
  warnedNoIdentity = false;
  warnedRejected = false;
}
