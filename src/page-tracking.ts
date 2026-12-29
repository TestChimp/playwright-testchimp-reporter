/**
 * Follows every page a test opens, not only the `page` fixture, for browser code coverage (Chromium).
 *
 * The public methods of BrowserType, Browser, BrowserContext and Page are wrapped. One rule decides the waits:
 * what was recorded before (the `page` fixture's page, and the tabs and popups of its context) keeps the waits it
 * had then; everything added since is best effort, within one budget of waiting per test. All state sits under a
 * global symbol, so two installed copies of this package share it: one page is recorded once.
 *
 * API capture (api-coverage/added-pages.ts) hangs off the same wraps, with or without code coverage.
 */
import * as vm from 'vm';
import { PageCoverageRecorder, type CdpLike } from './code-coverage/recorder';
import { coveragePollMs, writeInventoryOnce, writeScriptOnce } from './code-coverage/raw';
import { currentCapture, observeContext, observePage, pendingBodies } from './api-coverage/added-pages';
import { isApiCoverageEnabled } from './api-coverage/capture';

/* eslint-disable @typescript-eslint/no-explicit-any */

export type TrackedPage = {
  page: any;
  /** False for browsers we do not measure. */
  records: boolean;
  recorder?: PageCoverageRecorder;
  ready: Promise<unknown>;
  closed: boolean;
  /** Reasons not to wait on an added page. `dead`: it crashed, or already failed to answer. */
  dead?: boolean;
  dialog?: boolean;
  navigation?: unknown;
  /** An added page left to the test, which debugs or measures it. */
  aside?: boolean;
  /** The `page` fixture's page. */
  primary?: boolean;
  /** The one wait for the `page` fixture's page to start recording. */
  attaching?: Promise<unknown>;
  /** Taken at the `page` fixture's teardown in this test. */
  done?: boolean;
};

type Tracking = {
  /** Where raw coverage goes; unset when code coverage is off. */
  batchDir?: string;
  pages: Map<any, TrackedPage>;
  /** Contexts whose coverage the test measures itself. */
  measured: WeakSet<object>;
  /** Pages the test debugs itself. */
  debugged: WeakSet<object>;
  /** The context of this test's `page` fixture, once it has its page. */
  fixtureContext?: object;
  /** Set while the `page` fixture's page is about to be created. */
  primaryNext?: boolean;
  /** Waiting on added pages in this test: time used up, waits in progress, and since when. */
  spentMs: number;
  waiting: number;
  waitingSince: number;
  /** This test's line has been logged. */
  noted?: boolean;
};

const STATE = Symbol.for('testchimp.pageTracking');
const WRAPPED = Symbol.for('testchimp.pageTracking.wrapped');
const WATCHED = Symbol.for('testchimp.pageTracking.watched');
const OWN_SESSION = Symbol.for('testchimp.pageTracking.newCDPSession');

/** All the waiting one test may do for pages added since the `page` fixture's context. */
const BUDGET_MS = 500;
/** Of that, what waiting for API bodies may use while code coverage needs the rest. */
const CAPTURE_WITH_COVERAGE_MS = 250;
/** A page that used up this much of a wait without answering is not asked again. */
const SILENT_MS = 200;
/** The waits for what was recorded before, unchanged. */
const PAGE_ATTACH_MS = 3000;
const PAGE_NAVIGATION_MS = 2000;
const PAGE_BUILD_SHA_MS = 2000;
const PAGE_END_MS = 5000;

export function tracking(): Tracking {
  const g = globalThis as any;
  return (g[STATE] ??= {
    pages: new Map(),
    measured: new WeakSet(),
    debugged: new WeakSet(),
    spentMs: 0,
    waiting: 0,
    waitingSince: 0,
  });
}

export function startTest(): void {
  const state = tracking();
  state.spentMs = 0;
  state.noted = false;
  state.primaryNext = false;
  state.fixtureContext = undefined;
  state.pages.forEach((entry) => (entry.done = false));
}

/** A new test, for runs without code coverage, where `startTest` is not called. */
export function resetBudget(): void {
  tracking().spentMs = 0;
}

/** The next page to be tracked is the `page` fixture's. */
export function expectFixturePage(): void {
  tracking().primaryNext = true;
}

