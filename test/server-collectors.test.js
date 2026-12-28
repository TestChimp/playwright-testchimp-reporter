const { describe, it } = require('node:test');
const assert = require('node:assert');
const { makeReportPathResolver, createServerCollectors, createJvmPackageIndex } = require('../dist/code-coverage/server-collectors.js');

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
    helperSnapshot: async (ep, dest, re) => { calls.push(['snapshot', ep, path.basename(dest), re === GO_NAMES]); return [path.join(dest, 'covmeta.a'), path.join(dest, 'covcounters.a.1.2')]; },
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
    const l = mkLib([], { helperReset: slow(async () => {}), helperSnapshot: slow(async () => ['/s/covcounters.a.1.2']) });
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7100' })], envFor(l, tmp));
    await Promise.all([col.start(), col.collect()]);
    assert.strictEqual(maxActive, 1);
  });

  it('go-cover live: go.mod is read at the build commit, not from the working tree', async () => {
    const calls = []; const tmp = tmpRepo(); // working tree go.mod says module example.com/app
    const asked = [];
    const git = { readFilesAtBuildSha: async (paths, spec) => { asked.push([paths.slice().sort(), spec]); return new Map([['go.mod', 'module example.com/atcommit\n']]); } };
    const files = new Set(['go.mod', 'svc/main.go', 'tools/go.mod']);
    const [col] = createServerCollectors([{ name: 'api', sourceRoots: ['svc'], collectors: [{ type: 'go-cover', endpoint: 'localhost:7100', buildSha: 'abc123' }] }], envFor(mkLib(calls), tmp, { git, repoFiles: files }));
    await col.start();
    await col.collect();
    assert.deepStrictEqual(asked, [[['go.mod', 'tools/go.mod'], 'abc123']]);
    const mods = calls.find((c) => c[0] === 'mods');
    assert.strictEqual(mods[2], 'module example.com/atcommit\n');
  });

  it('go-cover live: a snapshot with covmeta but no covcounters is not collected', async () => {
    const calls = []; const tmp = tmpRepo();
    const l = mkLib(calls, { helperSnapshot: async (ep, dest) => [path.join(dest, 'covmeta.a')] });
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7100' })], envFor(l, tmp));
    await col.start();
    await assert.rejects(() => col.collect(), /no covcounters/);
    assert.ok(!calls.some((c) => c[0] === 'textfmt'), 'covdata is not run on meta only');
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

describe('rust-llvm-cov collector', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const rustFiles = new Set(['Cargo.toml', 'api/src/main.rs', 'api/src/lib.rs', 'api/target/debug/api']);
  const RUST_NAMES = /^[A-Za-z0-9._-]+\.profraw$/;
  const TOOLS = { profdata: '/tools/llvm-profdata', cov: '/tools/llvm-cov' };
  const LCOV = 'TN:\nSF:/app/src/main.rs\nFN:3,main\nFNDA:1,main\nDA:3,1\nend_of_record\n';

  class RustProfileMismatchError extends Error {
    constructor(llvmText, cause) { super(`Rust coverage profile unusable: ${cause}. llvm said: ${llvmText}`); this.name = 'RustProfileMismatchError'; this.cause = cause; this.llvmText = llvmText; }
  }
  const mkLib = (calls, over = {}) => ({
    ...lib,
    RUST_SNAPSHOT_NAMES: RUST_NAMES,
    RustProfileMismatchError,
    helperReset: async (ep) => { calls.push(['reset', ep]); },
    helperSnapshot: async (ep, dest, re) => {
      calls.push(['snapshot', ep, dest, re === RUST_NAMES]);
      fs.mkdirSync(dest, { recursive: true });
      // A name that starts with "-" would be read as an option by llvm if it were passed unqualified.
      for (const n of ['-weird-1.profraw', 'snapshot-2.profraw']) fs.writeFileSync(path.join(dest, n), 'x');
      return ['-weird-1.profraw', 'snapshot-2.profraw'];
    },
    findLlvmTools: async (o) => { calls.push(['tools', o && o.cwd]); return TOOLS; },
    rustProfrawToLcov: async (profraws, binary, workDir, o) => {
      calls.push(['lcov', profraws.slice(), binary, workDir, o && o.tools, profraws.every((p) => path.isAbsolute(p) && fs.existsSync(p))]);
      return LCOV;
    },
    parseLcov: (text, resolve) => new Map([[resolve('/app/src/main.rs'), { text }]]),
    ...over,
  });
  const tmpRepo = () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-rs-'));
    fs.mkdirSync(path.join(tmp, 'api/target/debug'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'api/target/debug/api'), 'bin');
    return tmp;
  };
  const envFor = (l, tmp, extra = {}) => ({ lib: l, repoRoot: tmp, repoFiles: rustFiles, batchId: 'r1', env: { TESTCHIMP_COVERAGE_DIR: tmp }, cwd: tmp, ...extra });
  const comp = (c, name = 'api') => ({ name, sourceRoots: ['api'], collectors: [{ type: 'rust-llvm-cov', binary: 'api/target/debug/api', ...c }] });

  it('rust live: reset, snapshot, lcov', async () => {
    const calls = []; const tmp = tmpRepo();
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200' })], envFor(mkLib(calls), tmp));
    assert.strictEqual(col.type, 'rust-llvm-cov');
    assert.strictEqual(col.endpoint, 'localhost:7200');
    assert.strictEqual(col.resetCapable, true);
    await col.start();
    assert.deepStrictEqual(calls, [['reset', 'localhost:7200']]);
    const r = await col.collect();
    assert.strictEqual(r.status, 'OK');
    assert.deepStrictEqual([...r.cov.keys()], ['api/src/main.rs'], 'the build machine path /app/src/main.rs maps to the repo file');
    assert.deepStrictEqual(calls.slice(1).map((c) => c[0]), ['snapshot', 'tools', 'lcov']);
    assert.strictEqual(calls[1][3], true, 'snapshot uses RUST_SNAPSHOT_NAMES');
    assert.strictEqual(calls[2][1], tmp, 'the llvm tools are looked up from the project cwd');
    const [, profraws, binary, workDir, tools, absoluteAndPresent] = calls[3];
    assert.deepStrictEqual(tools, TOOLS, 'the tools found for the project are passed to the converter');
    assert.strictEqual(binary, path.join(tmp, 'api/target/debug/api'), 'binary is resolved against the repo root');
    assert.strictEqual(absoluteAndPresent, true, 'every profile path is absolute');
    assert.deepStrictEqual(profraws.map((p) => path.basename(p)).sort(), ['-weird-1.profraw', 'snapshot-2.profraw']);
    assert.ok(profraws.every((p) => path.dirname(p) === path.dirname(profraws[0])));
    assert.ok(!fs.existsSync(path.dirname(profraws[0])), 'the profile dir is removed after the batch');
    assert.ok(!fs.existsSync(workDir), 'the work dir is removed too');
  });

  it('rust live: shared environment skips reset and is not reset-capable', async () => {
    const calls = []; const tmp = tmpRepo();
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200' })], envFor(mkLib(calls), tmp, { shared: true }));
    assert.strictEqual(col.resetCapable, false);
    await col.start();
    assert.deepStrictEqual(calls, []);
  });

  it('rust live: two components on one endpoint reset, snapshot and convert once', async () => {
    const calls = []; const tmp = tmpRepo();
    const out = createServerCollectors([comp({ endpoint: 'localhost:7200' }, 'a'), comp({ endpoint: '127.0.0.1:7200' }, 'b')], envFor(mkLib(calls), tmp));
    for (const c of out) await c.start();
    for (const c of out) await c.collect();
    for (const k of ['reset', 'snapshot', 'lcov']) assert.strictEqual(calls.filter((c) => c[0] === k).length, 1, k);
  });

  it('rust live: each endpoint gets its own fresh profile dir', async () => {
    const calls = []; const tmp = tmpRepo();
    const out = createServerCollectors([comp({ endpoint: 'localhost:7200' }, 'a'), comp({ endpoint: 'localhost:7201' }, 'b')], envFor(mkLib(calls), tmp));
    for (const c of out) await c.collect();
    const lcovs = calls.filter((c) => c[0] === 'lcov');
    assert.strictEqual(lcovs.length, 2);
    assert.notStrictEqual(path.dirname(lcovs[0][1][0]), path.dirname(lcovs[1][1][0]));
  });

  it('rust live: reset and snapshot calls for one endpoint never overlap', async () => {
    const tmp = tmpRepo();
    let active = 0, maxActive = 0;
    const slow = (fn) => async (...a) => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 20)); const v = await fn(...a); active--; return v; };
    const base = mkLib([]);
    const l = mkLib([], { helperReset: slow(async () => {}), helperSnapshot: slow(base.helperSnapshot) });
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200' })], envFor(l, tmp));
    await Promise.all([col.start(), col.collect()]);
    assert.strictEqual(maxActive, 1);
  });

  it('rust live: reset 409 marks the collector failed', async () => {
    const tmp = tmpRepo();
    class HelperError extends Error { constructor(m, s) { super(m); this.name = 'HelperError'; this.status = s; } }
    const msg = 'cover helper reset at localhost:7200 failed (409): counters cannot be reset: profile runtime not linked';
    const l = mkLib([], { helperReset: async () => { throw new HelperError(msg, 409); } });
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200' })], envFor(l, tmp));
    await assert.rejects(() => col.start(), (e) => e.message === msg);
  });

  it('rust live: container build copies the binary out once per group and cleans up', async () => {
    const calls = []; const tmp = tmpRepo();
    const copies = [];
    const l = mkLib(calls, {
      dockerCopyOut: async (container, cpath, dest, o) => { copies.push([container, cpath, dest, o && o.cwd]); fs.writeFileSync(dest, 'bin'); },
    });
    const cc = { endpoint: 'localhost:7200', binary: undefined, container: 'api', containerBinaryPath: '/app/target/release/api' };
    const out = createServerCollectors([comp(cc, 'a'), comp(cc, 'b')], envFor(l, tmp));
    for (const c of out) await c.start();
    for (const c of out) await c.collect();
    assert.strictEqual(copies.length, 1);
    assert.deepStrictEqual([copies[0][0], copies[0][1]], ['api', '/app/target/release/api']);
    assert.ok(path.isAbsolute(copies[0][2]) && path.basename(copies[0][2]) === 'binary');
    const lcov = calls.find((c) => c[0] === 'lcov');
    assert.strictEqual(lcov[2], copies[0][2], 'llvm reads the copied binary');
    assert.ok(!fs.existsSync(copies[0][2]), 'the copied binary is removed after the batch');
  });

  it('rust live: a missing host binary fails with a build hint', async () => {
    const tmp = tmpRepo();
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200', binary: 'api/target/debug/missing' })], envFor(mkLib([]), tmp));
    await assert.rejects(() => col.collect(), /binary api\/target\/debug\/missing does not exist; build it with -C instrument-coverage before the run/);
  });

  it('rust live: cleans the profile dir when conversion fails', async () => {
    const tmp = tmpRepo(); let seen;
    const l = mkLib([], { rustProfrawToLcov: async (p) => { seen = path.dirname(p[0]); throw new Error('boom'); } });
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200' })], envFor(l, tmp));
    await assert.rejects(() => col.collect(), /boom/);
    assert.ok(!fs.existsSync(seen));
  });

  it('rust live: mismatch error message', async () => {
    const tmp = tmpRepo();
    const l = mkLib([], { rustProfrawToLcov: async () => { throw new RustProfileMismatchError("error: failed to load coverage: 'm.profdata': Missing binary ID: 1f32", 'binary-mismatch'); } });
    const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200' })], envFor(l, tmp));
    await assert.rejects(() => col.collect(), (e) => e.message === 'the binary does not match the running server (rebuild, or point "binary"/"containerBinaryPath" at the binary that is running)');
  });

  describe('rust live: other mismatch causes have their own message', () => {
    const cases = [
      ['version-mismatch', 'raw profile version mismatch: Profile uses raw profile format version = 9; expected version = 10', [/different rustc/, /rustup component add llvm-tools-preview/, /LLVM_PROFDATA/, /LLVM_COV/, /container/, /same rustc version/, /expected version = 10/]],
      ['not-instrumented', 'error: no coverage data found', [/-C instrument-coverage/, /no coverage data found/]],
      ['no-profile', 'error: no profile can be merged', [/no profile/i, /empty/, /no profile can be merged/]],
      ['other', 'error: something unexpected in llvm', [/could not read the coverage profile/, /something unexpected in llvm/]],
    ];
    const seen = new Set(['the binary does not match the running server (rebuild, or point "binary"/"containerBinaryPath" at the binary that is running)']);
    for (const [cause, text, res] of cases) {
      it(cause, async () => {
        const tmp = tmpRepo();
        const l = mkLib([], { rustProfrawToLcov: async () => { throw new RustProfileMismatchError(text, cause); } });
        const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200' })], envFor(l, tmp));
        let msg;
        await assert.rejects(() => col.collect(), (e) => { msg = e.message; return true; });
        for (const re of res) assert.match(msg, re);
        assert.ok(!seen.has(msg), 'message differs from every other cause');
        seen.add(msg);
      });
    }
    it('a toolchain without --check-binary-ids is told to upgrade', async () => {
      const tmp = tmpRepo();
      const l = mkLib([], { rustProfrawToLcov: async () => { throw new RustProfileMismatchError("llvm-cov: Unknown command line argument '--check-binary-ids'.", 'other'); } });
      const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200' })], envFor(l, tmp));
      await assert.rejects(() => col.collect(), /needs a newer Rust toolchain/);
    });
    it('keeps only the tail of a long llvm message', async () => {
      const tmp = tmpRepo();
      const long = `${'x'.repeat(3000)} THE-END`;
      const l = mkLib([], { rustProfrawToLcov: async () => { throw new RustProfileMismatchError(long, 'other'); } });
      const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200' })], envFor(l, tmp));
      await assert.rejects(() => col.collect(), (e) => /THE-END/.test(e.message) && e.message.length < 1500);
    });
    it('other errors pass through unchanged', async () => {
      const tmp = tmpRepo();
      const l = mkLib([], { findLlvmTools: async () => { throw new Error('llvm tools not found: rustup component add llvm-tools-preview'); } });
      const [col] = createServerCollectors([comp({ endpoint: 'localhost:7200' })], envFor(l, tmp));
      await assert.rejects(() => col.collect(), (e) => e.message === 'llvm tools not found: rustup component add llvm-tools-preview');
    });
  });

  it('rust deferred: PENDING and profraw cleanup', async () => {
    const tmp = tmpRepo();
    fs.mkdirSync(path.join(tmp, '.testchimp/rustcov'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.testchimp/rustcov/1234-abcd_0.profraw'), 'x');
    fs.writeFileSync(path.join(tmp, '.testchimp/rustcov/other.profraw'), 'x');
    fs.writeFileSync(path.join(tmp, '.testchimp/rustcov/notes.txt'), 'keep');
    fs.mkdirSync(path.join(tmp, 'outside'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'outside/9-z_0.profraw'), 'x');
    const calls = [];
    const logs = [];
    const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
    let out;
    try {
      out = createServerCollectors([comp({ mode: 'deferred', profileDir: '.testchimp/rustcov' }, 'a'), comp({ mode: 'deferred', profileDir: 'outside' }, 'b')], envFor(mkLib(calls), tmp));
      await out[0].start(); await out[1].start();
    } finally { console.log = orig; }
    assert.strictEqual(out[0].endpoint, '');
    assert.strictEqual(out[0].resetCapable, false);
    assert.deepStrictEqual(fs.readdirSync(path.join(tmp, '.testchimp/rustcov')), ['notes.txt'], 'only profraw files are removed');
    assert.ok(fs.existsSync(path.join(tmp, 'outside/9-z_0.profraw')), 'only .testchimp/ is cleared');
    assert.ok(logs.some((l) => /outside \.testchimp\//.test(l)));
    assert.deepStrictEqual(await out[0].collect(), { status: 'PENDING' });
    assert.deepStrictEqual(calls, [], 'no helper or llvm call in deferred mode');
  });

  it('rust deferred: needs no helper and no endpoint, and tells how it is collected', async () => {
    const tmp = tmpRepo();
    const logs = [];
    const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
    try {
      const [col] = createServerCollectors([comp({ mode: 'deferred', profileDir: '.testchimp/rustcov' })], envFor(lib, tmp));
      await col.start();
    } finally { console.log = orig; }
    const text = logs.join('\n');
    assert.match(text, /exit gracefully/);
    assert.match(text, /-C instrument-coverage/);
  });

  it('rust: an old @testchimp/code-coverage fails with an upgrade message', () => {
    const tmp = tmpRepo();
    assert.throws(
      () => createServerCollectors([comp({ endpoint: 'localhost:7200' }, 'api')], envFor(lib, tmp)),
      /component api: @testchimp\/code-coverage is too old for rust-llvm-cov; upgrade to >= 0\.3\.0/,
    );
  });

  it('rust: live without endpoint and a collector without a binary are rejected', () => {
    const tmp = tmpRepo();
    assert.throws(() => createServerCollectors([comp({})], envFor(mkLib([]), tmp)), /rust-llvm-cov mode "live" needs "endpoint"/);
    assert.throws(() => createServerCollectors([comp({ endpoint: 'localhost:7200', binary: undefined })], envFor(mkLib([]), tmp)), /needs "binary", or "container" together with "containerBinaryPath"/);
  });
});

describe('makeReportPathResolver for Rust build paths', () => {
  const rfiles = new Set(['api/src/main.rs', 'src/lib.rs', 'crates/core/src/lib.rs', 'crates/web/src/lib.rs']);
  it('maps a container build path by its src/... suffix under the crate directory', () => {
    const r = makeReportPathResolver(lib, '/repo', ['api'], rfiles);
    assert.strictEqual(r('/app/src/main.rs'), 'api/src/main.rs');
  });
  it('maps it when the source root is the src directory itself', () => {
    const r = makeReportPathResolver(lib, '/repo', ['src'], rfiles);
    assert.strictEqual(r('/app/src/lib.rs'), 'src/lib.rs');
    const r2 = makeReportPathResolver(lib, '/repo', ['api/src'], rfiles);
    assert.strictEqual(r2('/app/src/main.rs'), 'api/src/main.rs');
  });
  it('maps workspace member paths by the longest matching suffix', () => {
    const r = makeReportPathResolver(lib, '/repo', ['crates'], rfiles);
    assert.strictEqual(r('/app/crates/core/src/lib.rs'), 'crates/core/src/lib.rs');
    assert.strictEqual(r('/app/crates/web/src/lib.rs'), 'crates/web/src/lib.rs');
  });
  it('honours an explicit pathMap before any suffix guess', () => {
    const l = { normalizeSourcePath: (p, o) => (o && o.pathMap && p.startsWith('/app/') ? 'crates/web/' + p.slice(5) : null) };
    const r = makeReportPathResolver(l, '/repo', ['crates'], rfiles, { '/app': 'crates/web' });
    assert.strictEqual(r('/app/src/lib.rs'), 'crates/web/src/lib.rs');
  });
  it('does not attribute a bare file name', () => {
    const r = makeReportPathResolver(lib, '/repo', ['api'], rfiles);
    assert.strictEqual(r('/elsewhere/main.rs'), null);
  });
});

describe('jacoco-tcp classesDirs and Kotlin report paths', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  let jvm;
  try {
    const libDir = process.env.TESTCHIMP_CODE_COVERAGE_LIB_DIR || path.join(__dirname, '..', '..', 'testchimp-code-coverage');
    jvm = require(path.join(libDir, 'dist', 'index.cjs'));
    if (!jvm.resolveJvmSourceByPackage) jvm = undefined;
  } catch { jvm = undefined; }
  const skip = !jvm && '@testchimp/code-coverage with resolveJvmSourceByPackage not available';

  const logs = [];
  const origLog = console.log;
  const quiet = () => { logs.length = 0; console.log = (...a) => logs.push(a.join(' ')); };
  const loud = () => { console.log = origLog; };

  const mkRepo = (dirs) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-kt-'));
    for (const d of dirs) fs.mkdirSync(path.join(tmp, d), { recursive: true });
    return tmp;
  };
  const baseLib = (calls, over = {}) => ({
    ...lib,
    ensureJacocoCli: async () => '/fake/jacococli.jar',
    jacocoDump: async () => {},
    jacocoReportXml: async (_jar, _exec, classfiles, sources) => { calls.push({ classfiles, sources }); return '<report/>'; },
    parseJacocoXml: () => new Map([['x.kt', {}]]),
    ...over,
  });
  const comp = (extra) => [{ name: 'kt', sourceRoots: ['src/main/kotlin', 'src/main/java'], collectors: [{ type: 'jacoco-tcp', endpoint: '127.0.0.1:6300', ...extra }] }];
  const run = async (tmp, l, extra, batchId = 'b-kt') => {
    const out = createServerCollectors(comp(extra), { lib: l, repoRoot: tmp, repoFiles: new Set(), batchId, env: { TESTCHIMP_COVERAGE_DIR: tmp }, cwd: tmp });
    await out[0].start();
    return out[0].collect();
  };

  it('jacoco-tcp host passes every classesDirs entry to jacocoReportXml', async () => {
    const tmp = mkRepo(['build/classes/kotlin/main', 'build/classes/java/main']);
    const calls = [];
    const r = await run(tmp, baseLib(calls), { classesDirs: ['build/classes/kotlin/main', 'build/classes/java/main'] });
    assert.strictEqual(r.status, 'OK');
    assert.deepStrictEqual(calls[0].classfiles, [path.join(tmp, 'build/classes/kotlin/main'), path.join(tmp, 'build/classes/java/main')]);
  });

  it('jacoco-tcp classesDirs skips a missing dir with one log line and fails when none exists', async () => {
    const tmp = mkRepo(['build/classes/kotlin/main']);
    const calls = [];
    quiet();
    try {
      const r = await run(tmp, baseLib(calls), { classesDirs: ['build/classes/kotlin/main', 'build/classes/java/main', 'build/classes/scala/main'] }, 'b-kt-1');
      assert.strictEqual(r.status, 'OK');
      assert.deepStrictEqual(calls[0].classfiles, [path.join(tmp, 'build/classes/kotlin/main')]);
      const skipped = logs.filter((l) => /skipped class dirs that do not exist/.test(l));
      assert.strictEqual(skipped.length, 1);
      assert.match(skipped[0], /build\/classes\/java\/main, build\/classes\/scala\/main/);
    } finally { loud(); }
    const none = mkRepo([]);
    await assert.rejects(
      run(none, baseLib([]), { classesDirs: ['build/classes/kotlin/main', 'build/classes/java/main'] }, 'b-kt-2'),
      /none of the configured class dirs exists \(build\/classes\/kotlin\/main, build\/classes\/java\/main\)/,
    );
  });

  it('jacoco-tcp classesDir (single) still fails with its own message when missing', async () => {
    const tmp = mkRepo([]);
    await assert.rejects(run(tmp, baseLib([]), { classesDir: 'build/classes' }, 'b-kt-3'), /classesDir build\/classes does not exist; build before the run/);
    const ok = mkRepo(['build/classes']);
    const calls = [];
    await run(ok, baseLib(calls), { classesDir: 'build/classes' }, 'b-kt-4');
    assert.deepStrictEqual(calls[0].classfiles, [path.join(ok, 'build/classes')]);
  });

  it('report path falls back to package index for .kt, reading git blobs and not the working tree', { skip }, async () => {
    const tmp = mkRepo(['build/classes/kotlin/main']); // no source files on disk at all
    const repoFiles = new Set(['src/main/kotlin/ord/Foo.kt', 'src/main/kotlin/bill/Foo.kt', 'src/main/kotlin/other/Mismatch.kt']);
    const reads = [];
    const git = {
      readFilesAtBuildSha: async (paths) => {
        reads.push(paths.slice().sort());
        const text = {
          'src/main/kotlin/ord/Foo.kt': 'package com.acme.orders\nclass Foo',
          'src/main/kotlin/bill/Foo.kt': 'package com.acme.billing\nclass Foo',
          'src/main/kotlin/other/Mismatch.kt': '@file:JvmName("M")\npackage com.acme.billing;\nclass M',
        };
        return new Map(paths.filter((p) => text[p]).map((p) => [p, text[p]]));
      },
    };
    let seen;
    const l = {
      ...lib, ...jvm,
      normalizeSourcePath: () => null,
      verifiedJar: (j) => j,
      ensureJacocoCli: async () => '/fake/jacococli.jar',
      jacocoDump: async () => {},
      jacocoReportXml: async () => '<report/>',
      parseJacocoXml: (_xml, resolve) => {
        seen = ['com/acme/orders/Foo.kt', 'com/acme/billing/Mismatch.kt', 'com/acme/billing/Foo.kt', 'com/acme/Missing.kt'].map((p) => [p, resolve(p)]);
        return new Map(seen.filter(([, v]) => v).map(([, v]) => [v, {}]));
      },
    };
    const out = createServerCollectors(comp({ classesDirs: ['build/classes/kotlin/main'] }), { lib: l, repoRoot: tmp, repoFiles, batchId: 'b-kt-5', env: {}, cwd: tmp, git });
    await out[0].start();
    const r = await out[0].collect();
    assert.strictEqual(r.status, 'OK');
    assert.deepStrictEqual(Object.fromEntries(seen), {
      'com/acme/orders/Foo.kt': 'src/main/kotlin/ord/Foo.kt',
      'com/acme/billing/Mismatch.kt': 'src/main/kotlin/other/Mismatch.kt',
      'com/acme/billing/Foo.kt': 'src/main/kotlin/bill/Foo.kt',
      'com/acme/Missing.kt': null,
    });
    assert.ok(reads.length >= 1, 'candidates were read through the git reader');
    assert.ok(reads.flat().every((p) => repoFiles.has(p)));
    assert.ok(!reads.flat().some((p) => /Missing/.test(p)), 'no candidate with that base name, nothing read for it');
  });

  it('report path falls back to package index for .kt (resolver level)', { skip }, async () => {
    const files2 = new Set(['src/main/kotlin/ord/Foo.kt', 'src/main/kotlin/bill/Foo.kt']);
    const content = { 'src/main/kotlin/ord/Foo.kt': 'package com.acme.orders', 'src/main/kotlin/bill/Foo.kt': 'package com.acme.billing' };
    const index = createJvmPackageIndex(jvm, ['src/main/kotlin'], files2, async (paths) => new Map(paths.map((p) => [p, content[p]])));
    const r = makeReportPathResolver(lib, '/repo', ['src/main/kotlin'], files2, undefined, index);
    assert.strictEqual(r('com/acme/orders/Foo.kt'), null, 'not prepared yet');
    await index.prepare(['com/acme/orders/Foo.kt']);
    assert.strictEqual(r('com/acme/orders/Foo.kt'), 'src/main/kotlin/ord/Foo.kt');
    assert.strictEqual(r('com/acme/billing/Foo.kt'), null, 'billing was not prepared');
  });

  it('default package .kt resolves from the roots, and from a sub folder through the package index', { skip }, async () => {
    const files2 = new Set(['src/main/kotlin/NoPackage.kt', 'src/main/kotlin/util/Helper.kt', 'src/main/kotlin/util/Other.kt']);
    const content = {
      'src/main/kotlin/NoPackage.kt': 'fun top() {}',
      'src/main/kotlin/util/Helper.kt': '// no package\nfun help() {}',
      'src/main/kotlin/util/Other.kt': 'package com.acme.util\nfun o() {}',
    };
    const index = createJvmPackageIndex(jvm, ['src/main/kotlin'], files2, async (paths) => new Map(paths.map((p) => [p, content[p]])));
    const r = makeReportPathResolver(lib, '/repo', ['src/main/kotlin'], files2, undefined, index);
    assert.strictEqual(r('NoPackage.kt'), 'src/main/kotlin/NoPackage.kt', 'root join, no index needed');
    assert.strictEqual(r('Helper.kt'), null);
    await index.prepare(['Helper.kt', 'Other.kt']);
    assert.strictEqual(r('Helper.kt'), 'src/main/kotlin/util/Helper.kt');
    assert.strictEqual(r('Other.kt'), null, 'a file with a package is not the default package');
  });

  it('the package index only looks under the component roots, and .java works too', { skip }, async () => {
    const files2 = new Set(['svc/src/main/java/x/Foo.java', 'elsewhere/Foo.java']);
    const read = async (paths) => new Map(paths.map((p) => [p, 'package com.acme;']));
    const index = createJvmPackageIndex(jvm, ['svc/src/main/java'], files2, read);
    await index.prepare(['com/acme/Foo.java']);
    assert.strictEqual(index.lookup('com/acme/Foo.java'), 'svc/src/main/java/x/Foo.java');
  });

  describe('a suffix match is checked against the declared package', () => {
    const files3 = new Set(['src/main/kotlin/orders/Mappers.kt', 'src/main/kotlin/old/Mappers.kt']);
    const content3 = {
      'src/main/kotlin/orders/Mappers.kt': 'package com.acme.orders\nfun a() {}',
      'src/main/kotlin/old/Mappers.kt': 'package com.acme.legacy.orders\nfun b() {}',
    };
    const mk = (files, content, reads = []) => {
      const index = createJvmPackageIndex(jvm, ['src/main/kotlin'], files, async (paths) => {
        reads.push(...paths);
        return new Map(paths.filter((p) => content[p] !== undefined).map((p) => [p, content[p]]));
      });
      return { index, r: makeReportPathResolver(lib, '/repo', ['src/main/kotlin'], files, undefined, index) };
    };

    it('a shortened folder never credits the other file, in both directions', { skip }, async () => {
      const { index, r } = mk(files3, content3);
      const a = 'com/acme/orders/Mappers.kt';
      const b = 'com/acme/legacy/orders/Mappers.kt';
      r(a); r(b); // first pass: the suffix guess is tentative and the index is told to check it
      await index.prepare(index.needed());
      assert.strictEqual(r(a), 'src/main/kotlin/orders/Mappers.kt');
      assert.strictEqual(r(b), 'src/main/kotlin/old/Mappers.kt');
    });

    it('identical packages in two files are ambiguous: null, not a guess', { skip }, async () => {
      const both = { 'src/main/kotlin/orders/Mappers.kt': 'package com.acme.orders', 'src/main/kotlin/old/Mappers.kt': 'package com.acme.orders' };
      const { index, r } = mk(files3, both);
      r('com/acme/orders/Mappers.kt');
      await index.prepare(index.needed());
      assert.strictEqual(r('com/acme/orders/Mappers.kt'), null);
    });

    it('a suffix hit whose package disagrees and has no other candidate is unresolved', { skip }, async () => {
      const one = new Set(['src/main/kotlin/orders/Mappers.kt']);
      const { index, r } = mk(one, { 'src/main/kotlin/orders/Mappers.kt': 'package com.acme.orders' });
      r('com/acme/legacy/orders/Mappers.kt');
      await index.prepare(index.needed());
      assert.strictEqual(r('com/acme/legacy/orders/Mappers.kt'), null);
    });

    it('an unreadable candidate keeps the suffix hit (file missing at the build commit)', { skip }, async () => {
      const { index, r } = mk(files3, {});
      r('com/acme/legacy/orders/Mappers.kt');
      await index.prepare(index.needed());
      assert.strictEqual(r('com/acme/legacy/orders/Mappers.kt'), 'src/main/kotlin/orders/Mappers.kt');
    });

    it('a Java file in the standard layout resolves by the root join with no git read', { skip }, async () => {
      const jf = new Set(['src/main/kotlin/com/acme/Foo.java']);
      const reads = [];
      const { index, r } = mk(jf, {}, reads);
      assert.strictEqual(r('com/acme/Foo.java'), 'src/main/kotlin/com/acme/Foo.java');
      assert.deepStrictEqual(index.needed(), []);
      await index.prepare(index.needed());
      assert.deepStrictEqual(reads, []);
    });

    it('through the collector: both files keep their own lines and a standard Java file is not read from git', { skip }, async () => {
      const tmp = mkRepo(['build/classes/kotlin/main']);
      const rf = new Set([...files3, 'src/main/kotlin/com/acme/Std.java']);
      const reads = [];
      const git = { readFilesAtBuildSha: async (paths) => { reads.push(...paths); return new Map(paths.filter((p) => content3[p]).map((p) => [p, content3[p]])); } };
      let got;
      const l = {
        ...lib, ...jvm, normalizeSourcePath: () => null, verifiedJar: (j) => j,
        ensureJacocoCli: async () => '/fake/jacococli.jar', jacocoDump: async () => {}, jacocoReportXml: async () => '<report/>',
        parseJacocoXml: (_x, resolve) => {
          got = ['com/acme/orders/Mappers.kt', 'com/acme/legacy/orders/Mappers.kt', 'com/acme/Std.java'].map((p) => resolve(p));
          return new Map(got.filter(Boolean).map((v) => [v, {}]));
        },
      };
      const out = createServerCollectors(comp({ classesDirs: ['build/classes/kotlin/main'] }), { lib: l, repoRoot: tmp, repoFiles: rf, batchId: 'b-kt-6', env: {}, cwd: tmp, git });
      await out[0].start();
      await out[0].collect();
      assert.deepStrictEqual(got, ['src/main/kotlin/orders/Mappers.kt', 'src/main/kotlin/old/Mappers.kt', 'src/main/kotlin/com/acme/Std.java']);
      assert.ok(!reads.includes('src/main/kotlin/com/acme/Std.java'));
    });
  });

  describe('the package index git read can fail without losing the evidence', () => {
    const files4 = new Set(['src/main/kotlin/orders/Mappers.kt']);
    const run = async (git) => {
      const tmp = mkRepo(['build/classes/kotlin/main']);
      let got;
      const l = {
        ...lib, ...jvm, normalizeSourcePath: () => null, verifiedJar: (j) => j,
        ensureJacocoCli: async () => '/fake/jacococli.jar', jacocoDump: async () => {}, jacocoReportXml: async () => '<report/>',
        parseJacocoXml: (_x, resolve) => {
          got = resolve('com/acme/orders/Mappers.kt');
          return new Map(got ? [[got, {}]] : []);
        },
      };
      const out = createServerCollectors(comp({ classesDirs: ['build/classes/kotlin/main'] }), { lib: l, repoRoot: tmp, repoFiles: files4, batchId: 'b-kt-git', env: {}, cwd: tmp, git });
      await out[0].start();
      const lines = [];
      const orig = console.log;
      console.log = (...a) => { lines.push(a.join(' ')); };
      try {
        const r = await out[0].collect();
        return { r, got, lines };
      } finally { console.log = orig; }
    };

    it('a throwing git read logs one line and keeps the tentative suffix hit', { skip }, async () => {
      const { r, got, lines } = await run({ readFilesAtBuildSha: async () => { throw new Error('fatal: bad object'); } });
      assert.strictEqual(r.status, 'OK');
      assert.strictEqual(got, 'src/main/kotlin/orders/Mappers.kt');
      assert.strictEqual(r.cov.size, 1);
      const gitLines = lines.filter((l) => /fatal: bad object/.test(l));
      assert.strictEqual(gitLines.length, 1, JSON.stringify(lines));
    });

    it('a git read that yields nothing keeps the tentative suffix hit', { skip }, async () => {
      const { r, got } = await run({ readFilesAtBuildSha: async () => new Map() });
      assert.strictEqual(r.status, 'OK');
      assert.strictEqual(got, 'src/main/kotlin/orders/Mappers.kt');
      assert.strictEqual(r.cov.size, 1);
    });
  });

  it('Go and Rust path resolution is unchanged by the package index', () => {
    const goFiles = new Set(['svc/main.go', 'svc/internal/a.go']);
    const r = makeReportPathResolver(lib, '/repo', ['svc'], goFiles, undefined, { lookup: () => { throw new Error('must not be asked for .go'); } });
    assert.strictEqual(r('internal/a.go'), 'svc/internal/a.go');
    assert.strictEqual(r('nothing/b.go'), null);
    assert.strictEqual(r('/x/y/z.rs'), null);
  });
});

