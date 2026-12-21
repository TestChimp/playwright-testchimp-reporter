// Real Chromium + real @testchimp/code-coverage. Skipped when either is unavailable.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const libDir = process.env.TESTCHIMP_CODE_COVERAGE_LIB_DIR || path.join(__dirname, '..', '..', 'testchimp-code-coverage');
let lib, esbuild, chromium;
try {
  lib = require(path.join(libDir, 'dist', 'index.cjs'));
  esbuild = require(path.join(libDir, 'node_modules', 'esbuild'));
  ({ chromium } = require('@playwright/test'));
} catch {
  lib = undefined;
}

const { PageCoverageRecorder } = require('../dist/code-coverage/recorder.js');
const raw = require('../dist/code-coverage/raw.js');
const { CodeCoverageSession } = require('../dist/code-coverage/session.js');

describe('client code coverage end to end', { skip: !lib && 'code-coverage lib or esbuild not available' }, () => {
  it('turns real V8 coverage into function evidence and uploads it', async (t) => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-e2e-'));
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(path.join(repo, 'web/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.testchimp'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'web/src/math.ts'),
      'export function used(a: number): number {\n  return a + 1;\n}\nexport function unused(): number {\n  return 2;\n}\n');
    fs.writeFileSync(path.join(repo, 'web/src/main.ts'),
      "import { used, unused } from './math';\n(window as any).keep = unused;\ndocument.title = String(used(1));\n");
    fs.writeFileSync(path.join(repo, '.testchimp/coverage.json'), JSON.stringify({
      schemaVersion: 1,
      components: [{ name: 'web', sourceRoots: ['web/src'], collectors: [{ type: 'browser', sourceMaps: { from: 'inline' } }] }],
    }));
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('add', '-A'); git('commit', '-q', '-m', 'init');

    const bundle = esbuild.buildSync({
      entryPoints: [path.join(repo, 'web/src/main.ts')], bundle: true, write: false, sourcemap: 'inline',
      treeShaking: false, format: 'iife', sourcesContent: false, outfile: path.join(repo, 'web/dist/app.js'),
    }).outputFiles[0].text;
    const server = http.createServer((q, r) => {
      if (q.url === '/app.js') { r.setHeader('content-type', 'text/javascript'); r.end(bundle); }
      else { r.setHeader('content-type', 'text/html'); r.end('<script src="/app.js"></script>'); }
    }).listen(0);
    t.after(() => server.close());

    let browser;
    try { browser = await chromium.launch(); } catch (e) { t.skip(`no chromium: ${e.message}`); return; }
    t.after(() => browser.close());

    const batchId = 'e2e-batch';
    const env = { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage') };
    const batchDir = raw.batchRawDir(batchId, env, repo);
    const calls = [];
    const api = {
      codeCoverageBatchOpen: async (b) => { calls.push(['open', b]); return {}; },
      codeCoverageBatchClose: async (b) => { calls.push(['close', b]); return {}; },
      ingestCodeFunctionEvidence: async (b) => { calls.push(['evidence', b]); },
      ingestCodeTestEvidence: async (b) => { calls.push(['tests', b]); },
    };
    const session = await CodeCoverageSession.begin({ api, lib, batchId, cwd: repo, env, log: () => {} });
    assert.ok(session, 'session starts');

    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    const rec = new PageCoverageRecorder(cdp, {
      pollMs: 0,
      onSource: (h, s) => raw.writeScriptOnce(batchDir, h, s),
      onInventory: (h, s) => raw.writeInventoryOnce(batchDir, h, s),
    });
    await rec.start();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForTimeout(300);
    const { seen, hits } = await rec.stop();
    raw.writeClientTest(batchDir, { ref: 'test1_attempt_0', testId: 'test1', retry: 0, title: 'x', seen, hits });

    await session.finish();

    const evidence = calls.filter((c) => c[0] === 'evidence').flatMap((c) => c[1].evidence);
    const byCovered = evidence.map((e) => e.coveredRelLines.length > 0);
    assert.ok(evidence.length >= 2, `expected used+unused, got ${evidence.length}`);
    assert.ok(byCovered.includes(true) && byCovered.includes(false), 'one function ran, one did not');
    assert.ok(evidence.every((e) => e.side === 'CODE_SIDE_CLIENT' && e.componentName === 'web' && /^[0-9a-f]{40}$/.test(e.buildSha)));
    const tests = calls.filter((c) => c[0] === 'tests');
    assert.equal(tests.length, 1);
    assert.equal(tests[0][1].tests[0].testExecutionRef, 'test1_attempt_0');
    assert.ok(tests[0][1].functionIds.length >= 2);
    const close = calls.find((c) => c[0] === 'close')[1];
    assert.equal(close.collectors[0].status, 'CODE_COLLECTOR_OK');
    assert.deepEqual(calls.map((c) => c[0]), ['open', 'evidence', 'tests', 'close']);
    assert.equal(fs.existsSync(batchDir), false, 'raw files are removed once uploaded and closed');
  });

  it('keeps the raw files when the evidence upload fails', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-e2e-keep-'));
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(path.join(repo, 'web/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.testchimp'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'web/src/a.ts'), 'export function a(): number {\n  return 1;\n}\n');
    fs.writeFileSync(path.join(repo, '.testchimp/coverage.json'), JSON.stringify({
      schemaVersion: 1,
      components: [{ name: 'web', sourceRoots: ['web/src'], collectors: [{ type: 'browser', sourceMaps: { from: 'inline' } }] }],
    }));
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('add', '-A'); git('commit', '-q', '-m', 'init');

    const batchId = 'e2e-keep';
    const env = { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage') };
    const batchDir = raw.batchRawDir(batchId, env, repo);
    const api = {
      codeCoverageBatchOpen: async () => ({}),
      codeCoverageBatchClose: async () => ({}),
      ingestCodeFunctionEvidence: async () => { throw new Error('HTTP 500'); },
      ingestCodeTestEvidence: async () => {},
    };
    const session = await CodeCoverageSession.begin({ api, lib, batchId, cwd: repo, env, log: () => {} });
    raw.writeClientTest(batchDir, { ref: 't_attempt_0', testId: 't', retry: 0, title: 'x', seen: [], hits: [] });
    session.ctx.lib = { ...lib, mergeEvidence: () => { throw new Error('boom'); } };
    await session.finish();
    assert.equal(fs.existsSync(batchDir), true);
  });
});
