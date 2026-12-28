const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const libDir = process.env.TESTCHIMP_CODE_COVERAGE_LIB_DIR || path.join(__dirname, '..', '..', 'testchimp-code-coverage');
let lib;
try {
  lib = require(path.join(libDir, 'dist', 'index.cjs'));
} catch {
  lib = undefined;
}

const dist = process.env.TC_DIST || path.join(__dirname, '..', 'dist');
const raw = require(path.join(dist, 'code-coverage', 'raw.js'));
const { CodeCoverageSession } = require(path.join(dist, 'code-coverage', 'session.js'));

describe('browser coverage that maps nothing while server coverage did', { skip: !lib && 'code-coverage lib not available' }, () => {
  it('names the component and mentions source maps', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-maps-nothing-'));
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(path.join(repo, 'web/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.testchimp'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'web/src/a.ts'), 'export function a() {}\n');
    fs.writeFileSync(path.join(repo, '.testchimp/coverage.json'), JSON.stringify({
      schemaVersion: 1,
      components: [{ name: 'storefront', sourceRoots: ['web/src'], collectors: [{ type: 'browser', sourceMaps: { from: 'inline' } }] }],
    }));
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('add', '-A'); git('commit', '-q', '-m', 'init');

    const env = { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage') };
    const api = {
      codeCoverageBatchOpen: async () => ({}),
      codeCoverageBatchClose: async () => ({}),
      ingestCodeFunctionEvidence: async () => {},
      ingestCodeTestEvidence: async () => {},
    };
    const logs = [];
    const session = await CodeCoverageSession.begin({ api, lib, batchId: 'b', cwd: repo, env, log: (l) => logs.push(l) });
    raw.writeClientTest(raw.batchRawDir('b', env, repo), { ref: 't_attempt_0', testId: 't', retry: 0, title: 'x', seen: [], hits: [] });
    session.collectServersNow = async () => [{
      sha: git('rev-parse', 'HEAD').trim(),
      units: [{ functionId: '00000000-0000-0000-0000-000000000001', bodyHash: 'h', side: 'SERVER', componentName: 'api', filePath: 'api/x.js', executableRelLines: [0], coveredRelLines: [0] }],
    }];
    await session.finish();

    assert.match(logs.join('\n'), /storefront \(browser\) mapped no repo functions.*source maps/);
  });
});
