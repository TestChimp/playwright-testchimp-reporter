// A sub-range with no count goes stale when a later take shows the whole function ran, because V8 then sends no
// sub-range. Only such a take may remove it: with block coverage, and no sub-range with no count. Partial takes,
// takes without block data and merged lists say too little, and leave things as they were. Checked on unit inputs
// and, end to end, on real Chromium with real @testchimp/code-coverage (skipped when either is unavailable).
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
/** A page attached after its script ran: the function was called, nothing is known about its blocks. */
const noBlocks = () => ({ ...full(), isBlockCoverage: false });

/** Offsets that did not run: the innermost range wins. */
function unrun(functions) {
  const ranges = functions.flatMap((f) => f.ranges).sort((a, b) => b.endOffset - b.startOffset - (a.endOffset - a.startOffset));
  const state = [];
  for (const x of ranges) for (let i = x.startOffset; i < x.endOffset; i++) state[i] = x.count > 0;
  return state.flatMap((ran, i) => (ran ? [] : [i]));
}
const span = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);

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

/** A test's functions, from what the recorder holds, over the batch inventory. */
const overlaid = (inventory, functions) =>
  raw.scriptsForTest('/x', { seen: ['h'], hits: [script(...functions)] }, new Map([['h', script(inventory)]]))[0].functions;

/** Two pages of one test. */
async function twoPages(a, b) {
  const into = { seen: ['h'], hits: [script(...(await recorded(a)))] };
  mergeResults(into, { seen: ['h'], hits: [script(...(await recorded(b)))] });
  return into.hits[0].functions;
}

describe('a later test that ran the whole function', () => {
  it('leaves no unrun range from the first take', async () => {
    assert.deepEqual(unrun(overlaid(tail(), await recorded(full()))), []);
  });

  it('keeps unrun what neither the first take nor a partial take ran', async () => {
    assert.deepEqual(unrun(overlaid(tail(), await recorded(tail()))), span(40, 99));
    assert.deepEqual(unrun(overlaid(tail(), await recorded(head()))), span(40, 99));
  });

  it('keeps the credit a test had from the first take', () => {
    assert.deepEqual(unrun(overlaid(full(), [])), []);
    assert.deepEqual(unrun(overlaid(tail(), [])), span(40, 99));
  });

  it('leaves the cached inventory as it was, for the next test', async () => {
    const inventories = new Map([['h', script(tail())]]);
    raw.scriptsForTest('/x', { seen: ['h'], hits: [script(...(await recorded(full())))] }, inventories);
    assert.deepEqual(inventories.get('h'), script(tail()));
  });
});

describe('what does not show the whole function ran', () => {
  it('a resume and a partial call merged by the recorder', async () => {
    const resume = fn(r(0, 100, 0), r(60, 100, 1));
    const call = fn(r(0, 100, 1), r(20, 40, 0), r(60, 100, 0));
    assert.deepEqual(unrun(overlaid(call, await recorded(resume, call))), span(20, 40));
  });

  it('a take without block data', async () => {
    assert.deepEqual(unrun(overlaid(tail(), await recorded(noBlocks()))), span(40, 99));
    assert.deepEqual(unrun(overlaid(tail(), await recorded(noBlocks(), tail()))), span(40, 99));
    assert.deepEqual(unrun(await twoPages(tail(), noBlocks())), span(40, 99));
  });

  it('a hit or a legacy snapshot the recorder did not mark', () => {
    assert.deepEqual(unrun(overlaid(tail(), [full()])), span(40, 99));
    const [s] = raw.scriptsForTest('/x', { snapshots: [{ scripts: [script(tail())] }, { scripts: [script(full())] }] });
    assert.deepEqual(unrun(s.functions), span(40, 99));
  });
});

describe('merging takes of one page', () => {
  it('drops the stale range whichever take ran it all', async () => {
    assert.deepEqual(unrun(await recorded(tail(), full())), []);
    assert.deepEqual(unrun(await recorded(full(), tail())), []);
    assert.deepEqual(unrun(await recorded(full(), tail(), tail())), []);
  });
});

