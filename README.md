# @testchimp/playwright

A [Playwright](https://playwright.dev/) / Mobilewright reporter that sends test execution results to the [TestChimp](https://testchimp.io) platform. It powers **QA intelligence insights**, surfaces **AI-native steps** (e.g. `ai.act`, `ai.verify`) from the test runner into TestChimp for CI, and **augments RUM events** from [@testchimp/rum-js](https://www.npmjs.com/package/@testchimp/rum-js) so test runs align with real user events for **TrueCoverage**.

---

## Purpose

### 1. Report execution results to TestChimp for QA intelligence

The reporter collects test runs (pass/fail, steps, errors, timing) and sends them to the TestChimp backend. TestChimp uses this data to:

- Track which tests ran, when, and their outcome
- Drive dashboards, trends, and QA intelligence
- Correlate failures with steps and screenshots for faster debugging
- Support traceability between tests, scenarios, and coverage

You run tests with the normal Playwright CLI or via your CI (GitHub Actions etc.); the reporter runs in process and posts results to TestChimp without changing how you execute tests.

### 2. Pipe AI-native steps through TestChimp so they work wherever you run tests

The reporter plugin pipes AI-native step calls (`ai.act`, `ai.verify`, etc.) via TestChimp backends, so that those steps work seamlessly—wherever you run your tests (local, CI, or any environment).

### 3. Augment RUM events for TrueCoverage (test ↔ real user alignment)

[@testchimp/rum-js](https://www.npmjs.com/package/@testchimp/rum-js) (web), **TestChimpRum** (iOS — Swift package [testchimp-rum-ios](https://github.com/testchimphq/testchimp-rum-ios)), and **TestChimpRum** (Android — [testchimp-rum-android](https://github.com/testchimphq/testchimp-rum-android), typically via JitPack: `com.github.testchimphq:testchimp-rum-android:<tag>` per [JitPack](https://jitpack.io/#testchimphq/testchimp-rum-android)) emit real user events to TestChimp. When the same app is exercised **in CI** (Playwright or Mobilewright), you want those events tagged with **which test** produced them so TestChimp can:

- Align test runs with real user sessions (TrueCoverage)
- See which tests generated which events
- Compare test coverage to production usage to drive better QA strategy.

Read more about TestChimps' TrueCoverage feature [here](https://testchimp.io/docs/coverage/real-user-behaviour/intro/).

---

## Installation

```bash
npm install @testchimp/playwright
```

Requires Node.js `>=20.9.0` (since 0.3.0).

Peer dependency: `@playwright/test` (e.g. `>=1.40.0`) for web projects, and `mobilewright` for mobile projects.

Platform is determined per test from Mobilewright `projects[].use.platform` (`ios` / `android`; omitted = web), with fallback to `testInfo.annotations` (`device.platform`, Mobilewright 0.0.36+). Requires **mobilewright >= 0.0.37** for multi-project `installApps`. Pass `installTestChimp(base, { uiFixture: 'screen' })` when wrapping `@mobilewright/test`; default `page` for `@playwright/test` (web path never touches `device` fixtures).

---

## Quick start

### 1. Playwright config

Configure the reporter in your playwright.config.js like below:

```ts
// playwright.config.ts
import { defineConfig } from '@playwright/test';

// Optional: import runtime so CI test info is injected for @testchimp/rum-js (TrueCoverage)


export default defineConfig({
  reporter: [
    ['list'],
    ['@testchimp/playwright/reporter', {
      verbose: true,
      reportOnlyFinalAttempt: true,
      captureScreenshots: true,
    }],
  ],
});
```

For TrueCoverage, **wrap and re-export** `test` from your fixtures entry (recommended):

```ts
import { test as base } from '@playwright/test';
import { installTestChimp } from '@testchimp/playwright/runtime';
export const test = installTestChimp(base); // default uiFixture: 'page'

// Mobilewright fixtures barrel:
// import { test as base } from '@mobilewright/test';
// export const test = installTestChimp(base, { uiFixture: 'screen' });
```

A side-effect-only `import '@testchimp/playwright/runtime'` does not apply extended fixtures or mobile hooks; the returned `TestType` from `installTestChimp` must be what your specs import.

**Web:** the runtime injects `__TC_CI_TEST_INFO` on the `page` fixture for `@testchimp/rum-js`, then flushes in **page fixture teardown** (after all `afterEach` hooks, while the page is still open): re-sync CI, briefly poll for buffered events, then await `globalThis.__TC_RUM_FLUSH()` (rum-js **≥ 0.1.7**). Requires `@testchimp/playwright` **≥ 0.2.6**. Optional: `TESTCHIMP_RUM_WEB_FLUSH_TIMEOUT_MS` (default **5000**), `TESTCHIMP_RUM_WEB_BUFFER_POLL_MS` (default **500**, max **2000**), `TESTCHIMP_RUM_WEB_FLUSH_DEBUG=1`.

**Mobile (iOS/Android):** set `use.platform` to `ios` or `android` on Mobilewright UI projects and use `installTestChimp(base, { uiFixture: 'screen' })`. The runtime extends the Mobilewright **`device`** fixture so **`SET`** runs right after Mobilewright’s **`launchApp`** (via `device.openUrl`), before **`screen`** and the test body; **`afterEach`** still sends a trailing **`SET`** + **`v1/flush`**. By default **no** `/v1/clear` between tests—each test **`SET`s** new CI so RUM avoids a clear→set gap with missing `ci_test_info`. **iOS:** **testchimp-rum-ios ≥ 0.1.5** starts a **new RUM session** on that first per-process **`SET`** (when CI was not yet active), so `rum_sessions` get `environment` / `release` without extra runner URLs. Integrate **TestChimpRum** for that platform (see `testchimp-rum-ios` / `testchimp-rum-android` READMEs): URL scheme / intent filter for `testchimp-rum://truecoverage/...`.

Optional URL overrides: `TESTCHIMP_RUM_AUTOMATION_SET_PREFIX`, `TESTCHIMP_RUM_AUTOMATION_CLEAR_URL`, `TESTCHIMP_RUM_AUTOMATION_FLUSH_URL` (defaults match the native SDKs). Legacy: set **`TESTCHIMP_RUM_AUTOMATION_CLEAR_BETWEEN_TESTS=1`** to send `/v1/clear` before each test’s `SET` again.

### 2. Environment variables

Set these so the reporter can talk to TestChimp (env vars override programmatic options):

| Variable | Required | Description |
|----------|----------|-------------|
| `TESTCHIMP_API_KEY` | Yes | API key for TestChimp. In CI, a restricted key from the **CI integration** template (Project Settings → Key management) is enough: it covers execution reporting, attachments, API operation and feature flag evidence, code coverage ingest, and smart-smoke selection. |
| `TESTCHIMP_PROJECT_ID` | No | Legacy/optional; the backend resolves the project from the API key when omitted. |
| `TESTCHIMP_TESTS_FOLDER` | No | Base folder for relative paths (default: `tests`). |
| `TESTCHIMP_RELEASE` | No | Release/version identifier. |
| `TESTCHIMP_TEST_RUN_ID` | No | Named test-run ID. Links the completed automation batch to that run; when `TESTCHIMP_RELEASE` is omitted, the backend derives the release from the test run. |
| `TESTCHIMP_ENV` | No | Environment (e.g. `staging`, `prod`). `TESTCHIMP_ENVIRONMENT` is read when it is unset. Not needed for code coverage. |
| `TESTCHIMP_EXECUTION_SOURCE` | No | Run source stamped on ingest: `CI`, `LOCAL_AGENT`, `CLOUD_AGENT`, or `MANUAL`. Skill/agent runs set `LOCAL_AGENT` / `CLOUD_AGENT`. True CI pipelines set `CI`. If unset: remote cloud-agent host (`COPILOT_USE_PLATFORM` / `COPILOT_WORKSPACE` / `CURSOR_AGENT_WORKER_ID`) → `CLOUD_AGENT`; local agent host (`CURSOR_AGENT`, Claude Code, …) → `LOCAL_AGENT`; else `CI=true`/`1` → `CI`; else `LOCAL_AGENT`. `CURSOR_AGENT` alone is the **local** Cursor IDE — not cloud. Not the same as `TESTCHIMP_EXECUTION_MODE` (ingest path). |
| `TESTCHIMP_ENABLE_API_CAPTURE` | No | Set to `1`/`true`/`yes` to opt in to API operation capture + payload ingest (default **off**). |
| `TESTCHIMP_ENABLE_CODE_COVERAGE` | No | Change coverage. The older name `TESTCHIMP_CODE_COVERAGE` still works; the new one wins when both are set. Unset: **on** when the repo has `.testchimp/coverage.json` (the reporter logs that it turned it on), off otherwise. `1`/`true` forces it on; `0`/`false` turns it off for the run. Needs `@testchimp/code-coverage`, and the org needs the Growth plan or the free trial. |
| `TESTCHIMP_COVERAGE_READY_TIMEOUT_MS` | No | How long each worker waits, before its first test, for the reporter to open the coverage batch and attach server collectors (default **45000**). Tests start anyway when it runs out. |
| `TESTCHIMP_COVERAGE_KEEP_RAW` | No | `1`/`true` keeps the run's raw coverage files (`.testchimp/coverage/raw/<batch>` under the folder Playwright runs from) after a successful upload, for debugging. By default they are deleted once the evidence is uploaded and the batch closed; they are always kept when the upload fails or a collector still needs them. Gitignore `**/.testchimp/coverage/` either way. |
| `TESTCHIMP_COVERAGE_INCREMENTAL` | No | Browser coverage is converted after each test while the suite runs, so the end of the run only uploads. `0`/`false` converts everything at the end instead. |
| `TESTCHIMP_API_COVERAGE_URL_REGEX` | No | Optional client-side URL allow-list regex (full URL). |
| `TESTCHIMP_API_COVERAGE_MASK_FIELDS` | No | Extra field names to mask in captured calls, comma separated (see **Secrets are masked**). |
| `TESTCHIMP_API_COVERAGE_BODY_TIMEOUT_MS` | No | Per-response body read timeout in ms (default **1500**). |
| `TESTCHIMP_API_COVERAGE_DRAIN_TIMEOUT_MS` | No | Test teardown drain timeout in ms (default **5000**). |
| `TESTCHIMP_RUM_AUTOMATION_SET_PREFIX` | No | Override set-URL prefix (default `testchimp-rum://truecoverage/v1/set?p=` + base64url JSON). |
| `TESTCHIMP_RUM_AUTOMATION_CLEAR_URL` | No | Override clear URL (default `testchimp-rum://truecoverage/v1/clear`). |
| `TESTCHIMP_RUM_AUTOMATION_CLEAR_BETWEEN_TESTS` | No | When `1`/`true`/`yes`, each test’s **`device`** fixture sends `/v1/clear` before `SET` (legacy). **Default off** so CI stays set until overwritten, avoiding null `ci_test_info` on RUM during the clear→set window. |
| `TESTCHIMP_RUM_AUTOMATION_SUITE_TEARDOWN_CLEAR` | No | When `1`/`true`/`yes`, registers `afterAll` to send `/v1/clear` then `/v1/flush` after the spec file. **Default off** (avoids clearing CI between spec files before the next file’s `SET`). |
| `TESTCHIMP_RUM_TRANSPORT_RESYNC` | No | Mobile `screen` fixture: set to `0` to disable automatic TrueCoverage `v1/set` after likely WebSocket/mobilecli transport failures (default: enabled). |
| `TESTCHIMP_RUM_WEB_FLUSH_TIMEOUT_MS` | No | Web `page` fixture: per-call timeout for RUM flush `page.evaluate` (default **5000**, clamp **100–30000**). |

If `TESTCHIMP_API_KEY` is missing, the reporter logs a warning and disables reporting (no request is sent).

### API operation capture (Operations coverage)

**Off by default.** Set **`TESTCHIMP_ENABLE_API_CAPTURE=1`** to enable both HTTP interaction capture (through the web `installTestChimp` fixtures) and reporter ingest of those interactions. One flag controls both; leave it unset so the plugin never attaches network listeners or reads response bodies.

Captured calls:
- `fetch` and XHR requests the browser page makes.
- The same from pages the test opens itself: popups (sign-in popups too), new tabs, `browser.newPage()`, `browser.newContext()`, `chromium.launch()`, `launchPersistentContext()`, `connectOverCDP()` and pages made in a test-scoped fixture, `beforeEach` or `afterEach`.
- The `request` fixture, in tests, fixtures and `beforeEach`/`afterEach`.
- `page.request` and `context.request`.
- Contexts the test creates with `playwright.request.newContext()` or the imported `request.newContext()`.

Not captured:
- Calls in `beforeAll` and `afterAll`, which belong to no single test.
- Pages and contexts created in `beforeAll`, `afterAll` or a worker fixture, also when a test uses them, and a context kept from an earlier test. A context belongs to the test that created it.
- On newer Playwright versions, contexts created in a fixture that sets its own `timeout`: such a fixture cannot be told from a worker fixture there.

Telling a test's pages from those of worker fixtures and `beforeAll` relies on Playwright internals. If a Playwright version keeps them differently, no page the test opens is captured (only the `page` and `request` fixtures, as before 1.4.0), and one line per worker says why.
- Other HTTP clients, such as axios, Node `fetch` and supertest.

Calls made for test setup inside a test or `beforeEach` count too. Third-party hosts (identity providers, payment pages, analytics) are included unless `TESTCHIMP_API_COVERAGE_URL_REGEX` narrows which calls are captured.

Calls from pages the test opens are best effort: before such a page or context closes, and at the end of the test, the fixtures wait for response bodies still being read, at most 500 ms in one test (250 ms while code coverage is on, which shares that budget). A body that takes longer is left out. Up to 500 of these calls are kept per test.

#### Secrets are masked

Secrets are masked in your own test process, before anything is attached or uploaded. This is always on. It applies to request and response JSON bodies (at any depth and inside arrays), form fields, query parameters, and URL path segments that are tokens. Headers other than the content type are not captured, and multipart bodies are not captured.

- **By name.** A name is split into words at camelCase, `_`, `-`, `.`, spaces and digits, ignoring case. It is masked when:
  - any word is `password`, `passwd`, `pwd`, `passcode`, `passphrase`, `secret`, `token`, `otp`, `pin`, `cvv`, `cvc`, `cookie`, `authorization`, `credential`, `credentials`, `signature` or `jwt` (also written as one word: `apikey`, `sessionid`, `setcookie`, `accesstoken`, `refreshtoken`, `idtoken`, `authtoken`, `clientsecret`, `privatekey`, `cardnumber`): `newPassword`, `tokenValue`, `cookieHeader`;
  - or two words in a row are `api key`, `private key`, `access key`, `secret key`, `session id`, `card number` or `client secret`: `x-api-key`, `apiKeyValue`;
  - any of those with a trailing `s` counts too: `tokens`, `cookies`, `passwords`, `apiKeys`;
  - or a word is `sid` (`connect.sid`), or the name is `card_no` or `creditCard`;
  - or any word of the name ends in `password`, `passwd`, `passcode`, `passphrase`, `token`, `secret`, `cookie`, `apikey`, `secretkey`, `privatekey`, `accesskey`, `authorization`, `credential`, `signature`, `sessionid`, `sessid`, `cardnumber`, `creditcard`, `creditcardnumber` or `cardno`, with or without an `s`: `confirmpassword`, `x-csrftoken`, `JSESSIONID`. The short words (`pin`, `otp`, `cvv`, `cvc`, `jwt`, `sid`) do not count this way, so `spin` and `topt` are kept;
  - unless the last word only describes it: `policy`, `rules`, `length`, `strength`, `hint`, `type`, `count`, `changed`, `at`, `expires`, `expiry`, `ttl`, `lifetime`, `required`, `enabled`, `reset`, `consent`, `format` or `kind`. A link often carries a token, so `passwordResetUrl` and `tokenUrl` are masked.
  - In `user[password]` or `password[confirmation]` each bracketed part is read as a level of nesting.
- **By value**, under any name: a value starting with `eyJ` (as a JWT does) or `Bearer ` is masked whole, and a JWT or `Bearer` token inside a longer JSON, form or query value is masked where it stands (also written `Bearer%20` or `Bearer+`). A value that gives a secret name a value (`password=x`, `user[password]=x`, `tokenValue: x`, also URL encoded) is masked whole; the whole name is judged by the rule above. JSON held in a string is parsed and masked like a body, three levels deep.
- **Named beside the value**: in an object where `name`, `key`, `field`, `param`, `parameter`, `header` or `label` holds a secret name, `value`, `val`, `values`, `content`, `data` and `text` are masked, as in `[{"name":"Cookie","value":"***"}]`.
- **Kept**: `tokenType`, `tokenExpiresAt`, `passwordPolicy`, `secretRotationEnabled`, `cookieConsent`, `passwordless`, `pinned`, `secretary`, `keyboard`, `monkey`.

The name, its place and its JSON type stay, so schema coverage is not affected: a string becomes `***`, a number `0`, booleans and `null` stay, and under a secret name objects and arrays keep their shape with every value masked. A JSON body in which something is masked, or that repeats a name, is written out again, so spacing, repeated keys and the exact digits of very large numbers are not kept. A body that names a secret, carries `eyJ` or a bearer value is left out when it cannot be parsed (XML too). Any body over 64 KB that cannot be parsed, XML included, is left out unread, and so is any JSON or form body over 2 MB; the call itself is kept. A secret under another name, or one inside a longer string with no such word or token in front of it, is not found.

```bash
export TESTCHIMP_API_KEY=your-api-key
export TESTCHIMP_ENABLE_API_CAPTURE=1
npx playwright test
```

Capture is best-effort and bounded (body / drain timeouts above) so it must not hang test teardown. Native Playwright mocks registered with `page.route(...)` / `context.route(...)` **after** the TestChimp page fixture attaches, and completed with `route.fulfill(...)`, are automatically classified as mocked. Routes that continue/fallback/abort to the network remain real.

Mock classification is also best-effort:
- Routes registered **before** the page fixture attaches are not instrumented. Use `fulfillMocked(route, options)` (or stamp `x-testchimp-mocked: 1`) for those handlers.
- `routeFromHAR(...)` after attach that fulfills through Playwright routing is classified as mocked.
- Service-worker-based tools such as MSW, and non-Playwright mocking layers, may not be identifiable and therefore default to real.

Classification never changes fulfill options or blocks a route. Project **Operations** config can further restrict which URLs are stored and whether payloads are retained.

### Feature flag capture (Feature Flag Coverage)

**On by default** for web tests that use the `installTestChimp` fixtures. It records which feature flag arms each test ran, so TestChimp can show the arms no test has exercised. Set **`TESTCHIMP_DISABLE_FLAG_CAPTURE=1`** to turn it off. Nothing is sent when a test recorded no flags.

Each evaluation is recorded with a source:

- **Frontend:** flags the page evaluates, reported by [`@testchimp/flags/web`](https://www.npmjs.com/package/@testchimp/flags) in your app. Without it in the app, the page reports nothing.
- **Backend:** flags your server evaluated for a request the test made, read from the `x-testchimp-flags` response header that `@testchimp/flags/server` adds when `TESTCHIMP_FLAG_ECHO=1` is set on the server (test environments only).
- **Forced:** arms the test pinned. Mocked LaunchDarkly, PostHog and Statsig bootstrap responses (`page.route` / `context.route` with `route.fulfill`) are detected automatically. If the test pins a flag another way (query string, cookie, local storage), say so explicitly:

```ts
import { testchimp } from '@testchimp/playwright';

testchimp.flags.force('new-checkout', true, 'launchdarkly');
```

Variant values are stored as strings (`true`, `false`, the variation key, or compact JSON), cut at 128 characters. Setup for the app side, provider connection and the coverage view: [Feature Flag Coverage docs](https://testchimp.io/docs/coverage/feature-flag-coverage/intro/).

### Test attribution headers (Trace coverage)

**Off by default.** When you set **`TESTCHIMP_ENABLE_TRACE_TAGGING=1`**, requests the test makes to the origins you list in **`TESTCHIMP_TRACE_TAG_ORIGINS`** carry headers that identify the running test:

- `x-testchimp-execution-id`: the execution id of this test attempt. In any run with the TestChimp reporter (CI or local) it is a hash of the Playwright test id, the batch invocation id and the retry; the reporter ingests the attempt under the same id, and TestChimp resolves which test it was from the file path and test name. Platform runs use the job id from the job manifest.
- `x-testchimp-test-id`: the TestChimp test id. Sent only on platform runs, from the manifest entry.

The same execution id is set as `window.__TC_TRACE_IDENTITY = { executionId }` in every tagged page, before any app script runs. If the app's frontend is traced with OpenTelemetry, the browser span is the trace root and never sees the header; a small span processor copies the id onto it (see [Browser-traced apps](https://testchimp.io/docs/coverage/pathway-coverage/setup/#browser-traced-apps)).

```bash
TESTCHIMP_ENABLE_TRACE_TAGGING=1
TESTCHIMP_TRACE_TAG_ORIGINS=https://shop.example.com,https://api.example.com
```

- Origins are exact: scheme, host and port. Paths, wildcards and credentials are rejected with a warning. Requests that start at any other origin are not touched.
- Applies to the `page` fixture (every page in the test's browser context, including popups and `context.newPage()`) and the `request` fixture (API requests). It does not apply to `page.request` or `context.request`, or to browser contexts the test creates itself with `browser.newContext()`.
- Relative `request` URLs are resolved against the test's `baseURL`, so `test.use({ baseURL })` overrides apply.
- A header the test sets itself wins: per call, or through `extraHTTPHeaders` (config, `test.use` or `page.setExtraHTTPHeaders`).
- Without a batch invocation id (no TestChimp reporter in the run) nothing is sent.
- Each attempt gets its own execution id, so a retry is attributed to the attempt that made the request. Platform manifest ids are per test.
- **Redirects, `request` fixture:** redirects are followed hop by hop (same limits and method rules as Playwright), and each hop gets the headers only if its own origin is allowlisted.
- **Redirects, browser:** the headers stay on every hop of a browser redirect, including a hop to an origin that is not allowlisted. Playwright applies route header overrides to the whole redirect chain, and routes never see the later hops. Allowlist only origins whose redirects stay inside the allowlist; for example, leave out an origin that redirects to a third-party sign-in page.
- **Request interception:** enabling tagging turns on Playwright request interception for the allowlisted origins (requests to other origins are not routed). As with any `page.route` / `context.route`, Playwright then disables the browser HTTP cache for the whole context.
- **Your own routes:** a `page.route` handler runs before the tagging route. If it calls `route.continue()` or `route.fulfill()`, the request is not tagged; call `route.fallback()` to keep tagging. Requests handled by a service worker are not routed by Playwright, so they are not tagged either (set `serviceWorkers: 'block'` if you need them tagged).
- **CORS:** Playwright adds the headers after the page has sent the request, so in Chromium a cross-origin `fetch` is not preflighted because of them. Firefox and WebKit may behave differently. If a request to another origin fails with a CORS error, allow `x-testchimp-execution-id` and `x-testchimp-test-id` in `Access-Control-Allow-Headers` on the system under test.

### 3. Run tests

```bash
export TESTCHIMP_API_KEY=your-api-key
npx playwright test
```

Results are reported to TestChimp after each test (or after the final attempt when using retries and `reportOnlyFinalAttempt: true`).

---

## Reporter options

You can pass options in `playwright.config.ts`:

```ts
['@testchimp/playwright/reporter', {
  apiKey: '...',           // override env (not recommended in CI)
  ingressUrl: '...',       // override TESTCHIMP_INGRESS_URL (CI ingest host)
  backendUrl: '...',       // override TESTCHIMP_BACKEND_URL (control plane / ai-wright)
  projectId: '...',       // optional override env
  testsFolder: 'tests',   // base dir for relative path calculation
  release: '1.0.0',
  environment: 'staging',
  reportOnlyFinalAttempt: true,  // only send report for last retry (default: true)
  captureScreenshots: true,      // attach screenshots to failing steps (default: true)
  verbose: false,               // extra logging (default: false)
}]
```

Environment variables take precedence over these options.

**CI ingest host:** default `https://ingress.testchimp.io`. Set `TESTCHIMP_INGRESS_URL` (or `ingressUrl`) to override. If only `TESTCHIMP_BACKEND_URL` is set to a SaaS `featureservice*.testchimp.io` host, the reporter rewrites it to the matching `ingress*` host for ingest. Keep `TESTCHIMP_BACKEND_URL` as featureservice for CLI / MCP / ai-wright.

---

## What gets reported

For each test (or its final attempt when using retries), the reporter sends a **Smart Test Execution Report** that includes:

- **Identity**: `folderPath`, `fileName`, `suitePath`, `testName` (derived from test file and describe blocks).
- **Run context**: `batchInvocationId`, `branchName` (from env when available), `release`, `environment`.
- **Job detail**:
  - **Steps**: Every Playwright step with category `test.step`, `expect`, or `pw:api` (including AI-native steps).
  - **Status**: Completed, Failed, or Unknown (mapped from Playwright status).
  - **Error**: Top-level test error message if failed.
  - **Screenshots**: For failing steps, when `captureScreenshots` is true and Playwright has attached screenshots (e.g. `screenshot: 'only-on-failure'`).
  - **Video**: When Playwright has a video attachment (enable `use.video`, e.g. `{ mode: 'on', size: { width: 800, height: 450 } }`). Uploaded to GCS; path stamped as `jobDetail.videoGcsPath`. Oversized videos are skipped (`TESTCHIMP_VIDEO_MAX_BYTES`, default 50MB).

Retries are tracked; with `reportOnlyFinalAttempt: true` only the last attempt is reported.


---

## Exports

- **Subpath**: `@testchimp/playwright/reporter` — explicit reporter entry for Playwright `reporter` config.
- **Named**: `TestChimpReporter`, `TestChimpApiClient`, and types/utilities from `./types` and `./utils`.
- **Subpath**: `@testchimp/playwright/runtime` — use `installTestChimp(test)` on your runner’s `test` object (see Quick start).
  - **Web:** extends `page` for `__TC_CI_TEST_INFO`; **`afterEach`** flushes via `globalThis.__TC_RUM_FLUSH` (rum-js **≥ 0.1.3**).
  - **Mobile:** when `projects[].use.platform` is `ios`/`android`, registers hooks that call `device.openUrl` for the iOS Swift SDK and Android Kotlin SDK (same URL contract). Default: **SET-only** between tests; **no** automatic `afterAll` clear (CI clears on SDK TTL or opt-in `TESTCHIMP_RUM_AUTOMATION_SUITE_TEARDOWN_CLEAR=1`).
- **Named**: `buildCiTestInfoJson`, `attachMobileRumAutomationHooks`, `extendMobileTestWithTrueCoverageDevice`, `clearBetweenTestsEnabled`, `suiteTeardownClearEnabled`, `resyncTrueCoverageSetForCurrentTest`, `isLikelyMobileTransportFailure`, etc., for advanced wiring.

---

## Troubleshooting

- **“Reporting disabled”**  
  Set `TESTCHIMP_API_KEY` (or pass it in reporter options). `TESTCHIMP_PROJECT_ID` should be present to enable TrueCoverage.

- **No steps or only some steps**  
  Only steps with category `test.step`, `expect`, or `pw:api` are reported. Internal/hook steps are excluded.

- **No screenshots on failure**  
  Enable screenshot capture in Playwright (e.g. `use: { screenshot: 'only-on-failure' }`). The reporter only attaches existing attachments to failing steps.

- **No video on the execution page**  
  Enable Playwright video capture (scaffold default: `video: { mode: 'on', size: { width: 800, height: 450 } }`). The reporter uploads existing video attachments; it does not start recording itself. Videos older than the project retention window (default 14 days) are deleted by a daily cleanup job.

- **RUM events not linked to tests / missing `ci_test_info` (mobile)**  
  Use `export const test = installTestChimp(base, { uiFixture: 'screen' })` from a Mobilewright fixtures barrel and import `test` from there. Set `use.platform` on Mobilewright projects and handle `testchimp-rum://truecoverage/...` in the app (`TestChimpRum.handleAutomationURL` on iOS, `TestChimpRum.handleAutomationUri` on Android).  
  **Android SDK:** use **testchimp-rum-android ≥ 0.1.7** (automation **`/v1/set`** on caller thread; **`/v1/flush`** drains buffered events when the runner opens that URL).  
  **Runner:** `installTestChimp(..., { uiFixture: 'screen' })` extends the **`device`** fixture so one **`v1/set`** runs right after Mobilewright’s **`launchApp`** (before **`screen`**), then settle (**`TESTCHIMP_RUM_AUTOMATION_POST_SET_SETTLE_MS`**, default **100** ms). **`afterEach`** (mobile projects only) sends a trailing **`set` + `v1/flush`**. **Does not** send `/v1/clear` between tests by default (avoids null `ci-test-info`). Opt in to legacy clear-first with **`TESTCHIMP_RUM_AUTOMATION_CLEAR_BETWEEN_TESTS=1`**, or **`TESTCHIMP_RUM_AUTOMATION_SUITE_TEARDOWN_CLEAR=1`** for `afterAll` `clear`+`flush` after each spec file. **Re-sends `set` after likely transport failures** on `screen` API calls. Disable resync with **`TESTCHIMP_RUM_TRANSPORT_RESYNC=0`**. Optional URL overrides: **`TESTCHIMP_RUM_AUTOMATION_FLUSH_URL`**. If **`device.openUrl`** wedges (mobilecli), set **`TESTCHIMP_RUM_AUTOMATION_OPEN_URL_TIMEOUT_MS`** (default **25000**, clamp **100–120000**). Use **`@testchimp/playwright` ≥ 0.2.3** (restores 0.1.43 device SET behaviour; 0.2.0–0.2.2 could skip SET when `platformFromTestInfo` was `web` at fixture time).

- **RUM events not linked to tests (web)**  
  Same `installTestChimp` barrel; web uses `__TC_CI_TEST_INFO` on `page` for `@testchimp/rum-js`. Use **`@testchimp/playwright` ≥ 0.2.4** for web `afterEach` flush (no app/test flush code). rum-js keeps normal prod batching; the plugin drains the buffer after each test.
- **Verbose logging**  
  Set `verbose: true` in reporter options or use it during setup to see which steps are captured and when reports are sent.

---

## How this helps in real testing scenarios

`@testchimp/playwright` is the bridge between **Playwright / Mobilewright CI** and TestChimp: execution reports for QA intelligence, **AI-native step** routing (`ai.act`, `ai.verify` via [ai-wright](https://github.com/testchimphq/ai-wright)), and **TrueCoverage** tagging so RUM events from tests align with production usage.

Core docs: [TrueCoverage intro](https://testchimp.io/docs/coverage/real-user-behaviour/intro/) · [How TrueCoverage works](https://testchimp.io/docs/coverage/real-user-behaviour/how-it-works/) · [SmartTests intro](https://docs.testchimp.io/smart-tests/intro) · [Run SmartTests in CI](https://docs.testchimp.io/smart-tests/run-in-ci-playwright) · [Mobile testing](https://docs.testchimp.io/smart-tests/mobile-testing)

### Payments & billing (automate + tag RUM dimensions)

| Scenario | Testing guide |
|----------|----------------|
| Stripe Checkout, Elements, 3DS | [Stripe payments in Playwright](https://docs.testchimp.io/guides/flows/testing-stripe-payments) |
| Stripe webhooks & idempotency | [Stripe webhooks in CI](https://docs.testchimp.io/guides/integrations/testing-stripe-webhooks) |
| Apple Pay / Google Pay / PayPal | [Wallet payment flows](https://docs.testchimp.io/guides/flows/testing-wallet-payments) |
| Subscriptions, trials, dunning | [Subscription billing](https://docs.testchimp.io/guides/flows/testing-subscriptions-billing) |
| E-commerce checkout | [Checkout flows](https://docs.testchimp.io/guides/verticals/testing-ecommerce-checkout-flows) |
| Cart, coupons, promos | [Cart & promo codes](https://docs.testchimp.io/guides/verticals/testing-ecommerce-cart-and-coupons) |
| Tax / VAT / regional pricing | [Tax & regional pricing](https://docs.testchimp.io/guides/flows/testing-tax-regional-pricing) |
| Refunds & partial credits | [Returns & refunds](https://docs.testchimp.io/guides/flows/testing-returns-refunds) |
| Trial → paid conversion | [Trial to paid](https://docs.testchimp.io/guides/flows/testing-trial-to-paid) |
| Seat limits & team growth | [Seat licensing](https://docs.testchimp.io/guides/flows/testing-seat-licensing) |
| Plan entitlements | [Feature entitlements](https://docs.testchimp.io/guides/flows/testing-feature-entitlements) |

### Auth & identity (fixtures, seeds, session probes)

| Scenario | Testing guide |
|----------|----------------|
| Firebase Auth emulator & custom tokens | [Firebase authentication](https://docs.testchimp.io/guides/auth/testing-firebase-auth) |
| Auth0 / Okta enterprise SSO | [Auth0 & Okta SSO](https://docs.testchimp.io/guides/auth/testing-auth0-okta-sso) |
| Google / GitHub OAuth | [OAuth social login](https://docs.testchimp.io/guides/auth/testing-oauth-social-login) |
| Magic links & passwordless | [Magic link testing](https://docs.testchimp.io/guides/auth/testing-magic-link-passwordless) |
| MFA / TOTP / SMS OTP | [MFA & 2FA flows](https://docs.testchimp.io/guides/auth/testing-mfa-2fa) |
| CAPTCHA on signup/login | [CAPTCHA-enabled flows](https://docs.testchimp.io/guides/auth/testing-captcha-flows) |
| RBAC × permission matrices | [RBAC permissions](https://docs.testchimp.io/guides/auth/testing-rbac-permissions) |
| Admin dashboards | [Admin RBAC flows](https://docs.testchimp.io/guides/flows/testing-admin-rbac) |
| Session timeout & refresh | [Session expiry testing](https://docs.testchimp.io/guides/auth/testing-session-timeout) |

### AI & conversational UX (use `ai.act` / `ai.verify` in SmartTests)

| Scenario | Testing guide |
|----------|----------------|
| Chatbots & multi-turn UI | [Conversational UI testing](https://docs.testchimp.io/guides/ai/testing-conversational-ui) |
| AI agent tool calling | [AI agent workflows](https://docs.testchimp.io/guides/ai/testing-ai-agent-workflows) |
| RAG / knowledge-base search | [RAG testing](https://docs.testchimp.io/guides/ai/testing-rag-search) |
| LLM output / JSON schema | [LLM output validation](https://docs.testchimp.io/guides/ai/testing-llm-output-validation) |
| Streaming responses | [Streaming AI responses](https://docs.testchimp.io/guides/ai/testing-ai-streaming-responses) |
| Evals vs deterministic E2E | [AI testing guides hub](https://docs.testchimp.io/guides/ai/intro) · [Conversational UI](https://docs.testchimp.io/guides/ai/testing-conversational-ui) |
| Canvas, charts, maps | [Canvas & visual widgets](https://docs.testchimp.io/guides/ai/testing-canvas-visual-interactions) · [Google Maps](https://docs.testchimp.io/guides/integrations/testing-google-maps) |
| Hybrid SmartTests | [AI-powered web apps](https://docs.testchimp.io/guides/verticals/testing-ai-web-apps) |

### Integrations & async side effects

| Scenario | Testing guide |
|----------|----------------|
| Transactional email (Mailtrap patterns) | [Transactional email](https://docs.testchimp.io/guides/integrations/testing-transactional-email) |
| SMS / OTP verification | [SMS & OTP testing](https://docs.testchimp.io/guides/integrations/testing-sms-otp) |
| Async webhooks | [Webhooks & async events](https://docs.testchimp.io/guides/integrations/testing-webhooks-async) |
| PDF invoices & downloads | [PDF generation & downloads](https://docs.testchimp.io/guides/integrations/testing-pdf-downloads) |
| File upload & CSV import/export | [File uploads](https://docs.testchimp.io/guides/integrations/testing-file-uploads) · [CSV import/export](https://docs.testchimp.io/guides/integrations/testing-csv-import-export) |
| Third-party iframes & embeds | [Third-party embeds](https://docs.testchimp.io/guides/integrations/testing-third-party-embeds) |
| Push notification preferences | [Push notifications](https://docs.testchimp.io/guides/integrations/testing-push-notifications) |

### UI patterns, SaaS & industry verticals

| Scenario | Testing guide |
|----------|----------------|
| Onboarding funnels & screen states | [SaaS onboarding](https://docs.testchimp.io/guides/verticals/testing-saas-onboarding-flows) · [Screen-state annotations](https://docs.testchimp.io/smart-tests/screen-state-annotations) |
| Form validation & a11y errors | [Form validation](https://docs.testchimp.io/guides/patterns/testing-form-validation) |
| Localization & RTL | [Localization / i18n](https://docs.testchimp.io/guides/patterns/testing-localization-i18n) |
| GDPR export / delete / consent | [GDPR privacy flows](https://docs.testchimp.io/guides/patterns/testing-gdpr-privacy) |
| Search, filters, data grids | [Search & filters](https://docs.testchimp.io/guides/patterns/testing-search-filters) · [Data grids](https://docs.testchimp.io/guides/patterns/testing-data-grids-tables) |
| Calendar & scheduling | [Calendar scheduling](https://docs.testchimp.io/guides/patterns/testing-calendar-scheduling) |
| Fintech transfers & ledgers | [Fintech web apps](https://docs.testchimp.io/guides/verticals/testing-fintech-web-apps) |
| HR, healthcare, insurance, legal | [HR applications](https://docs.testchimp.io/guides/verticals/testing-hr-applications) · [Healthcare portals](https://docs.testchimp.io/guides/verticals/testing-healthcare-portals) · [Insurance quotes](https://docs.testchimp.io/guides/verticals/testing-insurance-quotes) · [E-signatures](https://docs.testchimp.io/guides/verticals/testing-legal-esignatures) |
| Audit & compliance logs | [Audit & compliance](https://docs.testchimp.io/guides/verticals/testing-audit-compliance-logs) |
| Flaky E2E at startups | [Fix flaky E2E tests](https://docs.testchimp.io/guides/verticals/testing-flaky-e2e-tests-startups) |

### TestChimp workflow (plans → CI → evolve)

- [Test planning in Git](https://docs.testchimp.io/test-planning/intro) — markdown scenarios as source of truth
- [Requirement traceability](https://docs.testchimp.io/test-planning/requirement-traceability) — `// @Scenario:` links in Playwright specs
- [Test runs](https://docs.testchimp.io/test-planning/test-runs) — CI + manual runs in one view
- [Arrange / Act / Assert pattern](https://docs.testchimp.io/qa-autopilot-claude/testchimps-approach-to-test-automation) — seeds, probes, hybrid AI steps
- [/testchimp test](https://docs.testchimp.io/qa-autopilot-claude/test) · [/testchimp evolve](https://docs.testchimp.io/qa-autopilot-claude/evolve) · [ExploreChimp](https://docs.testchimp.io/explorations/intro)
- [Record-replay vs TestChimp](https://docs.testchimp.io/comparisons/record-replay-vs-testchimp)

Browse all scenario guides: [Testing guides hub](https://docs.testchimp.io/guides/intro) · [Business flows](https://docs.testchimp.io/guides/flows/intro) · [Auth](https://docs.testchimp.io/guides/auth/intro) · [AI UX](https://docs.testchimp.io/guides/ai/intro) · [Integrations](https://docs.testchimp.io/guides/integrations/intro) · [UI patterns](https://docs.testchimp.io/guides/patterns/intro) · [Verticals](https://docs.testchimp.io/guides/verticals/intro)

---

## License

MIT.
