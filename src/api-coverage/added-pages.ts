/**
 * API capture from the contexts, pages, popups and tabs a test opens. Listens on the browser context, so a page
 * is covered from its first request and nothing is waited for when it opens. The `page` fixture's own page keeps
 * its listener in capture.ts.
 *
 * A context belongs to the test that created it, and only that test records from it. Contexts created in
 * `beforeAll`, `afterAll` or a worker fixture belong to no test. State sits under global symbols, so two installed
 * copies of this package share it and no call is recorded twice.
 */
import {
  buildApiCoverageUrlRegex,
  interactionFromResponse,
  instrumentRoutingTarget,
  isApiCoverageEnabled,
  resolveApiCoverageBodyTimeoutMs,
  type ApiOperationInteraction,
} from './capture';
import { isMobilePlatform, platformFromTestInfo } from '../project-type';

/* eslint-disable @typescript-eslint/no-explicit-any */

const MAX_INTERACTIONS = 500;

export type TestCapture = {
  interactions: ApiOperationInteraction[];
  /** Responses being read, with where they came from. */
  pending: Map<Promise<void>, { context: any; page: any }>;
  done: boolean;
  /** Time this test has waited for bodies of added pages. */
  waitedMs: number;
};

type State = {
  byTest: WeakMap<object, TestCapture>;
  testInfo?: () => any;
  /** Playwright does not keep what we read where we expect it: nothing is recorded from added pages. */
  unsupported?: boolean;
};

/** What Playwright calls the hook or test that is running. A name not listed here counts as not understood. */
const RUNNABLE_TYPES = new Set([
  'test', 'beforeAll', 'afterAll', 'beforeEach', 'afterEach', 'slow', 'skip', 'fail', 'fixme', 'teardown',
]);

type Running = { type: string; fixture?: 'test' | 'worker' };

const STATE = Symbol.for('testchimp.addedPageCapture');
/** On a context: the capture of the test that owns it, or null. */
const OWNER = Symbol.for('testchimp.addedPageCapture.owner');

function state(): State {
  const g = globalThis as any;
  return (g[STATE] ??= { byTest: new WeakMap() });
}

export function setTestInfoSource(testInfo: () => any): void {
  state().testInfo = testInfo;
}

export function captureFor(testInfo: object): TestCapture {
  const { byTest } = state();
  let capture = byTest.get(testInfo);
  if (!capture) byTest.set(testInfo, (capture = { interactions: [], pending: new Map(), done: false, waitedMs: 0 }));
  return capture;
}

function currentTestInfo(): any {
  try {
    return state().testInfo?.();
  } catch {
    return undefined;
  }
}

export function currentCapture(): TestCapture | undefined {
  const info = currentTestInfo();
  return info && state().byTest.get(info);
}

/**
 * What runs now: the hook or test, and the scope of the fixture being set up. Playwright has no public way to ask,
 * so this reads what it keeps for timeout messages; newer versions give worker fixtures their own time slot, older
 * ones keep the fixture registrations with the test. Returns why, as text, when that is not there as expected.
 */
function running(testInfo: any): Running | string {
  const manager = testInfo?._timeoutManager;
  if (!manager || typeof manager !== 'object') return 'testInfo._timeoutManager is missing';
  const newer = '_running' in manager;
  if (!newer && !('_fixture' in manager)) return 'the running fixture is not where it is expected';
  const runnable = newer ? manager._running?.runnable : manager._runnable;
  const type: unknown = runnable?.type;
  if (typeof type !== 'string' || !RUNNABLE_TYPES.has(type)) return 'the running hook or test is not described as expected';
  const fixture = newer ? runnable.fixture : manager._fixture;
  if (!fixture) return { type };
  if (typeof fixture.title !== 'string') return 'the running fixture is not described as expected';
  const registrations = testInfo._test?._pool?.registrations;
  const registration =
    registrations?.get?.(fixture.title) ??
    [...(registrations?.values?.() ?? [])].find((r: any) => r.customTitle === fixture.title);
  if (registration) {
    const { scope } = registration;
    return scope === 'test' || scope === 'worker' ? { type, fixture: scope } : 'the scope of a fixture cannot be read';
  }
  // Older versions give worker fixtures no time slot of their own.
  if (!newer) return 'the scope of a fixture cannot be read';
  return { type, fixture: fixture.slot ? 'worker' : 'test' };
}

