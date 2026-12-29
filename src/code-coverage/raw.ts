/**
 * On-disk layout for client-side code coverage. The fixture (in test workers) writes it and the reporter
 * (in the main process) reads it, so the two never share memory:
 *
 *   <dir>/raw/<batch>/client/<ref>.json       hit-only per test attempt (seen + hits)
 *   <dir>/raw/<batch>/scripts/<hash>.js       script sources, deduplicated by content hash
 *   <dir>/raw/<batch>/inventory/<hash>.json   full V8 function list, once per script hash per batch
 *
 * Nothing here leaves the machine: the reporter turns it into hashes, signatures and line numbers.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface V8FunctionCoverage {
  functionName?: string;
  isBlockCoverage?: boolean;
  ranges: { startOffset: number; endOffset: number; count: number }[];
}

export interface RawScript {
  url: string;
  sourceHash: string;
  functions: V8FunctionCoverage[];
}

/** @deprecated Legacy poller shape; finish() still accepts it for older raw dirs. */
export interface RawSnapshot {
  scripts: RawScript[];
}

export interface RawClientTest {
  ref: string;
  testId: string;
  retry: number;
  title: string;
  /** Value of `<meta name="testchimp-build-sha">`, when the app has one. */
  metaBuildSha?: string;
  /** Source hashes observed during the test (inventory files under inventory/). */
  seen?: string[];
  /** Merged count>0 V8 functions for the test. */
  hits?: RawScript[];
  /** Legacy full snapshots; prefer seen+hits. */
  snapshots?: RawSnapshot[];
}

/** `TESTCHIMP_ENABLE_CODE_COVERAGE`, or the older `TESTCHIMP_CODE_COVERAGE` when it is unset. */
function codeCoverageFlag(env: NodeJS.ProcessEnv): string {
  return (env.TESTCHIMP_ENABLE_CODE_COVERAGE || '').trim() || (env.TESTCHIMP_CODE_COVERAGE || '').trim();
}

export function isCodeCoverageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true)$/i.test(codeCoverageFlag(env));
}

export type CodeCoverageMode = 'on' | 'off' | 'auto';

/** Nearest `.testchimp/coverage.json` at or above `startDir`, stopping at the git root. */
export function findCoverageConfig(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, '.testchimp', 'coverage.json');
    if (fs.existsSync(candidate)) return candidate;
    if (fs.existsSync(path.join(dir, '.git'))) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * `on` / `off` when TESTCHIMP_ENABLE_CODE_COVERAGE (or TESTCHIMP_CODE_COVERAGE) is set (1, true / 0, false, no, off). Unset: `auto` when the repo
 * has `.testchimp/coverage.json`, so a configured project measures coverage without anyone remembering the flag.
 */
export function resolveCodeCoverageMode(env: NodeJS.ProcessEnv, startDir: string): CodeCoverageMode {
  const raw = codeCoverageFlag(env);
  if (/^(1|true)$/i.test(raw)) return 'on';
  if (raw) return 'off';
  return findCoverageConfig(startDir) ? 'auto' : 'off';
}

/** Set by the reporter once the batch is open, so workers only record when something will upload it. */
export function isCodeCoverageActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return isCodeCoverageEnabled(env) && /^(1|true)$/i.test((env.TESTCHIMP_CODE_COVERAGE_ACTIVE || '').trim());
}

/** Optional safety-net poll interval (ms). Unset or 0 = CDP nav flush + wraps only. */
export function coveragePollMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.TESTCHIMP_COVERAGE_POLL_MS || '').trim();
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function coverageDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  return env.TESTCHIMP_COVERAGE_DIR?.trim() || path.join(cwd, '.testchimp', 'coverage');
}

export function batchRawDir(batchId: string, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  return path.join(coverageDir(env, cwd), 'raw', safeName(batchId));
}

/**
 * Whether a batch's raw folder can go once its evidence is uploaded and the batch closed. Kept when a collector
 * still needs it (`testchimp coverage collect` for PENDING, a rerun for UNRESOLVED) or TESTCHIMP_COVERAGE_KEEP_RAW is set.
 */
