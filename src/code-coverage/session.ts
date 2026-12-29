/**
 * Reporter side of client code coverage: opens the batch, and at the end turns the raw per-test V8 files into
 * function evidence (hashes, signatures, line numbers; never source text), uploads it, and closes the batch.
 *
 * Coverage must never fail a test run: every error here is logged and the run carries on.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  batchRawDir,
  listClientTestFiles,
  readCachedSourceMap,
  readClientTestFile,
  readClientTests,
  rawBatchRemovable,
  readScript,
  removeRawBatchDir,
  scriptsForTest,
  type RawClientTest,
  type RawScript,
} from './raw';
import { createServerCollectors, type ServerCollector, type ServerLib } from './server-collectors';

/** Snapshot of process memory for coverage stress metrics (bytes). */
export function coverageMemorySnapshot(): { rss: number; heapUsed: number; heapTotal: number; external: number } {
  const m = process.memoryUsage();
  return { rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external };
}

function fmtMb(n: number): string {
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

/** The slice of `@testchimp/code-coverage` this module uses, so tests can inject it. */
export interface CoverageLib extends Partial<ServerLib> {
  GitRepo: { open(cwd?: string): Promise<any> };
  loadCodeCoverageConfig(root: string, file?: string): any | null;
  makeScope(components: any[], opts?: { useDefaultExcludes?: boolean }): (p: string) => any;
  inventoryAtCommit(repo: any, sha: string, opts: any): Promise<Map<string, any>>;
  FileInventoryCache: new () => any;
  v8ToLines(scripts: any[], opts: any): Promise<Map<string, any>>;
  normalizeSourcePath(raw: string, opts?: { repoRoot?: string; pathMap?: Record<string, string> }): string | null;
  buildEvidence(files: Iterable<any>, cov: Map<string, any>, side: 'CLIENT' | 'SERVER'): { units: UnitEvidence[] };
  mergeEvidence(list: UnitEvidence[]): UnitEvidence[];
  /** 0.5.0+: per-script source-map cache for v8ToLines, and incremental evidence merging. */
  createV8PrepCache?(): Map<string, unknown>;
  EvidenceAccumulator?: new () => EvidenceSink;
  mergeCoverage(into: Map<string, any>, from: Map<string, any>): Map<string, any>;
  buildTestBitsets(ids: Iterable<string>, coveredByTest: Map<string, Set<string>>): { functionIds: string[]; tests: Record<string, string> };
  SCANNER_VERSION: string;
}

export interface UnitEvidence {
  functionId: string;
  bodyHash: string;
  side: 'CLIENT' | 'SERVER';
  componentName: string;
  executableRelLines: number[];
  coveredRelLines: number[];
}

interface EvidenceSink {
  add(units: Iterable<UnitEvidence>): void;
  values(): UnitEvidence[];
}

/** For code-coverage libraries before 0.5.0: merges in batches so the cost is not paid again for every test. */
class FallbackAccumulator implements EvidenceSink {
  private merged: UnitEvidence[] = [];
  private pending: UnitEvidence[] = [];
  constructor(private readonly merge: (list: UnitEvidence[]) => UnitEvidence[]) {}
  add(units: Iterable<UnitEvidence>): void {
    for (const u of units) this.pending.push(u);
    if (this.pending.length > 50_000) this.flush();
  }
  values(): UnitEvidence[] {
    this.flush();
    return this.merged;
  }
  private flush(): void {
    if (!this.pending.length) return;
    this.merged = this.merge([...this.merged, ...this.pending]);
    this.pending = [];
  }
}

/** Client conversion in progress: everything kept between raw test files. */
interface ClientState {
  batchDir: string;
  shas: Map<string, string>;
  scope: (p: string) => any;
  byUrl: (url: string) => string | null;
  cache: any;
  io: { readFile(p: string): string | undefined; fetchText(url: string): Promise<string | undefined> };
  clientPathMap?: Record<string, string>;
  prepCache?: Map<string, unknown>;
  inventories: Map<string, RawScript | undefined>;
  inventoryByComponent: Map<string, Map<string, any>>;
  /** Paths already given to inventoryAtCommit, including ones it had nothing for. */
  scanned: Map<string, Set<string>>;
  buildShaOf: Map<string, string>;
  coveredByTest: Map<string, Set<string>>;
  evidence: EvidenceSink;
  touched: Set<string>;
  done: Set<string>;
  processed: number;
  ms: Record<string, number>;
}

/** Tries at resolving the browser build commit during the run before leaving it to the end. */
const MAX_CLIENT_START_ATTEMPTS = 5;

export interface CoverageApi {
  codeCoverageBatchOpen(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  codeCoverageBatchClose(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  ingestCodeFunctionEvidence(body: Record<string, unknown>): Promise<void>;
  ingestCodeTestEvidence(body: Record<string, unknown>): Promise<void>;
}

export interface SessionContext {
  api: CoverageApi;
  lib: CoverageLib;
  batchId: string;
  environment?: string;
  branch?: string;
  pluginVersion?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** Called with the reason when coverage turns itself off, so the reporter can repeat it at the end of the run. */
  onOff?: (reason: string) => void;
  /** Overridable for tests. */
  fetchText?: (url: string) => Promise<string | undefined>;
}

/** Status plus the server's own reason (Failure-Reason header or error body), not just the HTTP client's text. */
export function describeApiError(e: unknown): string {
  const err = e as any;
  const res = err?.response;
  if (!res) return (err as Error)?.message ?? String(e);
  const headers = res.headers ?? {};
  const header = typeof headers.get === 'function' ? headers.get('failure-reason') : headers['failure-reason'] ?? headers['Failure-Reason'];
  const data = res.data;
  const body =
    typeof data === 'string'
      ? data
      : data?.responseHeader?.errorMessage || data?.errorMessage || data?.message || data?.error;
  const reason = [header, body].find((s) => typeof s === 'string' && s.trim());
  return reason ? `HTTP ${res.status}: ${String(reason).trim().slice(0, 300)}` : `HTTP ${res.status}`;
}

/** What a server collector saw, for explaining an empty result. */
export interface ServerDiag {
  scripts: number;
  ran: number;
  sampleUrls: string[];
}

export function emptyServerMessage(sv: { component: string; type: string }, diag: ServerDiag | undefined, pathMap: boolean): string {
  const who = `${sv.component} (${sv.type})`;
  if (diag && diag.ran === 0) {
    return `code coverage: ${who} recorded no calls from server code while it was attached (${diag.scripts} script(s) loaded). Either the tests finished before it attached, or they did not reach this server: check the API URL the app calls.`;
  }
  if (diag) {
    const hint = pathMap ? 'check sourceRoots and pathMap' : 'check sourceRoots; if the server runs in Docker, add pathMap';
    return `code coverage: ${who} ran ${diag.ran} script(s), but none map to repo files under sourceRoots (${hint}). For example: ${diag.sampleUrls.join(', ')}.`;
  }
  return `code coverage: ${who} mapped no repo functions (check sourceRoots${sv.type === 'jacoco-tcp' ? ' and classesDir' : ''}).`;
}

export async function loadCoverageLib(): Promise<CoverageLib | null> {
  try {
    const name = '@testchimp/code-coverage';
    return (await import(name)) as unknown as CoverageLib;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') return null;
    throw e;
  }
}

/** Chunk limits sit under the ingest endpoints' 5 MB cap (and 300k lines) with headroom. */
export const MAX_CHUNK_BYTES = 3 * 1024 * 1024;
export const MAX_CHUNK_LINES = 100_000;
export const MAX_TESTS_PER_CHUNK = 400;
/** The server rejects more evidence rows than this in one request. */
export const MAX_EVIDENCE_ROWS_PER_CHUNK = 2000;
const SHA_RE = /^[0-9a-f]{7,64}$/;

const SERVER_START_MS = 20_000;
const SERVER_COLLECT_MS = 90_000;
const API_CALL_MS = 30_000;
const GIT_FETCH_MS = 70_000;

/** The commit a server collector says it runs: HEAD by default, else from env or url. */
async function resolveServerSha(sv: ServerCollector, head: string, env: NodeJS.ProcessEnv, ctx: SessionContext): Promise<string | undefined> {
  const spec = sv.buildSha ?? { from: 'head' };
  if (spec.from === 'env') return (env[spec.var ?? ''] || '').trim() || undefined;
  if (spec.from === 'url') {
    try {
      const text = await withTimeout((ctx.fetchText ?? defaultFetchText)(spec.url!), 10_000, 'build sha url');
      if (!text) return undefined;
      let v: any = JSON.parse(text);
      for (const part of (spec.jsonPath ?? '').split('.').filter(Boolean)) v = v?.[part];
      return typeof v === 'string' && v.trim() ? v.trim() : undefined;
    } catch {
      return undefined;
    }
  }
  return head;
}

/** Paths touched between two commits under `roots` (both sides of a rename), or null when the diff cannot be read. */
async function changedBetween(repo: any, fromSha: string, toSha: string, roots: string[]): Promise<Set<string> | null> {
  if (typeof repo.diff !== 'function') return null;
  try {
    const entries: { oldPath: string | null; newPath: string | null }[] = await repo.diff(fromSha, toSha, roots);
    const out = new Set<string>();
    for (const e of entries) {
      if (e.oldPath) out.add(e.oldPath);
      if (e.newPath) out.add(e.newPath);
    }
    return out;
  } catch {
    return null;
  }
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await withTimeout(fn(), API_CALL_MS, 'request');
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
  throw last;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out`)), ms).unref?.())]);
}

export function chunkEvidence<T extends { executableRelLines: number[]; coveredRelLines: number[] }>(units: T[]): T[][] {
  const chunks: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  let lines = 0;
  for (const u of units) {
    const n = u.executableRelLines.length + u.coveredRelLines.length;
    const b = 200 + n * 5;
    if (cur.length && (cur.length >= MAX_EVIDENCE_ROWS_PER_CHUNK || bytes + b > MAX_CHUNK_BYTES || lines + n > MAX_CHUNK_LINES)) {
      chunks.push(cur);
      cur = [];
      bytes = 0;
      lines = 0;
    }
    cur.push(u);
    bytes += b;
    lines += n;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

export function chunkTests(tests: { testExecutionRef: string; coveredBitset: string }[]): { testExecutionRef: string; coveredBitset: string }[][] {
  const chunks: { testExecutionRef: string; coveredBitset: string }[][] = [];
  let cur: typeof tests = [];
  let bytes = 0;
  for (const t of tests) {
    const b = t.testExecutionRef.length + t.coveredBitset.length + 40;
    if (cur.length && (cur.length >= MAX_TESTS_PER_CHUNK || bytes + b > MAX_CHUNK_BYTES)) {
      chunks.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(t);
    bytes += b;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

interface BrowserComponent {
  name: string;
  sourceRoots: string[];
  pathMap?: Record<string, string>;
  buildSha?: { from: string; var?: string; url?: string; jsonPath?: string };
  sourceMaps?: { from: string; dir?: string };
}

type CollectorStatus =
  | 'CODE_COLLECTOR_OK'
  | 'CODE_COLLECTOR_PENDING'
  | 'CODE_COLLECTOR_NOT_COLLECTED'
  | 'CODE_COLLECTOR_INVALID_SHA'
  | 'CODE_COLLECTOR_UNRESOLVED'
  | 'CODE_COLLECTOR_DIRTY';

/**
 * The fixture names a test attempt `<runner test id>_attempt_<n>` (plus `_r<n>` for repeats). The platform lists tests
 * by name, so a ref whose runner id is known to belong to a TestChimp test is sent as `<TestChimp test id>_attempt_<n>`.
 * Anything else, or a name another test already took in this batch, goes as it is.
 */
export function namedTestRef(ref: string, testchimpIdByRunnerId: Map<string, string>, taken: Set<string>): string {
  const m = /^(.*)_attempt_(\d+)((?:_r\d+)?)$/.exec(ref);
  const tc = m ? testchimpIdByRunnerId.get(m[1]) : undefined;
  const named = m && tc ? `${tc}_attempt_${m[2]}${m[3]}` : ref;
  const out = taken.has(named) ? ref : named;
  taken.add(out);
  return out;
}

export class CodeCoverageSession {
  private constructor(
    private readonly ctx: SessionContext,
    private readonly repo: any,
    private readonly config: any,
    private readonly components: BrowserComponent[],
    private readonly headSha: string,
    private readonly servers: ServerCollector[] = [],
    private readonly serverStartFailed: Set<string> = new Set(),
    private readonly startShas: Map<string, string | undefined> = new Map(),
  ) {}

  private log(line: string) {
    (this.ctx.log ?? ((l) => console.log(l)))(`[TestChimp] ${line}`);
  }

  private readonly testchimpIdByRunnerId = new Map<string, string>();
  private clientState?: ClientState;
  private clientQueue: Promise<void> = Promise.resolve();
  private clientClosed = false;
  private clientIncrementalOff = false;
  private clientStartAttempts = 0;

  /** Server collectors that started (a test that began before they did is only partly measured). */
  get startedServerCount(): number {
    return this.servers.filter((sv) => !this.serverStartFailed.has(sv.key)).length;
  }

  /** Records which TestChimp test a Playwright test is, so its coverage can be listed by name. */
  noteTest(runnerTestId: string, testchimpTestId: string | undefined): void {
    if (runnerTestId && testchimpTestId) this.testchimpIdByRunnerId.set(runnerTestId, testchimpTestId);
  }

  /** Returns null (after logging why) when coverage cannot run; the test run is unaffected. */
  static async begin(ctx: SessionContext): Promise<CodeCoverageSession | null> {
    const log = ctx.log ?? ((l) => console.log(l));
    const warn = (m: string) => {
      log(`[TestChimp] code coverage off: ${m}`);
      ctx.onOff?.(m);
    };
    let repo: any;
    try {
      repo = await ctx.lib.GitRepo.open(ctx.cwd ?? process.cwd());
    } catch (e) {
      warn(`not inside a git repository (${(e as Error).message})`);
      return null;
    }
    let config: any;
    try {
      config = ctx.lib.loadCodeCoverageConfig(repo.root);
    } catch (e) {
      warn(`.testchimp/coverage.json is invalid: ${(e as Error).message}`);
      return null;
    }
    if (!config) {
      warn('Code coverage is on but .testchimp/coverage.json was not found. Run /testchimp setup code-coverage.');
      return null;
    }
    const components: BrowserComponent[] = [];
    for (const c of config.components as any[]) {
      const b = (c.collectors ?? []).find((x: any) => x.type === 'browser');
      if (b) {
        const pathMap = (c.pathMap || b.pathMap) ? { ...(c.pathMap ?? {}), ...(b.pathMap ?? {}) } : undefined;
        components.push({ name: c.name, sourceRoots: c.sourceRoots, pathMap, buildSha: b.buildSha, sourceMaps: b.sourceMaps });
      }
    }
    const head: string | null = await repo.resolveCommit('HEAD');
    if (!head) {
      warn('the repository has no commits');
      return null;
    }
    const env0 = ctx.env ?? process.env;
    const repoFiles = new Set<string>((await repo.lsTree(head)).keys());
    const servers = createServerCollectors(config.components as any[], {
      lib: ctx.lib as any, repoRoot: repo.root, repoFiles, batchId: ctx.batchId, env: env0, cwd: ctx.cwd ?? process.cwd(),
      shared: /^(1|true)$/i.test((env0.TESTCHIMP_COVERAGE_SHARED || '').trim()),
      git: {
        // Report path resolution reads sources at the commit the build is attributed to, never the working tree.
        async readFilesAtBuildSha(paths, spec) {
          const wanted = await resolveServerSha({ buildSha: spec } as ServerCollector, head, env0, ctx);
          const sha = wanted ? await repo.resolveCommit(wanted) : null;
          if (!sha) return new Map();
          const tree: Map<string, string> = await repo.lsTree(sha);
          const blobOf = new Map<string, string>();
          for (const p of paths) {
            const b = tree.get(p);
            if (b) blobOf.set(p, b);
          }
          const blobs: Map<string, string> = await repo.readBlobs([...blobOf.values()]);
          const out = new Map<string, string>();
          for (const [p, b] of blobOf) {
            const text = blobs.get(b);
            if (text !== undefined) out.set(p, text);
          }
          return out;
        },
      },
    });
    if (!components.length && !servers.length) {
      warn('no component has a collector in .testchimp/coverage.json');
      return null;
    }
    const serverRoots = new Map<string, string[]>(
      (config.components as any[]).map((c) => [c.name, c.sourceRoots as string[]]),
    );
    const dirty = new Set<string>();
    for (const c of [
      ...components,
      ...servers.map((sv) => ({ name: sv.component, sourceRoots: serverRoots.get(sv.component) ?? [], buildSha: sv.buildSha })),
    ]) {
      const fromHead = !c.buildSha || c.buildSha.from === 'head';
      // TestChimp's own scratch files must not make a clean tree look dirty.
      const specs = [...c.sourceRoots.map((r) => r || '.'), ':(exclude).testchimp', ':(exclude).testchimp-batch-invocation-id'];
      if (fromHead && (await repo.isDirty(specs))) dirty.add(c.name);
    }
    const env = ctx.env ?? process.env;
    try {
      const resp = await withTimeout(ctx.api.codeCoverageBatchOpen({
        batchInvocationId: ctx.batchId,
        environment: ctx.environment || '',
        branch: ctx.branch || '',
        collectors: [
          ...components.map((c) => ({ componentName: c.name, collectorType: 'browser', endpoint: '', resetCapable: false })),
          ...servers.map((sv) => ({ componentName: sv.component, collectorType: sv.type, endpoint: sv.endpoint, resetCapable: sv.resetCapable })),
        ],
        shared: /^(1|true)$/i.test((env.TESTCHIMP_COVERAGE_SHARED || '').trim()),
        dirtySource: dirty.size > 0,
        pluginVersion: ctx.pluginVersion || '',
        scannerVersion: ctx.lib.SCANNER_VERSION,
        openedAtMillis: Date.now(),
      }), 15_000, 'batch_open');
      if (dirty.size) {
        log(`[TestChimp] code coverage: uncommitted changes under ${[...dirty].join(', ')}; coverage is still counted. Functions whose bodies changed will not match the release until they are committed.`);
      }
      void resp;
    } catch (e) {
      if ((e as any)?.response?.status === 403) {
        warn('change coverage is part of the Growth plan and the free trial, and this org does not have it. Compare plans in TestChimp, or ask us to enable it for your org.');
      } else {
        warn(`could not open the batch (${describeApiError(e)})`);
      }
      return null;
    }
    // Counters are zeroed only after the batch is open, so a batch that fails to open never disturbs a running server.
    const failed = new Set<string>();
    const startShas = new Map<string, string | undefined>();
    for (const sv of servers) {
      try {
        // The commit the server is running is read before its counters are zeroed, and again before they are read.
        startShas.set(sv.key, await resolveServerSha(sv, head, env0, ctx));
        await withTimeout(sv.start(), SERVER_START_MS, `${sv.type} start`);
      } catch (e) {
        failed.add(sv.key);
        log(`[TestChimp] code coverage: ${sv.type} for ${sv.component} could not start (${(e as Error).message}); it will be reported as not collected.`);
      }
    }
    return new CodeCoverageSession(ctx, repo, config, components, head, servers, failed, startShas);
  }

  private async resolveBuildSha(c: BrowserComponent, tests: RawClientTest[]): Promise<string | undefined> {
    const spec = c.buildSha ?? { from: 'head' };
    const env = this.ctx.env ?? process.env;
    if (spec.from === 'head') return this.headSha;
    if (spec.from === 'env') return (env[spec.var ?? ''] || '').trim() || undefined;
    if (spec.from === 'meta') return tests.map((t) => t.metaBuildSha).find((s) => !!s)?.trim();
    if (spec.from === 'url') {
      try {
        const text = await (this.ctx.fetchText ?? defaultFetchText)(spec.url!);
        if (!text) return undefined;
        let v: any = JSON.parse(text);
        for (const part of (spec.jsonPath ?? '').split('.').filter(Boolean)) v = v?.[part];
        return typeof v === 'string' && v.trim() ? v.trim() : undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  /** `cacheText` keeps fetched maps in memory; not needed when the library caches each script's prepared map. */
  private ioFor(cacheText = true): { readFile(p: string): string | undefined; fetchText(url: string): Promise<string | undefined> } {
    const maps = this.components.find((c) => c.sourceMaps)?.sourceMaps;
    const cache = new Map<string, Promise<string | undefined>>();
    const fetcher = this.ctx.fetchText ?? defaultFetchText;
    const batchDirForMaps = batchRawDir(this.ctx.batchId, this.ctx.env ?? process.env, this.ctx.cwd ?? process.cwd());
    return {
      readFile: (p) => {
        try {
          return fs.readFileSync(p, 'utf8');
        } catch {
          return undefined;
        }
      },
      fetchText: (url) => {
        let hit = cache.get(url);
        if (!hit) {
          const cached = !maps || maps.from === 'served' ? readCachedSourceMap(batchDirForMaps, url) : undefined;
          hit =
            cached !== undefined
              ? Promise.resolve(cached)
              : maps?.from === 'disk' && maps.dir
              ? Promise.resolve(readDiskMap(this.repo.root, maps.dir, url))
              : maps?.from === 'inline'
                ? Promise.resolve(undefined)
                : fetcher(url);
          if (cacheText) cache.set(url, hit);
        }
        return hit;
      },
    };
  }

  private readonly results = new Map<string, { status: CollectorStatus; buildSha: string }>();
  private serverPhase?: Promise<{ units: UnitEvidence[]; sha: string }[]>;

  /**
   * Reads every server collector now and keeps the answer for {@link finish}. Playwright stops its `webServer`
   * before it calls the reporter's `onEnd`, so a run that lets Playwright start the server calls this from a
   * `globalTeardown`, while the server is still up. Safe to call more than once.
   */
  collectServersNow(): Promise<{ units: UnitEvidence[]; sha: string }[]> {
    if (!this.serverPhase) {
      const batchDir = batchRawDir(this.ctx.batchId, this.ctx.env ?? process.env, this.ctx.cwd ?? process.cwd());
      const phase = this.collectServers(batchDir, this.results).catch((e) => {
        this.log(`code coverage: server collectors failed (${(e as Error).message}).`);
        if (this.serverPhase === phase) this.serverPhase = undefined; // finish() may still retry
        return [] as { units: UnitEvidence[]; sha: string }[];
      });
      this.serverPhase = phase;
    }
    return this.serverPhase;
  }

  /** Convert the batch's raw files, upload the evidence and close the batch. Never throws. */
  async finish(): Promise<void> {
    const lib = this.ctx.lib;
    const results = this.results;
    const batchDir = batchRawDir(this.ctx.batchId, this.ctx.env ?? process.env, this.ctx.cwd ?? process.cwd());
    const memLog: { at: string; rss: number; heapUsed: number; heapTotal: number; external: number }[] = [];
    const noteMem = (at: string) => {
      const snap = coverageMemorySnapshot();
      memLog.push({ at, ...snap });
      this.log(`code coverage memory [${at}]: rss=${fmtMb(snap.rss)} heapUsed=${fmtMb(snap.heapUsed)} heapTotal=${fmtMb(snap.heapTotal)}`);
    };
    noteMem('finish-start');
    // Server counters are read first: they keep accumulating whatever else hits the server while we convert and upload.
    const serverUnits = await this.collectServersNow();
    noteMem('after-servers');
    let uploaded = false;
    let closed = false;
    try {
      this.clientClosed = true;
      await this.clientQueue;
      const clientFiles = listClientTestFiles(batchDir);
      let state = this.clientState;
      if (state) {
        for (const [name, sha] of state.shas) results.set(`${name}|browser`, { status: 'CODE_COLLECTOR_OK', buildSha: sha });
      } else {
        const { shas, unresolved } = await this.resolveClientShas(batchDir, clientFiles);
        for (const c of this.components) {
          const sha = shas.get(c.name);
          if (!clientFiles.length) {
            results.set(`${c.name}|browser`, { status: 'CODE_COLLECTOR_NOT_COLLECTED', buildSha: '' });
          } else if (sha) {
            results.set(`${c.name}|browser`, { status: 'CODE_COLLECTOR_OK', buildSha: sha });
          } else {
            const wanted = unresolved.get(c.name);
            results.set(`${c.name}|browser`, { status: 'CODE_COLLECTOR_UNRESOLVED', buildSha: '' });
            this.log(`code coverage: cannot resolve the build commit for ${c.name}${wanted ? ` (${wanted.slice(0, 40)})` : ''}; raw files are kept under ${batchDir}.`);
          }
        }
        if (shas.size) state = await this.newClientState(batchDir, shas);
      }
      if (state) {
        for (const file of clientFiles) {
          if (!state.done.has(file)) await this.ingestClientFile(state, file);
        }
      }
      if (state || serverUnits.length) {
        const clientCount = await this.uploadEvidence(state, serverUnits, noteMem);
        // With nothing at all, uploadEvidence has said so. A component that maps nothing while others mapped
        // would otherwise be silent.
        if (state && (clientCount > 0 || serverUnits.some((s) => s.units.length))) {
          const mapped = new Set([...state.evidence.values()].map((u) => u.componentName));
          for (const name of state.shas.keys()) {
            if (mapped.has(name)) continue;
            this.log(`code coverage: ${name} (browser) mapped no repo functions (check that the app serves source maps for it, and its sourceRoots).`);
          }
        }
        if (state && clientCount === 0) {
          for (const [name, sha] of state.shas) results.set(`${name}|browser`, { status: 'CODE_COLLECTOR_NOT_COLLECTED', buildSha: sha });
        }
      }
      uploaded = true;
    } catch (e) {
      this.log(`code coverage: evidence upload failed (${(e as Error).message}); tests are unaffected.`);
      for (const [k, v] of results) if (v.status === 'CODE_COLLECTOR_OK') results.set(k, { status: 'CODE_COLLECTOR_NOT_COLLECTED', buildSha: '' });
    }
    noteMem('finish-end');
    try {
      fs.mkdirSync(batchDir, { recursive: true });
      fs.writeFileSync(path.join(batchDir, 'memory-metrics.json'), JSON.stringify({ batchId: this.ctx.batchId, samples: memLog }, null, 2));
    } catch {
      /* best effort */
    }
    try {
      await withRetry(() => this.ctx.api.codeCoverageBatchClose({
        batchInvocationId: this.ctx.batchId,
        collectors: [
          ...this.components.map((c) => ({ componentName: c.name, collectorType: 'browser', key: `${c.name}|browser` })),
          ...this.servers.map((sv) => ({ componentName: sv.component, collectorType: sv.type, key: sv.key })),
        ].map((c) => ({
          componentName: c.componentName,
          collectorType: c.collectorType,
          status: results.get(c.key)?.status ?? 'CODE_COLLECTOR_NOT_COLLECTED',
          buildSha: results.get(c.key)?.buildSha ?? '',
        })),
        closedAtMillis: Date.now(),
      }));
      closed = true;
    } catch (e) {
      this.log(`code coverage: could not close the batch (${(e as Error).message}).`);
    }
    if (closed && uploaded && rawBatchRemovable([...results.values()].map((r) => r.status), this.ctx.env ?? process.env)) {
      removeRawBatchDir(batchDir);
    }
    void lib;
  }

  /** Read every started server collector; returns evidence units tagged with the commit they were measured at. */
  private async collectServers(
    batchDir: string,
    results: Map<string, { status: CollectorStatus; buildSha: string }>,
  ): Promise<{ units: UnitEvidence[]; sha: string }[]> {
    const lib = this.ctx.lib;
    const env = this.ctx.env ?? process.env;
    const out: { units: UnitEvidence[]; sha: string }[] = [];
    const scope = this.scope();
    for (const sv of this.servers) {
      if (this.serverStartFailed.has(sv.key)) {
        results.set(sv.key, { status: 'CODE_COLLECTOR_NOT_COLLECTED', buildSha: '' });
        continue;
      }
      try {
        const r = await withTimeout(sv.collect(), SERVER_COLLECT_MS, `${sv.type} read`);
        if (r.status === 'PENDING') {
          results.set(sv.key, { status: 'CODE_COLLECTOR_PENDING', buildSha: this.headSha });
          this.log(`code coverage: ${sv.component} (${sv.type}) is collected after the server stops: run "testchimp coverage collect --batch ${this.ctx.batchId}".`);
          continue;
        }
        // Same question as at start: if the answer changed, the counters belong to a different build.
        const fromHead = sv.buildSha?.from === undefined || sv.buildSha.from === 'head';
        const nowHead = fromHead ? ((await this.repo.resolveCommit('HEAD')) ?? this.headSha) : this.headSha;
        const wanted = await resolveServerSha(sv, nowHead, env, this.ctx);
        const startWanted = this.startShas.get(sv.key);
        let sha = wanted ? await this.fullSha(wanted) : undefined;
        const startSha = startWanted ? await this.fullSha(startWanted) : undefined;
        // A moved HEAD does not change the running build: keep it, minus files that differ between the two commits.
        let moved: Set<string> | null = null;
        if (fromHead && sha && startSha && startSha !== sha) {
          moved = await changedBetween(this.repo, startSha, sha, this.sourceRootsOf(sv.component));
          if (moved) {
            this.log(`code coverage: HEAD moved ${startSha.slice(0, 8)}..${sha.slice(0, 8)} during the run; ${sv.component} (${sv.type}) is attributed to ${startSha.slice(0, 8)}${moved.size ? ` without ${moved.size} changed file(s)` : ''}.`);
            sha = startSha;
          }
        }
        if (sha && startSha !== sha) {
          results.set(sv.key, { status: 'CODE_COLLECTOR_INVALID_SHA', buildSha: sha });
          this.log(`code coverage: ${sv.component} (${sv.type}) was running ${startSha ? startSha.slice(0, 8) : 'an unknown build'} at the start and ${sha.slice(0, 8)} at the end; its coverage is not used.`);
          continue;
        }
        if (!sha) {
          results.set(sv.key, { status: 'CODE_COLLECTOR_UNRESOLVED', buildSha: '' });
          this.log(`code coverage: cannot resolve the build commit for ${sv.component} (${sv.type}); raw files are kept under ${batchDir}.`);
          continue;
        }
        // Unbundled files must be byte-identical to the commit we attribute them to.
        if (r.liveBlobs?.size) {
          const tree: Map<string, string> = await this.repo.lsTree(sha);
          let dropped = 0;
          for (const [p, blob] of r.liveBlobs) {
            if (tree.get(p) !== blob && r.cov.delete(p)) dropped++;
          }
          if (dropped) this.log(`code coverage: ${sv.component}: ${dropped} file(s) running on the server differ from commit ${sha.slice(0, 8)} and were ignored.`);
          if (dropped && !r.cov.size) {
            results.set(sv.key, { status: 'CODE_COLLECTOR_INVALID_SHA', buildSha: sha });
            continue;
          }
        }
        if (moved?.size) {
          let dropped = 0;
          for (const p of moved) if (r.cov.delete(p)) dropped++;
          if (dropped && !r.cov.size) {
            results.set(sv.key, { status: 'CODE_COLLECTOR_INVALID_SHA', buildSha: sha });
            this.log(`code coverage: every file ${sv.component} (${sv.type}) ran changed while HEAD moved; its coverage is not used.`);
            continue;
          }
        }
        const paths = [...r.cov.keys()].filter((p) => scope(p)?.component.name === sv.component);
        const inventory = await lib.inventoryAtCommit(this.repo, sha, { paths, scope, cache: new lib.FileInventoryCache() });
        const { units } = lib.buildEvidence(inventory.values(), r.cov, 'SERVER');
        const mine = units.filter((u) => u.componentName === sv.component);
        if (!mine.length) {
          results.set(sv.key, { status: 'CODE_COLLECTOR_NOT_COLLECTED', buildSha: sha });
          this.log(emptyServerMessage(sv, r.diag, !!sv.hasPathMap));
          continue;
        }
        if (r.diag && r.diag.ran === 0) this.log(emptyServerMessage(sv, r.diag, !!sv.hasPathMap));
        out.push({ units: mine, sha });
        results.set(sv.key, { status: 'CODE_COLLECTOR_OK', buildSha: sha });
      } catch (e) {
        const stale = (e as Error)?.constructor?.name === 'StaleClassesError';
        results.set(sv.key, { status: stale ? 'CODE_COLLECTOR_INVALID_SHA' : 'CODE_COLLECTOR_NOT_COLLECTED', buildSha: stale ? this.headSha : '' });
        this.log(`code coverage: ${sv.component} (${sv.type}) could not be read (${(e as Error).message}).`);
      }
    }
    return out;
  }

  private scope(): (p: string) => any {
    return this.ctx.lib.makeScope(
      this.config.components.map((c: any) => ({ name: c.name, sourceRoots: c.sourceRoots, exclude: c.exclude ?? [] })),
      { useDefaultExcludes: this.config.useDefaultExcludes },
    );
  }

  /** A lowercase full SHA that exists locally (fetching it if needed), or undefined. */
  private sourceRootsOf(component: string): string[] {
    const c = (this.config.components as any[]).find((x) => x.name === component);
    return ((c?.sourceRoots as string[]) ?? []).map((r) => r || '.');
  }

  private async fullSha(ref: string): Promise<string | undefined> {
    try {
      const r = ref.trim();
      let sha: string | null = await this.repo.resolveCommit(r);
      if (!sha && /^[0-9a-fA-F]{7,40}$/.test(r) && (await withTimeout(this.repo.ensureCommit(r), GIT_FETCH_MS, 'git fetch'))) sha = await this.repo.resolveCommit(r);
      sha = sha ? sha.toLowerCase() : null;
      return sha && SHA_RE.test(sha) ? sha : undefined;
    } catch {
      return undefined;
    }
  }

  private async resolveClientShas(
    batchDir: string,
    clientFiles: string[],
  ): Promise<{ shas: Map<string, string>; unresolved: Map<string, string | undefined> }> {
    const shas = new Map<string, string>();
    const unresolved = new Map<string, string | undefined>();
    if (!clientFiles.length) return { shas, unresolved };
    // Peek meta build sha without loading every client JSON into memory.
    const metaProbe: RawClientTest[] = [];
    for (const f of clientFiles.slice(0, 20)) {
      const t = readClientTestFile(f);
      if (t?.metaBuildSha) metaProbe.push(t);
    }
    for (const c of this.components) {
      const wanted = await this.resolveBuildSha(c, metaProbe.length ? metaProbe : readClientTests(batchDir));
      const sha = wanted ? await this.fullSha(wanted) : undefined;
      if (sha) shas.set(c.name, sha);
      else unresolved.set(c.name, wanted);
    }
    return { shas, unresolved };
  }

  private async newClientState(batchDir: string, shas: Map<string, string>): Promise<ClientState> {
    const lib = this.ctx.lib;
    const scope = this.scope();
    const tree: Map<string, string> = await this.repo.lsTree(this.headSha);
    const prepCache = lib.createV8PrepCache?.();
    const mergedClientPathMap = Object.assign({}, ...this.components.map((c) => c.pathMap ?? {}));
    return {
      batchDir,
      shas,
      scope,
      byUrl: makeUrlPathResolver(tree.keys(), (p) => !!scope(p)),
      cache: new lib.FileInventoryCache(),
      io: this.ioFor(!prepCache),
      clientPathMap: Object.keys(mergedClientPathMap).length ? mergedClientPathMap : undefined,
      prepCache,
      inventories: new Map(),
      inventoryByComponent: new Map(),
      scanned: new Map(),
      buildShaOf: new Map(),
      coveredByTest: new Map(),
      evidence: lib.EvidenceAccumulator ? new lib.EvidenceAccumulator() : new FallbackAccumulator(lib.mergeEvidence),
      touched: new Set(),
      done: new Set(),
      processed: 0,
      ms: { read: 0, lines: 0, inventory: 0, evidence: 0 },
    };
  }

  /** Converts one raw client test into the state. A file that cannot be parsed yet is left for a later pass. */
  private async ingestClientFile(state: ClientState, file: string): Promise<void> {
    const lib = this.ctx.lib;
    const { batchDir, ms, scope } = state;
    let t0 = performance.now();
    const t = readClientTestFile(file);
    if (!t) return;
    state.done.add(file);
    const scripts = scriptsForTest(batchDir, t, state.inventories).map((s) => ({
      url: s.url,
      scriptId: s.sourceHash,
      functions: s.functions,
    }));
    let t1 = performance.now();
    ms.read += t1 - t0;
    const repoRoot: string = this.repo.root;
    const cov = await lib.v8ToLines(scripts, {
      getSource: (s: any) => readScript(batchDir, s.scriptId),
      io: state.io,
      normalize: (resolved: string) =>
        lib.normalizeSourcePath(resolved, { repoRoot, pathMap: state.clientPathMap }) ?? (/^https?:\/\//i.test(resolved) ? state.byUrl(resolved) : null),
      prepCache: state.prepCache,
    });
    t0 = performance.now();
    ms.lines += t0 - t1;
    for (const p of cov.keys()) state.touched.add(p);

    const pathsByComponent = new Map<string, string[]>();
    for (const p of cov.keys()) {
      const m = scope(p);
      if (!m || !state.shas.has(m.component.name)) continue;
      (pathsByComponent.get(m.component.name) ?? pathsByComponent.set(m.component.name, []).get(m.component.name)!).push(p);
    }
    const unitsForTest: UnitEvidence[] = [];
    for (const [name, paths] of pathsByComponent) {
      const sha = state.shas.get(name)!;
      let inventory = state.inventoryByComponent.get(name);
      if (!inventory) state.inventoryByComponent.set(name, (inventory = new Map()));
      let scanned = state.scanned.get(name);
      if (!scanned) state.scanned.set(name, (scanned = new Set()));
      const fresh = paths.filter((p) => !scanned!.has(p));
      if (fresh.length) {
        t1 = performance.now();
        for (const p of fresh) scanned.add(p);
        const more: Map<string, any> = await lib.inventoryAtCommit(this.repo, sha, { paths: fresh, scope, cache: state.cache });
        for (const [p, f] of more) inventory.set(p, f);
        ms.inventory += performance.now() - t1;
      }
      t1 = performance.now();
      const files = paths.map((p) => inventory!.get(p)).filter((f) => f !== undefined);
      const { units } = lib.buildEvidence(files, cov, 'CLIENT');
      for (const u of units) {
        if (u.componentName !== name) continue;
        unitsForTest.push(u);
        state.buildShaOf.set(`${u.functionId}|CLIENT`, sha);
      }
      ms.evidence += performance.now() - t1;
    }
    if (unitsForTest.length) {
      t1 = performance.now();
      state.coveredByTest.set(t.ref, new Set(unitsForTest.filter((u) => u.coveredRelLines.length > 0).map((u) => u.functionId)));
      state.evidence.add(unitsForTest);
      ms.evidence += performance.now() - t1;
    }
    state.processed++;
  }

  /**
   * Converts client tests that finished since the last call, while the suite is still running, so the end of the
   * run only has the last few left. Called after each test; never throws and never blocks the caller.
   */
  convertFinishedClientTests(): void {
    if (this.clientClosed || this.clientIncrementalOff || !this.components.length) return;
    if (/^(0|false|no|off)$/i.test(((this.ctx.env ?? process.env).TESTCHIMP_COVERAGE_INCREMENTAL || '').trim())) return;
    this.clientQueue = this.clientQueue
      .then(async () => {
        if (this.clientClosed) return;
        const batchDir = batchRawDir(this.ctx.batchId, this.ctx.env ?? process.env, this.ctx.cwd ?? process.cwd());
        const files = listClientTestFiles(batchDir);
        if (!files.length) return;
        if (!this.clientState) {
          if (++this.clientStartAttempts > MAX_CLIENT_START_ATTEMPTS) {
            this.clientIncrementalOff = true;
            return;
          }
          const { shas, unresolved } = await this.resolveClientShas(batchDir, files);
          // Only start once every browser component resolves; finish() then reports exactly as it would have.
          if (unresolved.size) return;
          this.clientState = await this.newClientState(batchDir, shas);
        }
        const state = this.clientState;
        for (const file of files) {
          if (this.clientClosed) return;
          if (state.done.has(file)) continue;
          await this.ingestClientFile(state, file);
          await new Promise((r) => setImmediate(r));
        }
      })
      .catch((e) => {
        // finish() starts over from the raw files.
        this.clientIncrementalOff = true;
        this.clientState = undefined;
        this.log(`code coverage: converting client tests during the run failed (${(e as Error).message}); converting them at the end instead.`);
      });
  }

  private async uploadEvidence(
    state: ClientState | undefined,
    serverUnits: { units: UnitEvidence[]; sha: string }[] = [],
    noteMem?: (at: string) => void,
  ): Promise<number> {
    const lib = this.ctx.lib;
    noteMem?.('after-client-stream');
    const buildShaOf = state?.buildShaOf ?? new Map<string, string>();
    const coveredByTest = state?.coveredByTest ?? new Map<string, Set<string>>();
    for (const { units, sha } of serverUnits) for (const u of units) buildShaOf.set(`${u.functionId}|SERVER`, sha);
    const merged = [...(state?.evidence.values() ?? []), ...lib.mergeEvidence(serverUnits.flatMap((x) => x.units))];
    if (!merged.length) {
      this.log('code coverage: no repo functions were covered (check source maps and sourceRoots).');
      return 0;
    }
    const processed = state?.processed ?? 0;
    const timing = state ? Object.entries(state.ms).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}s`).join(', ') : '';
    this.log(
      `code coverage: streamed ${processed} client test file(s); touched ${state?.touched.size ?? 0} path(s); ${merged.length} unit(s).` +
        (timing ? ` Client conversion: ${timing}.` : ''),
    );
    const chunks = chunkEvidence(merged);
    for (const [i, chunk] of chunks.entries()) {
      await withRetry(() => this.ctx.api.ingestCodeFunctionEvidence({
        batchInvocationId: this.ctx.batchId,
        chunkIndex: i,
        chunkCount: chunks.length,
        scannerVersion: lib.SCANNER_VERSION,
        evidence: chunk.map((u) => ({
          functionId: u.functionId,
          bodyHash: u.bodyHash,
          side: u.side === 'SERVER' ? 'CODE_SIDE_SERVER' : 'CODE_SIDE_CLIENT',
          componentName: u.componentName,
          buildSha: buildShaOf.get(`${u.functionId}|${u.side}`) ?? '',
          executableRelLines: u.executableRelLines,
          coveredRelLines: u.coveredRelLines,
        })),
      }));
    }

    const clientMerged = merged.filter((u) => u.side === 'CLIENT');
    const { functionIds, tests: bitsets } = lib.buildTestBitsets(clientMerged.map((u) => u.functionId), coveredByTest);
    if (functionIds.length * 36 > MAX_CHUNK_BYTES) {
      this.log('code coverage: too many functions for per-test evidence in one request; skipping per-test detail.');
      return clientMerged.length;
    }
    const takenRefs = new Set<string>();
    const testChunks = chunkTests(Object.entries(bitsets).map(([ref, b]) => ({
      testExecutionRef: namedTestRef(ref, this.testchimpIdByRunnerId, takenRefs),
      coveredBitset: b,
    })));
    for (const [i, chunk] of testChunks.entries()) {
      await withRetry(() => this.ctx.api.ingestCodeTestEvidence({
        batchInvocationId: this.ctx.batchId,
        chunkIndex: i,
        chunkCount: testChunks.length,
        functionIds: i === 0 ? functionIds : [],
        tests: chunk,
      }));
    }
    return clientMerged.length;
  }
}

/**
 * Maps a served source URL (vite, esbuild, plain http: the lib leaves these unresolved) to a repo file by the
 * longest path suffix that matches exactly one in-scope file. Ambiguous or unknown URLs map to null.
 */
export function makeUrlPathResolver(repoPaths: Iterable<string>, inScope: (p: string) => boolean): (url: string) => string | null {
  const byBase = new Map<string, string[]>();
  for (const p of repoPaths) {
    if (!inScope(p)) continue;
    const base = p.slice(p.lastIndexOf('/') + 1);
    (byBase.get(base) ?? byBase.set(base, []).get(base)!).push(p);
  }
  return (url) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(url).pathname);
    } catch {
      return null;
    }
    const parts = pathname.split('/').filter((x) => x && x !== '.' && x !== '..');
    if (!parts.length || parts.includes('node_modules')) return null;
    const candidates = byBase.get(parts[parts.length - 1]);
    if (!candidates) return null;
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(i).join('/');
      const hits = candidates.filter((c) => c === suffix || c.endsWith('/' + suffix));
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) return null;
    }
    return null;
  };
}

async function defaultFetchText(url: string): Promise<string | undefined> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10_000);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    return r.ok ? await r.text() : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function readDiskMap(repoRoot: string, dir: string, url: string): string | undefined {
  try {
    const rel = decodeURIComponent(new URL(url).pathname).replace(/^\/+/, '');
    const file = path.resolve(repoRoot, dir, rel);
    if (!file.startsWith(path.resolve(repoRoot, dir) + path.sep)) return undefined;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}
