/**
 * Playwright fixture: records client-side V8 coverage for every Chromium page a test opens, when
 * TESTCHIMP_CODE_COVERAGE=1. Other browsers are skipped silently. Off by default, so normal runs pay nothing.
 */
import { PageCoverageRecorder, type CdpLike } from './recorder';
import {
  batchRawDir,
  isCodeCoverageEnabled,
  writeClientTest,
  writeScriptOnce,
  type RawClientTest,
} from './raw';
import { readTestChimpBatchInvocationId } from '../utils';

const META_SHA = `(() => { const m = document.querySelector('meta[name="testchimp-build-sha"]'); return m ? m.getAttribute('content') : null; })()`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extendWebCodeCoverage(test: any): any {
  if (!isCodeCoverageEnabled()) return test;
  return test.extend({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    page: async ({ page, browserName }: any, use: any, testInfo: any) => {
      const batchId = readTestChimpBatchInvocationId(testInfo?.config?.rootDir);
      if (browserName !== 'chromium' || !batchId) {
        await use(page);
        return;
      }
      const batchDir = batchRawDir(batchId);
      const recorders = new Map<unknown, PageCoverageRecorder>();
      const attach = async (p: any) => {
        if (recorders.has(p)) return;
        try {
          const session = await p.context().newCDPSession(p);
          const rec = new PageCoverageRecorder(session as unknown as CdpLike, {
            onSource: (hash, source) => writeScriptOnce(batchDir, hash, source),
          });
          recorders.set(p, rec);
          await rec.start();
        } catch (e) {
          recorders.delete(p);
          // Never fail a test over coverage.
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] code coverage could not attach to a page: ${(e as Error).message}`);
        }
      };
      const context = page.context();
      const onPage = (p: any) => void attach(p);
      context.on('page', onPage);
      for (const p of context.pages()) await attach(p);
      let metaBuildSha: string | undefined;
      try {
        await use(page);
      } finally {
        context.off('page', onPage);
        try {
          metaBuildSha = (await page.evaluate(META_SHA).catch(() => null)) || undefined;
        } catch {
          metaBuildSha = undefined;
        }
        const snapshots = [];
        for (const rec of recorders.values()) snapshots.push(...(await rec.stop().catch(() => [])));
        const raw: RawClientTest = {
          ref: `${testInfo.testId}_attempt_${testInfo.retry}`,
          testId: testInfo.testId,
          retry: testInfo.retry,
          title: testInfo.titlePath?.join(' › ') ?? testInfo.title,
          metaBuildSha,
          snapshots,
        };
        try {
          writeClientTest(batchDir, raw);
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] code coverage could not write raw coverage: ${(e as Error).message}`);
        }
      }
    },
  });
}
