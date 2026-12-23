const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { PageCoverageRecorder, isTrackableScriptUrl } = require('../dist/code-coverage/recorder.js');
const raw = require('../dist/code-coverage/raw.js');
const { chunkEvidence, chunkTests, makeUrlPathResolver, namedTestRef, MAX_TESTS_PER_CHUNK, coverageMemorySnapshot } = require('../dist/code-coverage/session.js');

function fakeCdp(takes, sources) {
  const calls = [];
  const handlers = new Map();
  let i = 0;
  return {
    calls,
    handlers,
    async send(method, params) {
      calls.push(method);
      if (method === 'Profiler.takePreciseCoverage') return { result: takes[Math.min(i++, takes.length - 1)] };
      if (method === 'Debugger.getScriptSource') {
        if (!(params.scriptId in sources)) throw new Error('context gone');
        return { scriptSource: sources[params.scriptId] };
      }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      return {};
    },
    on(event, handler) {
      handlers.set(event, handler);
    },
    off(event) {
      handlers.delete(event);
    },
    async detach() { calls.push('detach'); },
    emit(event, payload) {
      handlers.get(event)?.(payload);
    },
  };
}

const fn = (count) => ({ functionName: 'f', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 5, count }] });

describe('PageCoverageRecorder', () => {
  it('keeps trackable scripts only, inventories once, and merges hits', async () => {
    const seen = new Map();
    const inventories = [];
    const cdp = fakeCdp(
      [[
        { scriptId: '1', url: 'http://localhost/app.js', functions: [fn(1)] },
        { scriptId: '2', url: 'chrome-extension://x/y.js', functions: [fn(1)] },
        { scriptId: '3', url: '', functions: [fn(1)] },
        { scriptId: '4', url: 'http://localhost/gone.js', functions: [fn(1)] },
      ], [{ scriptId: '1', url: 'http://localhost/app.js', functions: [fn(0)] }]],
      { 1: 'var a = 1;', 2: 'x', 3: 'y' },
    );
    const rec = new PageCoverageRecorder(cdp, {
      pollMs: 0,
      onSource: (h, s) => seen.set(h, s),
      onInventory: (h, s) => inventories.push([h, s.functions.length]),
    });
    await rec.start();
    assert.ok(cdp.calls.includes('Page.enable'));
    await rec.snapshot();
    const result = await rec.stop();
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0].url, 'http://localhost/app.js');
    assert.equal(result.seen.length, 1);
    assert.equal(inventories.length, 1);
    assert.equal(seen.size, 1);
    assert.ok(cdp.calls.includes('Profiler.stopPreciseCoverage'));
    assert.equal(cdp.calls[cdp.calls.length - 1], 'detach');
  });

  it('flushes on Page.frameStartedNavigating without a poller', async () => {
    const cdp = fakeCdp(
      [[{ scriptId: '1', url: 'http://localhost/a.js', functions: [fn(1)] }], []],
      { 1: 'x = 1;' },
    );
    const rec = new PageCoverageRecorder(cdp, { pollMs: 0, onSource: () => {}, onInventory: () => {} });
    await rec.start();
    cdp.emit('Page.frameStartedNavigating', { frameId: 'main' });
    await new Promise((r) => setTimeout(r, 30));
    const result = await rec.stop();
    assert.equal(result.hits.length, 1);
    assert.ok(cdp.calls.filter((c) => c === 'Profiler.takePreciseCoverage').length >= 1);
  });

  it('optional poller still works when pollMs > 0', async () => {
    const cdp = fakeCdp([[{ scriptId: '1', url: 'http://localhost/a.js', functions: [fn(1)] }], []], { 1: 'x = 1;' });
    const rec = new PageCoverageRecorder(cdp, { pollMs: 5, onSource: () => {}, onInventory: () => {} });
    await rec.start();
    await new Promise((r) => setTimeout(r, 60));
    const result = await Promise.race([rec.stop(), new Promise((_, rej) => setTimeout(() => rej(new Error('stop hung')), 2000))]);
    assert.equal(result.hits.length, 1);
  });

  it('isTrackableScriptUrl', () => {
    assert.equal(isTrackableScriptUrl('https://a/b.js'), true);
    assert.equal(isTrackableScriptUrl('file:///a.js'), true);
    assert.equal(isTrackableScriptUrl('extensions::x'), false);
    assert.equal(isTrackableScriptUrl(undefined), false);
  });
});

