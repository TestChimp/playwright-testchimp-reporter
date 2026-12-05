/**
 * Server-side collectors for a batch: one `ServerCollector` per configured collector. `start` zeroes the
 * counters so the batch measures only its own run; `collect` reads them after the tests, while the server is
 * still up (the reporter's onEnd runs before Playwright stops its webServer).
 *
 * Results are line coverage of repo files; the session turns them into function evidence.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { batchRawDir } from './raw';

export interface ServerLib {
  NodeInspectorCollector: new (endpoints: string[]) => { start(): Promise<void>; collect(): Promise<any[]>; discard(): Promise<void>; unreachable: string[] };
  ensureJacocoCli(): Promise<string>;
  verifiedJar?(jar: string): string;
  jacocoDump(jar: string, endpoint: string, dest: string, o: { reset: boolean }): Promise<void>;
  jacocoReportXml(jar: string, exec: string, classes: string[], sources: string[], out: string): Promise<string>;
  dotnetSnapshot(sessionId: string, out: string, o: { reset: boolean }): Promise<void>;
  readCobertura(out: string): string;
  parseJacocoXml(xml: string, resolve: (p: string) => string | null): Map<string, any>;
  parseCoberturaXml(xml: string, resolve: (p: string, sources?: string[]) => string | null): Map<string, any>;
  v8ToLines(scripts: any[], opts: any): Promise<Map<string, any>>;
  normalizeSourcePath(raw: string, opts?: { repoRoot?: string }): string | null;
}

/** `liveBlobs`: git blob hash of the script text actually running, for files that run unbundled (no source map). */
export type ServerResult = { status: 'OK'; cov: Map<string, any>; liveBlobs?: Map<string, string> } | { status: 'PENDING' };

export interface ServerCollector {
  key: string;
  component: string;
  type: string;
  /** host:port reported to the server (drives the shared-environment decision). */
  endpoint: string;
  resetCapable: boolean;
  buildSha?: { from: string; var?: string; url?: string; jsonPath?: string };
  start(): Promise<void>;
  collect(): Promise<ServerResult>;
}

interface Env {
  lib: ServerLib;
  repoRoot: string;
  repoFiles: Set<string>;
  batchId: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Concurrent runs share the server: do not zero its counters. */
  shared?: boolean;
}

export function gitBlobHash(text: string): string {
  const buf = Buffer.from(text, 'utf8');
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

/** localhost and 127.0.0.1 are the same endpoint. */
export function normalizeEndpoint(e: string): string {
  return e.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^localhost(?=:|$)/, '127.0.0.1');
}

