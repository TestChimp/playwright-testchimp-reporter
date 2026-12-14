const { describe, it } = require('node:test');
const assert = require('node:assert');
const { makeReportPathResolver, createServerCollectors } = require('../dist/code-coverage/server-collectors.js');

const files = new Set(['svc/src/main/java/com/acme/Foo.java', 'svc/src/app.ts', 'other/src/app.ts']);
const lib = { normalizeSourcePath: (p) => (p.startsWith('/') ? p.replace('/repo/', '') : null) };

describe('makeReportPathResolver', () => {
  const r = makeReportPathResolver(lib, '/repo', ['svc/src/main/java', 'svc/src'], files);
  it('maps package-relative JaCoCo paths under a source root', () => {
    assert.strictEqual(r('com/acme/Foo.java'), 'svc/src/main/java/com/acme/Foo.java');
  });
  it('maps absolute paths inside the repo and foreign build paths by suffix', () => {
    assert.strictEqual(r('/repo/svc/src/app.ts'), 'svc/src/app.ts');
    assert.strictEqual(r('/ci/build/src/main/java/com/acme/Foo.java'), 'svc/src/main/java/com/acme/Foo.java');
    assert.strictEqual(r('/elsewhere/app.ts'), null, 'a bare file name is not attributed');
  });
  it('rejects unknown files', () => {
    assert.strictEqual(r('com/acme/Missing.java'), null);
  });
});

describe('createServerCollectors', () => {
  const env = (l) => ({ lib: l, repoRoot: '/repo', repoFiles: files, batchId: 'b1', env: {}, cwd: '/repo' });
  it('builds one collector per server config and reports coverage-py as pending', async () => {
    const comps = [{ name: 'api', sourceRoots: ['svc/src'], collectors: [
      { type: 'browser' }, { type: 'coverage-py', dataDir: '/nonexistent-dir' },
      { type: 'jacoco-tcp', endpoint: 'localhost:6300', classesDir: 'build/classes' },
    ] }];
    const out = createServerCollectors(comps, env(lib));
    assert.deepStrictEqual(out.map((c) => c.type), ['coverage-py', 'jacoco-tcp']);
    assert.strictEqual(out[1].endpoint, 'localhost:6300');
    await out[0].start();
    assert.deepStrictEqual(await out[0].collect(), { status: 'PENDING' });
  });
});

