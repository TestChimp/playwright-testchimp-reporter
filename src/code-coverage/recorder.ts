/**
 * Records V8 precise coverage for one page through a CDP session.
 *
 * Chromium tears down the JS isolate on cross-document navigation — there is no flag to keep counters.
 * Flush before tear-down via CDP `Page.frameStartedNavigating` (and Playwright nav wraps in the fixture).
 * Optional `pollMs` / `TESTCHIMP_COVERAGE_POLL_MS` is a safety net only; default is off.
 */
import { dropUnrunRanges, hashSource, ranWhole, type RawScript, type V8FunctionCoverage } from './raw';

export interface CdpLike {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  on(event: string, handler: (payload: any) => void): void;
  off?(event: string, handler: (payload: any) => void): void;
  detach(): Promise<void>;
}

export interface RecorderOptions {
  /**
   * When > 0, poll takePreciseCoverage on this interval (ms). Default 0 = no poller;
   * rely on CDP early-nav flush, fixture nav wraps, and the final stop() take.
   */
  pollMs?: number;
  /** Receives each distinct script source once, keyed by content hash. */
  onSource(hash: string, source: string): void;
  /**
   * First sighting of a script hash: full V8 function list (including never-run), for batch inventory.
   * Later takes only contribute count>0 hits into the recorder's merged hit map.
   */
  onInventory?(hash: string, script: RawScript): void;
  /**
   * Source hash of a script this page's debugger does not know. Pages of one site can share a renderer (a popup,
   * for example), and then a take on one of them returns (and resets) the counts of the others' scripts.
   */
  resolveElsewhere?(scriptId: string, url: string): Promise<string | undefined>;
  /** A dialog opened or closed. While one is open the page answers nothing. */
  onDialog?(open: boolean): void;
}

const META_SHA = `(() => { const m = document.querySelector('meta[name="testchimp-build-sha"]'); return m ? m.getAttribute('content') : null; })()`;

/** Only scripts that can map to repo source: page scripts served over http(s) or from file. */
export function isTrackableScriptUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^(https?|file):\/\//i.test(url);
}

/** Hit-only merged coverage for one test attempt (inventory lives on disk per batch). */
export interface RecorderResult {
  seen: string[];
  hits: RawScript[];
}

type HitFn = V8FunctionCoverage & { _key?: string };

function rangeKey(r: { startOffset: number; endOffset: number }): string {
  return `${r.startOffset}:${r.endOffset}`;
}

function mergeHitFunctions(into: HitFn[], from: V8FunctionCoverage[]): void {
  // Index by name+first range so repeated takes of the same function accumulate count.
  const byKey = new Map<string, HitFn>();
  for (const f of into) {
    const k = `${f.functionName ?? ''}|${f.ranges?.[0] ? rangeKey(f.ranges[0]) : ''}`;
    byKey.set(k, f);
  }
  for (const f of from) {
    if (!f.ranges?.some((r) => r.count > 0)) continue;
    const k = `${f.functionName ?? ''}|${f.ranges?.[0] ? rangeKey(f.ranges[0]) : ''}`;
    const existing = byKey.get(k);
    if (!existing) {
      const copy: HitFn = {
        functionName: f.functionName,
        isBlockCoverage: f.isBlockCoverage,
        ranges: f.ranges.map((r) => ({ ...r })),
        ranWhole: ranWhole(f) || undefined,
      };
      into.push(copy);
      byKey.set(k, copy);
      continue;
    }
    mergeRanges(existing.ranges, f.ranges.filter((r) => r.count > 0));
    if (ranWhole(f)) existing.ranWhole = true;
    if (existing.ranWhole) dropUnrunRanges(existing);
  }
}

/** Keeps the highest count per range. Linear: a large function has thousands of block ranges. */
export function mergeRanges(into: V8FunctionCoverage['ranges'], from: V8FunctionCoverage['ranges']): void {
  const byKey = new Map(into.map((r) => [rangeKey(r), r]));
  for (const r of from) {
    const hit = byKey.get(rangeKey(r));
    if (hit) hit.count = Math.max(hit.count, r.count);
    else {
      const copy = { ...r };
      into.push(copy);
      byKey.set(rangeKey(r), copy);
    }
  }
}

export class PageCoverageRecorder {
  private polling: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> = Promise.resolve();
  private started = false;
  /** Set when the test debugs this page itself: every pause is then the test's to resume, as without us. */
  leavePauses = false;
  /** Whether the current document has scripts whose counts would be lost with it. */
  private scripts = false;
  private readonly fetching = new Map<string, Promise<string | undefined>>();
  private readonly parsedAt = new Map<string, { line: number; column: number }>();
  private takeBusy = false;
  /** Scripts whose full function list (including never-run functions) was emitted via onInventory. */
  private readonly fullySeen = new Set<string>();
  private readonly hashByScriptId = new Map<string, string>();
  private readonly urlByScriptId = new Map<string, string>();
  /** Merged count>0 functions per sourceHash. */
  private readonly hitsByHash = new Map<string, { url: string; functions: HitFn[] }>();
  private readonly onNav: (payload: any) => void;
  private mainFrameId: string | undefined;