describe('merging pages of one test', () => {
  it('drops the stale range when either page ran it all', async () => {
    assert.deepEqual(unrun(await twoPages(tail(), full())), []);
    assert.deepEqual(unrun(await twoPages(full(), tail())), []);
    assert.deepEqual(unrun(await twoPages(tail(), tail())), span(40, 99));
  });
});

const APP = `async function pick(a) {
  if (a) {
    window.x = 'pick-yes';
  } else {
    window.x = 'pick-no';
  }
  await new Promise((r) => (window.go = r));
  window.x = 'after';
}
function choose(a) {
  if (a) {
    window.y = 'choose-yes';
  } else {
    window.y = 'choose-no';
  }
}
if (location.search === '?run') choose(true);
`;

describe('later tests end to end', { skip: !lib && 'code-coverage lib not available' }, () => {
  async function setup(t) {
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

    /** `before` runs ahead of the recorder, as on a popup that is attached late. */
    const openPage = async ({ query = '', before } = {}) => {
      const page = await browser.newPage();
      const rec = new PageCoverageRecorder(await page.context().newCDPSession(page), {
        onSource: (h, src) => raw.writeScriptOnce(batchDir, h, src),
        onInventory: (h, src) => raw.writeInventoryOnce(batchDir, h, src),
      });
      if (before) {
        await page.goto(url);
        await page.evaluate(before);
        await rec.start();
      } else {
        await rec.start();
        await page.goto(url + query);
      }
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
      return Object.fromEntries(['pick-no', 'choose-yes', 'choose-no'].map((mark) => [mark, covered.has(APP.split('\n').findIndex((l) => l.includes(mark)) + 1)]));
    };
    return { openPage, credited };
  }

  it('reports a later test that ran the whole function', async (t) => {
    const s = await setup(t);
    if (!s) return;
    const run = async (opts) => {
      const { page, rec } = await s.openPage(opts);
      if (opts.action) await page.evaluate(opts.action);
      const taken = await rec.stop();
      await page.close();
      return s.credited(taken);
    };
    assert.deepEqual(await run({ query: '?run' }), { 'pick-no': false, 'choose-yes': true, 'choose-no': false });
    assert.deepEqual(await run({ action: 'choose(true); choose(false)' }), { 'pick-no': false, 'choose-yes': true, 'choose-no': true });
  });

  it('gives both tests on a shared page their credit', async (t) => {
    const s = await setup(t);
    if (!s) return;
    const { page, rec } = await s.openPage({ query: '?run' });
    const first = await rec.drain();
    await page.evaluate('choose(true)');
    const second = await rec.drain();
    await rec.stop();
    await page.close();
    assert.equal((await s.credited(first))['choose-yes'], true);
    assert.equal((await s.credited(second))['choose-yes'], true);
  });

  it('does not fill in a branch after a resume, a mid-test take and a partial call', async (t) => {
    const s = await setup(t);
    if (!s) return;
    const { page, rec } = await s.openPage();
    await page.evaluate('void pick(true)');
    await rec.drain();
    await page.evaluate('go()');
    await rec.snapshot();
    await page.evaluate('void pick(true)');
    const second = await rec.drain();
    await rec.stop();
    await page.close();
    assert.equal((await s.credited(second))['pick-no'], false);
  });

  it('does not fill in a branch from a page attached late', async (t) => {
    const s = await setup(t);
    if (!s) return;
    const normal = await s.openPage();
    await normal.page.evaluate('void pick(true)');
    await normal.rec.stop();
    await normal.page.close();
    const late = await s.openPage({ before: 'void pick(true)' });
    await late.page.evaluate('void pick(true)');
    const taken = await late.rec.stop();
    await late.page.close();
    assert.equal((await s.credited(taken))['pick-no'], false);
  });
});
