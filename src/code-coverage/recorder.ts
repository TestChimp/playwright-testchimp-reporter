/**
 * Records V8 precise coverage for one page through a CDP session.
 *
 * Chromium tears down the JS isolate on cross-document navigation — there is no flag to keep counters.
 * Flush before tear-down via CDP `Page.frameStartedNavigating` (and Playwright nav wraps in the fixture).
 * Optional `pollMs` / `TESTCHIMP_COVERAGE_POLL_MS` is a safety net only; default is off.
 */
import { hashSource, type RawScript, type V8FunctionCoverage } from './raw';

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
}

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
      };
      into.push(copy);
      byKey.set(k, copy);
      continue;
    }
    for (const r of f.ranges) {
      if (r.count <= 0) continue;
      const hit = existing.ranges.find((x) => x.startOffset === r.startOffset && x.endOffset === r.endOffset);
      if (hit) hit.count = Math.max(hit.count, r.count);
      else existing.ranges.push({ ...r });
    }
  }
}

export class PageCoverageRecorder {
  private polling: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> = Promise.resolve();
  private started = false;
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

  /** `beforeCounting` runs once this page's scripts are known, before its counters are reset. */
  async start(beforeCounting?: () => Promise<unknown> | undefined): Promise<void> {
    await this.cdp.send('Profiler.enable');
    this.cdp.on('Debugger.scriptParsed', (s: any) => this.urlByScriptId.set(s.scriptId, s.url));
    // With the debugger enabled a `debugger` statement in the app pauses the page for our session: resume it, or
    // the test hangs. (Debugger.setSkipAllPauses does not survive navigations.)
    this.cdp.on('Debugger.paused', () => void this.cdp.send('Debugger.resume').catch(() => undefined));
    await this.cdp.send('Debugger.enable');
    await this.cdp.send('Page.enable');
    await beforeCounting?.();
    try {
      const tree = await this.cdp.send('Page.getFrameTree');
      this.mainFrameId = tree?.frameTree?.frame?.id;
    } catch {
      this.mainFrameId = undefined;
    }
    await this.cdp.send('Profiler.startPreciseCoverage', { callCount: false, detailed: true });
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

  private async takeOnce(): Promise<void> {
    let taken: any;
    try {
      taken = await this.cdp.send('Profiler.takePreciseCoverage');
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

  /** What ran since the previous drain. The page keeps being recorded. */
  async drain(): Promise<RecorderResult> {
    await this.snapshot();
    const result = this.result();
    this.hitsByHash.clear();
    return result;
  }

  /** Hash of a script for another page's recorder; only when this page knows the same id under the same URL. */
  async hashFor(scriptId: string, url: string): Promise<string | undefined> {
    return this.urlByScriptId.get(scriptId) === url ? this.sourceHashOf(scriptId) : undefined;
  }

  async stop(): Promise<RecorderResult> {
    if (this.polling) clearInterval(this.polling);
    this.polling = undefined;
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

  private async sourceHashOf(scriptId: string): Promise<string | undefined> {
    const known = this.hashByScriptId.get(scriptId);
    if (known) return known;
    try {
      const r = await this.cdp.send('Debugger.getScriptSource', { scriptId });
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