export function bounded<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.catch(() => undefined),
    new Promise<undefined>((r) => {
      timer = setTimeout(() => r(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Waits for added work out of what is left of this test's budget; the work goes on either way. False if it was
 * not finished in time. Waits that overlap count once.
 */
export async function withinBudget(work: Promise<unknown>): Promise<boolean> {
  const state = tracking();
  const done = work.then(
    () => true,
    () => true,
  );
  const used = state.spentMs + (state.waiting ? Date.now() - state.waitingSince : 0);
  if (state.waiting++ === 0) state.waitingSince = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    done,
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, BUDGET_MS - used));
    }),
  ]);
  clearTimeout(timer);
  if (--state.waiting === 0) state.spentMs += Date.now() - state.waitingSince;
  return finished;
}

/**
 * Before something closes: waits, within the budget, for the API bodies still being read from it. Undefined when
 * there are none, so that the call is not put off.
 */
export function captureWait(pick: (from: { context: any; page: any }) => boolean): Promise<unknown> | undefined {
  const capture = currentCapture();
  const work = capture && pendingBodies(capture, pick);
  if (!work) return undefined;
  const left = (tracking().batchDir ? CAPTURE_WITH_COVERAGE_MS : BUDGET_MS) - capture.waitedMs;
  if (left <= 0) return undefined;
  const since = Date.now();
  return withinBudget(bounded(work, left)).then(() => {
    capture.waitedMs += Date.now() - since;
  });
}

const both = (a: Promise<unknown> | undefined, b: Promise<unknown> | undefined): Promise<unknown> | undefined =>
  a && b ? Promise.all([a, b]) : (a ?? b);

function note(why: string): void {
  const state = tracking();
  if (state.noted) return;
  state.noted = true;
  // eslint-disable-next-line no-console
  console.warn(`[TestChimp] code coverage: ${why}, so part of the browser coverage is missing.`);
}

const NO_ANSWER = 'a page the test opened could not be waited for';
const OWN_USE = 'the test debugs or measures a page itself';

const unable = (entry: TrackedPage): boolean => !!(entry.dead || entry.dialog || entry.navigation);

/** Recorded before pages were added: the `page` fixture's page, and the tabs and popups of its context. */
const recordedBefore = (entry: TrackedPage): boolean =>
  !!entry.primary || entry.page.context() === tracking().fixtureContext;

/** Asks something of an added page, if it can answer, within the budget. */
async function ask(entry: TrackedPage, work: () => Promise<unknown>): Promise<void> {
  if (unable(entry)) return note(NO_ANSWER);
  const since = Date.now();
  if (await withinBudget(work())) return;
  if (Date.now() - since >= SILENT_MS) entry.dead = true;
  note(NO_ANSWER);
}

/** The `page` fixture's teardown: everything recorded before is taken with the waits it had before. */
export async function takeForFixturePage(page: any): Promise<string | undefined> {
  const state = tracking();
  const own = state.pages.get(page);
  if (!own) return undefined;
  const sha =
    own.recorder?.recording && !own.closed ? await bounded(own.recorder.buildSha(), PAGE_BUILD_SHA_MS) : undefined;
  const context = page.context();
  const theirs = [...state.pages.values()].filter((e) => !e.aside && e.recorder && e.page.context() === context);
  await Promise.all(
    theirs.map(async (entry) => {
      await bounded(entry.recorder!.snapshot(), PAGE_END_MS);
      entry.done = true;
    }),
  );
  return sha;
}

/** The end of a test, for pages the `page` fixture's teardown did not take. */
export async function takeAtTestEnd(entry: TrackedPage, withBuildSha: boolean): Promise<string | undefined> {
  if (!entry.records || entry.done) return undefined;
  // A closed page has nothing to be asked; what was taken before it closed may still be on its way in.
  if (entry.closed) {
    if (entry.recorder) await withinBudget(entry.recorder.snapshot());
    return undefined;
  }
  if (entry.aside) return undefined;
  // A dialog opened while the recorder was starting keeps it from finishing: waiting would cost every later test
  // the whole budget while the page stays open.
  if (entry.dialog && !entry.recorder?.recording) {
    note(NO_ANSWER);
    return undefined;
  }
  await withinBudget(entry.ready);
  const recorder = entry.recorder;
  if (!recorder?.recording) return undefined;
  await ask(entry, () => recorder.snapshot());
  if (!withBuildSha || unable(entry)) return undefined;
  let sha: string | undefined;
  await ask(entry, () => recorder.buildSha().then((value) => (sha = value)));
  return sha;
}

