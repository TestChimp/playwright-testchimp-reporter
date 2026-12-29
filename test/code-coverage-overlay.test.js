// Merging V8 block coverage. A range list nests (an offset has the count of the innermost range holding it) and a
// sub-range is sent only when it differs, so an offset ran if it ran in either list. Checked on unit inputs and,
// end to end, on real Chromium with real @testchimp/code-coverage (skipped when either is unavailable).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const libDir = process.env.TESTCHIMP_CODE_COVERAGE_LIB_DIR || path.join(__dirname, '..', '..', 'testchimp-code-coverage');
let lib, chromium;
try {
  lib = require(path.join(libDir, 'dist', 'index.cjs'));
  ({ chromium } = require('@playwright/test'));
} catch {
  lib = undefined;
}

const raw = require('../dist/code-coverage/raw.js');
const { PageCoverageRecorder } = require('../dist/code-coverage/recorder.js');
const { mergeResults } = require('../dist/code-coverage/fixture.js');

const r = (startOffset, endOffset, count) => ({ startOffset, endOffset, count });
const fn = (...ranges) => ({ functionName: 'f', isBlockCoverage: true, ranges });
const script = (...functions) => ({ url: 'u', sourceHash: 'h', functions });

const full = () => fn(r(0, 100, 1));
const tail = () => fn(r(0, 100, 1), r(40, 99, 0));
const head = () => fn(r(0, 100, 1), r(10, 30, 0));
const never = () => fn(r(0, 100, 0));

/** Offsets that did not run: the innermost range wins. */
function unrun(functions) {
  const ranges = functions.flatMap((f) => f.ranges).sort((a, b) => b.endOffset - b.startOffset - (a.endOffset - a.startOffset));
  const state = [];
  for (const x of ranges) for (let i = x.startOffset; i < x.endOffset; i++) state[i] = x.count > 0;
  return state.flatMap((ran, i) => (ran ? [] : [i]));
}
const span = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);

const overlaid = (inventory, hit) =>
  raw.scriptsForTest('/x', { seen: ['h'], hits: hit ? [script(hit)] : [] }, new Map([['h', script(inventory)]]))[0].functions;

/** What the recorder holds after the given takes of one page. */
async function recorded(...takes) {
  let i = 0;
  const cdp = {
    async send(method) {
      if (method === 'Profiler.takePreciseCoverage') return { result: [{ scriptId: '1', url: 'http://localhost/a.js', functions: [takes[i++]] }] };
      if (method === 'Debugger.getScriptSource') return { scriptSource: 'source' };
      return {};
    },
    on() {},
    off() {},
    async detach() {},
  };
  const rec = new PageCoverageRecorder(cdp, { onSource: () => {} });
  await rec.start();
  for (let t = 0; t < takes.length - 1; t++) await rec.snapshot();
  return (await rec.stop()).hits[0].functions;
}

/** Two pages of one test. */
function twoPages(a, b) {
  const into = { seen: ['h'], hits: [script(a)] };
  mergeResults(into, { seen: ['h'], hits: [script(b)] });
  return into.hits[0].functions;
}

describe('a later run of the whole function', () => {
  it('leaves no unrun range from the first take', () => {
    assert.deepEqual(unrun(overlaid(tail(), full())), []);
  });

  it('keeps unrun what neither the first take nor this test ran', () => {
    assert.deepEqual(unrun(overlaid(tail(), tail())), span(40, 99));
    assert.deepEqual(unrun(overlaid(tail(), fn(r(0, 100, 1), r(20, 60, 0)))), span(40, 60));
  });

  it('keeps the credit a test had from the first take', () => {
    assert.deepEqual(unrun(overlaid(full(), undefined)), []);
    assert.deepEqual(unrun(overlaid(full(), tail())), []);
    assert.deepEqual(unrun(overlaid(tail(), undefined)), span(40, 99));
  });

  it('leaves the cached inventory as it was, for the next test', () => {
    const inventories = new Map([['h', script(tail())]]);
    raw.scriptsForTest('/x', { seen: ['h'], hits: [script(full())] }, inventories);
    assert.deepEqual(inventories.get('h'), script(tail()));
  });
});

for (const [name, merge] of [['takes of one page', recorded], ['pages of one test', twoPages]]) {
  describe(`merging ${name}`, () => {
    const cases = [
      ['partly, then wholly', tail, full, []],
      ['wholly, then partly', full, tail, []],
      ['two different parts', tail, head, []],
      ['the same part twice', tail, tail, span(40, 99)],
      ['overlapping parts', tail, () => fn(r(0, 100, 1), r(20, 60, 0)), span(40, 60)],
    ];
    for (const [what, a, b, expected] of cases) {
      it(`${what}`, async () => assert.deepEqual(unrun(await merge(a(), b())), expected));
    }
  });
}

