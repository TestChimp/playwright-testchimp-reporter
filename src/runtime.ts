/**
 * TestChimp Playwright runtime: TrueCoverage CI metadata (`installTrueCoverage` / `installTestChimp`) and,
 * when `EXPLORECHIMP_ENABLED`, ExploreChimp local analytics (same installs — no separate ExploreChimp install).
 *
 * Platform branching uses Mobilewright `projects[].use.platform` (ios/android). When omitted, web behaviour applies.
 * Pass `{ uiFixture: 'screen' }` when wrapping `@mobilewright/test`; default `page` for `@playwright/test`.
 */

import { extendWebCodeCoverage } from './code-coverage/fixture';
import { buildCiTestInfoJson } from './ci-test-info';
import {
  applyExploreChimpFixture,
  runExploreChimpMarkScreenState,
  isExploreChimpEnabled,
} from './explorechimp';
import { isMobilePlatform, platformFromTestInfo, type FixtureKey } from './project-type';
import { attachMobileScreenTransportResync } from './mobile-screen-transport-resync';
import {
  attachMobileRumAutomationHooks,
  extendMobileTestWithTrueCoverageDevice,
} from './rum-automation-mobile';
import { attachWebRumAutomationHooks, flushWebRumBuffer } from './rum-automation-web';
import {
  API_COVERAGE_ATTACHMENT_NAME,
  apiCoveragePayloadsEnabled,
  attachApiCoverageCapture,
  buildApiCoverageUrlRegex,
  drainApiCoverageInteractions,
  isApiCoverageEnabled,
} from './api-coverage/capture';
import { extendWebApiRequestCapture } from './api-coverage/request-fixture';
import { extendWebAddedPageCapture } from './api-coverage/added-pages-fixture';
import { observeContext } from './api-coverage/added-pages';
import {
  attachFlagCapture,
  attachFlagCapturePage,
  FlagEvaluationRecorder,
  flushFlagCapture,
  isFlagCaptureEnabled,
  setActiveFlagRecorder,
  wrapApiRequestContext,
} from './feature-flags/capture';
import {
  attachTraceTagsToContext,
  detachTraceTagsFromContext,
  exposeTraceIdentityToPage,
  prepareTraceTagging,
  wrapRequestContextForTraceTags,
  type TraceTagging,
} from './trace-tagging/tags';
import {
  maybeSkipForSmartSmoke,
  type TestchimpSmartSmokeUseOptions,
} from './smart-smoke';

const INSTALLED = Symbol.for('testchimp.installed');

/** Bound screen/state marker from the `markScreenState` Playwright fixture. */
export type MarkScreenStateFixture = (screenName: string, stateName?: string) => Promise<void>;

