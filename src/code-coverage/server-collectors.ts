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
  parseJacocoXml(xml: string, resolve: (p: string, sources?: string[]) => string | null): Map<string, any>;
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
  /** Rust (`rust-llvm-cov`); present in the @testchimp/code-coverage release that adds Rust support. */
  RUST_SNAPSHOT_NAMES?: RegExp;
  findLlvmTools?(opts?: { env?: NodeJS.ProcessEnv; cwd?: string }): Promise<{ profdata: string; cov: string }>;
  rustProfrawToLcov?(
    profraws: string[],
    binary: string,
    workDir: string,
    opts?: { tools?: { profdata: string; cov: string } },
  ): Promise<string>;
  RustProfileMismatchError?: new (...a: any[]) => Error;
  parseLcov?(text: string, resolve: (p: string) => string | null): Map<string, any>;
  dockerCopyOut?(selector: string, containerPath: string, hostDest: string, opts?: { cwd?: string }): Promise<void>;
  /** Kotlin and Java report paths by declared package; present from @testchimp/code-coverage 0.4.0. */
  readJvmPackage?(content: string | null | undefined): string | null;
  resolveJvmSourceByPackage?(reportPath: string, candidates: string[], readPackage: (path: string) => string | null): string | null;
}

/**
 * `liveBlobs`: git blob hash of the script text actually running, for files that run unbundled (no source map).
 * `diag`: what the collector saw, to explain an empty result (node-inspector only).
 */
export type ServerResult =
  | {
      status: 'OK';
      cov: Map<string, any>;
      liveBlobs?: Map<string, string>;
      diag?: { scripts: number; ran: number; sampleUrls: string[] };
    }
  | { status: 'PENDING' };

/** How many inspector scripts had any function called while coverage was on, with a few of their URLs. */
export function inspectorDiag(scripts: { url?: string; functions?: { ranges?: { count: number }[] }[] }[]): { scripts: number; ran: number; sampleUrls: string[] } {
  const ran = scripts.filter((s) => (s.functions ?? []).some((f) => (f.ranges ?? []).some((r) => r.count > 0)));
  return { scripts: scripts.length, ran: ran.length, sampleUrls: ran.slice(0, 3).map((s) => String(s.url ?? '')) };
}

