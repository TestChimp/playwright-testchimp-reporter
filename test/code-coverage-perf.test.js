// Client conversion at suite scale: many tests loading one large bundle. Real @testchimp/code-coverage; skipped
// when it is unavailable. Guards against per-test work that grows with the bundle or with the number of tests.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const inspector = require('inspector');
const vm = require('vm');
const { execFileSync } = require('child_process');

const libDir = process.env.TESTCHIMP_CODE_COVERAGE_LIB_DIR || path.join(__dirname, '..', '..', 'testchimp-code-coverage');
let lib, esbuild;
try {
  lib = require(path.join(libDir, 'dist', 'index.cjs'));
  esbuild = require(path.join(libDir, 'node_modules', 'esbuild'));
} catch {
  lib = undefined;
}

const raw = require('../dist/code-coverage/raw.js');
const { CodeCoverageSession } = require('../dist/code-coverage/session.js');

const FILES = 300;
const FNS_PER_FILE = 12;
const TESTS = 200;
const BUDGET_MS = Number(process.env.TESTCHIMP_COVERAGE_PERF_BUDGET_MS || 60_000);

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-perf-'));
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
  fs.mkdirSync(path.join(repo, 'web/src'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.testchimp'), { recursive: true });
  const imports = [];
  for (let f = 0; f < FILES; f++) {
    const body = [];
    for (let i = 0; i < FNS_PER_FILE; i++) {
      body.push(`export function f${f}_${i}(a: number): number {\n  if (a > ${i}) {\n    return a * ${i + 1};\n  }\n  return a - ${i};\n}`);
    }
    fs.writeFileSync(path.join(repo, `web/src/m${f}.ts`), body.join('\n') + '\n');
    imports.push(`import * as m${f} from './m${f}';`);
  }
  fs.writeFileSync(path.join(repo, 'web/src/main.ts'), `${imports.join('\n')}\n(globalThis as any).mods = [${[...Array(FILES).keys()].map((f) => `m${f}`).join(', ')}];\n`);
  fs.writeFileSync(path.join(repo, '.testchimp/coverage.json'), JSON.stringify({
    schemaVersion: 1,
    components: [{ name: 'web', sourceRoots: ['web/src'], collectors: [{ type: 'browser', sourceMaps: { from: 'inline' } }] }],
  }));
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
  return repo;
}

/** Real V8 block coverage of the bundle after it loads: every function, none called yet. */
async function inventoryOf(code, url) {
  const session = new inspector.Session();
  session.connect();
  const post = (m, p) => new Promise((res, rej) => session.post(m, p, (e, r) => (e ? rej(e) : res(r))));
  await post('Profiler.enable');
  await post('Profiler.startPreciseCoverage', { callCount: false, detailed: true });
  vm.runInThisContext(code, { filename: url });
  const { result } = await post('Profiler.takePreciseCoverage');
  await post('Profiler.stopPreciseCoverage');
  session.disconnect();
  delete globalThis.mods;
  return result.find((s) => s.url === url);
}

function writeBatch(batchDir, code, script, from = 0, to = TESTS) {
  const hash = raw.hashSource(code);
  raw.writeScriptOnce(batchDir, hash, code);
  raw.writeInventoryOnce(batchDir, hash, { url: script.url, sourceHash: hash, functions: script.functions });
  let seed = 42;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const named = script.functions.filter((f) => /^f\d+_\d+$/.test(f.functionName));
  for (let t = 0; t < TESTS; t++) {
    const hits = named
      .filter(() => rand() < 0.2)
      .map((f) => ({ ...f, ranges: f.ranges.map((r, i) => ({ ...r, count: i === 0 ? 1 : r.count })) }));
    if (t < from || t >= to) continue;
    raw.writeClientTest(batchDir, {
      ref: `t${t}_attempt_0`, testId: `t${t}`, retry: 0, title: `t${t}`,
      seen: [hash], hits: [{ url: script.url, sourceHash: hash, functions: hits }],
    });
  }
}

async function convert(repo, batchId, code, script, coverageLib, { duringRun = false } = {}) {
  const env = { TESTCHIMP_COVERAGE_DIR: path.join(repo, '.testchimp/coverage'), TESTCHIMP_COVERAGE_KEEP_RAW: '1' };
  const batchDir = raw.batchRawDir(batchId, env, repo);
  if (!duringRun) writeBatch(batchDir, code, script);
  const calls = [];
  const api = {
    codeCoverageBatchOpen: async () => ({}),
    codeCoverageBatchClose: async (b) => { calls.push(['close', b]); return {}; },
    ingestCodeFunctionEvidence: async (b) => { calls.push(['evidence', b]); },
    ingestCodeTestEvidence: async (b) => { calls.push(['tests', b]); },
  };
  const session = await CodeCoverageSession.begin({ api, lib: coverageLib, batchId, cwd: repo, env, log: () => {} });
  assert.ok(session);
  let convertedDuringRun = 0;
  if (duringRun) {
    // Tests finish one by one while the suite runs; the reporter converts after each.
    for (const [from, to] of [[0, TESTS / 2], [TESTS / 2, TESTS]]) {
      writeBatch(batchDir, code, script, from, to);
      session.convertFinishedClientTests();
      if (from === 0) {
        await session.clientQueue;
        convertedDuringRun = session.clientState.processed;
      }
    }
  }
  const t0 = Date.now();
  await session.finish();
  const ms = Date.now() - t0;
  const evidence = calls.filter((c) => c[0] === 'evidence').flatMap((c) => c[1].evidence)
    .sort((a, b) => a.functionId.localeCompare(b.functionId));
  const tests = calls.filter((c) => c[0] === 'tests');
  const functionIds = tests.flatMap((c) => c[1].functionIds);
  const bitsets = Object.fromEntries(tests.flatMap((c) => c[1].tests).map((x) => [x.testExecutionRef, x.coveredBitset]));
  return { ms, evidence, functionIds, bitsets, convertedDuringRun, close: calls.find((c) => c[0] === 'close')[1] };
}

describe('client code coverage at suite scale', { skip: !lib && 'code-coverage lib or esbuild not available' }, () => {
  it(`converts ${TESTS} tests on one large bundle within budget, with the same evidence as without caching`, { timeout: 10 * 60_000 }, async () => {
    const repo = makeRepo();
    const url = 'http://127.0.0.1:3000/static/js/bundle.js';
    const code = esbuild.buildSync({
      entryPoints: [path.join(repo, 'web/src/main.ts')], bundle: true, write: false, sourcemap: 'inline',
      treeShaking: false, format: 'iife', sourcesContent: false, outfile: path.join(repo, 'web/dist/bundle.js'),
    }).outputFiles[0].text;
    const script = await inventoryOf(code, url);
    assert.ok(script && script.functions.length > FILES * FNS_PER_FILE);

    const fast = await convert(repo, 'perf-fast', code, script, lib);
    // A library without the 0.5.0 caches takes the reporter's fallback path; it must agree exactly.
    const { createV8PrepCache, EvidenceAccumulator, ...older } = lib;
    void createV8PrepCache; void EvidenceAccumulator;
    const slow = await convert(repo, 'perf-fallback', code, script, older);

    console.log(`[perf] ${TESTS} tests, ${script.functions.length} functions, ${(code.length / 1024).toFixed(0)} KB bundle: ` +
      `cached ${fast.ms} ms, fallback ${slow.ms} ms`);
    assert.equal(fast.close.collectors[0].status, 'CODE_COLLECTOR_OK');
    assert.ok(fast.evidence.length >= FILES * FNS_PER_FILE, `evidence for every function, got ${fast.evidence.length}`);
    assert.deepEqual(fast.evidence, slow.evidence);
    assert.deepEqual(fast.functionIds, slow.functionIds);
    assert.deepEqual(fast.bitsets, slow.bitsets);
    assert.equal(Object.keys(fast.bitsets).length, TESTS);
    assert.ok(fast.ms < BUDGET_MS, `conversion took ${fast.ms} ms (budget ${BUDGET_MS} ms)`);
  });

  it('converting tests during the run gives the same evidence as converting them all at the end', { timeout: 10 * 60_000 }, async () => {
    const repo = makeRepo();
    const url = 'http://127.0.0.1:3000/static/js/bundle.js';
    const code = esbuild.buildSync({
      entryPoints: [path.join(repo, 'web/src/main.ts')], bundle: true, write: false, sourcemap: 'inline',
      treeShaking: false, format: 'iife', sourcesContent: false, outfile: path.join(repo, 'web/dist/bundle.js'),
    }).outputFiles[0].text;
    const script = await inventoryOf(code, url);
    const atEnd = await convert(repo, 'inc-end', code, script, lib);
    const during = await convert(repo, 'inc-during', code, script, lib, { duringRun: true });
    assert.equal(during.convertedDuringRun, TESTS / 2);
    assert.deepEqual(during.evidence.map(({ buildSha, ...e }) => e), atEnd.evidence.map(({ buildSha, ...e }) => e));
    assert.deepEqual(during.functionIds, atEnd.functionIds);
    assert.deepEqual(during.bitsets, atEnd.bitsets);
    assert.equal(during.close.collectors[0].status, 'CODE_COLLECTOR_OK');
  });
});