  constructor(
    private readonly cdp: CdpLike,
    private readonly opts: RecorderOptions,
  ) {
    this.onNav = (payload: any) => {
      // Main-frame document navigations only; subframe / same-document SPA changes are ignored.
      if (this.mainFrameId && payload?.frameId && payload.frameId !== this.mainFrameId) return;
      void this.snapshot();
    };
  }

  get recording(): boolean {
    return this.started;
  }

  hasScripts(): boolean {
    return this.started && this.scripts;
  }

  private send(method: string, params?: Record<string, unknown>): Promise<any> {
    return this.cdp.send(method, params);
  }

  /** `beforeCounting` runs once this page's scripts are known, before its counters are reset. */
  async start(beforeCounting?: () => Promise<unknown> | undefined): Promise<void> {
    await this.send('Profiler.enable');
    this.cdp.on('Debugger.scriptParsed', (s: any) => {
      this.urlByScriptId.set(s.scriptId, s.url);
      this.parsedAt.set(s.scriptId, { line: s.startLine ?? 0, column: s.startColumn ?? 0 });
      if (!isTrackableScriptUrl(s.url)) return;
      this.scripts = true;
      // Read the source now: a page that is closing takes its sources with it.
      void this.sourceHashOf(s.scriptId);
    });
    this.cdp.on('Debugger.globalObjectCleared', () => {
      this.scripts = false;
    });
    this.cdp.on('Debugger.paused', (event: any) => void this.resumeDebuggerStatement(event));
    this.cdp.on('Page.javascriptDialogOpening', () => this.opts.onDialog?.(true));
    this.cdp.on('Page.javascriptDialogClosed', () => this.opts.onDialog?.(false));
    await this.send('Debugger.enable');
    await this.send('Page.enable');
    await beforeCounting?.();
    try {
      const tree = await this.send('Page.getFrameTree');
      this.mainFrameId = tree?.frameTree?.frame?.id;
    } catch {
      this.mainFrameId = undefined;
    }
    await this.send('Profiler.startPreciseCoverage', { callCount: false, detailed: true });
    this.cdp.on('Page.frameStartedNavigating', this.onNav);
    // Earlier signal for some renderer-initiated navigations (best effort; may be absent).
    this.cdp.on('Page.frameRequestedNavigation', this.onNav);
    this.started = true;
    const ms = this.opts.pollMs ?? 0;
    if (ms > 0) {
      this.polling = setInterval(() => {
        if (!this.takeBusy) void this.snapshot();
      }, ms);
      (this.polling as any).unref?.();
    }
  }

  /** Take what ran since the last snapshot. Safe to call concurrently: calls are serialised. */
  snapshot(): Promise<void> {
    const run = async () => {
      if (!this.started) return;
      this.takeBusy = true;
      try {
        await this.takeOnce();
      } finally {
        this.takeBusy = false;
      }
    };
    this.inFlight = this.inFlight.then(run, run);
    return this.inFlight;
  }

  /**
   * Asks for the counts at once, without waiting: the request goes out ahead of whatever the caller sends next,
   * so a page can be closed right after. What comes back is added as usual.
   */
  takeBeforeItCloses(): void {
    if (!this.started) return;
    const asked = this.send('Profiler.takePreciseCoverage');
    asked.catch(() => undefined);
    const add = () => this.add(asked);
    this.inFlight = this.inFlight.then(add, add);
  }

  private takeOnce(): Promise<void> {
    return this.add(this.send('Profiler.takePreciseCoverage'));
  }

  private async add(asked: Promise<any>): Promise<void> {
    let taken: any;
    try {
      taken = await asked;
    } catch {
      return; // the page or its target is gone
    }
    for (const s of taken?.result ?? []) {
      if (!isTrackableScriptUrl(s.url)) continue;
      const hash =
        (await this.sourceHashOf(s.scriptId)) ?? (await this.opts.resolveElsewhere?.(s.scriptId, s.url));
      if (!hash) continue;
      const allFns: V8FunctionCoverage[] = s.functions ?? [];
      if (!this.fullySeen.has(hash)) {
        this.fullySeen.add(hash);
        this.opts.onInventory?.(hash, { url: s.url, sourceHash: hash, functions: allFns });
      }
      const hitFns = allFns.filter((f) => f.ranges?.some((r) => r.count > 0));
      if (!hitFns.length) continue;
      let entry = this.hitsByHash.get(hash);
      if (!entry) {
        entry = { url: s.url, functions: [] };
        this.hitsByHash.set(hash, entry);
      } else {
        entry.url = s.url;
      }
      mergeHitFunctions(entry.functions, hitFns);
    }
  }

