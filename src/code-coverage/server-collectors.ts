/**
 * Server-side collectors for a batch: one `ServerCollector` per configured collector. `start` zeroes the
 * counters so the batch measures only its own run; `collect` reads them after the tests, while the server is
 * still up (the reporter's onEnd runs before Playwright stops its webServer).
 *
 * Results are line coverage of repo files; the session turns them into function evidence.
 */
import * as fs from 'fs';
import * as path from 'path';
import { batchRawDir } from './raw';

export interface ServerLib {
  NodeInspectorCollector: new (endpoints: string[]) => { start(): Promise<void>; collect(): Promise<any[]>; discard(): Promise<void>; unreachable: string[] };
  ensureJacocoCli(): Promise<string>;
  jacocoDump(jar: string, endpoint: string, dest: string, o: { reset: boolean }): Promise<void>;
  jacocoReportXml(jar: string, exec: string, classes: string[], sources: string[], out: string): Promise<string>;
  dotnetSnapshot(sessionId: string, out: string, o: { reset: boolean }): Promise<void>;
  readCobertura(out: string): string;
  parseJacocoXml(xml: string, resolve: (p: string) => string | null): Map<string, any>;
  parseCoberturaXml(xml: string, resolve: (p: string, sources?: string[]) => string | null): Map<string, any>;
  v8ToLines(scripts: any[], opts: any): Promise<Map<string, any>>;
  normalizeSourcePath(raw: string, opts?: { repoRoot?: string }): string | null;
}

export type ServerResult = { status: 'OK'; cov: Map<string, any> } | { status: 'PENDING' };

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
    // Absolute build paths from another machine: the longest suffix that is a file under a root.
    const parts = rel.split('/');
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(i).join('/');
      for (const r of roots) {
        const cand = [r.replace(/\/+$/, ''), suffix].filter(Boolean).join('/');
        if (repoFiles.has(cand)) return cand;
      }
    }
    return null;
  };
}

function hostPort(endpoint: string): string {
  return endpoint.replace(/^[a-z]+:\/\//i, '');
}

export function createServerCollectors(
  components: any[],
  e: Env,
): ServerCollector[] {
  const out: ServerCollector[] = [];
  const dir = (component: string) => path.join(batchRawDir(e.batchId, e.env, e.cwd), 'server', component);
  for (const comp of components) {
    const roots: string[] = comp.sourceRoots ?? [];
    const resolve = makeReportPathResolver(e.lib, e.repoRoot, roots, e.repoFiles);
    for (const c of comp.collectors ?? []) {
      const base = { component: comp.name, buildSha: c.buildSha };
      if (c.type === 'node-inspector') {
        let node: InstanceType<ServerLib['NodeInspectorCollector']> | undefined;
        out.push({
          ...base, key: `${comp.name}|node-inspector`, type: 'node-inspector', endpoint: hostPort(c.endpoints[0]), resetCapable: true,
          async start() {
            node = new e.lib.NodeInspectorCollector(c.endpoints);
            await node.start();
          },
          async collect() {
            const scripts = await node!.collect();
            const bySource = new Map<string, string>(scripts.map((s: any) => [s.url, s.source]));
            const cov = await e.lib.v8ToLines(scripts, {
              getSource: (s: any) => bySource.get(s.url),
              io: { readFile: (p: string) => { try { return fs.readFileSync(p, 'utf8'); } catch { return undefined; } } },
              normalize: (r: string) => e.lib.normalizeSourcePath(r, { repoRoot: e.repoRoot }),
              identity: (s: any) => e.lib.normalizeSourcePath(s.url, { repoRoot: e.repoRoot }),
            });
            return { status: 'OK', cov };
          },
        });
      } else if (c.type === 'jacoco-tcp') {
        let jar = '';
        out.push({
          ...base, key: `${comp.name}|jacoco-tcp`, type: 'jacoco-tcp', endpoint: c.endpoint, resetCapable: true,
          async start() {
            jar = await e.lib.ensureJacocoCli();
            fs.mkdirSync(dir(comp.name), { recursive: true });
            await e.lib.jacocoDump(jar, c.endpoint, path.join(dir(comp.name), 'discard.exec'), { reset: true });
          },
          async collect() {
            const exec = path.join(dir(comp.name), 'jacoco.exec');
            await e.lib.jacocoDump(jar, c.endpoint, exec, { reset: true });
            const classes = path.resolve(e.repoRoot, c.classesDir);
            const sources = roots.map((r) => path.resolve(e.repoRoot, r));
            const xml = await e.lib.jacocoReportXml(jar, exec, [classes], sources, path.join(dir(comp.name), 'jacoco.xml'));
            return { status: 'OK', cov: e.lib.parseJacocoXml(xml, resolve) };
          },
        });
      } else if (c.type === 'dotnet-coverage') {
        out.push({
          ...base, key: `${comp.name}|dotnet-coverage`, type: 'dotnet-coverage', endpoint: 'localhost', resetCapable: true,
          async start() {
            fs.mkdirSync(dir(comp.name), { recursive: true });
            await e.lib.dotnetSnapshot(c.sessionId, path.join(dir(comp.name), 'discard.cobertura.xml'), { reset: true });
          },
          async collect() {
            const file = path.join(dir(comp.name), 'cobertura.xml');
            await e.lib.dotnetSnapshot(c.sessionId, file, { reset: true });
            return { status: 'OK', cov: e.lib.parseCoberturaXml(e.lib.readCobertura(file), resolve) };
          },
        });
      } else if (c.type === 'coverage-py') {
        out.push({
          ...base, key: `${comp.name}|coverage-py`, type: 'coverage-py', endpoint: '', resetCapable: false,
          async start() {
            // A fresh server per batch: stale data files would be counted into this batch.
            const d = path.resolve(e.repoRoot, c.dataDir);
            if (fs.existsSync(d)) for (const f of fs.readdirSync(d)) if (f.startsWith('.coverage')) fs.rmSync(path.join(d, f), { force: true });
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