type Before = (target: any, args: ArrayLike<any>) => Promise<unknown> | undefined;
type After = (target: any, result: any, args: ArrayLike<any>) => Promise<unknown> | undefined;
type Wrap = (original: any, before?: Before, after?: After) => any;
let wrap: Wrap | undefined;

function getWrap(): Wrap {
  // Playwright ignores `node:` frames when it looks for the caller of an API step, so the step keeps pointing
  // at the line in the user's file. The original is called in the caller's own tick whenever there is nothing
  // to wait for first, so that this also holds for a promise the test awaits later.
  return (wrap ??= vm.runInThisContext(
    `(function (original, before, after) {
      return function () {
        const args = arguments;
        const first = before && before(this, args);
        if (first) {
          return (async () => {
            await first;
            const result = await original.apply(this, args);
            const then = after && after(this, result, args);
            if (then) await then;
            return result;
          })();
        }
        const started = original.apply(this, args);
        if (!after) return started;
        return (async () => {
          const result = await started;
          const then = after(this, result, args);
          if (then) await then;
          return result;
        })();
      };
    })`,
    { filename: 'node:testchimp/page-tracking' },
  ) as Wrap);
}

/** Runs a hook so that nothing in it can reach the caller. */
function safely<A extends unknown[]>(hook: (...args: A) => Promise<unknown> | undefined) {
  return (...args: A): Promise<unknown> | undefined => {
    try {
      return hook(...args)?.catch(() => undefined);
    } catch {
      return undefined;
    }
  };
}

function wrapMethod(target: any, name: string, before?: Before, after?: After): void {
  const original = target[name];
  if (typeof original !== 'function') return;
  target[name] = getWrap()(original, before && safely(before), after && safely(after));
}

/** Wraps the listed methods on the object's class, once per process. */
function wrapClass(instance: any, methods: Record<string, { before?: Before; after?: After }>): void {
  const proto = instance && Object.getPrototypeOf(instance);
  if (!proto || proto === Object.prototype || Object.prototype.hasOwnProperty.call(proto, WRAPPED)) return;
  Object.defineProperty(proto, WRAPPED, { value: true });
  if (methods.newCDPSession) proto[OWN_SESSION] = proto.newCDPSession;
  for (const [name, hooks] of Object.entries(methods)) wrapMethod(proto, name, hooks.before, hooks.after);
}

const entries = (pick: (entry: TrackedPage) => boolean): TrackedPage[] =>
  [...tracking().pages.values()].filter((e) => e.records && !e.closed && !e.aside && pick(e));

/** Before a context or browser closes. A page that is navigating is left alone, the others are taken. */
function beforeCloseAll(pick: (entry: TrackedPage) => boolean): Promise<unknown> | undefined {
  const waits = entries((e) => !e.done && pick(e))
    .filter((e) => {
      if (unable(e)) {
        note(NO_ANSWER);
        return false;
      }
      return !e.recorder?.recording || e.recorder.hasScripts();
    })
    .map(async (e) => {
      if (!e.recorder?.recording) await withinBudget(e.ready);
      const recorder = e.recorder;
      if (recorder?.hasScripts()) await ask(e, () => recorder.snapshot());
    });
  return waits.length ? Promise.all(waits) : undefined;
}

/** Before a page closes: ask and go on. Only a page still being attached (a short-lived popup) is waited for. */
function beforePageClose(page: any): Promise<unknown> | undefined {
  const [entry] = entries((e) => e.page === page);
  // A take here would reset the counts the test is collecting itself.
  if (!entry || entry.dead || tracking().measured.has(page.context())) return undefined;
  if (entry.recorder?.recording) {
    entry.recorder.takeBeforeItCloses();
    return undefined;
  }
  if (unable(entry)) return undefined;
  return withinBudget(entry.ready).then(() => entry.recorder?.takeBeforeItCloses());
}

const beforeNavigation: Before = (page) => {
  const [entry] = entries((e) => e.page === page);
  const recorder = entry?.recorder;
  if (!recorder?.hasScripts()) return undefined;
  if (recordedBefore(entry)) return bounded(recorder.snapshot(), PAGE_NAVIGATION_MS);
  return ask(entry, () => recorder.snapshot());
};

