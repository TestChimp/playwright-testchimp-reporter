# Changelog

## 1.4.1

- Browser line coverage could be too low; numbers may rise after upgrading.

## 1.4.0

With API capture on (`TESTCHIMP_ENABLE_API_CAPTURE`), **more request and response data is uploaded than before**, and secrets in it are now masked.

- **Secrets are masked** before anything is attached or uploaded, in every captured call: JSON bodies (request and response), form fields, query parameters and token path segments. Names are matched by their words: any name with a secret word (password, secret, token, otp, pin, cvv, cookie, authorization, credential, signature, jwt and the like) or with api/private/access/secret key, session id, card number or client secret in it, plurals and run-together names like `confirmpassword` included, unless its last word only describes it (type, count, expiry, at, policy and the like). So `newPassword`, `tokenValue` and `x-api-key` are masked, and `tokenType`, `passwordPolicy` and `cookieConsent` are not. Also any JWT or `Bearer ` value. Field names and JSON types stay. Add names with `TESTCHIMP_API_COVERAGE_MASK_FIELDS`. A body that cannot be parsed is left out when it mentions a secret, and unread when it is over 64 KB; JSON and form bodies over 2 MB are left out too.
- **Calls from pages the test opens are now captured**: popups (sign-in popups too), new tabs, and contexts, pages and browsers the test creates. Before, only the `page` fixture's page was counted. Your API coverage may rise after upgrading without any new tests. Third parties are included unless `TESTCHIMP_API_COVERAGE_URL_REGEX` narrows it. Pages of `beforeAll`, `afterAll`, worker fixtures and pages shared between tests are left out.
- Report steps for `route.fulfill` on a captured page point at your test again, not at a file inside this package.

## 1.3.2

Browser code coverage now includes pages that were missed. Your numbers may rise after upgrading without any new tests. API capture is unchanged.

- Pages the test opens itself are recorded: `browser.newPage()`, `browser.newContext()`, an overridden `page` fixture, `beforeAll` pages, `launchPersistentContext` and `chromium.launch()`, popups, and the first load of a second tab.
- Opening a popup no longer loses what the test ran before it.
- Calling `installTestChimp` twice, also from two copies of the package, no longer loses browser coverage.
- The `page` fixture's page, and the tabs and popups of its context, are recorded with the same waits as before.
- Pages added in this version are best effort: a test waits at most 500 ms for all of them together. A test that opens many of them, or slow ones, records only part; one line per test says so.
- A test that uses the Debugger, DOMDebugger or Profiler through its own CDP session, or `page.coverage`, keeps its own data complete: TestChimp stops recording the pages added in this version. The `page` fixture's page and its tabs are recorded as before.
- A `debugger` statement in the app no longer hangs a test while code coverage is on, unless the test debugs that page itself.
- Report steps and errors for `page.goto`, `reload`, `goBack` and `goForward` point at your test again, not at a file inside this package. A second or later navigation on a page that you await only later can still lose its location.
- `markScreenState` uses the `test` object you installed on, so it no longer fails when the current folder holds another copy of Playwright.
- A browser component that maps no functions is named in the log, with a hint about source maps.
- When the JaCoCo agent is gone at the end of a run, the log suggests the coverage teardown.
- A shared page left with a dialog open before its recorder had started no longer adds up to 500 ms to every later test.

## 1.3.1

- Stop logging request details on failed uploads. A failed request now logs its status (or network error code) and message only.

## 1.3.0

- API operation capture now includes calls made through Playwright's API client: the `request` fixture (in tests, fixtures and `beforeEach`/`afterEach`), `page.request`, `context.request`, and contexts created with `request.newContext()`. Before, only calls from the browser page were counted. Your API coverage may rise after upgrading without any new tests.
- With capture on, the request and response bodies of these calls are uploaded too, including sign-in and setup calls. To avoid that, narrow capture with `TESTCHIMP_API_COVERAGE_URL_REGEX`, or turn on "Disable payload tracking in tests" in your project's API settings so bodies are not stored.
- The reporter sends every API coverage attachment of a test. Before, it sent only the first.

