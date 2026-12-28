/**
 * Follows every page a test opens, not only the `page` fixture, for browser code coverage (Chromium).
 *
 * The public methods of BrowserType, Browser, BrowserContext and Page are wrapped. When recording and the test
 * compete, recording gives way: a page that cannot answer is not waited for, a page the test debugs or measures
 * itself is left alone, and all our waiting on stuck pages is capped per test. All state sits under a global
 * symbol, so two installed copies of this package share it: one page is recorded once, whoever installed first.
 */
import * as vm from 'vm';
import { PageCoverageRecorder, type CdpLike } from './code-coverage/recorder';
import { coveragePollMs, writeInventoryOnce, writeScriptOnce } from './code-coverage/raw';

/* eslint-disable @typescript-eslint/no-explicit-any */

export type TrackedPage = {
  page: any;
  /** False for browsers we do not measure. */
  records: boolean;
  recorder?: PageCoverageRecorder;
  ready: Promise<unknown>;
  closed: boolean;
  /** Reasons a page cannot answer. `dead`: it already failed to, and is not asked again. */
  dead?: boolean;
  crashed?: boolean;
  dialog?: boolean;
  navigation?: unknown;
  /** The test debugs or measures this page itself. */
  aside?: boolean;
  /** The `page` fixture's page: it keeps the waits it had before other pages were recorded. */
  primary?: boolean;
  /** The one wait for the `page` fixture's recorder to start. */
  attaching?: Promise<unknown>;
  /** The `page` fixture has taken everything at its teardown. */
  done?: boolean;
  /** A line has been logged for this page. */
  noted?: boolean;
  /** Ends the waits on this page when it stops being able to answer. */
  interrupts: Set<() => void>;
};

type Tracking = {
  /** Where raw coverage goes; unset when code coverage is off. */
  batchDir?: string;
  pages: Map<any, TrackedPage>;
  /** Pages and contexts left to the test. */
  aside: WeakSet<object>;
  /** Time this test has lost waiting for pages that did not answer. */
  lostMs: number;
  /** Set while the `page` fixture's page is about to be created. */
  primaryNext?: boolean;
};

const STATE = Symbol.for('testchimp.pageTracking');
const WRAPPED = Symbol.for('testchimp.pageTracking.wrapped');
const WATCHED = Symbol.for('testchimp.pageTracking.watched');
const OWN_SESSION = Symbol.for('testchimp.pageTracking.newCDPSession');

/** How long a page may stay silent before it is given up on, and in total per test. */
const PATIENCE_MS = 400;
const LEAST_MS = 20;
/** The waits for the `page` fixture's page, unchanged since before other pages were recorded. */
const PAGE_ATTACH_MS = 3000;
const PAGE_NAVIGATION_MS = 2000;
const PAGE_BUILD_SHA_MS = 2000;
const PAGE_END_MS = 5000;

export function tracking(): Tracking {
  const g = globalThis as any;
  return (g[STATE] ??= { pages: new Map(), aside: new WeakSet(), lostMs: 0 });
}

export function startTest(): void {
  tracking().lostMs = 0;
  tracking().primaryNext = false;
}

/** The next page to be tracked is the `page` fixture's. */
export function expectFixturePage(): void {
  tracking().primaryNext = true;
}