/** Leaves added pages to the test, which wants their debugger or counters, before it starts. */
function standAside(pick: (entry: TrackedPage) => boolean): Promise<unknown> | undefined {
  const handed = entries((e) => !recordedBefore(e) && pick(e));
  const waits = handed.map(async (entry) => {
    entry.aside = true;
    note(OWN_USE);
    await withinBudget(entry.ready);
    const recorder = entry.recorder;
    if (!recorder?.recording) return;
    if (!unable(entry)) await ask(entry, () => recorder.snapshot());
    await withinBudget(recorder.release());
  });
  return waits.length ? Promise.all(waits) : undefined;
}

/** The test collects coverage in this context: nothing we added may reset its counts. */
function measures(context: any): Promise<unknown> | undefined {
  tracking().measured.add(context);
  return standAside((e) => e.page.context() === context);
}

function debugs(page: any): Promise<unknown> | undefined {
  tracking().debugged.add(page);
  const entry = tracking().pages.get(page);
  if (entry?.recorder) entry.recorder.leavePauses = true;
  return standAside((e) => e.page === page);
}

/** A CDP session the test opened: watch for it using the debugger or the profiler. */
function watchSession(target: any, session: any): void {
  if (!target || !session || session[WATCHED]) return;
  session[WATCHED] = true;
  const page = typeof target.context === 'function' ? target : target.page?.();
  if (!page) return;
  wrapMethod(session, 'send', (_session, args) => {
    const method = String(args[0]);
    if (/^(Debugger|DOMDebugger)\./.test(method)) return debugs(page);
    return /^Profiler\./.test(method) ? measures(page.context()) : undefined;
  });
}

export function watchBrowserType(browserType: any): void {
  wrapClass(browserType, {
    launch: { after: (_t, browser) => (watchBrowser(browser), undefined) },
    connect: { after: (_t, browser) => (watchBrowser(browser), browser?.contexts?.().forEach(observeContext), undefined) },
    connectOverCDP: {
      after: (_t, browser) => (watchBrowser(browser), browser?.contexts?.().forEach(observeContext), undefined),
    },
    launchPersistentContext: { after: (_t, context) => attachedAll(context) },
  });
}

export function watchBrowser(browser: any): void {
  wrapClass(browser, {
    newContext: { after: (_t, context) => attachedAll(context) },
    newPage: { after: (_t, page) => attached(page) },
    close: {
      before: (b) =>
        both(
          beforeCloseAll((e) => e.page.context().browser() === b),
          captureWait((from) => from.context.browser() === b),
        ),
    },
  });
}

/** Records the context's pages, the ones it has and the ones it gets (popups, new tabs). Does not wait. */
export function watchContext(context: any): void {
  if (!context || typeof context.pages !== 'function') return;
  observeContext(context);
  wrapClass(context, {
    // Awaited, so that the first load of the new page is recorded.
    newPage: { after: (_t, page) => attached(page) },
    newCDPSession: { after: (_t, session, args) => (watchSession(args[0], session), undefined) },
    close: {
      before: (c) => both(beforeCloseAll((e) => e.page.context() === c), captureWait((from) => from.context === c)),
    },
  });
  if (!context[WATCHED] && typeof context.on === 'function') {
    context[WATCHED] = true;
    context.on('page', safely((page: any) => (track(page), undefined)));
  }
  context.pages().forEach((page: any) => track(page));
}

/** Watches a context the test has just got, and waits within the budget for its pages. */
function attachedAll(context: any): Promise<unknown> | undefined {
  watchContext(context);
  const pages: any[] = context?.pages?.() ?? [];
  return pages.length ? Promise.all(pages.map((page) => attached(page))) : undefined;
}

/** Other pages' recorders, for a script the taking page does not know (see RecorderOptions.resolveElsewhere). */
async function resolveElsewhere(self: TrackedPage, scriptId: string, url: string): Promise<string | undefined> {
  for (const entry of tracking().pages.values()) {
    if (entry === self) continue;
    const hash = await entry.recorder?.hashFor(scriptId, url);
    if (hash) return hash;
  }
  return undefined;
}

function isChromium(page: any): boolean {
  const name = page.context().browser?.()?.browserType?.().name?.();
  return !name || name === 'chromium';
}

