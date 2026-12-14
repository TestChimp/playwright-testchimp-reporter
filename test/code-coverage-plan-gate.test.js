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

describe('jacoco report paths resolve by package through git blobs at the build commit', { skip: (!lib || !lib.resolveJvmSourceByPackage) && '@testchimp/code-coverage 0.4.0 not available' }, () => {
  it('a Kotlin file in a folder that does not match its package is attributed, reading the commit and not the working tree', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-kt-pkg-'));
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
    fs.mkdirSync(path.join(repo, 'src/main/kotlin/other'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'build/classes/kotlin/main'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.testchimp'), { recursive: true });
    const src = 'package com.acme.billing\n\nclass Mismatch {\n  fun charge(): Int {\n    return 1\n  }\n}\n';
    fs.writeFileSync(path.join(repo, 'src/main/kotlin/other/Mismatch.kt'), src);
    fs.writeFileSync(path.join(repo, '.testchimp/coverage.json'), JSON.stringify({
      schemaVersion: 1,
      components: [{ name: 'api', language: 'kotlin', sourceRoots: ['src/main/kotlin'], collectors: [
        { type: 'jacoco-tcp', endpoint: '127.0.0.1:6300', classesDirs: ['build/classes/kotlin/main', 'build/classes/java/main'] },
      ] }],
    }));
    git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    git('add', '-A'); git('commit', '-q', '-m', 'init');
    // The working tree now disagrees with the commit: only the commit may be read.
    fs.writeFileSync(path.join(repo, 'src/main/kotlin/other/Mismatch.kt'), 'package wrong.pkg\n');
    const xml = '<report name="x"><package name="com/acme/billing"><sourcefile name="Mismatch.kt">'
      + '<line nr="5" mi="0" ci="3" mb="0" cb="0"/></sourcefile></package></report>';
    const lines = [];
    const testLib = {
      ...lib,
      verifiedJar: (j) => j,
      ensureJacocoCli: async () => '/fake/jacococli.jar',
      jacocoDump: async () => {},
      jacocoReportXml: async (_j, _e, classfiles) => { lines.push(`classfiles=${classfiles.length}`); return xml; },
    };
    const api = { codeCoverageBatchOpen: async () => ({}), codeCoverageBatchClose: async () => ({}) };
    const session = await CodeCoverageSession.begin({
      api, lib: testLib, batchId: 'kt-pkg', cwd: repo, env: { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage') }, log: (l) => lines.push(l),
    });
    assert.ok(session, lines.join('\n'));
    const units = await session.collectServersNow();
    assert.strictEqual(lines.filter((l) => l === 'classfiles=1').length, 1, 'only the existing class dir is passed');
    const all = units.flatMap((u) => u.units);
    const charge = all.find((u) => /charge/.test(u.functionId) || /charge/.test(JSON.stringify(u)));
    assert.ok(charge, `evidence for Mismatch.charge: ${JSON.stringify(all).slice(0, 400)}`);
  });
});