export function rawBatchRemovable(statuses: string[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (/^(1|true)$/i.test((env.TESTCHIMP_COVERAGE_KEEP_RAW || '').trim())) return false;
  return !statuses.some((s) => s === 'CODE_COLLECTOR_PENDING' || s === 'CODE_COLLECTOR_UNRESOLVED');
}

/** Deletes a batch's raw folder, then the `raw/` folder above it when it is left empty. */
export function removeRawBatchDir(batchDir: string): void {
  try {
    fs.rmSync(batchDir, { recursive: true, force: true });
    const rawDir = path.dirname(batchDir);
    if (!fs.readdirSync(rawDir).length) fs.rmdirSync(rawDir);
  } catch {
    /* best effort */
  }
}

export function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || '_';
}

export function hashSource(source: string): string {
  return crypto.createHash('sha256').update(source).digest('hex').slice(0, 32);
}

function writeOnceAtomic(file: string, contents: string | Buffer): void {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, contents);
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

const READY_FILE = 'ready.json';

/** Written by the reporter once coverage start-up has settled (batch open and server collectors attached, or off). */
export function writeCoverageReady(batchDir: string, active: boolean): void {
  try {
    fs.mkdirSync(batchDir, { recursive: true });
    const tmp = path.join(batchDir, `${READY_FILE}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ active, at: Date.now() }));
    fs.renameSync(tmp, path.join(batchDir, READY_FILE));
  } catch {
    /* workers fall back to their timeout */
  }
}

/** Default wait: batch open (15 s) plus server collector start (20 s), with a margin. */
export const DEFAULT_READY_TIMEOUT_MS = 45_000;

export function coverageReadyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.TESTCHIMP_COVERAGE_READY_TIMEOUT_MS || '').trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_READY_TIMEOUT_MS;
}

/**
 * Waits until the reporter has written the ready file. Playwright does not await the reporter's onBegin, so
 * without this the first tests run before server collectors attach and their server-side calls are lost.
 * Returns true when it appeared, false on timeout.
 */
export async function waitForCoverageReady(batchDir: string, timeoutMs: number, pollMs = 100): Promise<boolean> {
  const file = path.join(batchDir, READY_FILE);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (fs.existsSync(file)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export function writeScriptOnce(batchDir: string, hash: string, source: string): void {
  writeOnceAtomic(path.join(batchDir, 'scripts', `${hash}.js`), source);
}

/** Full V8 inventory for a script hash (write-once per batch). */
export function writeInventoryOnce(batchDir: string, hash: string, script: RawScript): void {
  writeOnceAtomic(path.join(batchDir, 'inventory', `${hash}.json`), JSON.stringify(script));
}

export function readInventory(batchDir: string, hash: string): RawScript | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(batchDir, 'inventory', `${hash}.json`), 'utf8'));
  } catch {
    return undefined;
  }
}

export function writeClientTest(batchDir: string, test: RawClientTest): string {
  const file = path.join(batchDir, 'client', `${safeName(test.ref)}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The reporter converts these while the suite runs, so it must never see a half-written file.
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(test));
  fs.renameSync(tmp, file);
  return file;
}

export function listClientTestFiles(batchDir: string): string[] {
  const dir = path.join(batchDir, 'client');
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .sort()
      .map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

export function readClientTestFile(file: string): RawClientTest | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Loads every client test into memory. Prefer {@link listClientTestFiles} + {@link readClientTestFile} for finish(). */
export function readClientTests(batchDir: string): RawClientTest[] {
  const out: RawClientTest[] = [];
  for (const f of listClientTestFiles(batchDir)) {
    const t = readClientTestFile(f);
    if (t) out.push(t);
  }
  return out;
}

/**
 * Scripts to feed v8ToLines for one test: inventory (full) for each seen hash, overlaid with hit counts.
 * Falls back to legacy snapshots[] when present without seen/hits.
 */
export function scriptsForTest(
  batchDir: string,
  test: RawClientTest,
  inventories?: Map<string, RawScript | undefined>,
): RawScript[] {
  if (test.hits || test.seen) {
    const byHash = new Map<string, RawScript>();
    for (const hash of test.seen ?? []) {
      let inv: RawScript | undefined;
      if (!inventories) inv = readInventory(batchDir, hash);
      else if (inventories.has(hash)) inv = inventories.get(hash);
      else inventories.set(hash, (inv = readInventory(batchDir, hash)));
      // Functions are shared with the cache: overlayHits copies one before changing it.
      if (inv) byHash.set(hash, { url: inv.url, sourceHash: hash, functions: inv.functions.slice() });
    }
    for (const hit of test.hits ?? []) {
      const cur = byHash.get(hit.sourceHash);
      if (!cur) {
        byHash.set(hit.sourceHash, { url: hit.url, sourceHash: hit.sourceHash, functions: hit.functions.map(cloneFn) });
        continue;
      }
      overlayHits(cur.functions, hit.functions);
    }
    return [...byHash.values()];
  }
  // Legacy: union snapshot scripts (already may include full then hits).
  const byHash = new Map<string, RawScript>();
  for (const snap of test.snapshots ?? []) {
    for (const s of snap.scripts) {
      const cur = byHash.get(s.sourceHash);
      if (!cur) {
        byHash.set(s.sourceHash, { url: s.url, sourceHash: s.sourceHash, functions: s.functions.map(cloneFn) });
      } else {
        overlayHits(cur.functions, s.functions);
      }
    }
  }
  return [...byHash.values()];
}

function cloneFn(f: V8FunctionCoverage): V8FunctionCoverage {
  return {
    functionName: f.functionName,
    isBlockCoverage: f.isBlockCoverage,
    ranges: f.ranges.map((r) => ({ ...r })),
  };
}

function fnKey(f: V8FunctionCoverage): string {
  return `${f.functionName ?? ''}|${f.ranges[0]?.startOffset ?? 0}:${f.ranges[0]?.endOffset ?? 0}`;
}

/** Entries of `into` may be shared with other tests, so each one is cloned before its first change. */
function overlayHits(into: V8FunctionCoverage[], hits: V8FunctionCoverage[]): void {
  const index = new Map<string, number>();
  for (let i = 0; i < into.length; i++) {
    const k = fnKey(into[i]);
    if (!index.has(k)) index.set(k, i);
  }
  const owned = new Set<number>();
  for (const h of hits) {
    if (!h.ranges?.some((r) => r.count > 0)) continue;
    const key = fnKey(h);
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, into.length);
      owned.add(into.length);
      into.push(cloneFn(h));
      continue;
    }
    if (!owned.has(at)) {
      into[at] = cloneFn(into[at]);
      owned.add(at);
    }
    const existing = into[at];
    for (const r of h.ranges) {
      if (r.count <= 0) continue;
      const hit = existing.ranges.find((x) => x.startOffset === r.startOffset && x.endOffset === r.endOffset);
      if (hit) hit.count = Math.max(hit.count, r.count);
      else existing.ranges.push({ ...r });
    }
    markRan(existing.ranges, h.ranges);
  }
}

