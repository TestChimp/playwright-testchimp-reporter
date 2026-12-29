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

type State = { byTest: WeakMap<object, TestCapture>; testInfo?: () => any };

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
 * Whether what runs now is a `beforeAll`, `afterAll` or worker fixture. Playwright has no public way to ask, so
 * this reads what it keeps for timeout messages; newer versions give worker fixtures their own time slot, older
 * ones keep the fixture registrations with the test.
 */
function inSharedSetup(testInfo: any): boolean {
  const manager = testInfo?._timeoutManager;
  const running = manager?._running?.runnable;
  const type = (running ?? manager?._runnable)?.type;
  if (type === 'beforeAll' || type === 'afterAll') return true;
  const fixture = running?.fixture ?? manager?._fixture;
  if (!fixture) return false;
  const registrations: Map<string, any> | undefined = testInfo?._test?._pool?.registrations;
  const registration =
    registrations?.get(fixture.title) ?? [...(registrations?.values() ?? [])].find((r) => r.customTitle === fixture.title);
  return registration ? registration.scope === 'worker' : !!fixture.slot;
}

function ownerOf(context: any): TestCapture | null | undefined {
  if (context[OWNER] !== undefined) return context[OWNER];
  if (!state().testInfo) return undefined;
  const info = currentTestInfo();
  const owner =
    info && !inSharedSetup(info) && !isMobilePlatform(platformFromTestInfo(info)) ? captureFor(info) : null;
  Object.defineProperty(context, OWNER, { configurable: true, value: owner });
  if (owner) listen(context, owner);
  return owner;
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
      if (owner.done) return;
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