## 1.2.1

- Server code coverage is kept when the checked-out commit moves during the run, for example when another commit lands on the branch. The reporter compares the two commits under the component's source roots, leaves out only the files that changed, and attributes the rest to the commit the server was running. Before, the whole collector was reported as `CODE_COLLECTOR_INVALID_SHA`. A collector whose `buildSha` comes from `env` or `url` must still report the same build at the start and the end.

## 1.2.0

- Browser code coverage is converted much faster. Each script's source map was parsed and walked again for every test, and merging a test's hits cost time in proportion to the whole bundle's function list, so a large dev bundle (for example Create React App) could add an hour after a 20 minute suite. Each bundle is now prepared once per run. On a 200-test benchmark with a 1 MB bundle, conversion went from 45 s to 2 s, with identical evidence. Upgrade `@testchimp/code-coverage` to 0.5.0 for the full gain; older versions still benefit from the reporter-side fixes.
- Client tests are converted while the suite runs, after each test ends, so the end of the run only converts the last few before uploading and closing the batch. Set `TESTCHIMP_COVERAGE_INCREMENTAL=0` to convert everything at the end as before.
- The final coverage log line includes how long each conversion stage took.
- When two Playwright runs share a tests folder, the reporter no longer deletes the other run's `.testchimp-batch-invocation-id` or warns with `ENOENT` when it is already gone. It warns once at start when the file holds another run's id; set `TESTCHIMP_BATCH_ID_FILE` per run to keep them apart.

## 1.1.1

- A CI run always prints `[TestChimp] Batch invocation id: <id>` at the end, even when there is no view link.

## 1.0.3

- `TESTCHIMP_ENABLE_CODE_COVERAGE` is the name for the code coverage switch, in line with the other `TESTCHIMP_ENABLE_*` flags. `TESTCHIMP_CODE_COVERAGE` still works; when both are set, the new name wins.

## 1.0.2

- Raw coverage files are deleted once the run's evidence is uploaded and its batch closed, so `.testchimp/coverage/raw/<batch>` no longer piles up under the tests folder (and cannot end up in a commit). They are kept when the upload or the close fails, when a build commit could not be resolved, and when a server collector is still waiting for `testchimp coverage collect`. Set `TESTCHIMP_COVERAGE_KEEP_RAW=1` to keep them anyway.

## 1.0.1

- Server coverage starts before the tests do. Playwright does not wait for the reporter's start-up, so the first tests used to run before the batch was open and the server collectors were attached, and their server-side calls were lost (on a suite of a second or two, all of them). Each worker now waits for start-up before its first test: up to 45 s, or `TESTCHIMP_COVERAGE_READY_TIMEOUT_MS`. If the wait runs out, the tests start anyway and the reporter says how many began early.
- A run that ends while start-up is still running now closes its batch and reads its server collectors, in `onEnd` and in `coverage-teardown`.
- When the server refuses to open the batch, the reporter prints the server's reason (for example `HTTP 400: ...`) instead of only the status, and repeats why coverage was not collected at the end of the run.
- An empty node-inspector result says whether the inspector saw no calls (the tests did not reach the server, or finished before it attached) or saw calls in files outside `sourceRoots` (with example paths), instead of always blaming `sourceRoots`.
- The environment is read from `TESTCHIMP_ENV`, then `TESTCHIMP_ENVIRONMENT`. It is optional for code coverage.

## 1.0.0

- Code coverage turns on by itself when the repo has `.testchimp/coverage.json` and `TESTCHIMP_CODE_COVERAGE` is unset, and the reporter logs that it did. Set `TESTCHIMP_CODE_COVERAGE=0` to turn it off for a run. Orgs whose plan does not include change coverage (Growth and the free trial) get one log line from the server's refusal, and the test run is unaffected.

## 0.9.0

