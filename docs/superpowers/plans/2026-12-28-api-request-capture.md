# API Request Capture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. If those skills are not available, work through the tasks in order.

**Goal:** API schema coverage counts calls that tests make through Playwright's API client, not only calls the browser page makes.

**Architecture:** Every public API call (`request.get/post/...`, `page.request`, `context.request`, `playwright.request.newContext()`, and `request.newContext()` from the import) goes through one method: `fetch` on Playwright's `APIRequestContext` prototype. We wrap that method once per worker and send what it sees to the recorder of the running test. The recorder attaches its interactions under the existing attachment name, and the reporter merges all attachments with that name into one ingest call.

**Tech Stack:** TypeScript, `@playwright/test`, `node:test`. Main repo: `playwright-testchimp-reporter`. Docs only: `AwareRepo`, `testchimp-skills`.

**Spec:** none. The section below is the spec.

## The problem (verified on 1.2.1)

`attachApiCoverageCapture(page)` listens to `page.on('response')`. Playwright does not emit that event for API client calls, so a test that uses only `request` attaches nothing and its operations show as untested.

| Call | Captured today | After this plan |
|---|---|---|
| Browser `fetch`/XHR | yes | yes, unchanged |
| `request` fixture, in tests, fixtures and `beforeEach`/`afterEach` | no | yes |
| `page.request`, `context.request` | no | yes |
| `playwright.request.newContext()`, imported `request.newContext()` | no | yes |
| `route.fetch()` inside a route handler | browser side only | browser side only (it bypasses the public `fetch`, so nothing is counted twice) |
| `beforeAll` / `afterAll` | no | no (belongs to no single test) |
| axios, Node `fetch`, supertest | no | no |

The approach was tried in a prototype on Playwright 1.40.0 and 1.66.1.

## Global Constraints

- Work on a branch from `develop` in each repo. Never commit to `main`. Do not merge, deploy or publish: Nuwan publishes to npm himself.
- Opt-in stays `TESTCHIMP_ENABLE_API_CAPTURE`. When it is off, add no fixtures and do not touch any prototype.
- Capture never fails, changes or hangs a test. The user's call runs exactly once with its original arguments, and its result or error passes through unchanged.
- An API-only test must not launch a browser. The new fixtures must not depend on `page`, `context` or `browser`.
- Support `@playwright/test` >= 1.40.0 on Windows, Linux and macOS. No new dependencies.
- Payload shape, attachment name (`testchimp-api-coverage`) and ingest endpoint do not change. No backend changes.
- Web chain only (`uiFixture: 'page'`). The mobile `screen` chain is unchanged.
- User-facing copy has no em dashes.
- Version becomes `1.3.0`.

## Review Focus

1. A test disposes the response or its context straight after the call: the payload is still recorded. (Task 2)
2. A `POST` that redirects, such as a login: the final page's status is not credited to the `POST`. (Task 1)
3. A test that uses both the page and `request`: both sets reach the backend. (Task 3)
4. Playwright's report still points API steps at the user's test line, not at our file. (Task 2)
5. Health checks or page loads through `request.get('/')` do not create junk operations. (Task 1)

## Files

| File | Change |
|---|---|
| `src/api-coverage/request-capture.ts` | Create: recorder, payload rules, prototype hook |
| `src/api-coverage/request-fixture.ts` | Create: Playwright fixtures that use it |
| `src/api-coverage/capture.ts` | Export `textToApiPayload`, `bodyToApiPayload`, `isSkippableContentType`, `stripPath`, `parseQueryParams`; no behaviour change |
| `src/runtime.ts` | Add the fixtures to the `page` chain |
| `src/testchimp-reporter.ts` | Merge several attachments |
| `test/api-request-capture.test.js`, `test/api-request-capture-e2e.test.js`, `test/fixtures/api-request-capture/` | Create |

---

### Task 1: Recorder and capture rules

**Files:**
- Create: `src/api-coverage/request-capture.ts`
- Modify: `src/api-coverage/capture.ts` (exports only)
- Test: `test/api-request-capture.test.js`

**Interfaces:**
- Produces:

```ts
export type ApiCall = { urlOrRequest: unknown; options: Record<string, unknown>; startedAtMillis: number };

export function buildRequestPayload(call: ApiCall): ApiPayload | undefined;
export function wasRedirected(requestedUrl: string, finalUrl: string): boolean;
export function shouldSkipApiResponse(method: string, status: number, contentType?: string): boolean;

export class ApiRequestRecorder {
  constructor(opts: { urlRegex: RegExp | null; capturePayloads: boolean });
  /** Never throws. Resolves once the interaction is stored. */
  record(call: ApiCall, response: APIResponse): Promise<void>;
  /** Waits up to timeoutMs for unfinished record() calls, stops accepting more, returns the interactions. */
  finish(timeoutMs: number): Promise<ApiOperationInteraction[]>;
}
```

**Rules:**

- **Method:** `options.method`, else the `Request` object's method, else `GET`. Upper case.
- **Endpoint and query:** from `response.url()`, which already includes `baseURL` and `params`. Use `stripPath` and `parseQueryParams`.
- **URL regex:** matched against `response.url()`, same as the page capture.
- **Redirects:** `wasRedirected` compares the requested path (without its query) with the final one. Absolute URL: origin and path must match. Starts with `/`: path must match. Relative such as `users/1` or `./users/1`: the final path must end with `/users/1`. Contains `../`: treat as not redirected. Normalise encoding with `new URL` first. If redirected, record `GET` and `HEAD` against the final URL, and do not record other methods.
- **Skip pages and assets:** `shouldSkipApiResponse` is true only for `GET`/`HEAD` with status below 400 and a content type of `text/html`, `text/css`, JavaScript, `image/*`, `font/*`, `audio/*` or `video/*`. An HTML error from an API (status 400 or above) is recorded.
- **Request payload:**

  | Input | Result |
  |---|---|
  | `data`: object, array, number, boolean | `JSON`, `contentType` from the call's header or `application/json` |
  | `data`: string | `textToApiPayload(explicit content-type header, data)` |
  | `data`: `Buffer` | decoded as UTF-8 when the header names a text type, else `OMITTED` |
  | `form`: object or `FormData` | `FORM_URLENCODED` with `formFields` |
  | `multipart` | `OMITTED`, `contentType: 'multipart/form-data'`. Never read files or streams. |
  | A Playwright `Request` as first argument, with none of the above | its `postData()` and `content-type` |

  Header names are matched case-insensitively. Payloads are cut at the existing `PAYLOAD_MAX`.
- **Response payload:** same rules as the page capture (`shouldSkipBodyForStatus`, `isSkippableContentType`, `bodyToApiPayload` with `resolveApiCoverageBodyTimeoutMs()`).
- **Fixed fields:** `testMode: AUTOMATION`. `interactionType: REAL`, or `MOCKED` when the response carries `TESTCHIMP_MOCKED_HEADER`.
- **Limit:** keep the last 500 interactions per test.

- [ ] **Step 1: Write the failing tests** with fake `response` objects (`url()`, `status()`, `headers()`, `text()`):
  - `records method, path, query, status and JSON bodies`: `post` to `http://h/api/orders?x=1` with `{ sku: 1 }` gives `endpoint: '/api/orders'`, `httpMethod: 'POST'`, `queryParams: { x: '1' }`, `jsonBody: '{"sku":1}'`.
  - `lower-case fetch method is upper-cased`: `'patch'` gives `'PATCH'`.
  - One test per row of the request payload table.
  - `error status is recorded`: 404 JSON gives `responseCode: 404` with its body.
  - `POST that redirected is not recorded` and `GET that redirected is recorded against the final path`.
  - `wasRedirected`, asserting: `('/a?x=1', 'http://h/a?x=1')` false; `('users/1', 'http://h/v1/users/1')` false; `('/a b', 'http://h/a%20b')` false; `('/a', 'http://h/b')` true; `('http://h/a', 'http://other/a')` true.
  - `shouldSkipApiResponse`, asserting: `('GET', 200, 'text/html')` true; `('GET', 500, 'text/html')` false; `('POST', 200, 'text/html')` false; `('GET', 200, 'application/json')` false.
  - `url regex filters`: `/\/api\//` drops `http://h/health`.
  - `body read that hangs still records the call without a payload`, with `TESTCHIMP_API_COVERAGE_BODY_TIMEOUT_MS=50`.
  - `record never throws` when `response.url()` throws.
  - `finish returns within its timeout and later calls are ignored`.
  - `keeps the last 500`.
- [ ] **Step 2: Run** `npm run build && node --test test/api-request-capture.test.js`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run** the same command, then `node --test test/api-coverage-capture.test.js`. Expected: both PASS.
- [ ] **Step 5: Commit** `feat(api-coverage): recorder for Playwright API client calls`.

