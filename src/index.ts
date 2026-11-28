/**
 * @testchimp/playwright
 *
 * Playwright reporter for TestChimp test execution tracking and coverage reporting.
 *
 * @example
 * // playwright.config.ts
 * import { defineConfig } from '@playwright/test';
 *
 * export default defineConfig({
 *   reporter: [
 *     ['list'],
 *     ['@testchimp/playwright/reporter', {
 *       verbose: true,
 *       reportOnlyFinalAttempt: true,
 *       captureScreenshots: true
 *     }]
 *   ]
 * });
 *
 * Environment Variables:
 * - TESTCHIMP_API_KEY (required for backend calls): resolves project + organization server-side
 * - TESTCHIMP_PROJECT_ID (optional): only when not inferable from API key (legacy paths)
 * - TESTCHIMP_INGRESS_URL (optional): CI ingest host (default https://ingress.testchimp.io)
 * - TESTCHIMP_BACKEND_URL (optional): Control-plane host for ai-wright; SaaS featureservice* is rewritten to ingress* for CI ingest when INGRESS_URL is unset
 * - TESTCHIMP_TESTS_FOLDER (optional): Base folder for relative path calculation
 * - TESTCHIMP_RELEASE (optional): Release/version identifier
 * - TESTCHIMP_TEST_RUN_ID (optional): Named test-run id for batch linkage
 * - TESTCHIMP_ENV (optional): Environment name (e.g., staging, prod)
 * - TESTCHIMP_EXECUTION_SOURCE (optional): CI | LOCAL_AGENT | CLOUD_AGENT | MANUAL — stamped on ingest
 *   (UI run source). Skill sets LOCAL_AGENT / CLOUD_AGENT; true pipelines set CI. If unset:
 *   remote cloud-agent host → CLOUD_AGENT; local agent host (Cursor IDE CURSOR_AGENT, Claude Code) →
 *   LOCAL_AGENT; else CI=true/1 → CI; else LOCAL_AGENT.
 *   Distinct from TESTCHIMP_EXECUTION_MODE (ingest path: ci | platform | repair).
 * - TESTCHIMP_ENABLE_API_CAPTURE (optional): set to 1/true to opt in to API operation
 *   capture + payload ingest (default off — no page listeners / no ingest)
 * - TESTCHIMP_SMART_SMOKE_ENABLED (optional): set to true/1 to enable smart-smoke subset selection
 *   (reporter onBegin + installTestChimp skip). Project defaults via use.testchimpSmartSmoke;
 *   overrides: TESTCHIMP_SMART_SMOKE_MAX_TESTS, _SUITE_PERCENTAGE, _MAX_TIME_BUDGET_MINS,
 *   _RELATED_TESTS_ONLY, _INCLUDE_TAGS.
 * Runtime (`@testchimp/playwright/runtime`): use `installTrueCoverage` or `installTestChimp` (same behavior).
 * Platform is read from Mobilewright `projects[].use.platform` (`ios`/`android`); omitted means web (`page` fixture).
 * Pass `{ uiFixture: 'screen' }` when wrapping `@mobilewright/test`; default `page` for `@playwright/test`.
 * Mobile TrueCoverage: `use.platform` ios/android + TestChimpRum URL handler; see README. `installTestChimp` extends **`device`** so **`SET`** runs after Mobilewright **`launchApp`**. Optional **`TESTCHIMP_RUM_TRANSPORT_RESYNC=0`** disables automatic `v1/set` after likely transport failures on mobile `screen` calls. **`TESTCHIMP_RUM_AUTOMATION_CLEAR_BETWEEN_TESTS=1`** opts in to legacy `/v1/clear` before each test `SET` in the **`device`** fixture (default off). **`TESTCHIMP_RUM_AUTOMATION_SUITE_TEARDOWN_CLEAR=1`** opts in to `afterAll` `clear`+`flush` after each spec file (default off).
 * ExploreChimp: set `EXPLORECHIMP_ENABLED=true`, use `test('…', async ({ markScreenState }) => …)`; `TESTCHIMP_BATCH_INVOCATION_ID`, sources/regex envs as documented in the runtime module. Set **`TESTCHIMP_BRANCH_NAME`** (or `TESTCHIMP_BRANCH`) locally so analyze requests send `branchName` and the server can persist `branch_id`.
 * Suite batch id: the reporter writes `.testchimp-batch-invocation-id` under the Playwright project root at run start (when unset, generates a UUID) and removes it at run end so ExploreChimp fixtures and CI stay aligned.
 */

