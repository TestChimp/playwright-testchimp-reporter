import { captureFor, checkWorkerFixtureShows, setTestInfoSource, type TestCapture } from './added-pages';
import { API_COVERAGE_ATTACHMENT_NAME, isApiCoverageEnabled, toApiCoverageAttachmentBody } from './capture';
import { captureWait, resetBudget, watchBrowserType } from '../page-tracking';

function warn(what: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  // eslint-disable-next-line no-console
  console.warn(`[TestChimp] ${what} (non-fatal): ${msg}`);
}

/**
 * Records calls from the pages each test opens. Neither fixture depends on `page`, `context` or `browser`, so
 * API-only tests never launch a browser.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extendWebAddedPageCapture(test: any): any {
  if (!isApiCoverageEnabled()) return test;
  return test.extend({
    _testchimpApiPagesWatch: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({ playwright }: { playwright: any }, use: any) => {
        try {
          setTestInfoSource(() => test.info());
          checkWorkerFixtureShows();
          // Every browser type shares one class, so this covers Firefox and WebKit too.
          watchBrowserType(playwright.chromium);
        } catch (err) {
          warn('Failed to watch for pages the test opens', err);
        }
        await use();
      },
      { scope: 'worker', auto: true },
    ],
    _testchimpApiPages: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({ _testchimpApiPagesWatch }: any, use: any, testInfo: any) => {
        let capture: TestCapture | undefined;
        try {
          resetBudget();
          capture = captureFor(testInfo);
        } catch (err) {
          warn('Failed to start API capture for pages the test opens', err);
        }
        try {
          await use(undefined);
        } finally {
          if (capture) {
            try {
              await captureWait(() => true);
              capture.done = true;
              capture.pending.clear();
              const interactions = capture.interactions.splice(0);
              if (interactions.length > 0) {
                await testInfo.attach(API_COVERAGE_ATTACHMENT_NAME, {
                  body: toApiCoverageAttachmentBody(interactions),
                  contentType: 'application/json',
                });
              }
            } catch (err) {
              warn('Failed to attach API interactions of pages the test opened', err);
            }
          }
        }
      },
      { auto: true },
    ],
  });
}