export type InstallTestChimpOptions = {
  /** `screen` for `@mobilewright/test` barrels; `page` for `@playwright/test` (default). */
  uiFixture?: FixtureKey;
  /**
   * Defaults for `use.testchimpSmartSmoke` (also overridable from playwright.config `use`).
   * Enable a run with `TESTCHIMP_SMART_SMOKE_ENABLED=true` (or `1`).
   */
  testchimpSmartSmoke?: TestchimpSmartSmokeUseOptions;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extendWebTrueCoveragePage(test: any): any {
  return test.extend({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    page: async ({ page }: { page: any }, use: any, testInfo: any) => {
      if (isMobilePlatform(platformFromTestInfo(testInfo))) {
        await use(page);
        return;
      }

      const project = testInfo.project as { rootDir?: string };
      const projectRootDir = project.rootDir ?? process.cwd();
      const jsonString = buildCiTestInfoJson(testInfo, projectRootDir);

      await page.addInitScript(
        (info: string) => {
          (globalThis as unknown as { __TC_CI_TEST_INFO?: string }).__TC_CI_TEST_INFO = info;
        },
        jsonString
      );

      try {
        await page.evaluate((info: string) => {
          (globalThis as unknown as { __TC_CI_TEST_INFO?: string }).__TC_CI_TEST_INFO = info;
        }, jsonString);
      } catch {
        // Ignore: page may be closed or not ready yet.
      }

      const apiCoverageEnabled = isApiCoverageEnabled();
      if (apiCoverageEnabled) {
        try {
          // Its popups and tabs, also when the context was made before we watched for new ones.
          observeContext(page.context());
          attachApiCoverageCapture(page, {
            urlRegex: buildApiCoverageUrlRegex(),
            // Same opt-in as isApiCoverageEnabled (TESTCHIMP_ENABLE_API_CAPTURE).
            capturePayloads: apiCoveragePayloadsEnabled(),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] Failed to attach API coverage capture (non-fatal): ${msg}`);
        }
      }

      await use(page);

      if (!isMobilePlatform(platformFromTestInfo(testInfo))) {
        await flushWebRumBuffer(page, testInfo, projectRootDir);
      }

      if (apiCoverageEnabled) {
        try {
          const interactions = await drainApiCoverageInteractions(page);
          if (interactions.length > 0) {
            await testInfo.attach(API_COVERAGE_ATTACHMENT_NAME, {
              body: JSON.stringify(interactions),
              contentType: 'application/json',
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] Failed to attach API coverage interactions (non-fatal): ${msg}`);
        }
      }
    },
  });
}

/**
 * Feature flag evaluation capture for web tests (plans/feature-flag-coverage.md, Task 4). On by default.
 * `TESTCHIMP_DISABLE_FLAG_CAPTURE=1` turns it off. The auto fixture owns one recorder per test and flushes
 * it last, after the page and request fixtures have finished.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extendWebFlagCapture(test: any): any {
  return test.extend({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _testchimpFlagRecorder: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({}: any, use: any, testInfo: any) => {
        const enabled = isFlagCaptureEnabled();
        const recorder = new FlagEvaluationRecorder(enabled, testInfo.retry ?? 0);
        if (enabled) setActiveFlagRecorder(recorder);
        try {
          await use(recorder);
        } finally {
          setActiveFlagRecorder(null);
          if (enabled) {
            try {
              await flushFlagCapture(recorder, testInfo);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              // eslint-disable-next-line no-console
              console.warn(`[TestChimp] Failed to attach feature flag evaluations (non-fatal): ${msg}`);
            }
          }
        }
      },
      { auto: true },
    ],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    page: async ({ page, _testchimpFlagRecorder }: { page: any; _testchimpFlagRecorder: FlagEvaluationRecorder }, use: any) => {
      if (_testchimpFlagRecorder.enabled) {
        try {
          await attachFlagCapture(page.context(), _testchimpFlagRecorder);
          attachFlagCapturePage(page, _testchimpFlagRecorder);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] Failed to attach feature flag capture (non-fatal): ${msg}`);
        }
      }
      await use(page);
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    request: async ({ request, _testchimpFlagRecorder }: { request: any; _testchimpFlagRecorder: FlagEvaluationRecorder }, use: any) => {
      await use(
        _testchimpFlagRecorder.enabled ? wrapApiRequestContext(request, _testchimpFlagRecorder) : request
      );
    },
  });
}

/**
 * Adds the test attribution headers (`x-testchimp-execution-id`, `x-testchimp-test-id`) to requests that go to the
 * origins in `TESTCHIMP_TRACE_TAG_ORIGINS`. Off unless `TESTCHIMP_ENABLE_TRACE_TAGGING=1`; when off, the fixtures
 * return the original `page` and `request` objects.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extendWebTraceTagging(test: any): any {
  return test.extend({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _testchimpTraceTagging: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({ baseURL, extraHTTPHeaders }: { baseURL?: string; extraHTTPHeaders?: Record<string, string> }, use: any, testInfo: any) => {
        let tagging: TraceTagging | undefined;
        try {
          const projectRootDir = (testInfo.project as { rootDir?: string })?.rootDir ?? process.cwd();
          tagging = prepareTraceTagging(testInfo, projectRootDir, process.env, { baseURL, extraHTTPHeaders });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] Trace tagging setup failed (non-fatal): ${msg}`);
        }
        await use(tagging);
      },
      { auto: true },
    ],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    page: async ({ page, _testchimpTraceTagging }: { page: any; _testchimpTraceTagging: TraceTagging | undefined }, use: any) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let taggedContext: any;
      if (_testchimpTraceTagging) {
        try {
          await exposeTraceIdentityToPage(page, _testchimpTraceTagging);
          const context = page.context();
          if (await attachTraceTagsToContext(context, _testchimpTraceTagging)) taggedContext = context;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] Failed to attach trace tagging (non-fatal): ${msg}`);
        }
      }
      try {
        await use(page);
      } finally {
        if (taggedContext && _testchimpTraceTagging) detachTraceTagsFromContext(taggedContext, _testchimpTraceTagging);
      }
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    request: async ({ request, _testchimpTraceTagging }: { request: any; _testchimpTraceTagging: TraceTagging | undefined }, use: any) => {
      await use(_testchimpTraceTagging ? wrapRequestContextForTraceTags(request, _testchimpTraceTagging) : request);
    },
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function addMarkScreenStateFixture(test: any, uiFixture: FixtureKey): any {
  // `test.step` from the object we were given: loading Playwright again from the current folder can find another copy.
  const buildMarkFn = (fixtureTarget: unknown): MarkScreenStateFixture => {
    return async (screenName: string, stateName?: string) => {
      if (isExploreChimpEnabled()) {
        try {
          await runExploreChimpMarkScreenState(fixtureTarget, screenName, stateName, test);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] ExploreChimp markScreenState failed (non-fatal): ${msg}`);
          try {
            await runTraceOnlyMarkScreenState(test, screenName, stateName);
          } catch {
            // Trace step is best-effort; never fail the test for analytics.
          }
        }
      } else {
        await runTraceOnlyMarkScreenState(test, screenName, stateName);
      }
    };
  };

  if (uiFixture === 'screen') {
    return test.extend({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      markScreenState: async ({ screen }: { screen: unknown }, use: any, testInfo: any) => {
        const platform = platformFromTestInfo(testInfo);
        if (!isMobilePlatform(platform)) {
          await use(buildMarkFn(undefined));
          return;
        }
        if (screen === undefined) {
          throw new Error(
            '[TestChimp] Missing "screen" fixture. Use @mobilewright/test in fixtures/index.js and set projects[].use.platform to ios or android on mobile UI projects.'
          );
        }
        await use(buildMarkFn(screen));
      },
    });
  }

  return test.extend({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    markScreenState: async ({ page }: { page: unknown }, use: any, testInfo: any) => {
      const platform = platformFromTestInfo(testInfo);
      if (isMobilePlatform(platform)) {
        await use(buildMarkFn(undefined));
        return;
      }
      if (page === undefined) {
        throw new Error(
          '[TestChimp] Missing "page" fixture. Use @playwright/test in fixtures/index.js for web and API specs.'
        );
      }
      await use(buildMarkFn(page));
    },
  });
}

/**
 * Register TrueCoverage CI metadata injection on the given Playwright `test` object
 * (including `mergeTests(...)` output). When `EXPLORECHIMP_ENABLED`, also applies ExploreChimp wiring.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function installTrueCoverage(test: any, options: InstallTestChimpOptions = {}): any {
  // A second install does nothing. The mark is a global symbol, so another copy of this package sees it too.
  // A test derived with `extend` or `mergeTests` loses the mark; the fixtures themselves record a page once.
  if (test?.[INSTALLED]) return test;
  const uiFixture = options.uiFixture ?? 'page';

  // Web (@playwright/test): only extend `page` + optional ExploreChimp — never touch `device` / mobile hooks.
  let chain = test.extend({
    // Project defaults / playwright.config `use.testchimpSmartSmoke`
    testchimpSmartSmoke: [options.testchimpSmartSmoke ?? {}, { option: true }],
    // Auto fixture: skip tests not in the smart-smoke selection sidecar (when enabled).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _testchimpSmartSmokeGate: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({}: any, use: any, testInfo: any) => {
        try {
          maybeSkipForSmartSmoke(testInfo);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Playwright `testInfo.skip()` throws to abort the test — must rethrow.
          // Swallowing it lets non-selected tests keep running (false full-suite smoke).
          if (
            /skipped/i.test(msg) ||
            (err as { name?: string })?.name === 'SkipError'
          ) {
            throw err;
          }
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] Smart-smoke gate failed (non-fatal): ${msg}`);
        }
        await use();
      },
      { auto: true },
    ],
  });
  if (uiFixture === 'screen') {
    chain = extendMobileTestWithTrueCoverageDevice(chain);
  }
  if (uiFixture === 'page') {
    chain = extendWebTrueCoveragePage(chain);
    chain = extendWebApiRequestCapture(chain);
    chain = extendWebAddedPageCapture(chain);
    chain = extendWebFlagCapture(chain);
    chain = extendWebTraceTagging(chain);
    chain = extendWebCodeCoverage(chain);
  }

  const withMark = addMarkScreenStateFixture(chain, uiFixture);
  let result: typeof withMark = withMark;

  if (isExploreChimpEnabled()) {
    result = applyExploreChimpFixture(withMark, uiFixture);
  }

  if (uiFixture === 'screen') {
    result = attachMobileRumAutomationHooks(result);
    result = attachMobileScreenTransportResync(result);
  }

  if (uiFixture === 'page') {
    result = attachWebRumAutomationHooks(result);
  }

  if (result && result !== test) Object.defineProperty(result, INSTALLED, { value: true });
  return result;
}

/** Same behaviour as {@link installTrueCoverage} — umbrella name for TrueCoverage + ExploreChimp (via env). */
export const installTestChimp = installTrueCoverage;

export { isExploreChimpEnabled };

const DEFAULT_SCREEN_STATE = 'default';

/** Trace-only marker: Playwright `test.step` + console (ExploreChimp-off path for the fixture). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function runTraceOnlyMarkScreenState(test: any, screenName: string, stateName?: string): Promise<void> {
  const screen = String(screenName ?? '').trim();
  if (!screen) {
    return;
  }
  const state =
    stateName != null && String(stateName).trim() !== ''
      ? String(stateName).trim()
      : DEFAULT_SCREEN_STATE;
  const title = `ScreenState: ${screen} | ${state}`;
  await test.step(title, async () => {
    // eslint-disable-next-line no-console
    console.log(`reached ${screen} | ${state}`);
  });
}