describe('raw files', () => {
  it('writes hit-only client JSON and inventory once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-raw-'));
    raw.writeScriptOnce(dir, 'abc', 'src');
    raw.writeScriptOnce(dir, 'abc', 'other'); // second write is ignored
    assert.equal(raw.readScript(dir, 'abc'), 'src');
    raw.writeInventoryOnce(dir, 'abc', {
      url: 'http://l/a.js',
      sourceHash: 'abc',
      functions: [{ functionName: 'f', ranges: [{ startOffset: 0, endOffset: 1, count: 0 }] }],
    });
    raw.writeInventoryOnce(dir, 'abc', {
      url: 'http://l/a.js',
      sourceHash: 'abc',
      functions: [{ functionName: 'g', ranges: [{ startOffset: 0, endOffset: 1, count: 0 }] }],
    });
    assert.equal(raw.readInventory(dir, 'abc').functions[0].functionName, 'f');
    raw.writeClientTest(dir, {
      ref: 't_attempt_0',
      testId: 't',
      retry: 0,
      title: 'x',
      seen: ['abc'],
      hits: [{ url: 'http://l/a.js', sourceHash: 'abc', functions: [{ functionName: 'f', ranges: [{ startOffset: 0, endOffset: 1, count: 1 }] }] }],
    });
    fs.writeFileSync(path.join(dir, 'client', 'broken.json'), '{"ref":');
    const tests = raw.readClientTests(dir);
    assert.deepEqual(tests.map((t) => t.ref), ['t_attempt_0']);
    assert.ok(!('snapshots' in tests[0]) || !tests[0].snapshots);
    assert.equal(tests[0].hits.length, 1);
    const scripts = raw.scriptsForTest(dir, tests[0]);
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0].functions[0].ranges[0].count, 1);
    assert.equal(raw.isCodeCoverageEnabled({ TESTCHIMP_CODE_COVERAGE: '1' }), true);
    assert.equal(raw.isCodeCoverageEnabled({}), false);
    assert.equal(raw.coveragePollMs({}), 0);
    assert.equal(raw.coveragePollMs({ TESTCHIMP_COVERAGE_POLL_MS: '150' }), 150);
  });

  it('turns code coverage on by itself when the repo has .testchimp/coverage.json, unless set to 0', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mode-'));
    fs.mkdirSync(path.join(repo, '.git'));
    const testsDir = path.join(repo, 'ui', 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    assert.equal(raw.resolveCodeCoverageMode({}, testsDir), 'off');
    assert.equal(raw.resolveCodeCoverageMode({ TESTCHIMP_CODE_COVERAGE: '1' }, testsDir), 'on');
    assert.equal(raw.resolveCodeCoverageMode({ TESTCHIMP_ENABLE_CODE_COVERAGE: '1' }, testsDir), 'on');
    assert.equal(raw.resolveCodeCoverageMode({ TESTCHIMP_ENABLE_CODE_COVERAGE: '0', TESTCHIMP_CODE_COVERAGE: '1' }, testsDir), 'off');
    assert.equal(raw.isCodeCoverageEnabled({ TESTCHIMP_ENABLE_CODE_COVERAGE: 'true' }), true);

    fs.mkdirSync(path.join(repo, '.testchimp'));
    fs.writeFileSync(path.join(repo, '.testchimp', 'coverage.json'), '{}');
    assert.equal(raw.findCoverageConfig(testsDir), path.join(repo, '.testchimp', 'coverage.json'));
    assert.equal(raw.resolveCodeCoverageMode({}, testsDir), 'auto');
    assert.equal(raw.resolveCodeCoverageMode({ TESTCHIMP_CODE_COVERAGE: '0' }, testsDir), 'off');
    assert.equal(raw.resolveCodeCoverageMode({ TESTCHIMP_CODE_COVERAGE: 'false' }, testsDir), 'off');
    assert.equal(raw.resolveCodeCoverageMode({ TESTCHIMP_CODE_COVERAGE: 'true' }, testsDir), 'on');
  });

  it('keeps raw files only while a collector still needs them or TESTCHIMP_COVERAGE_KEEP_RAW is set', () => {
    assert.equal(raw.rawBatchRemovable(['CODE_COLLECTOR_OK', 'CODE_COLLECTOR_NOT_COLLECTED', 'CODE_COLLECTOR_INVALID_SHA'], {}), true);
    assert.equal(raw.rawBatchRemovable([], {}), true);
    assert.equal(raw.rawBatchRemovable(['CODE_COLLECTOR_OK', 'CODE_COLLECTOR_PENDING'], {}), false);
    assert.equal(raw.rawBatchRemovable(['CODE_COLLECTOR_UNRESOLVED'], {}), false);
    assert.equal(raw.rawBatchRemovable(['CODE_COLLECTOR_OK'], { TESTCHIMP_COVERAGE_KEEP_RAW: '1' }), false);
  });

  it('removes a batch folder and an emptied raw folder, but never the coverage folder', () => {
    const coverage = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-rm-')), '.testchimp', 'coverage');
    const b1 = raw.batchRawDir('b1', { TESTCHIMP_COVERAGE_DIR: coverage });
    const b2 = raw.batchRawDir('b2', { TESTCHIMP_COVERAGE_DIR: coverage });
    fs.mkdirSync(path.join(b1, 'client'), { recursive: true });
    fs.writeFileSync(path.join(b1, 'client', 't.json'), '{}');
    fs.mkdirSync(b2, { recursive: true });
    raw.removeRawBatchDir(b1);
    assert.equal(fs.existsSync(b1), false);
    assert.equal(fs.existsSync(b2), true, 'another batch is untouched');
    raw.removeRawBatchDir(b2);
    assert.equal(fs.existsSync(path.join(coverage, 'raw')), false);
    assert.equal(fs.existsSync(coverage), true);
  });

  it('does not look for coverage.json above the git root', () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-mode-outer-'));
    fs.mkdirSync(path.join(outer, '.testchimp'));
    fs.writeFileSync(path.join(outer, '.testchimp', 'coverage.json'), '{}');
    const repo = path.join(outer, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    assert.equal(raw.resolveCodeCoverageMode({}, repo), 'off');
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

describe('namedTestRef', () => {
  const ids = new Map([['pw1', 'tc-1'], ['pw2', 'tc-1']]);
  it('names a known test by its TestChimp id and keeps the attempt and repeat', () => {
    assert.equal(namedTestRef('pw1_attempt_2', ids, new Set()), 'tc-1_attempt_2');
    assert.equal(namedTestRef('pw1_attempt_0_r1', ids, new Set()), 'tc-1_attempt_0_r1');
  });
  it('leaves unknown refs alone', () => {
    assert.equal(namedTestRef('other_attempt_0', ids, new Set()), 'other_attempt_0');
    assert.equal(namedTestRef('not-a-ref', ids, new Set()), 'not-a-ref');
  });
  it('does not let two runner tests take the same name', () => {
    const taken = new Set();
    assert.equal(namedTestRef('pw1_attempt_0', ids, taken), 'tc-1_attempt_0');
    assert.equal(namedTestRef('pw2_attempt_0', ids, taken), 'pw2_attempt_0');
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

describe('review fixes', () => {
  it('caps evidence chunks at the server row limit', () => {
    const unit = { executableRelLines: [1, 2], coveredRelLines: [1] };
    const chunks = chunkEvidence(Array.from({ length: 4500 }, () => unit));
    assert.deepEqual(chunks.map((c) => c.length), [2000, 2000, 500]);
  });

  it('inventories never-run functions once, then only merges hits', async () => {
    const mk = (a, b) => [{ scriptId: '1', url: 'http://l/a.js', functions: [
      { functionName: 'a', ranges: [{ startOffset: 0, endOffset: 5, count: a }] },
      { functionName: 'b', ranges: [{ startOffset: 6, endOffset: 9, count: b }] },
    ] }];
    const inventories = [];
    const cdp = fakeCdp([mk(1, 0), mk(0, 0), mk(0, 1)], { 1: 'abc' });
    const rec = new PageCoverageRecorder(cdp, {
      pollMs: 0,
      onSource: () => {},
      onInventory: (_h, s) => inventories.push(s.functions.length),
    });
    await rec.start();
    await rec.snapshot(); await rec.snapshot();
    const result = await rec.stop();
    assert.deepEqual(inventories, [2]);
    assert.equal(result.hits.length, 1);
    assert.equal(result.hits[0].functions.length, 2); // a and b both hit across takes
  });

  it('does not reuse a script hash whose source failed to store', async () => {
    let fail = true;
    const cdp = fakeCdp([[{ scriptId: '1', url: 'http://l/a.js', functions: [fn(1)] }], [{ scriptId: '1', url: 'http://l/a.js', functions: [fn(1)] }]], { 1: 'abc' });
    const rec = new PageCoverageRecorder(cdp, { pollMs: 0, onSource: () => { if (fail) { fail = false; throw new Error('disk'); } }, onInventory: () => {} });
    await rec.start();
    await rec.snapshot();
    const result = await rec.stop();
    assert.equal(result.hits.length, 1);
  });

  it('exposes coverageMemorySnapshot', () => {
    const m = coverageMemorySnapshot();
    assert.ok(m.rss > 0 && m.heapUsed > 0);
  });
});


it('source maps cached during a test are readable after the app server is gone', async () => {
  const http = require('http');
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const server = http.createServer((req, res) => { res.end(req.url === '/app.js.map' ? '{"version":3,"sources":[]}' : ''); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-map-'));
  await raw.cacheSourceMap(dir, `${base}/app.js`, 'var a=1;\n//# sourceMappingURL=app.js.map');
  await new Promise((r) => server.close(r));
  assert.equal(raw.readCachedSourceMap(dir, `${base}/app.js.map`), '{"version":3,"sources":[]}');
  assert.equal(raw.readCachedSourceMap(dir, `${base}/other.js.map`), undefined);
  await raw.cacheSourceMap(dir, `${base}/x.js`, 'no map here'); // no throw, nothing cached
});


it('cacheSourceMap only fetches a map from the script\'s own origin and validates it', async () => {
  const http = require('http');
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    if (req.url === '/bad.js.map') return res.end('not json');
    if (req.url === '/r.js.map') { res.statusCode = 302; res.setHeader('location', 'http://127.0.0.1:1/x'); return res.end(); }
    res.end('{"version":3,"sources":[]}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-map-'));
  await raw.cacheSourceMap(dir, `${base}/a.js`, 'x\n//# sourceMappingURL=http://localhost:1/evil.map');
  await raw.cacheSourceMap(dir, `${base}/bad.js`, 'x\n//# sourceMappingURL=bad.js.map');
  await raw.cacheSourceMap(dir, `${base}/r.js`, 'x\n//# sourceMappingURL=r.js.map');
  const before = hits;
  await raw.cacheSourceMap(dir, `${base}/bad.js`, 'x\n//# sourceMappingURL=bad.js.map'); // failure not retried
  await new Promise((r) => server.close(r));
  assert.equal(hits, before);
  assert.equal(raw.readCachedSourceMap(dir, `${base}/bad.js.map`), undefined);
  assert.equal(raw.readCachedSourceMap(dir, `${base}/r.js.map`), undefined);
  assert.equal(raw.readCachedSourceMap(dir, 'http://localhost:1/evil.map'), undefined);
});
