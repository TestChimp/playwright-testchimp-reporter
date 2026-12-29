/**
 * Playwright fixtures: record client-side V8 coverage for every Chromium page a test opens, when
 * code coverage is on (TESTCHIMP_ENABLE_CODE_COVERAGE=1, or the reporter found .testchimp/coverage.json). Other
 * browsers are skipped silently. Runs in repos without coverage set up pay nothing.
 *
 * Capture: CDP Page.frameStartedNavigating + wraps of goto/reload/goBack/goForward and of close + a take at the
 * end of each test. Optional TESTCHIMP_COVERAGE_POLL_MS enables a safety-net poller.
 */
import { mergeRanges, type RecorderResult } from './recorder';
import {
  batchRawDir,
  coverageReadyTimeoutMs,
  isCodeCoverageActive,
  waitForCoverageReady,
  cacheSourceMap,
  markRan,
  writeClientTest,
  readScript,
  type RawClientTest,
} from './raw';
import {
  bounded,
  startTest,
  takeAtTestEnd,
  takeForFixturePage,
  tracking,
  withinBudget,
  attachedFixturePage,
  expectFixturePage,
  watchBrowser,
  watchBrowserType,
  watchContext,
} from '../page-tracking';
import { isMobilePlatform, platformFromTestInfo } from '../project-type';
import { readTestChimpBatchInvocationId } from '../utils';

const functionKey = (f: RecorderResult['hits'][number]['functions'][number]) =>
  `${f.functionName}|${f.ranges[0]?.startOffset}:${f.ranges[0]?.endOffset}`;

/** Linear in the number of functions and ranges: it runs once per page a test opened. */
export function mergeResults(into: RecorderResult, from: RecorderResult): void {
  const seen = new Set(into.seen);
  for (const h of from.seen) if (!seen.has(h)) into.seen.push(h);
  const byHash = new Map(into.hits.map((s) => [s.sourceHash, s]));
  for (const hit of from.hits) {
    const cur = byHash.get(hit.sourceHash);
    if (!cur) {
      into.hits.push(hit);
      byHash.set(hit.sourceHash, hit);
      continue;
    }
    // Prefer longer function lists; counts already max-merged in the recorder.
    const byKey = new Map(cur.functions.map((f) => [functionKey(f), f]));
    for (const f of hit.functions) {
      const existing = byKey.get(functionKey(f));
      if (existing) {
        const before = existing.ranges.map((r) => ({ ...r }));
        mergeRanges(existing.ranges, f.ranges);
        markRan(existing.ranges, before);
        markRan(existing.ranges, f.ranges);
      } else {
        cur.functions.push(f);
        byKey.set(functionKey(f), f);
      }
    }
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
  let metaBuildSha: string | undefined = testInfo[META_BY_TEST];
  let recorded = false;
  // Scripts seen on what was recorded before pages were added: their source maps are waited for as before.
  const before = new Set<string>();
  await Promise.all(
    [...state.pages.values()].map(async (entry) => {
      const sha = await takeAtTestEnd(entry, !metaBuildSha);
      metaBuildSha ??= sha;
      if (entry.recorder) {
        recorded = true;
        const taken = entry.recorder.collect();
        if (entry.page.context() === state.fixtureContext) taken.seen.forEach((hash) => before.add(hash));
        mergeResults(merged, taken);
      }
      if (entry.closed) state.pages.delete(entry.page);
    }),
  );
  if (!batchDir || !recorded) return;
  // The app may be gone by the time the reporter converts the data: keep each script's source map now.
  const awaited: Promise<unknown>[] = [];
  const added: Promise<unknown>[] = [];
  const urls = new Map(merged.hits.map((h) => [h.sourceHash, h.url]));
  for (const hash of merged.seen) {
    const src = readScript(batchDir, hash);
    const url = urls.get(hash);
    if (src && url && /^https?:/i.test(url)) (before.has(hash) ? awaited : added).push(cacheSourceMap(batchDir, url, src));
  }
  await bounded(Promise.all(awaited), 6000);
  // Scripts only added pages ran: within the budget; the fetch carries on in the background.
  if (added.length) await withinBudget(Promise.all(added));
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
  if (!isCodeCoverageActive()) return test;
  const readyTimeoutMs = coverageReadyTimeoutMs();
  return test.extend({
    // Once per worker, before its first test and hooks: wait until the reporter has opened the batch and attached
    // server collectors (Playwright starts tests without awaiting the reporter's onBegin), then watch for pages.
    // It only needs `playwright`, so a run of API tests never launches a browser.
    _testchimpCodeCoverageReady: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({ playwright }: any, use: any, workerInfo: any) => {
        const state = tracking();
        const batchId = readTestChimpBatchInvocationId(workerInfo?.config?.rootDir);
        if (batchId && !(await waitForCoverageReady(batchRawDir(batchId), readyTimeoutMs))) {
          // eslint-disable-next-line no-console
          console.warn(`[TestChimp] code coverage was not ready after ${readyTimeoutMs} ms; tests start anyway and early server calls may not be measured.`);
        }
        state.batchDir = batchId ? batchRawDir(batchId) : undefined;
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
          state.pages.clear();
        }
      },
      { scope: 'worker', auto: true, timeout: readyTimeoutMs + 10_000 },
    ],
    // Runs for every test, with or without the `page` fixture, and ends after `page` and `context` have.
    _testchimpPageTracking: [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async ({ _testchimpCodeCoverageReady }: any, use: any, testInfo: any) => {
        startTest();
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
    // Set up just before the `page` fixture opens its page (dependencies are set up in the order they are named).
    _testchimpFixturePage: async (
      // eslint-disable-next-line no-empty-pattern, @typescript-eslint/no-explicit-any
      {}: any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      use: any,
    ) => {
      expectFixturePage();
      await use(undefined);
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    page: async ({ _testchimpFixturePage, page }: any, use: any, testInfo: any) => {
      if (isMobilePlatform(platformFromTestInfo(testInfo))) {
        await use(page);
        return;
      }
      // The browser and context may predate the worker fixture above (another auto fixture launched them).
      try {
        const browser = page.context().browser?.();
        if (browser) watchBrowser(browser);
        await attachedFixturePage(page);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn(`[TestChimp] code coverage could not attach to a page: ${(e as Error).message}`);
      }
      try {
        await use(page);
      } finally {
        testInfo[META_BY_TEST] = await takeForFixturePage(page);
      }
    },
  });
}