### Task 2: Hook and fixtures

**Files:**
- Modify: `src/api-coverage/request-capture.ts`, `src/runtime.ts`
- Create: `src/api-coverage/request-fixture.ts`
- Test: `test/api-request-capture-e2e.test.js`, `test/fixtures/api-request-capture/{playwright.config.js,fixtures.js,api.spec.js,page.spec.js,dump-reporter.js}`

**Interfaces:**
- Consumes: `ApiRequestRecorder`, `ApiCall`.
- Produces:

```ts
/** Wraps `fetch` on the prototype of the given context. Safe to call more than once. False when it cannot. */
export function installApiRequestHook(context: APIRequestContext): boolean;
export function setActiveApiRequestRecorder(recorder: ApiRequestRecorder | null): void;
// request-fixture.ts
export function extendWebApiRequestCapture(test: any): any;
```

**The wrapper.** Compile it with `vm` under a `node:` filename, exactly like this. Playwright drops `node:` frames when it works out which line made a call. With an ordinary function, every API step in the user's report points at our file.

```ts
const wrapFetch = vm.runInThisContext(
  `(function (original, begin, end) {
    return async function fetch(urlOrRequest, options) {
      const call = begin(urlOrRequest, options);
      const response = await original.apply(this, arguments);
      if (call) await end(call, response);
      return response;
    };
  })`,
  { filename: 'node:testchimp/api-request-capture' }
);
```

- `begin` returns `undefined` when no recorder is active, otherwise the call together with the recorder that was active when it started. `end` awaits that recorder's `record`. Neither may throw.
- `end` is awaited on purpose. Playwright already has the full body by then, and reading it before the test gets the response is the only way to survive an immediate `dispose()`.
- Mark the prototype with `Symbol.for('testchimp.apiRequestHook')` and keep the active recorder on `globalThis` under `Symbol.for('testchimp.apiRequestRecorder')`, so two installed copies of this package still work together.

**The fixtures.** `extendWebApiRequestCapture` returns `test` unchanged when `isApiCoverageEnabled()` is false. Otherwise it adds:

- `_testchimpApiRequestHook`: worker scope, auto, depends on `playwright`. Creates `playwright.request.newContext()`, calls `installApiRequestHook`, disposes the context. No network traffic. On failure, one `[TestChimp]` warning and the tests carry on.
- `_testchimpApiRequestRecorder`: test scope, auto, depends on nothing. Creates a recorder from `buildApiCoverageUrlRegex()` and `apiCoveragePayloadsEnabled()` and makes it active. After `use`, in `finally`: set active to null, call `finish(resolveApiCoverageDrainTimeoutMs())`, and attach under `API_COVERAGE_ATTACHMENT_NAME` when there is at least one interaction. Errors are warned, never thrown.

In `installTrueCoverage`, apply it in the `uiFixture === 'page'` block, directly after `extendWebTrueCoveragePage`.

- [ ] **Step 1: Write the fixture project.** `fixtures.js` exports `installTestChimp(base)`. `dump-reporter.js` writes, per test, the parsed `testchimp-api-coverage` attachments and the `pw:api` steps (title, file, line) to `process.env.TC_DUMP_FILE`. Start the server and runner as `test/trace-tagging-browser.test.js` does.
- [ ] **Step 2: Write the failing tests.** The `api.spec.js` cases must not need Chromium: run them with `PLAYWRIGHT_BROWSERS_PATH` set to an empty temp folder. Skip only the `page.spec.js` cases when Chromium is missing.
  - `request fixture`: GET, POST with data, PUT, PATCH through `fetch`, DELETE and a 404 are each recorded once.
  - `contexts the test creates`: `playwright.request.newContext()` and the imported `request.newContext()`.
  - `response disposed right after the call` and `context disposed right after the call`: JSON payload present.
  - `beforeEach is recorded, beforeAll is not`.
  - `failOnStatusCode and connection errors still reject` with the same error message as with capture off.
  - `parallel calls`: `Promise.all` of 10 gives 10 interactions.
  - `a second test in the same worker starts empty`.
  - `step locations`: with `TESTCHIMP_DISABLE_FLAG_CAPTURE=1`, every `pw:api` step's file is `api.spec.js`, and the list of steps is the same with capture on and off. (Flag capture has its own older wrapper with this problem. See Out of scope.)
  - `capture off`: no attachment, and `Object.getPrototypeOf(request)` has no hook symbol.
  - `page.spec.js`: `page.request` and `context.request` are recorded. A `page.route` handler that calls `route.fetch()` then `route.fulfill()` gives exactly one interaction. A test using both page and `request` has two attachments.
