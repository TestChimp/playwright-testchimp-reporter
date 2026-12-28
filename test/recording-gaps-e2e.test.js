/**
 * Which pages get recorded, through the real `installTestChimp` fixtures, the Playwright test runner and Chromium.
 * No reporter and no backend: the fixtures write raw coverage to a temporary folder, which is read directly.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIST = process.env.TC_DIST || path.join(ROOT, 'dist');
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'recording-gaps');

function chromiumMissingReason() {
  try {
    const { chromium } = require('playwright-core');
    return fs.existsSync(chromium.executablePath()) ? undefined : 'Playwright Chromium is not installed';
  } catch (err) {
    return `playwright-core is not available: ${err.message}`;
  }
}

const NAMES = [
  'fLoad', 'fCall', 'fOpener', 'fPopupLoad', 'fPopupCall', 'fTabLoad', 'fClosedTab', 'fNewPage', 'fNewContext',
  'fOverride', 'fBeforeAllFirst', 'fBeforeAllSecond', 'fPersistent', 'fLaunch',
];
const APP = `${NAMES.map((n) => `function ${n}() { return 1; }`).join('\n')}
window.run = (n) => window[n]();
const q = new URLSearchParams(location.search);
if (q.get('load')) window.run(q.get('load'));
if (q.get('api')) fetch('/api/' + q.get('api'));`;

let server;
let origin;
let dir;
const skip = chromiumMissingReason();

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gaps-'));
  server = http.createServer((req, res) => {
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(APP);
    }
    res.writeHead(200, { 'content-type': req.url.startsWith('/api/') ? 'application/json' : 'text/html' });
    res.end(req.url.startsWith('/api/') ? '{}' : '<!doctype html><script src="/app.js"></script>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

let runs = 0;
async function runSuite(extraEnv = {}, cwd = FIXTURE_DIR) {
  const out = path.join(dir, `run-${++runs}`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TESTCHIMP|EXPLORECHIMP)_/.test(k)));
  Object.assign(env, {
    TC_DIST: DIST,
    TC_ORIGIN: origin,
    TC_DUMP: path.join(out, 'dump.jsonl'),
    TC_OUTPUT_DIR: path.join(out, 'results'),
    TESTCHIMP_ENABLE_CODE_COVERAGE: '1',
    TESTCHIMP_CODE_COVERAGE_ACTIVE: '1',
    TESTCHIMP_ENABLE_API_CAPTURE: '1',
    TESTCHIMP_BATCH_INVOCATION_ID: 'gaps',
    TESTCHIMP_COVERAGE_DIR: path.join(out, 'coverage'),
    TESTCHIMP_COVERAGE_READY_TIMEOUT_MS: '100',
  }, extraEnv);
  fs.mkdirSync(out, { recursive: true });
  let output = '';
  const child = spawn(
    process.execPath,
    [require.resolve('@playwright/test/cli'), 'test', '-c', path.join(FIXTURE_DIR, 'playwright.config.js'), '--timeout=15000'],
    { cwd, env },
  );
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  await new Promise((resolve) => child.on('close', resolve));

  const tests = new Map(
    fs.readFileSync(env.TC_DUMP, 'utf8').trim().split('\n').map(JSON.parse).map((t) => [t.title, { ...t, functions: [] }]),
  );
  const rawDir = path.join(env.TESTCHIMP_COVERAGE_DIR, 'raw', 'gaps', 'client');
  for (const file of fs.existsSync(rawDir) ? fs.readdirSync(rawDir) : []) {
    const raw = JSON.parse(fs.readFileSync(path.join(rawDir, file), 'utf8'));
    const test = tests.get(raw.title.split(' › ').pop());
    test.functions = [...new Set(raw.hits.flatMap((h) => h.functions.map((f) => f.functionName)).filter((n) => NAMES.includes(n)))].sort();
  }
  return { tests, output };
}

const EXPECTED = {
  'default page': { functions: ['fCall', 'fLoad'], api: ['/api/default'] },
  popup: { functions: ['fOpener', 'fPopupCall', 'fPopupLoad'], api: [] },
  'second tab': { functions: ['fTabLoad'], api: ['/api/tab'] },
  'tab the test closes': { functions: ['fClosedTab'], api: [] },
  'browser.newPage': { functions: ['fNewPage'], api: ['/api/newpage'] },
  'browser.newContext': { functions: ['fNewContext'], api: ['/api/newcontext'] },
  'overridden page fixture': { functions: ['fOverride'], api: ['/api/override'] },
  'first on a beforeAll page': { functions: ['fBeforeAllFirst'], api: [] },
  'second on a beforeAll page': { functions: ['fBeforeAllSecond'], api: [] },
  'persistent context': { functions: ['fPersistent'], api: ['/api/persistent'] },
  'chromium.launch': { functions: ['fLaunch'], api: ['/api/launch'] },
  'debugger statement': { functions: [], api: [] },
  markScreenState: { functions: [], api: [] },
};

function checkRecorded(tests) {
  const actual = {};
  for (const title of Object.keys(EXPECTED)) {
    const t = tests.get(title);
    actual[title] = { functions: t.functions, api: t.api };
  }
  assert.deepEqual(actual, EXPECTED);
}

describe('recording the pages a test opens', { skip }, () => {
  let single;
  before(async () => {
    single = await runSuite();
  });

  it('passes every test', () => {
    const failed = [...single.tests.values()].filter((t) => t.status !== 'passed').map((t) => t.title);
    assert.deepEqual(failed, [], single.output.slice(-3000));
  });

  for (const title of Object.keys(EXPECTED)) {
    it(`records ${title}`, () => {
      const t = single.tests.get(title);
      assert.deepEqual({ functions: t.functions, api: t.api }, EXPECTED[title]);
    });
  }

  it('leaves API step locations in the test file', () => {
    const steps = [...single.tests.values()].flatMap((t) => t.steps);
    const wrapped = steps.filter((s) => /navigate|goto|create page|newPage|create context|newContext|close|launch ?persistent/i.test(s.title));
    const elsewhere = wrapped.filter((s) => !/^pages\.spec\.js$/.test(s.file));
    assert.ok(wrapped.length > 10, `only ${wrapped.length} such steps`);
    assert.deepEqual(elsewhere, []);
  });

  for (const how of ['direct', 'extended', 'copy']) {
    it(`records the same when installed twice (${how})`, async (t) => {
      const env = { TC_TWICE: how };
      if (how === 'copy') {
        const copy = fs.mkdtempSync(path.join(dir, 'copy-'));
        fs.cpSync(DIST, path.join(copy, 'dist'), { recursive: true });
        fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'));
        env.TC_SECOND_DIST = path.join(copy, 'dist');
      }
      checkRecorded((await runSuite(env)).tests);
    });
  }

  it('markScreenState does not load another Playwright from the current folder', async () => {
    const cwd = fs.mkdtempSync(path.join(dir, 'cwd-'));
    const fake = path.join(cwd, 'node_modules', '@playwright', 'test');
    fs.mkdirSync(fake, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
    fs.writeFileSync(path.join(fake, 'index.js'), "throw new Error('second copy of @playwright/test');");
    const { tests, output } = await runSuite({}, cwd);
    assert.equal(tests.get('markScreenState').status, 'passed', output.slice(-3000));
  });
});