type Range = V8FunctionCoverage['ranges'][number];

/**
 * The count at every offset of one function's ranges, as back-to-back pieces: the smallest range over an offset
 * wins, the later one of two the same size. Ranges merged from several takes need not nest.
 */
function paint(ranges: Range[]): Range[] {
  const edges = [...new Set(ranges.flatMap((r) => [r.startOffset, r.endOffset]))].sort((a, b) => a - b);
  const edgeAt = new Map(edges.map((offset, i) => [offset, i]));
  const counts: (number | undefined)[] = new Array(Math.max(0, edges.length - 1));
  // The first unpainted piece at or after i, so that each piece is painted once.
  const next = edges.map((_, i) => i);
  const free = (i: number) => {
    while (next[i] !== i) i = next[i] = next[next[i]];
    return i;
  };
  const winnersFirst = ranges
    .slice()
    .reverse()
    .sort((a, b) => a.endOffset - a.startOffset - (b.endOffset - b.startOffset) || b.startOffset - a.startOffset);
  for (const r of winnersFirst) {
    const end = edgeAt.get(r.endOffset)!;
    for (let i = free(edgeAt.get(r.startOffset)!); i < end; i = free(i + 1)) {
      counts[i] = r.count;
      next[i] = i + 1;
    }
  }
  const out: Range[] = [];
  counts.forEach((count, i) => {
    if (count !== undefined) out.push({ startOffset: edges[i], endOffset: edges[i + 1], count });
  });
  return out;
}