- [ ] **Step 3: Run** `npm run build && node --test test/api-request-capture-e2e.test.js`. Expected: the capture cases FAIL.
- [ ] **Step 4: Implement** the hook, fixtures and wiring.
- [ ] **Step 5: Run** the same command. Expected: PASS.
- [ ] **Step 6: Check the oldest supported version.** In a temp folder outside the repo, install `@playwright/test@1.40.0` and this package from `npm pack`, then run `api.spec.js`. Expected: PASS. Do not change the repo's own Playwright version.
- [ ] **Step 7: Commit** `feat(api-coverage): capture request fixture, page.request and custom API contexts`.

### Task 3: Reporter merges attachments

**Files:**
- Modify: `src/testchimp-reporter.ts` (`ingestApiCoverageIfPresent`)
- Test: `test/api-request-capture.test.js`

Today the reporter uses `attachments.find(...)`, so only the first attachment is sent.

- [ ] **Step 1: Write the failing tests**, using the `makeTestCase` / `makeResult` pattern from `test/ci-ingest-onend-drain.test.js` and a stubbed `ingestApiOperationInteractions`:
  - `two attachments give one ingest call with both sets`, sorted by `startedAtMillis`.
  - `one unreadable attachment does not lose the other`.
  - `attachment given as a path instead of a body still works`.
- [ ] **Step 2: Run** `npm run build && node --test test/api-request-capture.test.js`. Expected: the first two FAIL.
- [ ] **Step 3: Implement** with `filter`, handling each attachment's read and parse errors separately. Update the method's comment, which says only the `page` fixture attaches.
- [ ] **Step 4: Run** `npm test`. Expected: all PASS, including the existing suites.
- [ ] **Step 5: Commit** `fix(reporter): ingest every API coverage attachment of a test`.

### Task 4: Docs and version

**Files:**
- `playwright-testchimp-reporter`: `README.md`, `CHANGELOG.md`, `package.json`, `package-lock.json`
- `AwareRepo`: `docs/docs/coverage/api-contract-governance/setup.mdx`, `docs/docs/smart-tests/runtime-plugin.md`, `docs/docs/smart-tests/observability.md`
- `testchimp-skills`: `references/coverage/api-schema.md`

- [ ] **Step 1: README.** In "API operation capture", replace "via the web `page` fixture" with the list of captured calls, and list what is not captured (the last two rows of the table at the top of this plan). Say that calls made for test setup inside a test or `beforeEach` count too, and that `TESTCHIMP_API_COVERAGE_URL_REGEX` narrows them.
- [ ] **Step 2: Changelog and version `1.3.0`.** The entry must cover:
  - which calls are now captured, and that API coverage may rise after upgrading with no new tests;
  - with capture on, request and response bodies of these calls are uploaded too, including sign-in and setup calls; to avoid that, use the URL regex, or turn on "Disable payload tracking in tests" so they are not stored;
  - tests now send every API attachment, not only the first.
- [ ] **Step 3: Docs site and skill.** Correct the lines that say capture needs or covers only the web `page` fixture or UI tests. Say API tests are covered from `@testchimp/playwright` 1.3.0. `installTestChimp` is still required.
- [ ] **Step 4: Verify** `grep -rn "page network path\|web \`page\` fixture" README.md` and the same in the four docs files. Expected: no line still limits API capture to the page. Run `npm test` once more. Expected: PASS.
- [ ] **Step 5: Commit** in each repo: `docs: API capture covers Playwright API client calls`. Push the branches and open PRs into `develop`.

## After merge (Nuwan)

1. Publish `@testchimp/playwright` 1.3.0.
2. Release the docs and the skill only after the package is live.
3. Run a request-only suite against staging with `TESTCHIMP_ENABLE_API_CAPTURE=1`. Expected: its operations show covering tests under API schema coverage.

## Out of scope

- **Step locations with flag capture on.** The feature flag wrapper around `request` is on by default and already makes Playwright's report point `request` steps at `src/feature-flags/capture.ts`. The same `vm` technique would fix it. Separate change.
- `failOnStatusCode: true` calls that get an error status: Playwright throws and gives us no response, so the error code is not counted.
- `beforeAll` / `afterAll`, non-Playwright HTTP clients, and the mobile `screen` chain.