async function record(entry: TrackedPage, batchDir: string): Promise<void> {
  const { page } = entry;
  try {
    const context = page.context();
    const session = await (context[OWN_SESSION] ?? context.newCDPSession).call(context, page);
    if (entry.aside) {
      await session.detach();
      return;
    }
    const recorder = new PageCoverageRecorder(session as unknown as CdpLike, {
      pollMs: coveragePollMs(),
      onSource: (hash, source) => writeScriptOnce(batchDir, hash, source),
      onInventory: (hash, script) => writeInventoryOnce(batchDir, hash, script),
      resolveElsewhere: (scriptId, url) => resolveElsewhere(entry, scriptId, url),
      onDialog: (open) => (entry.dialog = open),
    });
    recorder.leavePauses = tracking().debugged.has(page);
    entry.recorder = recorder;
    // Starting a recorder resets counters that pages in the same renderer share (a popup and its opener), so
    // take theirs first, after this page's scripts are known: the counts they return include this page's.
    await recorder.start(() => {
      // Unless the test collects coverage here: these takes would reset its counts.
      if (tracking().measured.has(context)) return undefined;
      const others = entries((e) => e !== entry && e.page.context() === context && !unable(e));
      const takes = others.map((e) => e.recorder?.snapshot());
      return bounded(Promise.all(takes), BUDGET_MS);
    });
    if (entry.aside) await recorder.release();
  } catch (e) {
    // A page that closed while we attached (a short-lived popup) has nothing to warn about.
    if (page.isClosed?.()) return;
    // Never fail a test over coverage.
    // eslint-disable-next-line no-console
    console.warn(`[TestChimp] code coverage could not attach to a page: ${(e as Error).message}`);
  }
}

/** Notices what stops a page from answering. No dialog listener: that would stop Playwright dismissing them. */
function watchHealth(entry: TrackedPage): void {
  const { page } = entry;
  const settled = (request: unknown) => {
    if (entry.navigation === request) entry.navigation = undefined;
  };
  page.on?.('request', (request: any) => {
    try {
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    } catch {
      return;
    }
    entry.navigation = request;
  });
  page.on?.('response', (response: any) => settled(response.request()));
  page.on?.('requestfinished', settled);
  page.on?.('requestfailed', settled);
  page.on?.('crash', () => (entry.dead = true));
  page.on?.('close', () => {
    entry.closed = true;
    entry.recorder?.stopPolling();
  });
}

function wrapPage(page: any): void {
  wrapClass(page, {
    goto: { before: beforeNavigation },
    reload: { before: beforeNavigation },
    goBack: { before: beforeNavigation },
    goForward: { before: beforeNavigation },
    close: { before: (p) => both(beforePageClose(p), captureWait((from) => from.page === p)) },
  });
}

/** Starts recording a page. Safe to call any number of times; does not wait. */
function track(page: any): TrackedPage | undefined {
  const state = tracking();
  if (!page) return undefined;
  if (isApiCoverageEnabled()) {
    observePage(page);
    wrapPage(page);
  }
  if (!state.batchDir) return undefined;
  const known = state.pages.get(page);
  if (known) return known;
  const context = page.context();
  const primary = state.primaryNext;
  state.primaryNext = false;
  const added = !primary && context !== state.fixtureContext;
  const entry: TrackedPage = {
    page,
    records: isChromium(page),
    ready: Promise.resolve(),
    closed: false,
    aside: added && (state.measured.has(context) || state.debugged.has(page)),
    primary,
  };
  state.pages.set(page, entry);
  wrapPage(page);
  if (!entry.records) return entry;
  watchHealth(entry);
  const coverage = page.coverage;
  if (coverage && !coverage[WATCHED]) {
    coverage[WATCHED] = true;
    wrapMethod(coverage, 'startJSCoverage', safely(() => measures(context)));
  }
  if (!entry.aside) entry.ready = record(entry, state.batchDir);
  return entry;
}

/** Records a page the test has just opened and waits, within the budget, until its recorder has started. */
export function attached(page: any): Promise<unknown> | undefined {
  const entry = track(page);
  if (!entry?.records || entry.aside) return undefined;
  if (entry.primary) return (entry.attaching ??= bounded(entry.ready, PAGE_ATTACH_MS));
  return withinBudget(entry.ready).then((started) => {
    if (!started) note(NO_ANSWER);
  });
}

/** The `page` fixture's page and the pages its context already has: recorded with the waits they had before. */
export async function attachedFixturePage(page: any): Promise<void> {
  const state = tracking();
  const context = page.context();
  state.fixtureContext = context;
  watchContext(context);
  const own = track(page);
  state.primaryNext = false;
  if (!own?.records) return;
  own.primary = true;
  await attached(page);
  const others = context.pages().filter((p: any) => p !== page);
  if (others.length) await bounded(Promise.all(others.map((p: any) => track(p)?.ready)), PAGE_ATTACH_MS);
}
