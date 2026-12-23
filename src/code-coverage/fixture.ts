/**
 * Playwright fixture: records client-side V8 coverage for every Chromium page a test opens, when
 * code coverage is on (TESTCHIMP_ENABLE_CODE_COVERAGE=1, or the reporter found .testchimp/coverage.json). Other browsers
 * are skipped silently. Runs in repos without coverage set up pay nothing.
 *
 * Capture: CDP Page.frameStartedNavigating + wraps of goto/reload/goBack/goForward + final stop take.
 * Optional TESTCHIMP_COVERAGE_POLL_MS enables a safety-net poller.
 */
import { PageCoverageRecorder, type CdpLike, type RecorderResult } from './recorder';
import {
  batchRawDir,
  coveragePollMs,
  coverageReadyTimeoutMs,
  isCodeCoverageActive,
  waitForCoverageReady,
  cacheSourceMap,
  writeClientTest,
  writeInventoryOnce,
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

const NAV_METHODS = ['goto', 'reload', 'goBack', 'goForward'] as const;

/** Flush coverage immediately before Playwright-driven document navigations. */
function wrapPageNavigations(page: any, rec: PageCoverageRecorder): void {
  for (const method of NAV_METHODS) {
    const original = page[method];
    if (typeof original !== 'function') continue;
    page[method] = async (...args: unknown[]) => {
      await bounded(rec.snapshot(), 2000);
      return original.apply(page, args);
    };
  }
}

function mergeResults(into: RecorderResult, from: RecorderResult): void {
  for (const h of from.seen) if (!into.seen.includes(h)) into.seen.push(h);
  const byHash = new Map(into.hits.map((s) => [s.sourceHash, s]));
  for (const hit of from.hits) {
    const cur = byHash.get(hit.sourceHash);
    if (!cur) {
      into.hits.push(hit);
      byHash.set(hit.sourceHash, hit);
      continue;
    }
    // Prefer longer function lists; counts already max-merged in the recorder.
    const seenKeys = new Set(
      cur.functions.map((f) => `${f.functionName}|${f.ranges[0]?.startOffset}:${f.ranges[0]?.endOffset}`),
    );
    for (const f of hit.functions) {
      const k = `${f.functionName}|${f.ranges[0]?.startOffset}:${f.ranges[0]?.endOffset}`;
      if (!seenKeys.has(k)) {
        cur.functions.push(f);
        seenKeys.add(k);
      } else {
        const existing = cur.functions.find(
          (x) => `${x.functionName}|${x.ranges[0]?.startOffset}:${x.ranges[0]?.endOffset}` === k,
        );
        if (existing) {
          for (const r of f.ranges) {
            const er = existing.ranges.find((x) => x.startOffset === r.startOffset && x.endOffset === r.endOffset);
            if (er) er.count = Math.max(er.count, r.count);
            else existing.ranges.push({ ...r });
          }
        }
      }
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extendWebCodeCoverage(test: any): any {
  if (!isCodeCoverageActive()) return test;
  const readyTimeoutMs = coverageReadyTimeoutMs();
  return test.extend({
    // Once per worker, before its first test: wait until the reporter has opened the batch and attached server
    // collectors, because Playwright starts tests without awaiting the reporter's onBegin.
    _testchimpCodeCoverageReady: [
      // eslint-disable-next-line no-empty-pattern, @typescript-eslint/no-explicit-any
      async ({}: any, use: any, workerInfo: any) => {
        const batchId = readTestChimpBatchInvocationId(workerInfo?.config?.rootDir);
        if (batchId && !(await waitForCoverageReady(batchRawDir(batchId), readyTimeoutMs))) {
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] code coverage was not ready after ${readyTimeoutMs} ms; tests start anyway and early server calls may not be measured.`);
        }
        await use(undefined);
      },
      { scope: 'worker', auto: true, timeout: readyTimeoutMs + 10_000 },
    ],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    page: async ({ page, browserName }: any, use: any, testInfo: any) => {
      const batchId = readTestChimpBatchInvocationId(testInfo?.config?.rootDir);
      if (browserName !== 'chromium' || !batchId) {
        await use(page);
        return;
      }
      const batchDir = batchRawDir(batchId);
      const pollMs = coveragePollMs();
      const recorders = new Map<unknown, PageCoverageRecorder>();
      const attach = async (p: any) => {
        if (recorders.has(p)) return;
        try {
          const session = await p.context().newCDPSession(p);
          const rec = new PageCoverageRecorder(session as unknown as CdpLike, {
            pollMs,
            onSource: (hash, source) => writeScriptOnce(batchDir, hash, source),
            onInventory: (hash, script) => writeInventoryOnce(batchDir, hash, script),
          });
          recorders.set(p, rec);
          await bounded(rec.start(), 3000);
          wrapPageNavigations(p, rec);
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
        const merged: RecorderResult = { seen: [], hits: [] };
        for (const rec of recorders.values()) {
          const part = (await bounded(rec.stop(), 5000)) ?? { seen: [], hits: [] };
          mergeResults(merged, part);
        }
        // The app may be gone by the time the reporter converts the data: keep each script's source map now.
        const mapJobs: Promise<unknown>[] = [];
        for (const hash of merged.seen) {
          const src = readScript(batchDir, hash);
          const hit = merged.hits.find((h) => h.sourceHash === hash);
          const url = hit?.url;
          if (src && url && /^https?:/i.test(url)) mapJobs.push(cacheSourceMap(batchDir, url, src));
        }
        await bounded(Promise.all(mapJobs), 6000);
        const raw: RawClientTest = {
          ref: `${testInfo.testId}_attempt_${testInfo.retry}` + (testInfo.repeatEachIndex ? `_r${testInfo.repeatEachIndex}` : ''),
          testId: testInfo.testId,
          retry: testInfo.retry,
          title: testInfo.titlePath?.join(' › ') ?? testInfo.title,
          metaBuildSha,
          seen: merged.seen,
          hits: merged.hits,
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
