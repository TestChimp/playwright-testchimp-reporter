/**
 * API operation coverage for Playwright's API client: the `request` fixture, `page.request`,
 * `context.request` and contexts from `request.newContext()`. Playwright emits no page `response`
 * event for these calls, so they are recorded from `APIRequestContext.fetch`.
 */
import * as vm from 'vm';
import type { APIRequestContext, APIResponse } from '@playwright/test';
import {
  ApiOperationInteractionType,
  ApiOperationTestMode,
  ApiPayloadKind,
  PAYLOAD_MAX,
  TESTCHIMP_MOCKED_HEADER,
  bodyToApiPayload,
  isSkippableContentType,
  parseQueryParams,
  resolveApiCoverageBodyTimeoutMs,
  shouldSkipBodyForStatus,
  stripPath,
  textToApiPayload,
  type ApiOperationInteraction,
  type ApiPayload,
} from './capture';

const MAX_INTERACTIONS = 500;

export type ApiCall = { urlOrRequest: unknown; options: Record<string, unknown>; startedAtMillis: number };

type RequestLike = {
  url?: () => string;
  method?: () => string;
  headers?: () => Record<string, string>;
  postData?: () => string | null;
};

function requestOf(urlOrRequest: unknown): RequestLike | undefined {
  return urlOrRequest !== null && typeof urlOrRequest === 'object' ? (urlOrRequest as RequestLike) : undefined;
}

function findHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === name && value !== undefined && value !== null) return String(value);
  }
  return undefined;
}

function methodOf(call: ApiCall): string {
  const explicit = call.options.method;
  if (typeof explicit === 'string' && explicit) return explicit.toUpperCase();
  const fromRequest = requestOf(call.urlOrRequest)?.method?.();
  return fromRequest ? fromRequest.toUpperCase() : 'GET';
}

function requestedUrlOf(call: ApiCall): string | undefined {
  if (typeof call.urlOrRequest === 'string') return call.urlOrRequest;
  return requestOf(call.urlOrRequest)?.url?.();
}

function cut(s: string): string {
  return s.length <= PAYLOAD_MAX ? s : s.slice(0, PAYLOAD_MAX);
}

function isTextContentType(ct: string | undefined): boolean {
  if (!ct) return false;
  const c = ct.toLowerCase();
  return (
    c.startsWith('text/') ||
    c.includes('application/json') ||
    c.includes('+json') ||
    c.includes('application/xml') ||
    c.includes('+xml') ||
    c.includes('application/x-www-form-urlencoded') ||
    c.includes('application/graphql')
  );
}

function omitted(contentType: string | undefined): ApiPayload {
  return contentType ? { kind: ApiPayloadKind.OMITTED, contentType } : { kind: ApiPayloadKind.OMITTED };
}

function formPayload(form: unknown, contentType: string | undefined): ApiPayload | undefined {
  if (!form || typeof form !== 'object') return undefined;
  const formFields: Record<string, string> = {};
  const add = (name: string, value: unknown) => {
    if (value !== null && typeof value === 'object') return;
    formFields[name] = cut(String(value));
  };
  if (typeof FormData !== 'undefined' && form instanceof FormData) {
    form.forEach((value, name) => add(name, value));
  } else {
    for (const [name, value] of Object.entries(form as Record<string, unknown>)) add(name, value);
  }
  return {
    kind: ApiPayloadKind.FORM_URLENCODED,
    contentType: contentType || 'application/x-www-form-urlencoded',
    formFields,
  };
}

export function buildRequestPayload(call: ApiCall): ApiPayload | undefined {
  const options = call.options || {};
  const request = requestOf(call.urlOrRequest);
  const headers = options.headers || request?.headers?.();
  const contentType = findHeader(headers, 'content-type');
  const { data, form, multipart } = options;

  if (data !== undefined) {
    if (typeof data === 'string') return textToApiPayload(contentType, data);
    if (Buffer.isBuffer(data)) {
      if (!isTextContentType(contentType)) return omitted(contentType);
      return textToApiPayload(contentType, data.toString('utf8'));
    }
    if (typeof data === 'object' || typeof data === 'number' || typeof data === 'boolean') {
      const json = JSON.stringify(data);
      if (json === undefined) return undefined;
      return { kind: ApiPayloadKind.JSON, contentType: contentType || 'application/json', jsonBody: cut(json) };
    }
    return undefined;
  }
  if (form) return formPayload(form, contentType);
  if (multipart) return { kind: ApiPayloadKind.OMITTED, contentType: 'multipart/form-data' };
  if (request) {
    const post = request.postData?.();
    return post ? textToApiPayload(contentType, post) : undefined;
  }
  return undefined;
}

