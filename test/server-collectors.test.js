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
