/**
 * Records V8 precise coverage for one page through a CDP session.
 *
 * Chromium drops a document's coverage when the page navigates away, and no navigation event fires early
 * enough to read it first (checked against real Chromium). So the recorder polls: each poll takes the
 * coverage collected since the previous one, and the snapshots are unioned later. A script that runs and
 * is torn down between two polls is lost; the default 150 ms keeps that to scripts that navigate away
 * almost immediately.
 */
import { hashSource, type RawScript, type RawSnapshot } from './raw';

export interface CdpLike {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  on(event: string, handler: (payload: any) => void): void;
  detach(): Promise<void>;
}

export interface RecorderOptions {
  pollMs?: number;
  /** Receives each distinct script source once, keyed by content hash. */
  onSource(hash: string, source: string): void;
}

/** Only scripts that can map to repo source: page scripts served over http(s) or from file. */
export function isTrackableScriptUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^(https?|file):\/\//i.test(url);
}

export class PageCoverageRecorder {
  readonly snapshots: RawSnapshot[] = [];
  private polling: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> = Promise.resolve();
  private started = false;
  private polling_busy = false;
  /** Scripts whose full function list (including never-run functions) is already stored. */
  private readonly fullySeen = new Set<string>();
  private readonly hashByScriptId = new Map<string, string>();

  constructor(
    private readonly cdp: CdpLike,
    private readonly opts: RecorderOptions,
  ) {}

  async start(): Promise<void> {
    await this.cdp.send('Profiler.enable');
    await this.cdp.send('Debugger.enable');
    await this.cdp.send('Profiler.startPreciseCoverage', { callCount: false, detailed: true });
    this.started = true;
    const ms = this.opts.pollMs ?? 150;
    this.polling = setInterval(() => {
      // A slow poll must not queue more polls behind it.
      if (!this.polling_busy) void this.snapshot();
    }, ms);
    // Never keep a worker alive just for this timer.
    (this.polling as any).unref?.();
  }

  /** Take what ran since the last snapshot. Safe to call concurrently: calls are serialised. */
  snapshot(): Promise<void> {
    const run = async () => {
      if (!this.started) return;
      this.polling_busy = true;
      try {
        await this.takeOnce();
      } finally {
        this.polling_busy = false;
      }
    };
    this.inFlight = this.inFlight.then(run, run);
    return this.inFlight;
  }

  private async takeOnce(): Promise<void> {
    {
      let taken: any;
      try {
        taken = await this.cdp.send('Profiler.takePreciseCoverage');
      } catch {
        return; // the page or its target is gone
      }
      const scripts: RawScript[] = [];
      for (const s of taken?.result ?? []) {
        if (!isTrackableScriptUrl(s.url)) continue;
        const hash = await this.sourceHashOf(s.scriptId);
        if (!hash) continue;
        // The first sighting keeps every function, so never-run code still counts as executable. After that
        // only functions that ran matter; the rest repeats the same count-0 list on every poll.
        let functions = s.functions;
        if (this.fullySeen.has(hash)) functions = functions.filter((f: any) => f.ranges?.some((r: any) => r.count > 0));
        else this.fullySeen.add(hash);
        if (functions.length) scripts.push({ url: s.url, sourceHash: hash, functions });
      }
      if (scripts.length) this.snapshots.push({ scripts });
    }
  }

  async stop(): Promise<RawSnapshot[]> {
    if (this.polling) clearInterval(this.polling);
    this.polling = undefined;
    try {
      await this.snapshot();
      await this.cdp.send('Profiler.stopPreciseCoverage').catch(() => undefined);
    } finally {
      this.started = false;
      await this.cdp.detach().catch(() => undefined);
    }
    return this.snapshots;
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