/** For work that does not wait on a page. */
export function bounded<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.catch(() => undefined),
    new Promise<undefined>((r) => {
      timer = setTimeout(() => r(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function unable(entry: TrackedPage): boolean {
  return !!(entry.dead || entry.crashed || entry.dialog || entry.navigation);
}

function note(entry: TrackedPage, why: string): void {
  if (entry.noted) return;
  entry.noted = true;
  // eslint-disable-next-line no-console
  console.warn(`[TestChimp] code coverage: ${why}, so part of a page's browser coverage is missing.`);
}

const NO_ANSWER = 'a page could not answer (dialog, navigation, crash or busy script)';

/**
 * Waits for work that needs the page to answer, unless it cannot. A page that keeps answering is waited for;
 * one that goes silent is dropped after what is left of this test's patience. Never rejects.
 */
async function waitFor(entry: TrackedPage, work: Promise<unknown>, giveUp = true): Promise<void> {
  const done = work.then(
    () => undefined,
    () => undefined,
  );
  if (unable(entry)) return note(entry, NO_ANSWER);
  const state = tracking();
  const limit = Math.max(LEAST_MS, PATIENCE_MS - state.lostMs);
  const since = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interrupt = (): void => undefined;
  const silent = new Promise<void>((resolve) => {
    interrupt = () => {
      note(entry, NO_ANSWER);
      resolve();
    };
    entry.interrupts.add(interrupt);
    const check = () => {
      const quiet = Date.now() - Math.max(since, entry.recorder?.answeredAt ?? 0);
      if (quiet < limit) {
        timer = setTimeout(check, limit - quiet);
        return;
      }
      state.lostMs += limit;
      // A recorder that does start after all was slow on a healthy page: that time is not held against the rest.
      if (!giveUp) void done.then(() => (state.lostMs = Math.max(0, state.lostMs - limit)));
      if (giveUp && !entry.primary && limit >= PATIENCE_MS / 2) entry.dead = true;
      note(entry, NO_ANSWER);
      resolve();
    };
    timer = setTimeout(check, limit);
  });
  await Promise.race([done, silent]);
  clearTimeout(timer);
  entry.interrupts.delete(interrupt);
}

/** Takes the counts of a page and waits for them, when it can answer. */
function take(entry: TrackedPage): Promise<void> | undefined {
  if (!entry.recorder?.hasScripts()) return undefined;
  if (unable(entry)) {
    note(entry, NO_ANSWER);
    return undefined;
  }
  return waitFor(entry, entry.recorder.snapshot());
}

/** The end of a test: what the page has run so far, and optionally its build sha. */
export async function takeAtTestEnd(entry: TrackedPage, withBuildSha: boolean): Promise<string | undefined> {
  if (!entry.records) return undefined;
  if (entry.primary && !entry.closed) {
    const own = entry.recorder;
    if (!own?.recording) return undefined;
    const sha = withBuildSha ? await bounded(own.buildSha(), PAGE_BUILD_SHA_MS) : undefined;
    await bounded(own.snapshot(), PAGE_END_MS);
    return sha;
  }
  if (!entry.closed && !entry.aside) await waitFor(entry, entry.ready, false);
  const recorder = entry.recorder;
  if (!recorder) return undefined;
  if (entry.closed) {
    // Nothing to ask; only what was taken before the close may still be on its way in.
    await bounded(recorder.snapshot(), PATIENCE_MS);
    return undefined;
  }
  if (!recorder.recording) return undefined;
  if (unable(entry)) {
    note(entry, NO_ANSWER);
    return undefined;
  }
  await waitFor(entry, recorder.snapshot());
  if (!withBuildSha || unable(entry)) return undefined;
  let sha: string | undefined;
  await waitFor(
    entry,
    recorder.buildSha().then((value) => (sha = value)),
  );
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

/** Before a context or browser closes. A navigation in flight must end as it would without us, so no waiting. */
function beforeCloseAll(pick: (entry: TrackedPage) => boolean): Promise<unknown> | undefined {
  const closing = entries((e) => !e.done && pick(e));
  if (closing.some((e) => e.navigation)) {
    closing.forEach((e) => note(e, 'a page was closed while navigating'));
    return undefined;
  }
  const waits = closing
    .filter((e) => !unable(e) && (!e.recorder?.recording || e.recorder.hasScripts()))
    .map(async (e) => {
      if (!e.recorder?.recording) await waitFor(e, e.ready, false);
      await take(e);
    });
  return waits.length ? Promise.all(waits) : undefined;
}

/** Before a page closes: ask and go on. Only a page still being attached (a short-lived popup) is waited for. */
function beforePageClose(page: any): Promise<unknown> | undefined {
  const [entry] = entries((e) => e.page === page);
  if (!entry || entry.dead) return undefined;
  if (entry.recorder?.recording) {
    entry.recorder.takeBeforeItCloses();
    return undefined;
  }
  if (unable(entry)) return undefined;
  return waitFor(entry, entry.ready, false).then(() => entry.recorder?.takeBeforeItCloses());
}

const beforeNavigation: Before = (page) => {
  const [entry] = entries((e) => e.page === page);
  if (!entry?.primary) return entry && take(entry);
  return entry.recorder?.hasScripts() ? bounded(entry.recorder.snapshot(), PAGE_NAVIGATION_MS) : undefined;
};

/** The test wants these pages' debugger or counters: hand them over before it starts. */
function standAside(pick: (entry: TrackedPage) => boolean): Promise<unknown> | undefined {
  const handed = [...tracking().pages.values()].filter((e) => e.records && !e.closed && !e.aside && pick(e));
  const waits = handed.map(async (entry) => {
    entry.aside = true;
    note(entry, 'the test debugs or measures a page itself');
    await waitFor(entry, entry.ready, false);
    const recorder = entry.recorder;
    if (!recorder?.recording) return;
    if (!unable(entry)) await waitFor(entry, recorder.snapshot(), false);
    await waitFor(entry, recorder.release(), false);
  });
  return waits.length ? Promise.all(waits) : undefined;
}

function standAsideContext(context: any): Promise<unknown> | undefined {
  tracking().aside.add(context);
  return standAside((e) => e.page.context() === context);
}

/** A CDP session the test opened: step back once it uses the debugger or the profiler. */
function watchSession(target: any, session: any): void {
  if (!target || !session || session[WATCHED]) return;
  session[WATCHED] = true;
  const page = typeof target.context === 'function' ? target : target.page?.();
  if (!page) return;
  wrapMethod(session, 'send', (_session, args) => {
    const method = String(args[0]);
    if (/^(Debugger|DOMDebugger)\./.test(method)) {
      tracking().aside.add(page);
      return standAside((e) => e.page === page);
    }
    return /^Profiler\./.test(method) ? standAsideContext(page.context()) : undefined;
  });
}

export function watchBrowserType(browserType: any): void {
  wrapClass(browserType, {
    launch: { after: (_t, browser) => (watchBrowser(browser), undefined) },
    connect: { after: (_t, browser) => (watchBrowser(browser), undefined) },
    connectOverCDP: { after: (_t, browser) => (watchBrowser(browser), undefined) },
    launchPersistentContext: { after: (_t, context) => watchContext(context) },
  });
}

export function watchBrowser(browser: any): void {
  wrapClass(browser, {
    newContext: { after: (_t, context) => watchContext(context) },
    newPage: { after: (_t, page) => attached(page) },
    close: { before: (b) => beforeCloseAll((e) => e.page.context().browser() === b) },
  });
}

/** Records the context's pages, the ones it has and the ones it gets (popups, new tabs). */
export function watchContext(context: any): Promise<unknown> | undefined {
  if (!context || typeof context.pages !== 'function') return undefined;
  wrapClass(context, {
    // Awaited, so that the first load of the new page is recorded.
    newPage: { after: (_t, page) => attached(page) },
    newCDPSession: { after: (_t, session, args) => (watchSession(args[0], session), undefined) },
    close: { before: (c) => beforeCloseAll((e) => e.page.context() === c) },
  });
  if (!context[WATCHED] && typeof context.on === 'function') {
    context[WATCHED] = true;
    context.on('page', safely((page: any) => (track(page), undefined)));
  }
  return Promise.all(context.pages().map((page: any) => attached(page)));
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

const interrupt = (entry: TrackedPage) => entry.interrupts.forEach((stop) => stop());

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
      onDialog: (open) => {
        entry.dialog = open;
        if (open) interrupt(entry);
      },
    });
    entry.recorder = recorder;
    // Starting a recorder resets counters that pages in the same renderer share (a popup and its opener), so
    // take theirs first, after this page's scripts are known: the counts they return include this page's.
    await recorder.start(() => {
      const others = entries((e) => e !== entry && e.page.context() === context);
      return Promise.all(others.map(take));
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
    interrupt(entry);
  });
  page.on?.('response', (response: any) => settled(response.request()));
  page.on?.('requestfinished', settled);
  page.on?.('requestfailed', settled);
  page.on?.('crash', () => {
    entry.crashed = true;
    interrupt(entry);
  });
  page.on?.('close', () => {
    entry.closed = true;
    entry.recorder?.stopPolling();
  });
}

/** Starts recording a page. Safe to call any number of times; does not wait. */
function track(page: any): TrackedPage | undefined {
  const state = tracking();
  if (!page || !state.batchDir) return undefined;
  const known = state.pages.get(page);
  if (known) return known;
  const context = page.context();
  const aside = state.aside.has(page) || state.aside.has(context);
  const entry: TrackedPage = {
    page,
    records: isChromium(page),
    ready: Promise.resolve(),
    closed: false,
    aside,
    primary: state.primaryNext,
    interrupts: new Set(),
  };
  state.primaryNext = false;
  state.pages.set(page, entry);
  wrapClass(page, {
    goto: { before: beforeNavigation },
    reload: { before: beforeNavigation },
    goBack: { before: beforeNavigation },
    goForward: { before: beforeNavigation },
    close: { before: (p) => beforePageClose(p) },
  });
  if (!entry.records) return entry;
  watchHealth(entry);
  const coverage = page.coverage;
  if (coverage && !coverage[WATCHED]) {
    coverage[WATCHED] = true;
    wrapMethod(coverage, 'startJSCoverage', safely(() => standAsideContext(context)));
  }
  if (!aside) entry.ready = record(entry, state.batchDir);
  return entry;
}

/** Records a page and waits, briefly at most, until its recorder has started. */
export function attached(page: any): Promise<unknown> | undefined {
  const entry = track(page);
  if (!entry?.records || entry.aside) return undefined;
  if (entry.primary) return (entry.attaching ??= bounded(entry.ready, PAGE_ATTACH_MS));
  return waitFor(entry, entry.ready, false);
}

/** The `page` fixture's page: recorded with that fixture's own waits. */
export function attachedFixturePage(page: any): Promise<unknown> | undefined {
  const entry = track(page);
  tracking().primaryNext = false;
  if (entry) entry.primary = true;
  return attached(page);
}