/**
 * Adds to `into` a counted range wherever `from` ran and `into` says it did not. V8 sends a sub-range only where
 * the count differs from the range around it, so a later run of the whole function sends nothing that would replace
 * an earlier sub-range with no count. It only ever adds coverage, and only what `from` ran.
 */
export function markRan(into: Range[], from: Range[]): void {
  if (!into.some((r) => r.count <= 0)) return;
  const mine = paint(into);
  const theirs = paint(from);
  for (let i = 0, j = 0; i < mine.length && j < theirs.length; ) {
    const a = mine[i];
    const b = theirs[j];
    const startOffset = Math.max(a.startOffset, b.startOffset);
    const endOffset = Math.min(a.endOffset, b.endOffset);
    if (startOffset < endOffset && a.count <= 0 && b.count > 0) into.push({ startOffset, endOffset, count: b.count });
    if (a.endOffset <= endOffset) i++;
    if (b.endOffset <= endOffset) j++;
  }
}

export function readScript(batchDir: string, hash: string): string | undefined {
  try {
    return fs.readFileSync(path.join(batchDir, 'scripts', `${hash}.js`), 'utf8');
  } catch {
    return undefined;
  }
}

function mapCacheFile(batchDir: string, url: string): string {
  return path.join(batchDir, 'maps', `${crypto.createHash('sha1').update(url).digest('hex')}.map`);
}

/** The cached source map for a URL, if {@link cacheSourceMap} stored one during the run. */
export function readCachedSourceMap(batchDir: string, url: string): string | undefined {
  try {
    return fs.readFileSync(mapCacheFile(batchDir, url), 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Fetches a served script's source map while the app is still up and keeps it with the batch's raw files.
 * Playwright stops its `webServer` before the reporter converts the raw data, so the map cannot be fetched then.
 * Best effort: a script without a map, or a failed fetch, caches nothing.
 */
const MAX_MAP_BYTES = 20 * 1024 * 1024;
/** Maps already tried by this process (hits and misses), so a failing map is not retried by every test. */
const triedMaps = new Set<string>();

/** Fetches still running: whoever asks for the same map waits for the same fetch. */
const fetchingMaps = new Map<string, Promise<void>>();

export function cacheSourceMap(batchDir: string, scriptUrl: string, source: string): Promise<void> {
  const id = `${batchDir}|${scriptUrl}`;
  let pending = fetchingMaps.get(id);
  if (!pending) {
    pending = fetchSourceMap(batchDir, scriptUrl, source).finally(() => fetchingMaps.delete(id));
    fetchingMaps.set(id, pending);
  }
  return pending;
}

async function fetchSourceMap(batchDir: string, scriptUrl: string, source: string): Promise<void> {
  try {
    const m = /\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/.exec(source.slice(-2000));
    if (!m || m[1].startsWith('data:')) return;
    const mapUrl = new URL(m[1], scriptUrl);
    // The page controls this URL: only the script's own origin is fetched, never redirected elsewhere.
    if (mapUrl.origin !== new URL(scriptUrl).origin) return;
    const key = mapUrl.toString();
    if (triedMaps.has(`${batchDir}|${key}`)) return;
    triedMaps.add(`${batchDir}|${key}`);
    const file = mapCacheFile(batchDir, key);
    if (fs.existsSync(file)) return;
    const res = await fetch(key, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!res.ok) return;
    if (Number(res.headers.get('content-length') ?? 0) > MAX_MAP_BYTES) return;
    const text = await res.text();
    if (text.length > MAX_MAP_BYTES) return;
    const json = JSON.parse(text);
    if (!json || typeof json !== 'object' || (!Array.isArray(json.sources) && !Array.isArray(json.sections))) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch {
    // coverage is best effort
  }
}