export interface ServerCollector {
  key: string;
  component: string;
  type: string;
  /** host:port reported to the server (drives the shared-environment decision). */
  endpoint: string;
  resetCapable: boolean;
  buildSha?: { from: string; var?: string; url?: string; jsonPath?: string };
  hasPathMap?: boolean;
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
  /**
   * Reads repo files as they are at the commit a collector's build is attributed to (git blobs, never the working
   * tree). Without it, report paths that differ from the class package cannot be resolved.
   */
  git?: {
    readFilesAtBuildSha(paths: string[], spec?: { from: string; var?: string; url?: string; jsonPath?: string }): Promise<Map<string, string>>;
  };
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
      const pathMap = mergeMaps(e.lib, comp.pathMap, c.pathMap);
      const base = { component: comp.name, buildSha: c.buildSha, hasPathMap: !!pathMap && Object.keys(pathMap).length > 0 };
      const jvmIndex = e.git && c.type === 'jacoco-tcp'
        ? createJvmPackageIndex(e.lib, roots, e.repoFiles, (paths) => e.git!.readFilesAtBuildSha(paths, c.buildSha))
        : undefined;
      const resolve = makeReportPathResolver(e.lib, e.repoRoot, roots, e.repoFiles, pathMap, jvmIndex);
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
            return { status: 'OK', cov, liveBlobs, diag: inspectorDiag(scripts) };
          },
        });
      } else if (c.type === 'jacoco-tcp') {
        const hasContainer = !!(c.container && c.containerClassesPath);
        const classesDirs: string[] = Array.isArray(c.classesDirs) ? c.classesDirs.filter((d: unknown) => typeof d === 'string' && d) : [];
        if (!c.endpoint || (!c.classesDir && !classesDirs.length && !hasContainer)) {
          throw new Error(`component ${comp.name}: jacoco-tcp needs "endpoint" and either "classesDir", "classesDirs" or ("container" + "containerClassesPath")`);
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
              if (!c.classesDir && !classesDirs.length) {
                throw new Error(`component ${comp.name}: @testchimp/code-coverage is too old for container class extraction; upgrade it or set classesDir`);
              }
              if (!classesDirs.length) {
                const classes = path.resolve(e.repoRoot, c.classesDir);
                if (!fs.existsSync(classes)) throw new Error(`classesDir ${c.classesDir} does not exist; build before the run`);
                classfiles = [classes];
              } else {
                // The JaCoCo CLI fails hard on a missing --classfiles dir, and a Kotlin-only module has no build/classes/java/main.
                const wanted = [...new Set([...(c.classesDir ? [c.classesDir as string] : []), ...classesDirs])];
                const present = wanted.filter((d) => fs.existsSync(path.resolve(e.repoRoot, d)));
                const missing = wanted.filter((d) => !present.includes(d));
                if (!present.length) throw new Error(missingClassDirsError(wanted));
                if (missing.length) console.log(`[TestChimp] code coverage: ${comp.name}: ${skippedClassDirsMessage(missing)}`);
                classfiles = present.map((d) => path.resolve(e.repoRoot, d));
              }
            }
            const exec = await once(`${group}|dump`, async () => {
              const jar = await e.lib.ensureJacocoCli();
              const file = path.join(dir(group), 'jacoco.exec');
              try {
                await e.lib.jacocoDump(e.lib.verifiedJar ? e.lib.verifiedJar(jar) : jar, c.endpoint, file, { reset: !e.shared });
              } catch (err) {
                // The library asks whether the agent is running; at the end of a run it usually was, and has been stopped.
                if (/-javaagent/.test((err as Error).message)) console.log(`[TestChimp] code coverage: lost the JaCoCo agent at ${c.endpoint} during the run. If Playwright's webServer starts it, add globalTeardown: require.resolve('@testchimp/playwright/coverage-teardown') to your Playwright config.`);
                throw err;
              }
              return file;
            });
            const jar = e.lib.verifiedJar ? e.lib.verifiedJar(await e.lib.ensureJacocoCli()) : await e.lib.ensureJacocoCli();
            const sources = roots.map((r) => path.resolve(e.repoRoot, r));
            // Unique XML per collector (component + index): shared jacoco endpoints must not overwrite each other.
            const xmlName = `${comp.name.replace(/[^A-Za-z0-9._-]+/g, '_')}-${n}.xml`;
            const xml = await e.lib.jacocoReportXml(jar, exec as string, classfiles, sources, path.join(dir(group), xmlName));
            // A report path is built from the class package, which can differ from the folder. Parse once; for the
            // paths no root join can place, look at the declared packages of same-named repo files (read from git at
            // the build commit), then parse again.
            const unresolved = new Set<string>();
            let cov = e.lib.parseJacocoXml(xml, (p, s) => {
              const hit = resolve(p, s);
              if (!hit) unresolved.add(p);
              return hit;
            });
            if (jvmIndex) {
              // Paths no root explains, and suffix guesses whose declared package has not been checked yet.
              const check = [...new Set([...unresolved, ...jvmIndex.needed()])];
              if (check.length) {
                try {
                  await jvmIndex.prepare(check);
                  cov = e.lib.parseJacocoXml(xml, resolve);
                } catch (err) {
                  // A git failure must not lose the evidence already parsed: keep the tentative suffix matches.
                  console.log(`[TestChimp] code coverage: ${comp.name}: could not read sources at the build commit (${(err as Error).message}); using path matches without the package check.`);
                }
              }
            }
            return { status: 'OK', cov };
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
                const written: string[] = await helperSnapshot(c.endpoint, d, GO_SNAPSHOT_NAMES);
                // covmeta alone converts to every block at 0: that is never evidence, so it is not collected.
                if (!written.some((f) => path.basename(f).startsWith('covcounters.'))) {
                  throw new Error(`the Go cover helper at ${c.endpoint} returned no covcounters files (covermode must be atomic, and the server instrumented with -cover)`);
                }
                return d;
              }));
              const text = await once(`${group}|textfmt`, () => goCovdataTextfmt(snapDir, path.join(dir(group), 'profile.txt')));
              // go.mod as of the build commit, so module paths match the tree the evidence is attributed to.
              const modPaths = [...e.repoFiles].filter((f) => f === 'go.mod' || f.endsWith('/go.mod'));
              const atCommit = e.git ? await e.git.readFilesAtBuildSha(modPaths, c.buildSha) : undefined;
              const mods = readGoModules(e.repoFiles, (p) => {
                if (atCommit) return atCommit.get(p) ?? null;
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
      } else if (c.type === 'rust-llvm-cov') {
        const mode: 'live' | 'deferred' = c.mode === 'deferred' ? 'deferred' : 'live';
        if (mode === 'deferred') {
          if (!c.profileDir) throw new Error(`component ${comp.name}: rust-llvm-cov mode "deferred" needs "profileDir"`);
          out.push({
            ...base, key: `${comp.name}|rust-llvm-cov|${n}`, type: 'rust-llvm-cov', endpoint: '', resetCapable: false,
            async start() {
              // A fresh server per batch: the profile name is <pid>-<signature>_<n>.profraw, so a stale file from an
              // earlier run would be merged into this batch. Only *.profraw files under .testchimp/ are ever removed.
              const d = path.resolve(e.repoRoot, c.profileDir);
              if (!d.startsWith(path.resolve(e.repoRoot, '.testchimp') + path.sep)) {
                console.log(`[TestChimp] code coverage: ${comp.name} profileDir ${c.profileDir} is outside .testchimp/, so stale Rust profile files are not cleared automatically.`);
              } else if (fs.existsSync(d)) {
                for (const f of fs.readdirSync(d)) {
                  if (/\.profraw$/.test(f)) fs.rmSync(path.join(d, f), { force: true });
                }
              }
              // Rust writes nothing at startup, so an empty profile dir later means one of these three, never zero coverage.
              console.log(`[TestChimp] code coverage: ${comp.name} (rust-llvm-cov, deferred) writes its profile when the server exits: the server must exit gracefully (SIGKILL or an unhandled SIGTERM writes nothing) and the binary must be built with -C instrument-coverage.`);
            },
            async collect() {
              // The Rust server writes its profile when it exits; `testchimp coverage collect --batch <id>` reads it after that.
              // An empty profileDir then is NOT zero coverage: it is reported as not collected (unclean exit, never ran, or not instrumented).
              return { status: 'PENDING' };
            },
          });
        } else {
          const lib = e.lib;
          if (!c.endpoint) throw new Error(`component ${comp.name}: rust-llvm-cov mode "live" needs "endpoint"`);
          const hasContainer = !!(c.container && c.containerBinaryPath);
          if (!c.binary && !hasContainer) throw new Error(`component ${comp.name}: rust-llvm-cov needs "binary", or "container" together with "containerBinaryPath"`);
          if (!lib.helperReset || !lib.helperSnapshot || !lib.RUST_SNAPSHOT_NAMES || !lib.findLlvmTools || !lib.rustProfrawToLcov || !lib.parseLcov || (hasContainer && !lib.dockerCopyOut)) {
            throw new Error(`component ${comp.name}: @testchimp/code-coverage is too old for rust-llvm-cov; upgrade to >= 0.3.0`);
          }
          const { helperReset, helperSnapshot, RUST_SNAPSHOT_NAMES, findLlvmTools, rustProfrawToLcov, parseLcov } = lib;
          const endpointKey = normalizeEndpoint(c.endpoint);
          const group = `rust|${endpointKey}`;
          // One snapshot and one conversion per endpoint and binary, shared by the components that list it.
          const lcovKey = `${group}|lcov|${hasContainer ? `${c.container}:${c.containerBinaryPath}` : path.resolve(e.repoRoot, c.binary)}`;
          out.push({
            ...base, key: `${comp.name}|rust-llvm-cov|${n}`, type: 'rust-llvm-cov', endpoint: reportedEndpoint([c.endpoint]), resetCapable: !e.shared,
            async start() {
              // A reset the helper refuses (409) rejects here; the session then reports this collector as
              // CODE_COLLECTOR_NOT_COLLECTED instead of failing the run. Resetting also zeroes the counters of startup
              // code (main, runtime setup, initialisers), so in live mode those never count as covered for the batch.
              // That is expected: it is not worked around. Use deferred mode if startup code must count.
              await once(`${group}|start`, () => serialised(group, async () => {
                if (!e.shared) await helperReset(c.endpoint);
              }));
            },
            async collect() {
              const lcov = await once(lcovKey, () => serialised(group, async () => {
                const groupDir = dir(`${group}|${n}`);
                fs.mkdirSync(groupDir, { recursive: true });
                // A fresh directory per endpoint and batch, never reused: stale profiles from another run or collector
                // would be merged in. Everything is removed afterwards, including a binary copied out of a container.
                const work = fs.mkdtempSync(path.join(groupDir, 'rust-'));
                try {
                  const profDir = path.resolve(work, 'profile');
                  await helperSnapshot(c.endpoint, profDir, RUST_SNAPSHOT_NAMES);
                  // Absolute paths: llvm reads an argument starting with "-" as an option.
                  const profraws = fs.readdirSync(profDir).filter((f) => RUST_SNAPSHOT_NAMES.test(f)).sort().map((f) => path.resolve(profDir, f));
                  let binary: string;
                  if (hasContainer) {
                    binary = path.resolve(work, 'binary');
                    await lib.dockerCopyOut!(c.container, c.containerBinaryPath, binary, { cwd: e.repoRoot });
                  } else {
                    binary = path.resolve(e.repoRoot, c.binary);
                    if (!fs.existsSync(binary)) throw new Error(`binary ${c.binary} does not exist; build it with -C instrument-coverage before the run`);
                  }
                  // The llvm tools must come from the toolchain that built the binary: look them up from the project
                  // directory so a project's rust-toolchain.toml is honoured (the library function takes no cwd).
                  const tools = await findLlvmTools({ env: { ...process.env, ...e.env }, cwd: e.cwd });
                  return await rustProfrawToLcov(profraws, binary, path.resolve(work, 'out'), { tools });
                } catch (err) {
                  throw explainRustError(lib, err);
                } finally {
                  fs.rmSync(work, { recursive: true, force: true });
                }
              }));
              return { status: 'OK', cov: parseLcov(lcov, resolve) };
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

/** Same wording in the CLI (`testchimp coverage collect`), so keep the two in step. */
export const skippedClassDirsMessage = (missing: string[]): string => `skipped class dirs that do not exist: ${missing.join(', ')}`;
export const missingClassDirsError = (configured: string[]): string =>
  `none of the configured class dirs exists (${configured.join(', ')}); build before the run`;

const tail = (text: string, max = 600): string => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `...${t.slice(-max)}` : t;
};

/** Turns a Rust profile error into a message that says what to fix. Anything that is not a profile mismatch passes through. */
function explainRustError(lib: ServerLib, err: unknown): unknown {
  const ctor = lib.RustProfileMismatchError;
  const isMismatch = (ctor && err instanceof ctor) || (err as Error)?.name === 'RustProfileMismatchError';
  if (!isMismatch) return err;
  const cause = (err as any).cause as string | undefined;
  const llvm = tail(String((err as any).llvmText ?? (err as Error).message));
  switch (cause) {
    case 'binary-mismatch':
      return new Error('the binary does not match the running server (rebuild, or point "binary"/"containerBinaryPath" at the binary that is running)');
    case 'version-mismatch':
      return new Error(`the llvm tools come from a different rustc than the one that built the binary. Install the tools of that toolchain with "rustup component add llvm-tools-preview" (same toolchain, for example via rust-toolchain.toml), or point LLVM_PROFDATA and LLVM_COV at its llvm-profdata and llvm-cov. For a container build, the host needs the same rustc version as the container. llvm said: ${llvm}`);
    case 'not-instrumented':
      return new Error(`the binary has no coverage data: it was not built with -C instrument-coverage. llvm said: ${llvm}`);
    case 'no-profile':
      return new Error(`llvm found no usable profile to merge: the helper snapshot was empty or unreadable, so the server is probably not running a binary built with -C instrument-coverage, or the helper is not linked into it. llvm said: ${llvm}`);
    default:
      if (/check-binary-ids/i.test(llvm)) {
        return new Error(`the llvm-cov of this toolchain does not support --check-binary-ids, which the collector needs, so it needs a newer Rust toolchain to build the binary and provide the llvm tools. llvm said: ${llvm}`);
      }
      return new Error(`llvm could not read the coverage profile. llvm said: ${llvm}`);
  }
}

export interface JvmPackageIndex {
  /** Reads the declared package of every same-named candidate of these report paths. Call before parsing again. */
  prepare(reportPaths: string[]): Promise<void>;
  /** The repo file for a report path that `prepare` has seen, or null. */
  lookup(reportPath: string): string | null;
  /**
   * What the declared packages say about a report path: `{ file }` (null when no candidate or more than one
   * matches) once at least one same-named candidate's package was readable; undefined when not prepared yet or
   * when no candidate could be read, in which case the caller keeps its own guess.
   */
  decision(reportPath: string): { file: string | null } | undefined;
  /** Remember a path whose guess should be checked by the next `prepare`. */
  need(reportPath: string): void;
  /** Paths noted by `need` that `prepare` has not seen yet. */
  needed(): string[];
}

const underRoot = (file: string, root: string): boolean => {
  const r = root.replace(/\/+$/, '');
  return !r || r === '.' || file.startsWith(`${r}/`);
};

/**
 * Package index for JaCoCo report paths whose folder differs from the class package (S10: legal in Kotlin, and
 * possible in Java). Candidates are the repo files under the component roots with the report file's base name;
 * `read` returns their contents from git at the build commit, never from the working tree.
 */
export function createJvmPackageIndex(
  lib: Pick<ServerLib, 'readJvmPackage' | 'resolveJvmSourceByPackage'>,
  roots: string[],
  repoFiles: Set<string>,
  read: (paths: string[]) => Promise<Map<string, string>>,
): JvmPackageIndex | undefined {
  if (!lib.readJvmPackage || !lib.resolveJvmSourceByPackage) return undefined;
  const readPackage = lib.readJvmPackage.bind(lib);
  const resolveByPackage = lib.resolveJvmSourceByPackage.bind(lib);
  const byName = new Map<string, string[]>();
  for (const f of repoFiles) {
    if (!/\.(kt|java)$/.test(f) || !roots.some((r) => underRoot(f, r))) continue;
    const name = f.slice(f.lastIndexOf('/') + 1);
    const list = byName.get(name);
    if (list) list.push(f);
    else byName.set(name, [f]);
  }
  const packages = new Map<string, string | null>();
  const decisions = new Map<string, { file: string | null }>();
  const prepared = new Set<string>();
  const wantedLater = new Set<string>();
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\/+/, '');
  return {
    async prepare(reportPaths) {
      const wanted = [...new Set(reportPaths.map(norm))].filter((p) => /\.(kt|java)$/.test(p) && !prepared.has(p));
      const need = new Set<string>();
      for (const p of wanted) for (const f of byName.get(p.slice(p.lastIndexOf('/') + 1)) ?? []) if (!packages.has(f)) need.add(f);
      if (need.size) {
        const got = await read([...need]);
        for (const f of need) packages.set(f, readPackage(got.get(f)));
      }
      for (const p of wanted) {
        prepared.add(p);
        wantedLater.delete(p);
        const cands = byName.get(p.slice(p.lastIndexOf('/') + 1)) ?? [];
        if (!cands.some((f) => packages.get(f) != null)) continue; // nothing readable: no opinion
        decisions.set(p, { file: resolveByPackage(p, cands, (f) => packages.get(f) ?? null) });
      }
    },
    lookup: (p) => decisions.get(norm(p))?.file ?? null,
    decision: (p) => decisions.get(norm(p)),
    need(p) {
      const n = norm(p);
      if (/\.(kt|java)$/.test(n) && !prepared.has(n)) wantedLater.add(n);
    },
    needed: () => [...wantedLater],
  };
}

/** Maps a report path (`com/acme/Foo.java`, an absolute build path, ...) onto a repo file under the component's roots. */
export function makeReportPathResolver(
  lib: Pick<ServerLib, 'normalizeSourcePath'>,
  repoRoot: string,
  roots: string[],
  repoFiles: Set<string>,
  pathMap?: Record<string, string>,
  packageIndex?: Pick<JvmPackageIndex, 'lookup'> & Partial<Pick<JvmPackageIndex, 'decision' | 'need'>>,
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
    // A suffix match is a guess. For Kotlin and Java the declared package can contradict it (`orders/Mappers.kt` for
    // `com/acme/legacy/orders/Mappers.kt`), so once the package index has read the candidates it decides.
    const jvm = !!packageIndex && /\.(kt|java)$/.test(rel);
    const guess = (hit: string): string | null => {
      if (!jvm) return hit;
      const d = packageIndex!.decision?.(rel);
      if (d) return d.file;
      packageIndex!.need?.(rel);
      return hit;
    };
    const parts = rel.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      const suffix = parts.slice(i).join('/');
      for (const r of roots) {
        const cand = [r.replace(/\/+$/, ''), suffix].filter(Boolean).join('/');
        if (repoFiles.has(cand)) return guess(cand);
        // A root that is itself the `src` directory (sourceRoots: ["api/src"]) while the report path is `/app/src/main.rs`:
        // the suffix starts with the root's own last segment, so look beside it, not under it.
        const trimmed = r.replace(/\/+$/, '');
        const last = trimmed.slice(trimmed.lastIndexOf('/') + 1);
        if (last && parts[i] === last && i < parts.length - 1) {
          const beside = [trimmed.slice(0, Math.max(0, trimmed.length - last.length)).replace(/\/+$/, ''), suffix].filter(Boolean).join('/');
          if (repoFiles.has(beside)) return guess(beside);
        }
      }
    }
    // Kotlin and Java name the report path after the class package, not the folder.
    if (packageIndex && /\.(kt|java)$/.test(rel)) return packageIndex.lookup(rel);
    return null;
  };
}
