/**
 * On-disk layout for client-side code coverage. The fixture (in test workers) writes it and the reporter
 * (in the main process) reads it, so the two never share memory:
 *
 *   <dir>/raw/<batch>/client/<ref>.json    one file per test attempt
 *   <dir>/raw/<batch>/scripts/<hash>.js    script sources, deduplicated by content hash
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

/** One `Profiler.takePreciseCoverage` result. Snapshots of a test are unioned when converted. */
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
  snapshots: RawSnapshot[];
}

export function isCodeCoverageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true)$/i.test((env.TESTCHIMP_CODE_COVERAGE || '').trim());
}

/** Set by the reporter once the batch is open, so workers only record when something will upload it. */
export function isCodeCoverageActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return isCodeCoverageEnabled(env) && /^(1|true)$/i.test((env.TESTCHIMP_CODE_COVERAGE_ACTIVE || '').trim());
}

export function coverageDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  return env.TESTCHIMP_COVERAGE_DIR?.trim() || path.join(cwd, '.testchimp', 'coverage');
}

export function batchRawDir(batchId: string, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  return path.join(coverageDir(env, cwd), 'raw', safeName(batchId));
}

export function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || '_';
}

export function hashSource(source: string): string {
  return crypto.createHash('sha256').update(source).digest('hex').slice(0, 32);
}

export function writeScriptOnce(batchDir: string, hash: string, source: string): void {
  const file = path.join(batchDir, 'scripts', `${hash}.js`);
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write to a temp name first: parallel workers may race on the same script.
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, source);
  fs.renameSync(tmp, file);
}

export function writeClientTest(batchDir: string, test: RawClientTest): string {
  const file = path.join(batchDir, 'client', `${safeName(test.ref)}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(test));
  return file;
}

export function readClientTests(batchDir: string): RawClientTest[] {
  const dir = path.join(batchDir, 'client');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const out: RawClientTest[] = [];
  for (const n of names) {
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
    } catch {
      // A half-written file from a killed worker: skip it rather than fail the whole upload.
    }
  }
  return out;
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

export async function cacheSourceMap(batchDir: string, scriptUrl: string, source: string): Promise<void> {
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