export { TestChimpReporter } from './testchimp-reporter';
export { TestChimpApiClient } from './api-client';
export * from './types';
export * from './utils';
export { buildCiTestInfoJson, buildCiTestInfoObject, type CiTestInfo, type TestInfoForCi } from './ci-test-info';
export {
  attachMobileRumAutomationHooks,
  buildAutomationSetOpenUrl,
  clearBetweenTestsEnabled,
  suiteTeardownClearEnabled,
  extendMobileTestWithTrueCoverageDevice,
  getMobileRumAutomationUrls,
  isLikelyMobileTransportFailure,
  resyncTrueCoverageSetForCurrentTest,
  resolvePostSetSettleMs,
  transportResyncDisabled,
  type MobileDeviceWorkerFixtures,
  type MobileRumAutomationUrls,
} from './rum-automation-mobile';
export {
  attachWebRumAutomationHooks,
  flushWebRumBuffer,
  resolveWebRumFlushTimeoutMs,
} from './rum-automation-web';
export {
  attachMobileScreenTransportResync,
  wrapScreenForTransportResync,
} from './mobile-screen-transport-resync';
/** ExploreChimp / agents.proto JSON mirrors (camelCase). */
export type * from './explorechimp/agents-explorechimp-json';
export { DataSourceEnum } from './explorechimp/agents-explorechimp-json';
/**
 * API operation coverage capture (US-185). Installed automatically for the `page` fixture by
 * `installTestChimp` / `installTrueCoverage` (see `./runtime`). Native Playwright
 * `route.fulfill(...)` responses registered after that fixture attaches are automatically
 * classified as MOCKED. `fulfillMocked` is the escape hatch for pre-attach handlers;
 * `TESTCHIMP_MOCKED_HEADER` remains a legacy opt-in marker.
 */
export {
  API_COVERAGE_ATTACHMENT_NAME,
  ApiOperationInteractionType,
  ApiOperationTestMode,
  ApiPayloadKind,
  TESTCHIMP_MOCKED_HEADER,
  attachApiCoverageCapture,
  apiCoveragePayloadsEnabled,
  buildApiCoverageUrlRegex,
  drainApiCoverageInteractions,
  fulfillMocked,
  isApiCoverageEnabled,
  resolveApiCoverageBodyTimeoutMs,
  resolveApiCoverageDrainTimeoutMs,
  shouldSkipBodyForStatus,
  shouldSkipResourceType,
  type ApiOperationInteraction,
  type ApiOperationInteractionPayload,
  type ApiPayload,
} from './api-coverage/capture';

/**
 * Feature flag evaluation capture (plans/feature-flag-coverage.md, Task 4). On by default for web tests;
 * `TESTCHIMP_DISABLE_FLAG_CAPTURE=1` turns it off. `testchimp.flags.force(...)` pins a flag arm for the
 * current test (FORCED source).
 */
export {
  FLAG_CAPTURE_ATTACHMENT_NAME,
  attachFlagCapture,
  isFlagCaptureEnabled,
  testchimp,
  type FlagEvaluationRecord,
  type FlagSource,
} from './feature-flags/capture';

// Default export for Playwright reporter configuration
import { TestChimpReporter } from './testchimp-reporter';
export default TestChimpReporter;
