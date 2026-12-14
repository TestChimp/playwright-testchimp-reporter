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
  extractContainerClasses?(
    container: string,
    containerClassesPath: string,
    destDir: string,
    opts?: { includeJars?: string[]; cwd?: string },
  ): Promise<string[]>;
  jacocoDump(jar: string, endpoint: string, dest: string, o: { reset: boolean }): Promise<void>;
  jacocoReportXml(jar: string, exec: string, classes: string[], sources: string[], out: string): Promise<string>;
  dotnetSnapshot(sessionId: string, out: string, o: { reset: boolean; container?: string; cwd?: string }): Promise<void>;
  readCobertura(out: string): string;
  parseJacocoXml(xml: string, resolve: (p: string) => string | null): Map<string, any>;
  parseCoberturaXml(xml: string, resolve: (p: string, sources?: string[]) => string | null): Map<string, any>;
  v8ToLines(scripts: any[], opts: any): Promise<Map<string, any>>;
  normalizeSourcePath(raw: string, opts?: { repoRoot?: string; pathMap?: Record<string, string> }): string | null;
  applyPathMap?(raw: string, pathMap?: Record<string, string>): string | null;
  mergePathMaps?(a?: Record<string, string>, b?: Record<string, string>): Record<string, string> | undefined;
  /** Go (`go-cover`); present from @testchimp/code-coverage 0.2.0. */
  helperReset?(endpoint: string): Promise<void>;
  helperSnapshot?(endpoint: string, destDir: string, allowedName: RegExp): Promise<string[]>;
  GO_SNAPSHOT_NAMES?: RegExp;
  goCovdataTextfmt?(inputDir: string, outFile: string): Promise<string>;
  readGoModules?(files: Iterable<string>, read: (path: string) => string | null): Array<{ dir: string; module: string }>;
  makeGoImportPathResolver?(mods: Array<{ dir: string; module: string }>, repoFiles: Set<string>): (importPathFile: string) => string | null;
  parseGoCoverProfile?(text: string, resolve: (p: string) => string | null): Map<string, any>;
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

function mergeMaps(lib: ServerLib, compMap?: Record<string, string>, collMap?: Record<string, string>): Record<string, string> | undefined {
  if (lib.mergePathMaps) return lib.mergePathMaps(compMap, collMap);
  if (!compMap && !collMap) return undefined;
  return { ...(compMap ?? {}), ...(collMap ?? {}) };
}

