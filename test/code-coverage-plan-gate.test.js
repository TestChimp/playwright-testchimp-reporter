const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const libDir = process.env.TESTCHIMP_CODE_COVERAGE_LIB_DIR || path.join(__dirname, '..', '..', 'testchimp-code-coverage');
let lib;
try {
  lib = require(path.join(libDir, 'dist', 'index.cjs'));
} catch {
  lib = undefined;
}
const { CodeCoverageSession } = require('../dist/code-coverage/session.js');

describe('change coverage plan gate', { skip: !lib && 'code-coverage lib not available' }, () => {
  it('explains a 403 from batch_open as a Growth plan feature and turns coverage off', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gate-'));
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
    const lines = [];
    const forbidden = Object.assign(new Error('Request failed with status code 403'), { response: { status: 403 } });
    const api = {
      codeCoverageBatchOpen: async () => { throw forbidden; },
      codeCoverageBatchClose: async () => ({}),
      ingestCodeFunctionEvidence: async () => {},
      ingestCodeTestEvidence: async () => {},
    };
    const session = await CodeCoverageSession.begin({
      api, lib, batchId: 'gate', cwd: repo, env: { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage') }, log: (l) => lines.push(l),
    });
    assert.equal(session, null);
    assert.match(lines.join('\n'), /Growth plan/);
  });
});
