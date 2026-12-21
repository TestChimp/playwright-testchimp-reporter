const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { CodeCoverageSession, describeApiError, emptyServerMessage } = require('../dist/code-coverage/session.js');
const { inspectorDiag } = require('../dist/code-coverage/server-collectors.js');
const raw = require('../dist/code-coverage/raw.js');
const active = require('../dist/code-coverage/active.js');

const libDir = process.env.TESTCHIMP_CODE_COVERAGE_LIB_DIR || path.join(__dirname, '..', '..', 'testchimp-code-coverage');
let lib;
try {
  lib = require(path.join(libDir, 'dist', 'index.cjs'));
} catch {
  lib = undefined;
}

describe('describeApiError', () => {
  it('prefers the server Failure-Reason header over the HTTP client text', () => {
    const e = Object.assign(new Error('Request failed with status code 400'), {
      response: { status: 400, headers: { 'failure-reason': 'collector.type is not supported' }, data: {} },
    });
    assert.equal(describeApiError(e), 'HTTP 400: collector.type is not supported');
  });

  it('falls back to the error body, then to the status alone', () => {
    const body = { response: { status: 400, headers: {}, data: { responseHeader: { errorMessage: 'bad batch id' } } } };
    assert.equal(describeApiError(body), 'HTTP 400: bad batch id');
    assert.equal(describeApiError({ response: { status: 502, headers: {}, data: {} } }), 'HTTP 502');
  });

  it('uses the message when there is no response (network error)', () => {
    assert.equal(describeApiError(new Error('connect ECONNREFUSED')), 'connect ECONNREFUSED');
  });
});

describe('empty server collector messages', () => {
  const sv = { component: 'api', type: 'node-inspector' };

  it('says the collector recorded no calls when nothing ran, instead of blaming sourceRoots', () => {
    const msg = emptyServerMessage(sv, { scripts: 40, ran: 0, sampleUrls: [] }, false);
    assert.match(msg, /recorded no calls/);
    assert.doesNotMatch(msg, /sourceRoots/);
  });

  it('points at sourceRoots and pathMap, with examples, when scripts ran but none mapped', () => {
    const msg = emptyServerMessage(sv, { scripts: 40, ran: 2, sampleUrls: ['file:///app/dist/a.js'] }, false);
    assert.match(msg, /sourceRoots/);
    assert.match(msg, /add pathMap/);
    assert.match(msg, /file:\/\/\/app\/dist\/a\.js/);
  });

  it('keeps the original hint for collectors without diagnostics', () => {
    assert.match(emptyServerMessage({ component: 'api', type: 'jacoco-tcp' }, undefined, false), /mapped no repo functions \(check sourceRoots and classesDir\)/);
  });

  it('inspectorDiag counts only scripts that had a call', () => {
    const d = inspectorDiag([
      { url: 'file:///a.js', functions: [{ ranges: [{ count: 0 }] }] },
      { url: 'file:///b.js', functions: [{ ranges: [{ count: 0 }, { count: 3 }] }] },
    ]);
    assert.deepEqual(d, { scripts: 2, ran: 1, sampleUrls: ['file:///b.js'] });
  });
});

describe('coverage ready file', () => {
  it('waits until the reporter writes it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ready-'));
    setTimeout(() => raw.writeCoverageReady(dir, true), 150);
    const t0 = Date.now();
    assert.equal(await raw.waitForCoverageReady(dir, 5000, 20), true);
    assert.ok(Date.now() - t0 >= 100);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'ready.json'), 'utf8')).active, true);
  });

  it('gives up after the timeout', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ready-'));
    assert.equal(await raw.waitForCoverageReady(dir, 100, 20), false);
  });

  it('reads the timeout from TESTCHIMP_COVERAGE_READY_TIMEOUT_MS', () => {
    assert.equal(raw.coverageReadyTimeoutMs({}), raw.DEFAULT_READY_TIMEOUT_MS);
    assert.equal(raw.coverageReadyTimeoutMs({ TESTCHIMP_COVERAGE_READY_TIMEOUT_MS: '0' }), 0);
    assert.equal(raw.coverageReadyTimeoutMs({ TESTCHIMP_COVERAGE_READY_TIMEOUT_MS: 'x' }), raw.DEFAULT_READY_TIMEOUT_MS);
  });
});

describe('coverage teardown during start-up', () => {
  it('waits for start-up before looking for the session', async () => {
    let collected = false;
    let release;
    active.setActiveCodeCoverageSession(null);
    active.setStartingCodeCoverage(new Promise((r) => { release = r; }));
    const done = active.collectServerCoverageNow();
    setTimeout(() => {
      active.setActiveCodeCoverageSession({ collectServersNow: async () => { collected = true; return []; } });
      release();
    }, 50);
    await done;
    assert.equal(collected, true);
    active.setStartingCodeCoverage(null);
    active.setActiveCodeCoverageSession(null);
  });
});

describe('batch_open rejection', { skip: !lib && 'code-coverage lib not available' }, () => {
  it('logs the server reason and reports it through onOff', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-open-400-'));
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(path.join(repo, 'web/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.testchimp'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'web/src/a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(repo, '.testchimp/coverage.json'), JSON.stringify({
      schemaVersion: 1,
      components: [{ name: 'web', sourceRoots: ['web/src'], collectors: [{ type: 'browser', sourceMaps: { from: 'inline' } }] }],
    }));
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('add', '-A'); git('commit', '-q', '-m', 'init');
    const rejected = Object.assign(new Error('Request failed with status code 400'), {
      response: { status: 400, headers: { 'failure-reason': 'at most 32 collectors' }, data: {} },
    });
    const api = {
      codeCoverageBatchOpen: async () => { throw rejected; },
      codeCoverageBatchClose: async () => ({}),
      ingestCodeFunctionEvidence: async () => {},
      ingestCodeTestEvidence: async () => {},
    };
    const lines = [];
    let reason;
    const session = await CodeCoverageSession.begin({
      api, lib, batchId: 'open-400', cwd: repo, env: { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage') },
      log: (l) => lines.push(l), onOff: (r) => { reason = r; },
    });
    assert.equal(session, null);
    assert.match(lines.join('\n'), /could not open the batch \(HTTP 400: at most 32 collectors\)/);
    assert.match(reason, /at most 32 collectors/);
  });
});