const isLoopback = (e: string) => /^(127\.|\[?::1\]?|localhost)/i.test(e.trim().replace(/^[a-z]+:\/\//, ''));

/** What the server sees for the shared-environment decision: the first non-loopback endpoint, else the first one. */
function reportedEndpoint(list: string[]): string {
  const norm = list.map((e) => e.replace(/^[a-z]+:\/\//i, ''));
  return norm.find((e) => !isLoopback(e)) ?? norm[0] ?? '';
}

export function createServerCollectors(components: any[], e: Env): ServerCollector[] {
  const out: ServerCollector[] = [];
  const dir = (key: string) => path.join(batchRawDir(e.batchId, e.env, e.cwd), 'server', key.replace(/[^A-Za-z0-9._-]+/g, '_'));
  // One process serves every component that lists it, and reading V8/JaCoCo counters takes (zeroes) them:
  // start and read each endpoint once, then let every component pick its own files out of the result.
  const memo = new Map<string, Promise<any>>();
  const once = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    let p = memo.get(key);
    if (!p) memo.set(key, (p = fn()));
    return p as Promise<T>;
  };
  for (const comp of components) {
    const roots: string[] = comp.sourceRoots ?? [];
    const resolve = makeReportPathResolver(e.lib, e.repoRoot, roots, e.repoFiles);
    let idx = 0;
    for (const c of comp.collectors ?? []) {
      const n = idx++;
      const base = { component: comp.name, buildSha: c.buildSha };
      if (c.type === 'node-inspector') {
        const endpoints: string[] = c.endpoints ?? [];
        if (!endpoints.length) throw new Error(`component ${comp.name}: node-inspector needs "endpoints"`);
        const group = `node|${endpoints.map(normalizeEndpoint).sort().join(',')}`;
        out.push({
          ...base, key: `${comp.name}|node-inspector|${n}`, type: 'node-inspector', endpoint: reportedEndpoint(endpoints), resetCapable: !e.shared,
          async start() {
            await once(`${group}|start`, async () => {
              const node = new e.lib.NodeInspectorCollector(endpoints);
              await node.start();
              if (node.unreachable.length) console.log(`[TestChimp] code coverage: no inspector at ${node.unreachable.join(', ')}; functions only those processes ran will look uncovered.`);
              memo.set(`${group}|node`, Promise.resolve(node));
            });
          },
          async collect() {
            const scripts = await once(`${group}|collect`, async () => {
              const node: any = await memo.get(`${group}|node`);
              const got = await node.collect();
              const d = dir(group);
              fs.mkdirSync(d, { recursive: true });
              fs.writeFileSync(path.join(d, 'scripts.json'), JSON.stringify(got));
              if (node.unreachable.length) console.log(`[TestChimp] code coverage: lost the inspector at ${node.unreachable.join(', ')} during the run. If Playwright's webServer starts it, add globalTeardown: require.resolve('@testchimp/playwright/coverage-teardown') to your Playwright config.`);
              return got as any[];
            });
            const io = { readFile: (p: string) => { try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; } } };
            const normalize = (r: string) => e.lib.normalizeSourcePath(r, { repoRoot: e.repoRoot });
            const cov = await e.lib.v8ToLines(scripts, { getSource: (s: any) => s.source, io, normalize, identity: (s: any) => normalize(s.url), unreportedAsUncovered: true });
            const liveBlobs = new Map<string, string>();
            for (const s of scripts) {
              const p = normalize(s.url);
              if (p && e.repoFiles.has(p) && !/sourceMappingURL=/.test(s.source)) liveBlobs.set(p, gitBlobHash(s.source));
            }
            return { status: 'OK', cov, liveBlobs };
          },
        });
      } else if (c.type === 'jacoco-tcp') {
        if (!c.endpoint || !c.classesDir) throw new Error(`component ${comp.name}: jacoco-tcp needs "endpoint" and "classesDir"`);
        const group = `jacoco|${normalizeEndpoint(c.endpoint)}`;
        out.push({
          ...base, key: `${comp.name}|jacoco-tcp|${n}`, type: 'jacoco-tcp', endpoint: reportedEndpoint([c.endpoint]), resetCapable: !e.shared,
          async start() {
            await once(`${group}|start`, async () => {
              const jar = await e.lib.ensureJacocoCli();
              fs.mkdirSync(dir(group), { recursive: true });
              if (!e.shared) await e.lib.jacocoDump(jar, c.endpoint, path.join(dir(group), 'discard.exec'), { reset: true });
            });
          },
          async collect() {
            const classes = path.resolve(e.repoRoot, c.classesDir);
            if (!fs.existsSync(classes)) throw new Error(`classesDir ${c.classesDir} does not exist; build before the run`);
            const exec = await once(`${group}|dump`, async () => {
              const jar = await e.lib.ensureJacocoCli();
              const file = path.join(dir(group), 'jacoco.exec');
              await e.lib.jacocoDump(e.lib.verifiedJar ? e.lib.verifiedJar(jar) : jar, c.endpoint, file, { reset: !e.shared });
              return file;
            });
            const jar = e.lib.verifiedJar ? e.lib.verifiedJar(await e.lib.ensureJacocoCli()) : await e.lib.ensureJacocoCli();
            const sources = roots.map((r) => path.resolve(e.repoRoot, r));
            // Unique XML per collector (component + index): shared jacoco endpoints must not overwrite each other.
            const xmlName = `${comp.name.replace(/[^A-Za-z0-9._-]+/g, '_')}-${n}.xml`;
            const xml = await e.lib.jacocoReportXml(jar, exec as string, [classes], sources, path.join(dir(group), xmlName));
            return { status: 'OK', cov: e.lib.parseJacocoXml(xml, resolve) };
          },
        });
      } else if (c.type === 'dotnet-coverage') {
        if (!c.sessionId) throw new Error(`component ${comp.name}: dotnet-coverage needs "sessionId"`);
        const group = `dotnet|${c.sessionId}`;
        out.push({
          // Unverified against a live server (spike S5): do not claim isolation we have not proven.
          ...base, key: `${comp.name}|dotnet-coverage|${n}`, type: 'dotnet-coverage', endpoint: 'localhost', resetCapable: false,
          async start() {
            await once(`${group}|start`, async () => {
              fs.mkdirSync(dir(group), { recursive: true });
              if (!e.shared) await e.lib.dotnetSnapshot(c.sessionId, path.join(dir(group), 'discard.cobertura.xml'), { reset: true });
            });
          },
          async collect() {
            const file = await once(`${group}|snap`, async () => {
              const f = path.join(dir(group), 'cobertura.xml');
              await e.lib.dotnetSnapshot(c.sessionId, f, { reset: !e.shared });
              return f;
            });
            return { status: 'OK', cov: e.lib.parseCoberturaXml(e.lib.readCobertura(file as string), resolve) };
          },
        });
      } else if (c.type === 'coverage-py') {
        out.push({
          ...base, key: `${comp.name}|coverage-py|${n}`, type: 'coverage-py', endpoint: '', resetCapable: false,
          async start() {
            // A fresh server per batch: stale data files would be counted into this batch. Only coverage.py's own
            // data files (".coverage" / ".coverage.<host>.<pid>.<rand>") under .testchimp/ are ever removed.
            const d = path.resolve(e.repoRoot, c.dataDir);
            const safe = d.startsWith(path.resolve(e.repoRoot, '.testchimp') + path.sep);
            if (!safe) {
              console.log(`[TestChimp] code coverage: ${comp.name} dataDir ${c.dataDir} is outside .testchimp/, so stale coverage files are not cleared automatically.`);
              return;
            }
            if (fs.existsSync(d)) for (const f of fs.readdirSync(d)) if (f === '.coverage' || /^\.coverage\.[^/]+$/.test(f)) fs.rmSync(path.join(d, f), { force: true });
          },
          async collect() {
            // The Python server is still running; `testchimp coverage collect --batch <id>` finishes this after it stops.
            return { status: 'PENDING' };
          },
        });
      }
    }
  }
  return out;
}

/** Maps a report path (`com/acme/Foo.java`, an absolute build path, ...) onto a repo file under the component's roots. */
export function makeReportPathResolver(
  lib: Pick<ServerLib, 'normalizeSourcePath'>,
  repoRoot: string,
  roots: string[],
  repoFiles: Set<string>,
): (p: string) => string | null {
  return (p) => {
    const abs = lib.normalizeSourcePath(p, { repoRoot });
    if (abs && repoFiles.has(abs)) return abs;
    const rel = p.replace(/\\/g, '/').replace(/^\/+/, '');
    for (const r of roots) {
      const cand = [r.replace(/\/+$/, ''), rel].filter(Boolean).join('/');
      if (repoFiles.has(cand)) return cand;
    }
    // Absolute build paths from another machine: the longest suffix that is a file under a root. A bare file
    // name is too weak to attribute (a generated class would match a same-named repo file), so it is never tried.
    const parts = rel.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      const suffix = parts.slice(i).join('/');
      for (const r of roots) {
        const cand = [r.replace(/\/+$/, ''), suffix].filter(Boolean).join('/');
        if (repoFiles.has(cand)) return cand;
      }
    }
    return null;
  };
}
