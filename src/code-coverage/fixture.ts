/**
 * Playwright fixture: records client-side V8 coverage for every Chromium page a test opens, when
 * TESTCHIMP_CODE_COVERAGE=1. Other browsers are skipped silently. Off by default, so normal runs pay nothing.
 */
import { PageCoverageRecorder, type CdpLike } from './recorder';
import {
  batchRawDir,
  isCodeCoverageActive,
  cacheSourceMap,
  writeClientTest,
  writeScriptOnce,
  readScript,
  type RawClientTest,
} from './raw';
import { readTestChimpBatchInvocationId } from '../utils';

/** Coverage is best-effort: a hung page must never hold up or fail a test. */
function bounded<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.catch(() => undefined),
    new Promise<undefined>((r) => {
      timer = setTimeout(() => r(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const META_SHA = `(() => { const m = document.querySelector('meta[name="testchimp-build-sha"]'); return m ? m.getAttribute('content') : null; })()`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extendWebCodeCoverage(test: any): any {
  if (!isCodeCoverageActive()) return test;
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
          await bounded(rec.start(), 3000);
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
          metaBuildSha = ((await bounded(page.evaluate(META_SHA), 2000)) as string | null | undefined) || undefined;
        } catch {
          metaBuildSha = undefined;
        }
        const snapshots = [];
        for (const rec of recorders.values()) snapshots.push(...((await bounded(rec.stop(), 5000)) ?? []));
        // The app may be gone by the time the reporter converts the data: keep each script's source map now.
        const mapJobs: Promise<unknown>[] = [];
        for (const snap of snapshots) {
          for (const sc of snap.scripts) {
            const src = /^https?:/i.test(sc.url) ? readScript(batchDir, sc.sourceHash) : undefined;
            if (src) mapJobs.push(cacheSourceMap(batchDir, sc.url, src));
          }
        }
        await bounded(Promise.all(mapJobs), 6000);
        const raw: RawClientTest = {
          ref: `${testInfo.testId}_attempt_${testInfo.retry}` + (testInfo.repeatEachIndex ? `_r${testInfo.repeatEachIndex}` : ''),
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