/** Falls back to what 1.3.2 captured, and says so once in this worker. */
function giveUp(why: string): void {
  if (state().unsupported) return;
  state().unsupported = true;
  // eslint-disable-next-line no-console
  console.warn(
    `[TestChimp] API capture: ${why} in this Playwright version, so only the page and request fixtures are captured, not other pages the test opens.`,
  );
}

/**
 * Called while our own worker fixture is being set up: what is read from Playwright must show a worker fixture,
 * or it cannot be trusted to keep other worker fixtures out.
 */
export function checkWorkerFixtureShows(): void {
  try {
    const seen = running(currentTestInfo());
    if (typeof seen === 'string') giveUp(seen);
    else if (seen.fixture !== 'worker') giveUp('a worker fixture cannot be told from a test fixture');
  } catch {
    giveUp('the running fixture cannot be read');
  }
}

/** Whether what runs now is a `beforeAll`, `afterAll` or worker fixture, or may be one. */
function inSharedSetup(testInfo: any): boolean {
  const seen = running(testInfo);
  if (typeof seen === 'string') {
    giveUp(seen);
    return true;
  }
  return seen.type === 'beforeAll' || seen.type === 'afterAll' || seen.fixture === 'worker';
}

function ownerOf(context: any): TestCapture | null | undefined {
  if (state().unsupported) return null;
  if (context[OWNER] !== undefined) return context[OWNER];
  if (!state().testInfo) return undefined;
  const info = currentTestInfo();
  const owner =
    info && !inSharedSetup(info) && !isMobilePlatform(platformFromTestInfo(info)) ? captureFor(info) : null;
  const trusted = state().unsupported ? null : owner;
  Object.defineProperty(context, OWNER, { configurable: true, value: trusted });
  if (trusted) listen(context, trusted);
  return trusted;
}

function pageOf(request: any): any {
  try {
    return request.frame().page();
  } catch {
    return undefined;
  }
}

function listen(context: any, owner: TestCapture): void {
  if (typeof context.on !== 'function') return;
  if (typeof context.route === 'function' && typeof context.unroute === 'function') instrumentRoutingTarget(context);
  const options = {
    urlRegex: buildApiCoverageUrlRegex(),
    capturePayloads: true,
    bodyTimeoutMs: resolveApiCoverageBodyTimeoutMs(),
  };
  const starts = new WeakMap<object, number>();
  context.on('request', (request: any) => starts.set(request, Date.now()));
  context.on('response', (response: any) => {
    try {
      if (owner.done || state().unsupported) return;
      const request = response.request();
      // A page does not report its service worker's requests, so neither do we.
      if (request.serviceWorker?.()) return;
      const page = pageOf(request);
      // A page with its own capture (the `page` fixture's) reports the call itself.
      if (page?.__testchimpApiCoverageHooked) return;
      const work = interactionFromResponse(response, starts.get(request), options).then((interaction) => {
        if (!interaction || owner.done) return;
        owner.interactions.push(interaction);
        if (owner.interactions.length > MAX_INTERACTIONS) owner.interactions.shift();
      });
      owner.pending.set(work, { context, page });
      void work.finally(() => owner.pending.delete(work));
    } catch {
      /* capture must never throw into the test */
    }
  });
}

/** Records the context if the running test owns it. Never throws, never waits. */
export function observeContext(context: any): void {
  try {
    if (isApiCoverageEnabled() && context) ownerOf(context);
  } catch {
    /* capture is best effort */
  }
}

/** As {@link observeContext}, and notes which of the page's routes are mocks. */
export function observePage(page: any): void {
  try {
    if (!isApiCoverageEnabled()) return;
    if (ownerOf(page.context()) && typeof page.route === 'function') instrumentRoutingTarget(page);
  } catch {
    /* capture is best effort */
  }
}

/** The bodies still being read that `pick` selects; undefined when there is nothing to wait for. */
export function pendingBodies(
  capture: TestCapture,
  pick: (from: { context: any; page: any }) => boolean,
): Promise<unknown> | undefined {
  const work = [...capture.pending].filter(([, from]) => pick(from)).map(([promise]) => promise);
  return work.length ? Promise.allSettled(work) : undefined;
}
