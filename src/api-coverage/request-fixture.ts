import {
  API_COVERAGE_ATTACHMENT_NAME,
  apiCoveragePayloadsEnabled,
  buildApiCoverageUrlRegex,
  isApiCoverageEnabled,
  resolveApiCoverageDrainTimeoutMs,
  toApiCoverageAttachmentBody,
} from './capture';
import { ApiRequestRecorder, installApiRequestHook, setActiveApiRequestRecorder } from './request-capture';

function warn(what: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  // eslint-disable-next-line no-console
  console.warn(`[TestChimp] ${what} (non-fatal): ${msg}`);
}

/**
 * Records calls made through Playwright's API client for each test. Neither fixture depends on
 * `page`, `context` or `browser`, so API-only tests never launch a browser.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extendWebApiRequestCapture(test: any): any {
  if (!isApiCoverageEnabled()) return test;
  return test.extend({
    _testchimpApiRequestHook: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({ playwright }: { playwright: any }, use: any) => {
        try {
          const context = await playwright.request.newContext();
          try {
            if (!installApiRequestHook(context)) {
              warn('Failed to enable API request capture', 'unsupported APIRequestContext');
            }
          } finally {
            await context.dispose();
          }
        } catch (err) {
          warn('Failed to enable API request capture', err);
        }
        await use();
      },
      { scope: 'worker', auto: true },
    ],
    _testchimpApiRequestRecorder: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({}: any, use: any, testInfo: any) => {
        let recorder: ApiRequestRecorder | undefined;
        try {
          recorder = new ApiRequestRecorder({
            urlRegex: buildApiCoverageUrlRegex(),
            capturePayloads: apiCoveragePayloadsEnabled(),
          });
          setActiveApiRequestRecorder(recorder);
        } catch (err) {
          warn('Failed to start API request capture', err);
        }
        try {
          await use(recorder);
        } finally {
          if (recorder) {
            try {
              setActiveApiRequestRecorder(null);
              const interactions = await recorder.finish(resolveApiCoverageDrainTimeoutMs());
              if (interactions.length > 0) {
                await testInfo.attach(API_COVERAGE_ATTACHMENT_NAME, {
                  body: toApiCoverageAttachmentBody(interactions),
                  contentType: 'application/json',
                });
              }
            } catch (err) {
              warn('Failed to attach API request interactions', err);
            }
          }
        }
      },
      { auto: true },
    ],
  });
}