- Trace coverage test attribution works in any run with the TestChimp reporter, not only platform runs. With `TESTCHIMP_ENABLE_TRACE_TAGGING=1` and no job manifest, requests to the allowlisted origins carry `x-testchimp-execution-id` set to the attempt's id (Playwright test id, batch invocation id and retry), and the reporter ingests the attempt under the same id. TestChimp resolves the test from it, so the runner never needs a TestChimp test id.
- Tagged pages also get `window.__TC_TRACE_IDENTITY = { executionId }` before any app script runs, so a browser OpenTelemetry span processor can tag browser-rooted traces.
- With `reportOnlyFinalAttempt`, traffic from earlier attempts is not tied to a test.

## 0.8.0

- Kotlin backend code coverage through the existing `jacoco-tcp` collector. It needs `@testchimp/code-coverage` 0.4.0 or later.
  - `classesDirs`: a list of class directories (for example `build/classes/kotlin/main` and `build/classes/java/main`). Directories that do not exist are skipped with one log line, because a Kotlin-only module has no Java class directory and the JaCoCo report fails on a missing one. The batch fails for that collector only when none of them exists. `classesDir` works as before.
  - A Kotlin or Java report path comes from the class package, not the folder, so a file whose folder does not match its `package` line used to lose its evidence. When no source root explains a report path, the reporter now reads the `package` line of the repo files with that base name, from git at the build commit and never from the working tree, and uses the one that matches. A file with no `package` line is the default package. An ambiguous match is not attributed.
  - JaCoCo is now 0.8.14 for both the agent and the report CLI (the CLI comes through `@testchimp/code-coverage` 0.4.0), so executed Kotlin `inline` functions are credited.

## 0.7.0

- Rust backend code coverage: a `rust-llvm-cov` server collector for change coverage. It needs `@testchimp/code-coverage` 0.3.0 or later, and a server built with `-C instrument-coverage`.
  - Live mode: the reporter resets the Rust cover helper's counters when the batch starts, reads a snapshot when it ends, and converts it to line coverage with `llvm-profdata` and `llvm-cov`. The binary comes from `binary` (resolved against the repo root) or is copied out of the container once per batch (`container` and `containerBinaryPath`).
  - Deferred mode: the reporter clears stale `*.profraw` files in `profileDir` (only under `.testchimp/`) at the start and the batch reads the profile after the server exits (`testchimp coverage collect`). The server must exit gracefully: a killed server writes nothing.
  - The llvm tools are looked up from the project directory, so a `rust-toolchain.toml` is honoured. They must come from the toolchain that built the binary.
  - A profile that does not belong to the binary is never read as zero coverage. The collector reports why: a rebuilt or different binary, llvm tools from another rustc, a binary built without `-C instrument-coverage`, an empty profile, or a toolchain too old for `--check-binary-ids`.
  - Report paths from another machine (a container build gives `/app/src/main.rs`) are matched to repo files by their `src/...` suffix, also when `sourceRoots` points at the `src` directory itself.
  - A helper that refuses the reset (HTTP 409) marks the collector as not collected. It does not fail the test run. Reset and snapshot calls to one helper are never made at the same time.
  - Known limitation in live mode: the reset also zeroes counters for startup code, so those functions do not show as covered by a batch. Use deferred mode if you need startup code counted.

## 0.6.0

- Go backend code coverage: a `go-cover` server collector for change coverage.
  - Live mode: the reporter resets the Go cover helper's counters when the batch starts and reads a snapshot when it ends. It needs `@testchimp/code-coverage` 0.2.0 or later and the server built with `go build -cover -covermode=atomic`.
  - Deferred mode: the reporter clears stale Go coverage files under `.testchimp/` at the start and the batch reads them after the server exits (`testchimp coverage collect`).
  - A helper that refuses the reset (HTTP 409, for example a binary built without `-covermode=atomic`) marks the collector as not collected. It does not fail the test run.
  - Reset and snapshot calls to one helper are never made at the same time.
  - Known limitation in live mode: the reset also zeroes counters for `init()` and server startup code, so those functions do not show as covered by a batch. This is expected. Use deferred mode if you need startup code counted.
