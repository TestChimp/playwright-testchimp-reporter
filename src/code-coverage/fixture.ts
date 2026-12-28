/**
 * Playwright fixtures: record client-side V8 coverage for every Chromium page a test opens, when
 * code coverage is on (TESTCHIMP_ENABLE_CODE_COVERAGE=1, or the reporter found .testchimp/coverage.json), and
 * API calls made by those pages when API capture is on. Other browsers are skipped for coverage silently.
 * Runs with both off pay nothing.
 *
 * Capture: CDP Page.frameStartedNavigating + wraps of goto/reload/goBack/goForward and of close + a take at the
 * end of each test. Optional TESTCHIMP_COVERAGE_POLL_MS enables a safety-net poller.
 */
import { type RecorderResult } from './recorder';
import {
  batchRawDir,
  coverageReadyTimeoutMs,
  isCodeCoverageActive,
  waitForCoverageReady,
  cacheSourceMap,
  writeClientTest,
  readScript,
  type RawClientTest,
} from './raw';
import {
  API_COVERAGE_ATTACHMENT_NAME,
  drainApiCoverageInteractions,
  isApiCoverageEnabled,
} from '../api-coverage/capture';
import { bounded, tracking, trackPage, watchBrowser, watchBrowserType, watchContext } from '../page-tracking';
import { isMobilePlatform, platformFromTestInfo } from '../project-type';
import { readTestChimpBatchInvocationId } from '../utils';

const META_SHA = `(() => { const m = document.querySelector('meta[name="testchimp-build-sha"]'); return m ? m.getAttribute('content') : null; })()`;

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

/** `<meta name="testchimp-build-sha">` of the page, when it has one and is still open. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function metaBuildShaOf(page: any): Promise<string | undefined> {
  try {
    return ((await bounded(page.evaluate(META_SHA), 2000)) as string | null | undefined) || undefined;
  } catch {
    return undefined;
  }
}

/** Build sha read by the `page` fixture while its page was open, per test attempt. */
const META_BY_TEST = Symbol.for('testchimp.codeCoverage.metaBuildSha');

/** Takes what the tracked pages did during this test and writes it under this test's name. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function finishTest(testInfo: any): Promise<void> {
  const state = tracking();
  const { batchDir } = state;
  const merged: RecorderResult = { seen: [], hits: [] };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const interactions: any[] = [];
  let metaBuildSha: string | undefined = testInfo[META_BY_TEST];
  let recorded = false;
  await Promise.all(
    [...state.pages.values()].map(async (entry) => {
      await bounded(entry.ready, 4000);
      if (entry.recorder) {
        recorded = true;
        if (!metaBuildSha && !entry.closed) metaBuildSha = await metaBuildShaOf(entry.page);
        mergeResults(merged, (await bounded(entry.recorder.drain(), 5000)) ?? { seen: [], hits: [] });
      }
      if (state.apiCapture) interactions.push(...((await bounded(drainApiCoverageInteractions(entry.page), 5000)) ?? []));
      if (entry.closed) state.pages.delete(entry.page);
    }),
  );
  if (interactions.length) {
    await testInfo.attach(API_COVERAGE_ATTACHMENT_NAME, {
      body: JSON.stringify(interactions),
      contentType: 'application/json',
    });
  }
  if (!batchDir || !recorded) return;
  // The app may be gone by the time the reporter converts the data: keep each script's source map now.
  const mapJobs: Promise<unknown>[] = [];
  for (const hash of merged.seen) {
    const src = readScript(batchDir, hash);
    const url = merged.hits.find((h) => h.sourceHash === hash)?.url;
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extendWebCodeCoverage(test: any): any {
  const coverage = isCodeCoverageActive();
  const apiCapture = isApiCoverageEnabled();
  if (!coverage && !apiCapture) return test;
  const readyTimeoutMs = coverageReadyTimeoutMs();
  return test.extend({
    // Once per worker, before its first test and hooks: wait until the reporter has opened the batch and attached
    // server collectors (Playwright starts tests without awaiting the reporter's onBegin), then watch for pages.
    // It only needs `playwright`, so a run of API tests never launches a browser.
    _testchimpCodeCoverageReady: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({ playwright }: any, use: any, workerInfo: any) => {
        const state = tracking();
        const batchId = coverage ? readTestChimpBatchInvocationId(workerInfo?.config?.rootDir) : undefined;
        if (batchId && !(await waitForCoverageReady(batchRawDir(batchId), readyTimeoutMs))) {
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] code coverage was not ready after ${readyTimeoutMs} ms; tests start anyway and early server calls may not be measured.`);
        }
        state.batchDir = batchId ? batchRawDir(batchId) : undefined;
        state.apiCapture = apiCapture;
        try {
          watchBrowserType(playwright.chromium);
        } catch (e) {
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] Could not watch for new browsers (non-fatal): ${(e as Error).message}`);
        }
        try {
          await use(undefined);
        } finally {
          state.batchDir = undefined;
          state.apiCapture = false;
          state.pages.clear();
        }
      },
      { scope: 'worker', auto: true, timeout: readyTimeoutMs + 10_000 },
    ],
    // Runs for every test, with or without the `page` fixture, and ends after `page` and `context` have.
    _testchimpPageTracking: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({ _testchimpCodeCoverageReady }: any, use: any, testInfo: any) => {
        try {
          await use(undefined);
        } finally {
          if (!isMobilePlatform(platformFromTestInfo(testInfo))) {
            try {
              await finishTest(testInfo);
            } catch (e) {
              // eslint-disable-next-line no-console
              console.warn(`[TestChimp] code coverage could not finish a test (non-fatal): ${(e as Error).message}`);
            }
          }
        }
      },
      { auto: true },
    ],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    page: async ({ page }: any, use: any, testInfo: any) => {
      if (isMobilePlatform(platformFromTestInfo(testInfo))) {
        await use(page);
        return;
      }
      // The browser and context may predate the worker fixture above (another auto fixture launched them).
      try {
        const browser = page.context().browser?.();
        if (browser) watchBrowser(browser);
        await watchContext(page.context());
        await trackPage(page);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn(`[TestChimp] code coverage could not attach to a page: ${(e as Error).message}`);
      }
      try {
        await use(page);
      } finally {
        if (tracking().batchDir) {
          await bounded(tracking().pages.get(page)?.recorder?.snapshot() ?? Promise.resolve(), 2000);
          testInfo[META_BY_TEST] = await metaBuildShaOf(page);
        }
      }
    },
  });
}