describe('collector sharing and safety', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { normalizeEndpoint } = require('../dist/code-coverage/server-collectors.js');
  it('normalizes localhost and 127.0.0.1 to one endpoint', () => {
    assert.strictEqual(normalizeEndpoint('localhost:9229'), normalizeEndpoint('http://127.0.0.1:9229'));
  });
  it('reads a shared inspector once for two components', async () => {
    let started = 0, collected = 0;
    class Node { constructor() { this.unreachable = []; } async start() { started++; } async collect() { collected++; return []; } }
    const l = { ...lib, NodeInspectorCollector: Node, v8ToLines: async () => new Map() };
    const mk = (name) => ({ name, sourceRoots: ['svc/src'], collectors: [{ type: 'node-inspector', endpoints: ['localhost:9229'] }] });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sc-'));
    const out = createServerCollectors([mk('a'), mk('b')], { lib: l, repoRoot: tmp, repoFiles: files, batchId: 'x', env: { TESTCHIMP_COVERAGE_DIR: tmp }, cwd: tmp });
    for (const c of out) await c.start();
    for (const c of out) await c.collect();
    assert.deepStrictEqual([started, collected], [1, 1]);
    assert.notStrictEqual(out[0].key, out[1].key);
  });
  it('does not claim isolation for dotnet-coverage and only clears coverage.py data files under .testchimp', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-sc-'));
    fs.mkdirSync(path.join(tmp, '.testchimp/py'), { recursive: true });
    for (const f of ['.coverage', '.coverage.h.1.x', '.coveragerc']) fs.writeFileSync(path.join(tmp, '.testchimp/py', f), '');
    fs.writeFileSync(path.join(tmp, '.coveragerc'), '');
    const comps = [{ name: 'p', sourceRoots: ['svc/src'], collectors: [
      { type: 'coverage-py', dataDir: '.testchimp/py' }, { type: 'coverage-py', dataDir: '.' }, { type: 'dotnet-coverage', sessionId: 's' } ] }];
    const out = createServerCollectors(comps, { lib, repoRoot: tmp, repoFiles: files, batchId: 'x', env: { TESTCHIMP_COVERAGE_DIR: tmp }, cwd: tmp });
    assert.strictEqual(out[2].resetCapable, false);
    await out[0].start(); await out[1].start();
    assert.deepStrictEqual(fs.readdirSync(path.join(tmp, '.testchimp/py')), ['.coveragerc']);
    assert.ok(fs.existsSync(path.join(tmp, '.coveragerc')));
  });

  it('wires pathMap for containerized node-inspector without falsely flagging compiled dist scripts in liveBlobs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-node-c-'));
    fs.mkdirSync(path.join(tmp, 'services/scriptservice/dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'services/scriptservice/dist/server.js.map'), '{"version":3}');
    class Node {
      constructor() { this.unreachable = []; }
      async start() {}
      async collect() {
        return [{ url: 'file:///app/dist/server.js', scriptId: '1', functions: [], source: 'console.log(1);\n//# sourceMappingURL=server.js.map' }];
      }
    }
    let receivedMappedContent;
    let normalizedResult;
    const containerLib = {
      NodeInspectorCollector: Node,
      applyPathMap: (raw, map) => (map && raw.startsWith('/app/') ? `services/scriptservice/${raw.slice(5)}` : null),
      normalizeSourcePath: (raw, opts) => {
        if (opts?.pathMap && raw.includes('/app/')) {
          const idx = raw.indexOf('/app/');
          return `services/scriptservice/${raw.slice(idx + 5)}`;
        }
        return null;
      },
      v8ToLines: async (_scripts, opts) => {
        const localPath = opts.io.resolveLocalPath('/app/dist/server.js.map');
        receivedMappedContent = localPath ? opts.io.readFile(localPath) : undefined;
        normalizedResult = opts.normalize('/app/server.ts');
        return new Map([[normalizedResult, { executable: new Set([1]), covered: new Set([1]) }]]);
      },
    };
    const repoSet = new Set(['services/scriptservice/server.ts']);
    const comps = [{
      name: 'scriptservice',
      sourceRoots: ['services/scriptservice'],
      pathMap: { '/app': 'services/scriptservice' },
      collectors: [{ type: 'node-inspector', endpoints: ['127.0.0.1:9229'] }],
    }];
    const out = createServerCollectors(comps, { lib: containerLib, repoRoot: tmp, repoFiles: repoSet, batchId: 'b-node', env: { TESTCHIMP_COVERAGE_DIR: tmp }, cwd: tmp });
    await out[0].start();
    const res = await out[0].collect();
    assert.strictEqual(res.status, 'OK');
    assert.strictEqual(receivedMappedContent, '{"version":3}');
    assert.strictEqual(normalizedResult, 'services/scriptservice/server.ts');
    assert.strictEqual(res.liveBlobs.size, 0, 'compiled dist script with source map is not added to liveBlobs');
  });

  it('supports jacoco-tcp container class extraction and dotnet-coverage container/deferred modes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-jac-c-'));
    fs.mkdirSync(path.join(tmp, '.testchimp/dotnet'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.testchimp/dotnet/cobertura.xml'), '<stale/>');
    const extractedCalls = [];
    const dotnetCalls = [];
    const cLib = {
      ...lib,
      ensureJacocoCli: async () => '/fake/jacococli.jar',
      jacocoDump: async () => {},
      extractContainerClasses: async (container, cPath, _dest, opts) => {
        extractedCalls.push({ container, cPath, includeJars: opts.includeJars });
        return ['/extracted/classes', '/extracted/libs/feature-ingest.jar'];
      },
      jacocoReportXml: async (_jar, _exec, classfiles) => {
        assert.deepStrictEqual(classfiles, ['/extracted/classes', '/extracted/libs/feature-ingest.jar']);
        return '<report/>';
      },
      parseJacocoXml: () => new Map([['svc/src/main/java/com/acme/Foo.java', {}]]),
      dotnetSnapshot: async (sid, out, opts) => {
        dotnetCalls.push({ sid, container: opts.container, reset: opts.reset });
        fs.writeFileSync(out, '<coverage/>');
      },
      readCobertura: (f) => fs.readFileSync(f, 'utf8'),
      parseCoberturaXml: () => new Map(),
    };
    const comps = [
      {
        name: 'featureservice',
        sourceRoots: ['svc/src/main/java'],
        collectors: [{
          type: 'jacoco-tcp',
          endpoint: '127.0.0.1:6301',
          container: 'compose:featureservice',
          containerClassesPath: '/app/app.jar',
          containerIncludeJars: ['feature-ingest-*.jar'],
        }],
      },
      {
        name: 'billing-live',
        sourceRoots: ['svc/src'],
        collectors: [{ type: 'dotnet-coverage', mode: 'live', sessionId: 's1', container: 'compose:billing' }],
      },
      {
        name: 'billing-def',
        sourceRoots: ['svc/src'],
        collectors: [{ type: 'dotnet-coverage', mode: 'deferred', reportPath: '.testchimp/dotnet/cobertura.xml' }],
      },
    ];
    const out = createServerCollectors(comps, { lib: cLib, repoRoot: tmp, repoFiles: files, batchId: 'b-cont', env: { TESTCHIMP_COVERAGE_DIR: tmp }, cwd: tmp });
    for (const c of out) await c.start();
    assert.strictEqual(fs.existsSync(path.join(tmp, '.testchimp/dotnet/cobertura.xml')), false, 'deferred stale cobertura cleared');
    const r0 = await out[0].collect();
    const r1 = await out[1].collect();
    const r2 = await out[2].collect();
    assert.strictEqual(r0.status, 'OK');
    assert.strictEqual(extractedCalls.length, 1);
    assert.strictEqual(extractedCalls[0].container, 'compose:featureservice');
    assert.strictEqual(r1.status, 'OK');
    assert.strictEqual(dotnetCalls[0].container, 'compose:billing');
    assert.deepStrictEqual(r2, { status: 'PENDING' });
  });
});