const RELATIVE_BASE = 'http://testchimp.invalid/';

export function wasRedirected(requestedUrl: string, finalUrl: string): boolean {
  try {
    const final = new URL(finalUrl);
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(requestedUrl)) {
      const requested = new URL(requestedUrl);
      return requested.origin !== final.origin || requested.pathname !== final.pathname;
    }
    const path = requestedUrl.split(/[?#]/, 1)[0]!;
    if (path.includes('../')) return false;
    if (path.startsWith('/')) {
      return new URL(path, RELATIVE_BASE).pathname !== final.pathname;
    }
    // An empty path (`''` or `?x=1`) resolves to the baseURL itself.
    if (!path || path === '.' || path === './') return false;
    const suffix = new URL(path, RELATIVE_BASE).pathname;
    return !final.pathname.endsWith(suffix);
  } catch {
    return false;
  }
}

export function shouldSkipApiResponse(method: string, status: number, contentType?: string): boolean {
  const m = method.toUpperCase();
  if ((m !== 'GET' && m !== 'HEAD') || status >= 400 || !contentType) return false;
  const type = contentType.split(';', 1)[0]!.trim().toLowerCase();
  return (
    type === 'text/html' ||
    type === 'text/css' ||
    type === 'application/javascript' ||
    type === 'application/x-javascript' ||
    type === 'text/javascript' ||
    type === 'application/ecmascript' ||
    type === 'text/ecmascript' ||
    type.startsWith('image/') ||
    type.startsWith('font/') ||
    type.startsWith('audio/') ||
    type.startsWith('video/')
  );
}

type InternalApiOwner = { _wrapApiCall?: <T>(fn: () => Promise<T>, options: { internal: true }) => Promise<T> };

/**
 * Reads the body without adding an `apiResponse.text` step to the user's report. Several Playwright
 * versions, 1.40 and 1.66 among them, report that read as a public call. Older versions take a
 * boolean for the internal flag and newer ones an object, so a truthy object satisfies both.
 */
function readBodyQuietly(response: APIResponse): Promise<string> {
  const owner = (response as unknown as { _request?: InternalApiOwner })._request;
  if (typeof owner?._wrapApiCall === 'function') {
    return owner._wrapApiCall(() => response.text(), { internal: true });
  }
  return response.text();
}

export class ApiRequestRecorder {
  private readonly urlRegex: RegExp | null;
  private readonly capturePayloads: boolean;
  private readonly interactions: ApiOperationInteraction[] = [];
  private readonly pending = new Set<Promise<void>>();
  private finished = false;

  constructor(opts: { urlRegex: RegExp | null; capturePayloads: boolean }) {
    this.urlRegex = opts.urlRegex;
    this.capturePayloads = opts.capturePayloads;
  }

  /** Never throws. Resolves once the interaction is stored. */
  record(call: ApiCall, response: APIResponse): Promise<void> {
    if (this.finished) return Promise.resolve();
    const work = this.capture(call, response).catch(() => undefined);
    this.pending.add(work);
    void work.then(() => this.pending.delete(work));
    return work;
  }

  /** Waits up to timeoutMs for unfinished record() calls, stops accepting more, returns the interactions. */
  async finish(timeoutMs: number): Promise<ApiOperationInteraction[]> {
    if (this.pending.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    this.finished = true;
    this.pending.clear();
    return this.interactions.splice(0, this.interactions.length);
  }

  private async capture(call: ApiCall, response: APIResponse): Promise<void> {
    const url = response.url();
    if (this.urlRegex && !this.urlRegex.test(url)) return;
    const method = methodOf(call);
    const requestedUrl = requestedUrlOf(call);
    if (requestedUrl !== undefined && method !== 'GET' && method !== 'HEAD' && wasRedirected(requestedUrl, url)) {
      return;
    }
    const status = response.status();
    const headers = response.headers();
    const resCt = findHeader(headers, 'content-type');
    if (shouldSkipApiResponse(method, status, resCt)) return;
    const responseTimeMs = Math.max(0, Date.now() - call.startedAtMillis);

    let requestPayload: ApiPayload | undefined;
    let responsePayload: ApiPayload | undefined;
    if (this.capturePayloads) {
      try {
        requestPayload = buildRequestPayload(call);
      } catch {
        /* keep the interaction without its request payload */
      }
      if (isSkippableContentType(resCt)) {
        responsePayload = { kind: ApiPayloadKind.OMITTED, contentType: resCt };
      } else if (!shouldSkipBodyForStatus(status)) {
        responsePayload = await bodyToApiPayload(resCt, () => readBodyQuietly(response), resolveApiCoverageBodyTimeoutMs());
      }
    }

    if (this.finished) return;
    this.interactions.push({
      endpoint: stripPath(url),
      httpMethod: method,
      responseCode: status,
      requestPayload,
      responsePayload,
      queryParams: parseQueryParams(url),
      responseTimeMs,
      startedAtMillis: call.startedAtMillis,
      testMode: ApiOperationTestMode.AUTOMATION,
      interactionType: findHeader(headers, TESTCHIMP_MOCKED_HEADER)
        ? ApiOperationInteractionType.MOCKED
        : ApiOperationInteractionType.REAL,
    });
    if (this.interactions.length > MAX_INTERACTIONS) {
      this.interactions.splice(0, this.interactions.length - MAX_INTERACTIONS);
    }
  }
}

// Shared through global symbols so two installed copies of this package work together.
const HOOK_MARK = Symbol.for('testchimp.apiRequestHook');
const ACTIVE_RECORDER = Symbol.for('testchimp.apiRequestRecorder');

type GlobalWithRecorder = typeof globalThis & { [ACTIVE_RECORDER]?: ApiRequestRecorder | null };
type HookedPrototype = { fetch?: unknown; [HOOK_MARK]?: boolean };
type StartedCall = { call: ApiCall; recorder: ApiRequestRecorder };

export function setActiveApiRequestRecorder(recorder: ApiRequestRecorder | null): void {
  (globalThis as GlobalWithRecorder)[ACTIVE_RECORDER] = recorder;
}

function beginCall(urlOrRequest: unknown, options: unknown): StartedCall | undefined {
  try {
    const recorder = (globalThis as GlobalWithRecorder)[ACTIVE_RECORDER];
    if (!recorder) return undefined;
    return {
      recorder,
      call: {
        urlOrRequest,
        options: (options && typeof options === 'object' ? options : {}) as Record<string, unknown>,
        startedAtMillis: Date.now(),
      },
    };
  } catch {
    return undefined;
  }
}

async function endCall(started: StartedCall, response: APIResponse): Promise<void> {
  try {
    await started.recorder.record(started.call, response);
  } catch {
    /* capture must never fail the caller's request */
  }
}

type WrapFetch = (original: unknown, begin: typeof beginCall, end: typeof endCall) => unknown;
let wrapFetch: WrapFetch | undefined;

function getWrapFetch(): WrapFetch {
  if (!wrapFetch) {
    // Playwright ignores `node:` frames when it finds the caller of an API step, so the user's
    // report keeps pointing at their own test line.
    wrapFetch = vm.runInThisContext(
      `(function (original, begin, end) {
        return async function fetch(urlOrRequest, options) {
          const call = begin(urlOrRequest, options);
          const response = await original.apply(this, arguments);
          if (call) await end(call, response);
          return response;
        };
      })`,
      { filename: 'node:testchimp/api-request-capture' }
    ) as WrapFetch;
  }
  return wrapFetch;
}

/** Wraps `fetch` on the prototype of the given context. Safe to call more than once. False when it cannot. */
export function installApiRequestHook(context: APIRequestContext): boolean {
  try {
    const proto = Object.getPrototypeOf(context) as HookedPrototype | null;
    if (!proto || proto === Object.prototype) return false;
    if (proto[HOOK_MARK]) return true;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'fetch');
    if (!descriptor || typeof descriptor.value !== 'function') return false;
    const wrapped = getWrapFetch()(descriptor.value, beginCall, endCall);
    Object.defineProperty(proto, HOOK_MARK, { configurable: true, value: true });
    try {
      Object.defineProperty(proto, 'fetch', { ...descriptor, value: wrapped });
    } catch (err) {
      delete proto[HOOK_MARK];
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}