describe('merging legacy snapshots', () => {
  it('counts an offset that ran in either', () => {
    const [s] = raw.scriptsForTest('/x', { snapshots: [{ scripts: [script(tail())] }, { scripts: [script(full())] }] });
    assert.deepEqual(unrun(s.functions), []);
  });
});

describe('markRan', () => {
  it('adds exactly what the other side ran, also for ranges that cross', () => {
    let seed = 7;
    const rand = (n) => Math.floor(((seed = (seed * 48271) % 2147483647) / 2147483647) * n);
    const children = (from, to, depth, out) => {
      for (let at = from + rand(8); at + 2 < to && depth < 3; at += rand(8)) {
        const end = at + 2 + rand(to - at - 1);
        out.push(r(at, end, rand(2)));
        children(at, end, depth + 1, out);
        at = end;
      }
    };
    const nested = () => {
      const out = [r(0, 60, rand(2))];
      children(0, 60, 0, out);
      return out;
    };
    for (let i = 0; i < 3000; i++) {
      // A list merged from two takes: the second take's counted ranges appended to the first's.
      const into = [...nested(), ...nested().slice(1).filter((x) => x.count)];
      const from = nested();
      const fromUnrun = new Set(unrun([fn(...from)]));
      const expected = unrun([fn(...into)]).filter((o) => fromUnrun.has(o));
      const merged = into.map((x) => ({ ...x }));
      raw.markRan(merged, from);
      assert.deepEqual(unrun([fn(...merged)]), expected, JSON.stringify([into, from]));
    }
  });
});

const APP = `function pick(a) {
  if (a) {
    window.x = 'pick-yes';
  } else {
    window.x = 'pick-no';
  }
}
pick(true);
`;

describe('later tests end to end', { skip: !lib && 'code-coverage lib not available' }, () => {
  it('reports the lines each test ran, on real Chromium', async (t) => {
    const server = http.createServer((q, res) => {
      if (q.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(APP); }
      else { res.setHeader('content-type', 'text/html'); res.end('<script src="/app.js"></script>'); }
    }).listen(0);
    t.after(() => server.close());
    let browser;
    try { browser = await chromium.launch(); } catch (e) { t.skip(`no chromium: ${e.message}`); return; }
    t.after(() => browser.close());
    const batchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-overlay-'));
    t.after(() => fs.rmSync(batchDir, { recursive: true, force: true }));

    const url = `http://127.0.0.1:${server.address().port}/`;
    const openPage = async () => {
      const page = await browser.newPage();
      const rec = new PageCoverageRecorder(await page.context().newCDPSession(page), {
        onSource: (h, src) => raw.writeScriptOnce(batchDir, h, src),
        onInventory: (h, src) => raw.writeInventoryOnce(batchDir, h, src),
      });
      await rec.start();
      await page.goto(url);
      return { page, rec };
    };
    /** Which marked lines a test with these takes is credited with. */
    const credited = async ({ seen, hits }) => {
      const scripts = raw.scriptsForTest(batchDir, { seen, hits }).map((x) => ({ url: x.url, scriptId: x.sourceHash, functions: x.functions }));
      const cov = await lib.v8ToLines(scripts, {
        getSource: (x) => raw.readScript(batchDir, x.scriptId),
        io: {},
        normalize: () => null,
        identity: () => 'app.js',
      });
      const covered = new Set(cov.get('app.js').covered);
      return Object.fromEntries(['pick-yes', 'pick-no'].map((mark) => [mark, covered.has(APP.split('\n').findIndex((l) => l.includes(mark)) + 1)]));
    };
    const ownPage = async (action) => {
      const { page, rec } = await openPage();
      if (action) await page.evaluate(action);
      const taken = await rec.stop();
      await page.close();
      return credited(taken);
    };

    // Two tests on one page without a reload: V8 does not report pick again, and the second test keeps its credit.
    const { page, rec } = await openPage();
    await page.evaluate('pick(true)');
    const first = await rec.drain();
    await page.evaluate('pick(true)');
    const second = await rec.drain();
    await rec.stop();
    await page.close();
    assert.equal((await credited(first))['pick-yes'], true, 'first test on the shared page');
    assert.equal((await credited(second))['pick-yes'], true, 'second test on the shared page');

    assert.deepEqual(await ownPage(), { 'pick-yes': true, 'pick-no': false });
    assert.deepEqual(await ownPage('pick(false)'), { 'pick-yes': true, 'pick-no': true }, 'ran wholly in a later test');
  });
});