  /** What has been taken and not yet collected. Asks nothing of the page. */
  collect(): RecorderResult {
    const result = this.result();
    this.hitsByHash.clear();
    return result;
  }

  /** What ran since the previous drain. The page keeps being recorded. */
  async drain(): Promise<RecorderResult> {
    await this.snapshot();
    return this.collect();
  }

  /** Hash of a script for another page's recorder; only when this page knows the same id under the same URL. */
  async hashFor(scriptId: string, url: string): Promise<string | undefined> {
    // Only what is already read: this page may be unable to answer.
    return this.urlByScriptId.get(scriptId) === url ? this.hashByScriptId.get(scriptId) : undefined;
  }

  /** `<meta name="testchimp-build-sha">` of the page, read without adding a step to the test's report. */
  async buildSha(): Promise<string | undefined> {
    const r = await this.send('Runtime.evaluate', { expression: META_SHA, returnByValue: true });
    return r?.result?.value || undefined;
  }

  stopPolling(): void {
    if (this.polling) clearInterval(this.polling);
    this.polling = undefined;
  }

  /** Leaves the page to the test: no more takes, pauses or counting from here. Keeps what was already taken. */
  async release(): Promise<void> {
    this.started = false;
    this.stopPolling();
    this.cdp.off?.('Page.frameStartedNavigating', this.onNav);
    this.cdp.off?.('Page.frameRequestedNavigation', this.onNav);
    const sent = [this.send('Profiler.stopPreciseCoverage'), this.send('Debugger.disable')];
    await Promise.allSettled(sent);
    await this.cdp.detach().catch(() => undefined);
  }

  /**
   * With the debugger enabled, a `debugger` statement in the app pauses the page for our session and the test
   * would hang, so that pause is resumed. Any other pause belongs to someone else and is left alone.
   * (Debugger.setSkipAllPauses does not survive navigations.)
   */
  private async resumeDebuggerStatement(event: any): Promise<void> {
    try {
      if (!this.started || this.leavePauses || event?.hitBreakpoints?.length) return;
      const at = event?.callFrames?.[0]?.location;
      const from = this.parsedAt.get(at?.scriptId);
      if (!at || !from) return;
      const { scriptSource } = await this.send('Debugger.getScriptSource', { scriptId: at.scriptId });
      const line = at.lineNumber - from.line;
      const column = line === 0 ? at.columnNumber - from.column : at.columnNumber;
      // The line terminators V8 counts.
      const text = String(scriptSource).split(/\r\n|[\n\r\u2028\u2029]/)[line] ?? '';
      if (text.startsWith('debugger', column)) await this.send('Debugger.resume');
    } catch {
      /* the page is gone */
    }
  }

  async stop(): Promise<RecorderResult> {
    this.stopPolling();
    try {
      this.cdp.off?.('Page.frameStartedNavigating', this.onNav);
      this.cdp.off?.('Page.frameRequestedNavigation', this.onNav);
    } catch {
      /* ignore */
    }
    try {
      await this.snapshot();
      await this.cdp.send('Profiler.stopPreciseCoverage').catch(() => undefined);
    } finally {
      this.started = false;
      await this.cdp.detach().catch(() => undefined);
    }
    return this.result();
  }

  private result(): RecorderResult {
    const hits: RawScript[] = [];
    for (const [sourceHash, v] of this.hitsByHash) {
      if (v.functions.length) hits.push({ url: v.url, sourceHash, functions: v.functions });
    }
    return { seen: [...this.fullySeen], hits };
  }

  private sourceHashOf(scriptId: string): Promise<string | undefined> {
    const known = this.hashByScriptId.get(scriptId);
    if (known) return Promise.resolve(known);
    let fetch = this.fetching.get(scriptId);
    if (!fetch) {
      fetch = this.readSource(scriptId).finally(() => this.fetching.delete(scriptId));
      this.fetching.set(scriptId, fetch);
    }
    return fetch;
  }

  private async readSource(scriptId: string): Promise<string | undefined> {
    try {
      const r = await this.send('Debugger.getScriptSource', { scriptId });
      const source: string = r?.scriptSource ?? '';
      if (!source) return undefined;
      const hash = hashSource(source);
      this.opts.onSource(hash, source);
      this.hashByScriptId.set(scriptId, hash); // only once the source is safely stored
      return hash;
    } catch {
      // The script's context is gone before we could read its text; nothing to map it with.
      return undefined;
    }
  }
}
