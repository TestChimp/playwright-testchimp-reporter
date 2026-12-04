const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { PageCoverageRecorder, isTrackableScriptUrl } = require('../dist/code-coverage/recorder.js');
const raw = require('../dist/code-coverage/raw.js');
const { chunkEvidence, chunkTests, makeUrlPathResolver, MAX_TESTS_PER_CHUNK } = require('../dist/code-coverage/session.js');

function fakeCdp(takes, sources) {
  const calls = [];
  let i = 0;
  return {
    calls,
    async send(method, params) {
      calls.push(method);
      if (method === 'Profiler.takePreciseCoverage') return { result: takes[Math.min(i++, takes.length - 1)] };
      if (method === 'Debugger.getScriptSource') {
        if (!(params.scriptId in sources)) throw new Error('context gone');
        return { scriptSource: sources[params.scriptId] };
      }
      return {};
    },
    on() {},
    async detach() { calls.push('detach'); },
  };
}

const fn = (count) => ({ functionName: 'f', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 5, count }] });

describe('PageCoverageRecorder', () => {
  it('keeps trackable scripts only and stores each source once', async () => {
    const seen = new Map();
    const cdp = fakeCdp(
      [[
        { scriptId: '1', url: 'http://localhost/app.js', functions: [fn(1)] },
        { scriptId: '2', url: 'chrome-extension://x/y.js', functions: [fn(1)] },
        { scriptId: '3', url: '', functions: [fn(1)] },
        { scriptId: '4', url: 'http://localhost/gone.js', functions: [fn(1)] },
      ], [{ scriptId: '1', url: 'http://localhost/app.js', functions: [fn(0)] }]],
      { 1: 'var a = 1;', 2: 'x', 3: 'y' },
    );
    const rec = new PageCoverageRecorder(cdp, { pollMs: 100000, onSource: (h, s) => seen.set(h, s) });
    await rec.start();
    await rec.snapshot();
    const snaps = await rec.stop();
    assert.equal(snaps.length, 2);
    assert.deepEqual(snaps[0].scripts.map((s) => s.url), ['http://localhost/app.js']);
    assert.equal(snaps[0].scripts[0].sourceHash, snaps[1].scripts[0].sourceHash);
    assert.equal(seen.size, 1);
    assert.ok(cdp.calls.includes('Profiler.stopPreciseCoverage'));
    assert.equal(cdp.calls[cdp.calls.length - 1], 'detach');
  });

  it('polls on its own and stop() still returns (no self-chained deadlock)', async () => {
    const seen = new Map();
    const cdp = fakeCdp([[{ scriptId: '1', url: 'http://localhost/a.js', functions: [fn(1)] }], []], { 1: 'x = 1;' });
    const rec = new PageCoverageRecorder(cdp, { pollMs: 5, onSource: (h, s) => seen.set(h, s) });
    await rec.start();
    await new Promise((r) => setTimeout(r, 60));
    const snaps = await Promise.race([rec.stop(), new Promise((_, rej) => setTimeout(() => rej(new Error('stop hung')), 2000))]);
    assert.equal(snaps.length, 1);
  });

  it('isTrackableScriptUrl', () => {
    assert.equal(isTrackableScriptUrl('https://a/b.js'), true);
    assert.equal(isTrackableScriptUrl('file:///a.js'), true);
    assert.equal(isTrackableScriptUrl('extensions::x'), false);
    assert.equal(isTrackableScriptUrl(undefined), false);
  });
});

describe('raw files', () => {
  it('round-trips tests and scripts, skipping half-written files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-raw-'));
    raw.writeScriptOnce(dir, 'abc', 'src');
    raw.writeScriptOnce(dir, 'abc', 'other'); // second write is ignored
    assert.equal(raw.readScript(dir, 'abc'), 'src');
    raw.writeClientTest(dir, { ref: 't_attempt_0', testId: 't', retry: 0, title: 'x', snapshots: [] });
    fs.writeFileSync(path.join(dir, 'client', 'broken.json'), '{"ref":');
    const tests = raw.readClientTests(dir);
    assert.deepEqual(tests.map((t) => t.ref), ['t_attempt_0']);
    assert.equal(raw.isCodeCoverageEnabled({ TESTCHIMP_CODE_COVERAGE: '1' }), true);
    assert.equal(raw.isCodeCoverageEnabled({}), false);
  });
});

describe('chunking', () => {
  it('splits evidence by line count', () => {
    const big = (n) => ({ executableRelLines: Array(n).fill(1), coveredRelLines: [] });
    const chunks = chunkEvidence([big(60000), big(60000), big(10)]);
    assert.deepEqual(chunks.map((c) => c.length), [1, 2]);
  });
  it('splits tests by count', () => {
    const tests = Array.from({ length: MAX_TESTS_PER_CHUNK + 1 }, (_, i) => ({ testExecutionRef: `t${i}`, coveredBitset: 'AA==' }));
    assert.deepEqual(chunkTests(tests).map((c) => c.length), [MAX_TESTS_PER_CHUNK, 1]);
  });
});

describe('makeUrlPathResolver', () => {
  const paths = ['web/src/math.ts', 'web/src/a/index.ts', 'web/src/b/index.ts', 'other/x.ts', 'web/node_modules/y/z.ts'];
  const r = makeUrlPathResolver(paths, (p) => p.startsWith('web/') && !p.includes('node_modules'));
  it('matches the longest unique suffix', () => {
    assert.equal(r('http://h:1/src/math.ts'), 'web/src/math.ts');
    assert.equal(r('http://h:1/src/a/index.ts?x=1'), 'web/src/a/index.ts');
  });
  it('rejects ambiguous, out-of-scope and unknown files', () => {
    assert.equal(r('http://h:1/index.ts'), null);
    assert.equal(r('http://h:1/x.ts'), null);
    assert.equal(r('http://h:1/node_modules/y/z.ts'), null);
    assert.equal(r('http://h:1/nope.ts'), null);
  });
});
