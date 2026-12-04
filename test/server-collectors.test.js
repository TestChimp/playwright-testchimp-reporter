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
});