function resolveContainerMapOnHost(
  lib: ServerLib,
  repoRoot: string,
  absMapPath: string,
  pathMap?: Record<string, string>,
  sourceMaps?: { from?: string; dir?: string },
): string | undefined {
  const mappedRel = lib.applyPathMap
    ? lib.applyPathMap(absMapPath, pathMap)
    : lib.normalizeSourcePath(absMapPath, { repoRoot, pathMap });
  if (mappedRel) {
    const candidate = path.resolve(repoRoot, mappedRel);
    if (fs.existsSync(candidate)) return candidate;
  }
  if (sourceMaps?.from === 'disk' && sourceMaps.dir) {
    const baseDir = path.resolve(repoRoot, sourceMaps.dir);
    // Try suffix under sourceMaps.dir (for example `/app/dist/routes/x.js.map` -> `<dir>/routes/x.js.map` or `<dir>/dist/routes/x.js.map`).
    const parts = absMapPath.replace(/\\/g, '/').split('/').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const candidate = path.resolve(baseDir, parts.slice(i).join('/'));
      if (candidate.startsWith(baseDir + path.sep) && fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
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
  // The helper's snapshot is not atomic with respect to a concurrent reset, so every call to one helper
  // endpoint runs after the previous one has settled.
  const locks = new Map<string, Promise<unknown>>();
  const serialised = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const run = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
    locks.set(key, run.catch(() => undefined));
    return run;
  };
  for (const comp of components) {
    const roots: string[] = comp.sourceRoots ?? [];
    let idx = 0;
    for (const c of comp.collectors ?? []) {
      const n = idx++;
      const base = { component: comp.name, buildSha: c.buildSha };
      const pathMap = mergeMaps(e.lib, comp.pathMap, c.pathMap);
      const resolve = makeReportPathResolver(e.lib, e.repoRoot, roots, e.repoFiles, pathMap);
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
            const io = {
              readFile: (p: string) => {
                if (c.sourceMaps?.from === 'inline') return undefined;
                try {
                  return fs.readFileSync(p, 'utf8');
                } catch {
                  return undefined;
                }
              },
              resolveLocalPath: (abs: string) => resolveContainerMapOnHost(e.lib, e.repoRoot, abs, pathMap, c.sourceMaps),
            };
            const normalize = (r: string) => e.lib.normalizeSourcePath(r, { repoRoot: e.repoRoot, pathMap });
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
        const hasContainer = !!(c.container && c.containerClassesPath);
        if (!c.endpoint || (!c.classesDir && !hasContainer)) {
          throw new Error(`component ${comp.name}: jacoco-tcp needs "endpoint" and either "classesDir" or ("container" + "containerClassesPath")`);
        }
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
            let classfiles: string[];
            if (hasContainer && e.lib.extractContainerClasses) {
              const includeKey = (c.containerIncludeJars ?? []).slice().sort().join(',');
              const extractKey = `${group}|classes|${c.container}|${c.containerClassesPath}|${includeKey}`;
              classfiles = await once(extractKey, () =>
                e.lib.extractContainerClasses!(
                  c.container,
                  c.containerClassesPath,
                  path.join(dir(group), `container-classes-${n}`),
                  { includeJars: c.containerIncludeJars, cwd: e.repoRoot },
                ),
              );
            } else {
              if (!c.classesDir) {
                throw new Error(`component ${comp.name}: @testchimp/code-coverage is too old for container class extraction; upgrade it or set classesDir`);
              }
              const classes = path.resolve(e.repoRoot, c.classesDir);
              if (!fs.existsSync(classes)) throw new Error(`classesDir ${c.classesDir} does not exist; build before the run`);
              classfiles = [classes];
            }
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
            const xml = await e.lib.jacocoReportXml(jar, exec as string, classfiles, sources, path.join(dir(group), xmlName));
            return { status: 'OK', cov: e.lib.parseJacocoXml(xml, resolve) };
          },
        });
      } else if (c.type === 'dotnet-coverage') {
        const mode: 'live' | 'deferred' = c.mode === 'deferred' ? 'deferred' : 'live';
        if (mode === 'deferred') {
          if (!c.reportPath) throw new Error(`component ${comp.name}: dotnet-coverage mode "deferred" needs "reportPath"`);
          out.push({
            ...base, key: `${comp.name}|dotnet-coverage|${n}`, type: 'dotnet-coverage', endpoint: '', resetCapable: false,
            async start() {
              const target = path.resolve(e.repoRoot, c.reportPath);
              const safe = target.startsWith(path.resolve(e.repoRoot, '.testchimp') + path.sep);
              if (!safe) {
                console.log(`[TestChimp] code coverage: ${comp.name} reportPath ${c.reportPath} is outside .testchimp/, so stale Cobertura files are not cleared automatically.`);
                return;
              }
              if (fs.existsSync(target) && fs.statSync(target).isFile()) {
                fs.rmSync(target, { force: true });
              }
            },
            async collect() {
              return { status: 'PENDING' };
            },
          });
        } else {
          if (!c.sessionId) throw new Error(`component ${comp.name}: dotnet-coverage needs "sessionId"`);
          const group = `dotnet|${c.container ?? 'host'}|${c.sessionId}`;
          const target = c.container ? `container:${c.container}` : 'localhost';
          out.push({
            // Unverified against a live server (spike S5): do not claim isolation we have not proven.
            ...base, key: `${comp.name}|dotnet-coverage|${n}`, type: 'dotnet-coverage', endpoint: target, resetCapable: false,
            async start() {
              await once(`${group}|start`, async () => {
                fs.mkdirSync(dir(group), { recursive: true });
                if (!e.shared) {
                  await e.lib.dotnetSnapshot(c.sessionId, path.join(dir(group), 'discard.cobertura.xml'), {
                    reset: true,
                    container: c.container,
                    cwd: e.repoRoot,
                  });
                }
              });
            },
            async collect() {
              const file = await once(`${group}|snap`, async () => {
                const f = path.join(dir(group), 'cobertura.xml');
                await e.lib.dotnetSnapshot(c.sessionId, f, {
                  reset: !e.shared,
                  container: c.container,
                  cwd: e.repoRoot,
                });
                return f;
              });
              return { status: 'OK', cov: e.lib.parseCoberturaXml(e.lib.readCobertura(file as string), resolve) };
            },
          });
        }
      } else if (c.type === 'go-cover') {
        const mode: 'live' | 'deferred' = c.mode === 'deferred' ? 'deferred' : 'live';
        if (mode === 'deferred') {
          if (!c.coverDir) throw new Error(`component ${comp.name}: go-cover mode "deferred" needs "coverDir"`);
          out.push({
            ...base, key: `${comp.name}|go-cover|${n}`, type: 'go-cover', endpoint: '', resetCapable: false,
            async start() {
              // A fresh server per batch: stale covmeta/covcounters files would be counted into this batch. Only Go
              // coverage data files under .testchimp/ are ever removed.
              const d = path.resolve(e.repoRoot, c.coverDir);
              if (!d.startsWith(path.resolve(e.repoRoot, '.testchimp') + path.sep)) {
                console.log(`[TestChimp] code coverage: ${comp.name} coverDir ${c.coverDir} is outside .testchimp/, so stale Go coverage files are not cleared automatically.`);
                return;
              }
              if (fs.existsSync(d)) {
                for (const f of fs.readdirSync(d)) {
                  if (/^cov(meta|counters)\.[A-Za-z0-9._-]+$/.test(f)) fs.rmSync(path.join(d, f), { force: true });
                }
              }
            },
            async collect() {
              // The Go server writes its counters when it exits; `testchimp coverage collect --batch <id>` reads them after that.
              return { status: 'PENDING' };
            },
          });
        } else {
          const lib = e.lib;
          if (!c.endpoint) throw new Error(`component ${comp.name}: go-cover mode "live" needs "endpoint"`);
          if (!lib.helperReset || !lib.helperSnapshot || !lib.GO_SNAPSHOT_NAMES || !lib.goCovdataTextfmt || !lib.readGoModules || !lib.makeGoImportPathResolver || !lib.parseGoCoverProfile) {
            throw new Error(`component ${comp.name}: @testchimp/code-coverage is too old for go-cover; upgrade to >= 0.2.0`);
          }
          const { helperReset, helperSnapshot, GO_SNAPSHOT_NAMES, goCovdataTextfmt, readGoModules, makeGoImportPathResolver, parseGoCoverProfile } = lib;
          const group = `go|${normalizeEndpoint(c.endpoint)}`;
          out.push({
            ...base, key: `${comp.name}|go-cover|${n}`, type: 'go-cover', endpoint: reportedEndpoint([c.endpoint]), resetCapable: !e.shared,
            async start() {
              // A reset the helper refuses (409: the binary was not built with -cover -covermode=atomic) rejects here;
              // the session then reports this collector as CODE_COLLECTOR_NOT_COLLECTED instead of failing the run.
              // Resetting also zeroes init() and server startup code, so in live mode those never count as covered
              // for the batch. That is expected: it is not worked around.
              await once(`${group}|start`, () => serialised(group, async () => {
                if (!e.shared) await helperReset(c.endpoint);
              }));
            },
            async collect() {
              const snapDir = await once(`${group}|snap`, () => serialised(group, async () => {
                const d = path.join(dir(group), 'snapshot');
                fs.rmSync(d, { recursive: true, force: true });
                await helperSnapshot(c.endpoint, d, GO_SNAPSHOT_NAMES);
                return d;
              }));
              const text = await once(`${group}|textfmt`, () => goCovdataTextfmt(snapDir, path.join(dir(group), 'profile.txt')));
              const mods = readGoModules(e.repoFiles, (p) => {
                try {
                  return fs.readFileSync(path.resolve(e.repoRoot, p), 'utf8');
                } catch {
                  return null;
                }
              });
              return { status: 'OK', cov: parseGoCoverProfile(text, makeGoImportPathResolver(mods, e.repoFiles)) };
            },
          });
        }
      } else if (c.type === 'coverage-py') {
        out.push({
          ...base, key: `${comp.name}|coverage-py|${n}`, type: 'coverage-py', endpoint: '', resetCapable: false,
          async start() {
            // A fresh server per batch: stale data files would be counted into this batch. Only coverage.py's own
            // data/report files under .testchimp/ are ever removed.
            const d = path.resolve(e.repoRoot, c.dataDir);
            const safe = d.startsWith(path.resolve(e.repoRoot, '.testchimp') + path.sep);
            if (!safe) {
              console.log(`[TestChimp] code coverage: ${comp.name} dataDir ${c.dataDir} is outside .testchimp/, so stale coverage files are not cleared automatically.`);
              return;
            }
            if (fs.existsSync(d)) {
              for (const f of fs.readdirSync(d)) {
                if (f === '.coverage' || /^\.coverage\.[^/]+$/.test(f) || /^tc-coverage-report\.(json|xml)$/.test(f)) {
                  fs.rmSync(path.join(d, f), { force: true });
                }
              }
            }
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
  pathMap?: Record<string, string>,
): (p: string, sources?: string[]) => string | null {
  return (p, sources) => {
    const candidatesToTry = [p, ...(sources ?? []).map((s) => `${s.replace(/\/+$/, '')}/${p.replace(/^\/+/, '')}`)];
    for (const raw of candidatesToTry) {
      const abs = lib.normalizeSourcePath(raw, { repoRoot, pathMap });
      if (abs && repoFiles.has(abs)) return abs;
    }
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
