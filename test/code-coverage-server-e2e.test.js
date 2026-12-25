// Real Node inspector + real @testchimp/code-coverage. Skipped when the lib is unavailable.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync, spawn } = require('child_process');

const libDir = process.env.TESTCHIMP_CODE_COVERAGE_LIB_DIR || path.join(__dirname, '..', '..', 'testchimp-code-coverage');
let lib;
try { lib = require(path.join(libDir, 'dist', 'index.cjs')); } catch { lib = undefined; }
const { CodeCoverageSession } = require('../dist/code-coverage/session.js');

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A spawned node server can take several seconds to listen while other test files load the machine.
async function waitForServer(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { await fetch(`http://127.0.0.1:${port}/`); return; } catch (e) {
      if (Date.now() > deadline) throw new Error(`test server on port ${port} did not start within ${timeoutMs} ms: ${e.message}`);
      await sleep(100);
    }
  }
}

describe('server code coverage end to end', { skip: !lib && 'code-coverage lib not available' }, () => {
  async function setup(t) {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-srv-')));
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(path.join(repo, 'api/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.testchimp'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'api/src/server.js'), [
      "const http = require('http');",
      'function handled(x) {',
      '  return x + 1;',
      '}',
      'function other(x) {',
      '  return x + 2;',
      '}',
      'function neverCalled() {',
      '  return 2;',
      '}',
      'http.createServer((q, r) => { r.end(String(q.url === "/other" ? other(1) : handled(1))); }).listen(Number(process.env.PORT));',
      'module.exports = { neverCalled };',
      '',
    ].join('\n'));
    const port = await freePort();
    const inspect = await freePort();
    fs.writeFileSync(path.join(repo, '.testchimp/coverage.json'), JSON.stringify({
      schemaVersion: 1,
      components: [{ name: 'api', sourceRoots: ['api/src'], collectors: [{ type: 'node-inspector', endpoints: [`127.0.0.1:${inspect}`] }] }],
    }));
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('add', '-A'); git('commit', '-q', '-m', 'init');

    const child = spawn(process.execPath, [`--inspect=127.0.0.1:${inspect}`, path.join(repo, 'api/src/server.js')], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
    t.after(() => child.kill());
    await waitForServer(port);

    const calls = [];
    const api = {
      codeCoverageBatchOpen: async (b) => { calls.push(['open', b]); return {}; },
      codeCoverageBatchClose: async (b) => { calls.push(['close', b]); return {}; },
      ingestCodeFunctionEvidence: async (b) => { calls.push(['evidence', b]); },
      ingestCodeTestEvidence: async (b) => { calls.push(['tests', b]); },
    };
    const env = { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage') };
    const hit = (u = '/') => fetch(`http://127.0.0.1:${port}${u}`);
    return { repo, git, calls, api, env, hit, inspect, child };
  }

  it('keeps what collectServersNow read when the server exits before finish (Playwright webServer teardown)', async (t) => {
    const { calls, api, env, repo, hit, child } = await setup(t);
    const session = await CodeCoverageSession.begin({ api, lib, batchId: 'early-batch', cwd: repo, env, log: () => {} });
    assert.ok(session, 'session starts');
    await hit(); await hit();
    await session.collectServersNow();
    const exited = new Promise((r) => child.once('exit', r));
    child.kill();
    await exited;
    await session.finish();

    const evidence = calls.filter((c) => c[0] === 'evidence').flatMap((c) => c[1].evidence);
    assert.ok(evidence.some((e) => e.side === 'CODE_SIDE_SERVER' && e.coveredRelLines.length > 0), 'covered lines survive the exit');
    const close = calls.find((c) => c[0] === 'close')[1];
    assert.equal(close.collectors.find((c) => c.collectorType === 'node-inspector').status, 'CODE_COLLECTOR_OK');
  });

  it('collects node-inspector coverage for a batch and uploads SERVER evidence', async (t) => {
    const { calls, api, env, repo, hit, inspect } = await setup(t);
    const session = await CodeCoverageSession.begin({ api, lib, batchId: 'srv-batch', cwd: repo, env, log: console.log });
    assert.ok(session, 'session starts');
    for (let i = 0; i < 3; i++) await hit();
    await session.finish();

    const open = calls.find((c) => c[0] === 'open')[1];
    assert.ok(open.collectors.some((c) => c.collectorType === 'node-inspector' && c.endpoint === `127.0.0.1:${inspect}` && c.resetCapable));
    const evidence = calls.filter((c) => c[0] === 'evidence').flatMap((c) => c[1].evidence);
    assert.ok(evidence.length >= 1, 'handled() has evidence');
    assert.ok(evidence.every((e) => e.side === 'CODE_SIDE_SERVER' && e.componentName === 'api' && /^[0-9a-f]{40}$/.test(e.buildSha)));
    assert.ok(evidence.some((e) => e.coveredRelLines.length > 0));
    assert.equal(calls.filter((c) => c[0] === 'tests').length, 0, 'server evidence has no per-test detail');
    const close = calls.find((c) => c[0] === 'close')[1];
    assert.equal(close.collectors.find((c) => c.collectorType === 'node-inspector').status, 'CODE_COLLECTOR_OK');
  });

  it('measures only the batch: work done before it opened is not counted', async (t) => {
    const { calls, api, env, repo, hit } = await setup(t);
    await hit('/'); // handled() runs before any batch exists
    const session = await CodeCoverageSession.begin({ api, lib, batchId: 'srv-reset', cwd: repo, env, log: () => {} });
    await hit('/other');
    await session.finish();
    const evidence = calls.filter((c) => c[0] === 'evidence').flatMap((c) => c[1].evidence);
    const covered = evidence.filter((e) => e.coveredRelLines.length > 0);
    assert.equal(covered.length, 1, 'only other() ran during the batch');
  });

  it('marks the collector INVALID_SHA when the checked-out commit changes during the run', async (t) => {
    const { calls, api, env, repo, hit, git } = await setup(t);
    const session = await CodeCoverageSession.begin({ api, lib, batchId: 'srv-sha', cwd: repo, env, log: () => {} });
    await hit();
    fs.appendFileSync(path.join(repo, 'api/src/server.js'), '// later\n');
    git('commit', '-q', '-am', 'moved on');
    await session.finish();
    assert.equal(calls.filter((c) => c[0] === 'evidence').length, 0, 'nothing is uploaded for a mismatched build');
    const close = calls.find((c) => c[0] === 'close')[1];
    assert.equal(close.collectors.find((c) => c.collectorType === 'node-inspector').status, 'CODE_COLLECTOR_INVALID_SHA');
  });

  it('keeps coverage when HEAD moves during the run without touching the source roots', async (t) => {
    const { calls, api, env, repo, hit, git } = await setup(t);
    const startSha = git('rev-parse', 'HEAD').trim();
    const session = await CodeCoverageSession.begin({ api, lib, batchId: 'srv-moved', cwd: repo, env, log: () => {} });
    await hit();
    fs.writeFileSync(path.join(repo, 'NOTES.md'), 'release prep\n');
    git('add', 'NOTES.md');
    git('commit', '-q', '-m', 'docs only');
    await session.finish();
    const evidence = calls.filter((c) => c[0] === 'evidence').flatMap((c) => c[1].evidence);
    assert.ok(evidence.some((e) => e.coveredRelLines.length > 0), 'coverage survives the move');
    assert.ok(evidence.every((e) => e.buildSha === startSha), 'attributed to the commit the server was running');
    const close = calls.find((c) => c[0] === 'close')[1];
    const collector = close.collectors.find((c) => c.collectorType === 'node-inspector');
    assert.equal(collector.status, 'CODE_COLLECTOR_OK');
    assert.equal(collector.buildSha, startSha);
  });

  it('rejects coverage from a server running older code than HEAD (stale process)', async (t) => {
    const { calls, api, env, repo, hit, git } = await setup(t);
    // The server started on the first commit; a newer commit exists by the time the batch opens.
    fs.appendFileSync(path.join(repo, 'api/src/server.js'), '// newer\n');
    git('commit', '-q', '-am', 'newer');
    const session = await CodeCoverageSession.begin({ api, lib, batchId: 'srv-stale', cwd: repo, env, log: console.log });
    await hit();
    await session.finish();
    assert.equal(calls.filter((c) => c[0] === 'evidence').length, 0);
    const close = calls.find((c) => c[0] === 'close')[1];
    assert.equal(close.collectors.find((c) => c.collectorType === 'node-inspector').status, 'CODE_COLLECTOR_INVALID_SHA');
  });

  it('collects coverage when the Node process runs from an out-of-repo container-like directory using pathMap', async (t) => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-srv-repo-')));
    const containerSim = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-srv-container-')));
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(path.join(repo, 'services/scriptservice'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.testchimp'), { recursive: true });
    const srcCode = [
      "const http = require('http');",
      'function containerHandled(x) {',
      '  return x + 10;',
      '}',
      'function containerUnused() {',
      '  return 99;',
      '}',
      'http.createServer((_q, r) => { r.end(String(containerHandled(5))); }).listen(Number(process.env.PORT));',
      'module.exports = { containerUnused };',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'services/scriptservice/server.js'), srcCode);
    // Copy to out-of-repo directory simulating `/app/server.js` inside a Docker container
    fs.writeFileSync(path.join(containerSim, 'server.js'), srcCode);

    const port = await freePort();
    const inspect = await freePort();
    fs.writeFileSync(path.join(repo, '.testchimp/coverage.json'), JSON.stringify({
      schemaVersion: 1,
      components: [{
        name: 'scriptservice',
        sourceRoots: ['services/scriptservice'],
        collectors: [{
          type: 'node-inspector',
          endpoints: [`127.0.0.1:${inspect}`],
          pathMap: { [containerSim]: 'services/scriptservice' },
        }],
      }],
    }));
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('add', '-A'); git('commit', '-q', '-m', 'init');

    const child = spawn(process.execPath, [`--inspect=127.0.0.1:${inspect}`, path.join(containerSim, 'server.js')], {
      env: { ...process.env, PORT: String(port) },
      stdio: 'ignore',
    });
    t.after(() => child.kill());
    await waitForServer(port);

    const calls = [];
    const api = {
      codeCoverageBatchOpen: async (b) => { calls.push(['open', b]); return {}; },
      codeCoverageBatchClose: async (b) => { calls.push(['close', b]); return {}; },
      ingestCodeFunctionEvidence: async (b) => { calls.push(['evidence', b]); },
      ingestCodeTestEvidence: async (b) => { calls.push(['tests', b]); },
    };
    const env = { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage') };
    const session = await CodeCoverageSession.begin({ api, lib, batchId: 'container-batch', cwd: repo, env, log: () => {} });
    assert.ok(session, 'session starts');
    await fetch(`http://127.0.0.1:${port}/`);
    await session.finish();

    const evidence = calls.filter((c) => c[0] === 'evidence').flatMap((c) => c[1].evidence);
    assert.ok(evidence.some((e) => e.componentName === 'scriptservice' && e.coveredRelLines.length > 0), 'mapped container evidence uploaded');
    const close = calls.find((c) => c[0] === 'close')[1];
    assert.equal(close.collectors[0].status, 'CODE_COLLECTOR_OK');
  });

  it('reports a go-cover collector as NOT_COLLECTED when the helper refuses the reset (409)', async (t) => {
    if (!lib.helperReset) return t.skip('code-coverage lib has no go-cover support');
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-go-409-')));
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(path.join(repo, 'svc'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.testchimp'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'go.mod'), 'module example.com/app\n\ngo 1.21\n');
    fs.writeFileSync(path.join(repo, 'svc/main.go'), 'package svc\n\nfunc A() int {\n\treturn 1\n}\n');
    const helper = require('http').createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/testchimp/cover/reset') {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'counters cannot be reset: binary not built with -covermode=atomic' }));
      } else { res.writeHead(404); res.end(); }
    });
    await new Promise((r) => helper.listen(0, '127.0.0.1', r));
    t.after(() => helper.close());
    fs.writeFileSync(path.join(repo, '.testchimp/coverage.json'), JSON.stringify({
      schemaVersion: 1,
      components: [{ name: 'api', sourceRoots: ['svc'], collectors: [{ type: 'go-cover', endpoint: `127.0.0.1:${helper.address().port}` }] }],
    }));
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('add', '-A'); git('commit', '-q', '-m', 'init');
    const calls = [];
    const api = {
      codeCoverageBatchOpen: async (b) => { calls.push(['open', b]); return {}; },
      codeCoverageBatchClose: async (b) => { calls.push(['close', b]); return {}; },
      ingestCodeFunctionEvidence: async (b) => { calls.push(['evidence', b]); },
      ingestCodeTestEvidence: async (b) => { calls.push(['tests', b]); },
    };
    const logs = [];
    const session = await CodeCoverageSession.begin({ api, lib, batchId: 'go-409', cwd: repo, env: { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage') }, log: (l) => logs.push(l) });
    assert.ok(session, 'the run is not failed by the refused reset');
    await session.finish();
    assert.equal(calls.filter((c) => c[0] === 'evidence').length, 0);
    const close = calls.find((c) => c[0] === 'close')[1];
    assert.equal(close.collectors.find((c) => c.collectorType === 'go-cover').status, 'CODE_COLLECTOR_NOT_COLLECTED');
    assert.ok(logs.some((l) => /409/.test(l)), 'the helper message is logged');
  });
  it('reports a rust-llvm-cov collector as NOT_COLLECTED when the helper refuses the reset (409)', async (t) => {
    if (!lib.helperReset || !lib.rustProfrawToLcov) return t.skip('code-coverage lib has no rust-llvm-cov support');
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tc-rs-409-')));
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(path.join(repo, 'api/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.testchimp'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'api/Cargo.toml'), '[package]\nname = "api"\nversion = "0.1.0"\nedition = "2021"\n');
    fs.writeFileSync(path.join(repo, 'api/src/main.rs'), 'fn a() -> i32 {\n    1\n}\n\nfn main() {\n    a();\n}\n');
    const helper = require('http').createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/testchimp/cover/reset') {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'counters cannot be reset: binary not built with -C instrument-coverage' }));
      } else { res.writeHead(404); res.end(); }
    });
    await new Promise((r) => helper.listen(0, '127.0.0.1', r));
    t.after(() => helper.close());
    fs.writeFileSync(path.join(repo, '.testchimp/coverage.json'), JSON.stringify({
      schemaVersion: 1,
      components: [{ name: 'api', sourceRoots: ['api'], collectors: [{ type: 'rust-llvm-cov', endpoint: `127.0.0.1:${helper.address().port}`, binary: 'api/target/debug/api' }] }],
    }));
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('add', '-A'); git('commit', '-q', '-m', 'init');
    const calls = [];
    const api = {
      codeCoverageBatchOpen: async (b) => { calls.push(['open', b]); return {}; },
      codeCoverageBatchClose: async (b) => { calls.push(['close', b]); return {}; },
      ingestCodeFunctionEvidence: async (b) => { calls.push(['evidence', b]); },
      ingestCodeTestEvidence: async (b) => { calls.push(['tests', b]); },
    };
    const logs = [];
    const session = await CodeCoverageSession.begin({ api, lib, batchId: 'rs-409', cwd: repo, env: { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage') }, log: (l) => logs.push(l) });
    assert.ok(session, 'the run is not failed by the refused reset');
    await session.finish();
    assert.equal(calls.filter((c) => c[0] === 'evidence').length, 0);
    const close = calls.find((c) => c[0] === 'close')[1];
    assert.equal(close.collectors.find((c) => c.collectorType === 'rust-llvm-cov').status, 'CODE_COLLECTOR_NOT_COLLECTED');
    assert.ok(logs.some((l) => /409/.test(l)), 'the helper message is logged');
  });
});