describe('jacoco-tcp agent gone at the end of the run', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');

  it('suggests the coverage teardown, as the Node message does', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-jacoco-gone-'));
    fs.mkdirSync(path.join(tmp, 'build/classes'), { recursive: true });
    const logs = [];
    t.mock.method(console, 'log', (line) => logs.push(String(line)));
    let dumps = 0;
    const gone = new Error('connect ECONNREFUSED. Is the app running with -javaagent:jacocoagent.jar=output=tcpserver,address=127.0.0.1,port=6300?');
    const jvmLib = {
      ...lib,
      ensureJacocoCli: async () => '/fake/jacococli.jar',
      jacocoDump: async () => { if (++dumps > 1) throw gone; },
    };
    const comps = [{ name: 'api', sourceRoots: ['src'], collectors: [{ type: 'jacoco-tcp', endpoint: '127.0.0.1:6300', classesDir: 'build/classes' }] }];
    const [collector] = createServerCollectors(comps, { lib: jvmLib, repoRoot: tmp, repoFiles: new Set(), batchId: 'gone', env: { TESTCHIMP_COVERAGE_DIR: tmp }, cwd: tmp });
    await collector.start();
    await assert.rejects(collector.collect(), gone);
    assert.match(logs.join('\n'), /lost the JaCoCo agent at 127\.0\.0\.1:6300.*globalTeardown: require\.resolve\('@testchimp\/playwright\/coverage-teardown'\)/);
  });
});
