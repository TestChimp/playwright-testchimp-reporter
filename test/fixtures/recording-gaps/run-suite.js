/** Runs a fixture suite with the real Playwright test runner against a local app; no reporter, no backend. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..', '..');
const DIST = process.env.TC_DIST || path.join(ROOT, 'dist');

function chromiumMissingReason() {
  try {
    const { chromium } = require('playwright-core');
    return fs.existsSync(chromium.executablePath()) ? undefined : 'Playwright Chromium is not installed';
  } catch (err) {
    return `playwright-core is not available: ${err.message}`;
  }
}


/** `names` are the app's functions; `pages` adds paths of its own as [content type, body]. */
function createSuiteRunner(names, pages = {}) {
  const app = `${names.map((n) => `function ${n}() { return 1; }`).join('\n')}
window.run = (n) => window[n]();
const q = new URLSearchParams(location.search);
if (q.get('load')) window.run(q.get('load'));
if (q.get('api')) fetch('/api/' + q.get('api'));`;
  let server;
  let origin;
  let dir;
  let runs = 0;

  async function start() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-gaps-'));
    server = http.createServer((req, res) => {
      // A path given as null is never answered.
      if (pages[req.url] === null) return undefined;
      const page = pages[req.url] || (req.url === '/app.js' ? ['text/javascript', app] : undefined);
      if (page) {
        res.writeHead(200, { 'content-type': page[0] });
        return res.end(page[1]);
      }
      const api = req.url.startsWith('/api/');
      const answer = () => {
        res.writeHead(200, { 'content-type': api ? 'application/json' : 'text/html' });
        res.end(api ? '{}' : '<!doctype html><script src="/app.js"></script>');
      };
      // A navigation that takes long enough to be interrupted.
      if (req.url === '/slow') return setTimeout(answer, 3000);
      answer();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  }

  function stop() {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  async function run(suite, extraEnv = {}, cwd) {
    const suiteDir = path.join(__dirname, '..', suite);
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
      [require.resolve('@playwright/test/cli'), 'test', '-c', path.join(suiteDir, 'playwright.config.js'), '--timeout=15000'],
      { cwd: cwd || suiteDir, env },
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
      test.functions = [...new Set(raw.hits.flatMap((h) => h.functions.map((f) => f.functionName)).filter((n) => names.includes(n)))].sort();
    }
    return { tests, output };
  }

  return { start, stop, run, tempDir: () => dir };
}

module.exports = { createSuiteRunner, skip: chromiumMissingReason(), DIST, ROOT };
