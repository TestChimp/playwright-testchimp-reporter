/**
 * Follows every page a test opens, not only the `page` fixture: browser code coverage (Chromium) and API capture.
 *
 * The public methods of BrowserType, Browser, BrowserContext and Page are wrapped. A wrapper calls the original
 * first (or, before a close, takes the coverage first), and our part is bounded and never throws, so it cannot fail
 * the test. All state sits under a global symbol, so two installed copies of this package share it: one page is
 * recorded once, whoever installed first.
 */
import * as vm from 'vm';
import { apiCoveragePayloadsEnabled, attachApiCoverageCapture, buildApiCoverageUrlRegex } from './api-coverage/capture';
import { PageCoverageRecorder, type CdpLike } from './code-coverage/recorder';
import { coveragePollMs, writeInventoryOnce, writeScriptOnce } from './code-coverage/raw';

/* eslint-disable @typescript-eslint/no-explicit-any */

export type TrackedPage = {
  page: any;
  recorder?: PageCoverageRecorder;
  ready: Promise<unknown>;
  closed: boolean;
};

type Tracking = {
  /** Where raw coverage goes; unset when code coverage is off. */
  batchDir?: string;
  apiCapture: boolean;
  pages: Map<any, TrackedPage>;
};

const STATE = Symbol.for('testchimp.pageTracking');
const WRAPPED = Symbol.for('testchimp.pageTracking.wrapped');
const WATCHED = Symbol.for('testchimp.pageTracking.watched');

export function tracking(): Tracking {
  const g = globalThis as any;
  return (g[STATE] ??= { apiCapture: false, pages: new Map() });
}

/** Coverage is best-effort: a hung page must never hold up or fail a test. */
export function bounded<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.catch(() => undefined),
    new Promise<undefined>((r) => {
      timer = setTimeout(() => r(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

type Before = (target: any) => Promise<unknown> | undefined;
type After = (target: any, result: any) => Promise<unknown> | undefined;
type Wrap = (original: any, before?: Before, after?: After) => any;
let wrap: Wrap | undefined;

function getWrap(): Wrap {
  // Playwright ignores `node:` frames when it looks for the caller of an API step, so the step keeps
  // pointing at the line in the user's file.
  return (wrap ??= vm.runInThisContext(
    `(function (original, before, after) {
      return async function () {
        const first = before && before(this);
        if (first) await first;
        const result = await original.apply(this, arguments);
        const then = after && after(this, result);
        if (then) await then;
        return result;
      };
    })`,
    { filename: 'node:testchimp/page-tracking' }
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

function wrapMethod(proto: any, name: string, before?: Before, after?: After): void {
  const original = proto[name];
  if (typeof original !== 'function') return;
  proto[name] = getWrap()(original, before && safely(before), after && safely(after));
}

/** Wraps the listed methods on the object's class, once per process. */
function wrapClass(instance: any, methods: Record<string, { before?: Before; after?: After }>): void {
  const proto = instance && Object.getPrototypeOf(instance);
  if (!proto || proto === Object.prototype || Object.prototype.hasOwnProperty.call(proto, WRAPPED)) return;
  Object.defineProperty(proto, WRAPPED, { value: true });
  for (const [name, hooks] of Object.entries(methods)) wrapMethod(proto, name, hooks.before, hooks.after);
}

/** Takes the counts of these pages now: they are about to close, or a new recorder is about to reset them. */
function takeNow(pick: (entry: TrackedPage) => boolean): Promise<unknown> | undefined {
  const takes: Promise<unknown>[] = [];
  for (const entry of tracking().pages.values()) {
    if (entry.recorder && !entry.closed && pick(entry)) takes.push(entry.recorder.snapshot());
  }
  return takes.length ? bounded(Promise.all(takes), 2000) : undefined;
}

/** Before a close: a recorder that is still starting (a short-lived popup) is given the time to finish first. */
function takeBeforeClose(pick: (entry: TrackedPage) => boolean): Promise<unknown> | undefined {
  const closing = [...tracking().pages.values()].filter((e) => !e.closed && pick(e));
  if (!closing.length) return undefined;
  return bounded(Promise.all(closing.map((e) => e.ready)), 2000).then(() => takeNow(pick));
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
    newPage: { after: (_t, page) => trackPage(page) },
    close: { before: (b) => takeBeforeClose((e) => e.page.context().browser() === b) },
  });
}

/** Records the context's pages, the ones it has and the ones it gets (popups, new tabs). */
export function watchContext(context: any): Promise<unknown> | undefined {
  if (!context || typeof context.pages !== 'function') return undefined;
  wrapClass(context, {
    // Awaited, so that the first load of the new page is recorded.
    newPage: { after: (_t, page) => trackPage(page) },
    close: { before: (c) => takeBeforeClose((e) => e.page.context() === c) },
  });
  if (!context[WATCHED] && typeof context.on === 'function') {
    context[WATCHED] = true;
    context.on('page', safely((page: any) => trackPage(page)));
  }
  return Promise.all(context.pages().map((page: any) => trackPage(page)));
}

const NAV_METHODS = ['goto', 'reload', 'goBack', 'goForward'] as const;

/** Flush coverage immediately before Playwright-driven document navigations. */
function wrapPageNavigations(page: any, recorder: PageCoverageRecorder): void {
  for (const method of NAV_METHODS) {
    wrapMethod(page, method, () => bounded(recorder.snapshot(), 2000));
  }
}

/** Other pages' debuggers, for a script the taking page does not know (see RecorderOptions.resolveElsewhere). */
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
    const session = await page.context().newCDPSession(page);
    const recorder = new PageCoverageRecorder(session as unknown as CdpLike, {
      pollMs: coveragePollMs(),
      onSource: (hash, source) => writeScriptOnce(batchDir, hash, source),
      onInventory: (hash, script) => writeInventoryOnce(batchDir, hash, script),
      resolveElsewhere: (scriptId, url) => resolveElsewhere(entry, scriptId, url),
    });
    entry.recorder = recorder;
    // Starting a recorder resets counters that pages in the same renderer share (a popup and its opener), so
    // take theirs first, after this page's scripts are known: the counts they return include this page's.
    await bounded(recorder.start(() => takeNow((other) => other !== entry)), 3000);
    wrapPageNavigations(page, recorder);
  } catch (e) {
    // A page that closed while we attached (a short-lived popup) has nothing to warn about.
    if (page.isClosed?.()) return;
    // Never fail a test over coverage.
    // eslint-disable-next-line no-console
    console.warn(`[TestChimp] code coverage could not attach to a page: ${(e as Error).message}`);
  }
}

/** Starts recording a page. Safe to call any number of times; resolves when the recorder has started. */
export function trackPage(page: any): Promise<unknown> | undefined {
  const state = tracking();
  if (!page || (!state.batchDir && !state.apiCapture)) return undefined;
  const known = state.pages.get(page);
  if (known) return known.ready;
  const entry: TrackedPage = { page, ready: Promise.resolve(), closed: false };
  state.pages.set(page, entry);
  page.on?.('close', () => {
    entry.closed = true;
  });
  wrapClass(page, { close: { before: (p) => takeBeforeClose((e) => e.page === p) } });
  if (state.apiCapture) {
    try {
      attachApiCoverageCapture(page, {
        urlRegex: buildApiCoverageUrlRegex(),
        capturePayloads: apiCoveragePayloadsEnabled(),
      });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn(`[TestChimp] Failed to attach API coverage capture (non-fatal): ${(e as Error).message}`);
    }
  }
  if (state.batchDir && isChromium(page)) entry.ready = bounded(record(entry, state.batchDir), 4000);
  return entry.ready;
}