describe('go-cover collector', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const goFiles = new Set(['go.mod', 'svc/main.go', 'svc/pkg/util.go']);
  const GO_NAMES = /^cov(meta|counters)\.[A-Za-z0-9._-]+$/;
  const mkLib = (calls, over = {}) => ({
    ...lib,
    GO_SNAPSHOT_NAMES: GO_NAMES,
    helperReset: async (ep) => { calls.push(['reset', ep]); },
    helperSnapshot: async (ep, dest, re) => { calls.push(['snapshot', ep, path.basename(dest), re === GO_NAMES]); return []; },
    goCovdataTextfmt: async (inDir, outFile) => { calls.push(['textfmt', path.basename(inDir)]); return 'mode: atomic\nexample.com/app/svc/main.go:3.1,4.2 1 1\n'; },
    readGoModules: (fl, read) => { calls.push(['mods', [...fl].includes('go.mod'), read('go.mod')]); return [{ dir: '', module: 'example.com/app' }]; },
    makeGoImportPathResolver: (mods, rf) => (p) => (p.startsWith('example.com/app/') && rf.has(p.slice(16)) ? p.slice(16) : null),
    parseGoCoverProfile: (text, resolve) => new Map([[resolve('example.com/app/svc/main.go'), { text }]]),
    ...over,
  });
  const tmpRepo = () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-go-'));
    fs.writeFileSync(path.join(tmp, 'go.mod'), 'module example.com/app\n');
    return tmp;
  };
  const envFor = (l, tmp, extra = {}) => ({ lib: l, repoRoot: tmp, repoFiles: goFiles, batchId: 'g1', env: { TESTCHIMP_COVERAGE_DIR: tmp }, cwd: tmp, ...extra });
  const comp = (c, name = 'api') => ({ name, sourceRoots: ['svc'], collectors: [{ type: 'go-cover', ...c }] });

  it('go-cover live: reset at start, snapshot+parse at collect', async () => {
    const calls = []; const tmp = tmpRepo();
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7100' })], envFor(mkLib(calls), tmp));
    assert.strictEqual(col.type, 'go-cover');
    assert.strictEqual(col.endpoint, 'localhost:7100');
    assert.strictEqual(col.resetCapable, true);
    await col.start();
    assert.deepStrictEqual(calls, [['reset', 'localhost:7100']]);
    const r = await col.collect();
    assert.strictEqual(r.status, 'OK');
    assert.deepStrictEqual([...r.cov.keys()], ['svc/main.go']);
    assert.deepStrictEqual(calls.slice(1).map((c) => c[0]), ['snapshot', 'textfmt', 'mods']);
    assert.deepStrictEqual(calls[3], ['mods', true, 'module example.com/app\n']);
    assert.strictEqual(calls[1][3], true, 'snapshot uses GO_SNAPSHOT_NAMES');
    assert.strictEqual(calls[1][2], 'snapshot');
    assert.strictEqual(calls[2][1], 'snapshot', 'covdata reads the snapshot dir');
  });

  it('go-cover live: shared environment skips reset and is not reset-capable', async () => {
    const calls = []; const tmp = tmpRepo();
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7100' })], envFor(mkLib(calls), tmp, { shared: true }));
    assert.strictEqual(col.resetCapable, false);
    await col.start();
    assert.deepStrictEqual(calls, []);
  });

  it('go-cover live: two components on one endpoint reset and snapshot once', async () => {
    const calls = []; const tmp = tmpRepo();
    const out = createServerCollectors([comp({ endpoint: 'localhost:7100' }, 'a'), comp({ endpoint: '127.0.0.1:7100' }, 'b')], envFor(mkLib(calls), tmp));
    for (const c of out) await c.start();
    for (const c of out) await c.collect();
    assert.strictEqual(calls.filter((c) => c[0] === 'reset').length, 1);
    assert.strictEqual(calls.filter((c) => c[0] === 'snapshot').length, 1);
  });

  it('go-cover live: reset and snapshot calls for one endpoint never overlap', async () => {
    const tmp = tmpRepo();
    let active = 0, maxActive = 0;
    const slow = (fn) => async (...a) => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 20)); const v = await fn(...a); active--; return v; };
    const l = mkLib([], { helperReset: slow(async () => {}), helperSnapshot: slow(async () => []) });
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7100' })], envFor(l, tmp));
    await Promise.all([col.start(), col.collect()]);
    assert.strictEqual(maxActive, 1);
  });

  it('go-cover live: reset 409 marks the collector failed', async () => {
    const tmp = tmpRepo();
    class HelperError extends Error { constructor(m, s) { super(m); this.name = 'HelperError'; this.status = s; } }
    const msg = 'cover helper reset at localhost:7100 failed (409): counters cannot be reset: covermode is not atomic';
    const l = mkLib([], { helperReset: async () => { throw new HelperError(msg, 409); } });
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7100' })], envFor(l, tmp));
    await assert.rejects(() => col.start(), (e) => e.message === msg);
  });

  it('go-cover deferred: clears coverDir, returns PENDING', async () => {
    const tmp = tmpRepo();
    fs.mkdirSync(path.join(tmp, '.testchimp/gocov'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.testchimp/gocov/covmeta.abc'), 'x');
    fs.writeFileSync(path.join(tmp, '.testchimp/gocov/covcounters.abc.1.2'), 'x');
    fs.writeFileSync(path.join(tmp, '.testchimp/gocov/notes.txt'), 'keep');
    fs.mkdirSync(path.join(tmp, 'outside'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'outside/covmeta.keep'), 'x');
    const calls = [];
    const out = createServerCollectors([comp({ mode: 'deferred', coverDir: '.testchimp/gocov' }, 'a'), comp({ mode: 'deferred', coverDir: 'outside' }, 'b')], envFor(mkLib(calls), tmp));
    assert.strictEqual(out[0].endpoint, '');
    assert.strictEqual(out[0].resetCapable, false);
    await out[0].start(); await out[1].start();
    assert.deepStrictEqual(fs.readdirSync(path.join(tmp, '.testchimp/gocov')), ['notes.txt'], 'only Go coverage data files are removed');
    assert.ok(fs.existsSync(path.join(tmp, 'outside/covmeta.keep')), 'only .testchimp/ is cleared');
    assert.deepStrictEqual(await out[0].collect(), { status: 'PENDING' });
    assert.deepStrictEqual(calls, []);
  });

  it('go-cover: an old @testchimp/code-coverage fails with an upgrade message', () => {
    const tmp = tmpRepo();
    assert.throws(
      () => createServerCollectors([comp({ endpoint: 'localhost:7100' }, 'api')], envFor(lib, tmp)),
      /component api: @testchimp\/code-coverage is too old for go-cover; upgrade to >= 0\.2\.0/,
    );
  });
});
