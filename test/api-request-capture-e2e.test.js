/**
 * API client capture through the real `installTestChimp` fixtures and the Playwright test runner.
 * The api.spec.js cases run without any browser installed; page.spec.js needs Chromium.
 */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'api-request-capture');

function chromiumMissingReason() {
  try {
    const { chromium } = require('playwright-core');
    const executable = chromium.executablePath();
    if (!fs.existsSync(executable)) {
      return `Playwright Chromium is not installed (${executable}); run \`npx playwright install chromium\``;
    }
    return undefined;
  } catch (err) {
    return `playwright-core is not available: ${err.message}`;
  }
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function startServer() {
  return http.createServer((req, res) => {
    // Keeps Playwright's error call logs identical across runs.
    res.sendDate = false;
    const pathname = new URL(req.url, 'http://x').pathname;
    req.resume();
    req.on('end', () => {
      if (pathname === '/doc') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body>ok</body></html>');
        return;
      }
      res.writeHead(pathname === '/api/missing' ? 404 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: pathname }));
    });
  });
}

function runPlaywright(env) {
  const cli = require.resolve('@playwright/test/cli');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, 'test', '-c', path.join(FIXTURE_DIR, 'playwright.config.js')], {
      cwd: FIXTURE_DIR,
      env,
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('close', (code) => resolve({ code, output }));
  });
}

let server;
let origin;
let deadOrigin;
let dir;
let runCount = 0;

async function run(spec, extraEnv) {
  runCount += 1;
  const runDir = path.join(dir, `run-${runCount}`);
  fs.mkdirSync(runDir);
  const dump = path.join(runDir, 'dump.json');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('TESTCHIMP_') && !k.startsWith('EXPLORECHIMP_'))
  );
  Object.assign(env, {
    TC_ORIGIN: origin,
    TC_DEAD_ORIGIN: deadOrigin,
    TC_SPEC: spec,
    TC_DUMP_FILE: dump,
    TC_OUTPUT_DIR: path.join(runDir, 'out'),
    ...extraEnv,
  });
  const { code, output } = await runPlaywright(env);
  assert.equal(code, 0, `Playwright run failed:\n${output}`);
  const tests = JSON.parse(fs.readFileSync(dump, 'utf8'));
  return new Map(tests.map((t) => [t.title, t]));
}

const all = (t) => t.attachments.flat();
const calls = (t) => all(t).map((i) => `${i.httpMethod} ${i.endpoint}`);

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-api-request-'));
  server = startServer();
  origin = `http://127.0.0.1:${await listen(server)}`;
  const dead = http.createServer();
  deadOrigin = `http://127.0.0.1:${await listen(dead)}`;
  await new Promise((r) => dead.close(r));
});

after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('API-only tests', { timeout: 180_000 }, () => {
  let on;
  let off;
  let noFlags;

  before(async () => {
    const browsers = path.join(dir, 'no-browsers');
    fs.mkdirSync(browsers);
    const base = { PLAYWRIGHT_BROWSERS_PATH: browsers };
    on = await run('api.spec.js', { ...base, TESTCHIMP_ENABLE_API_CAPTURE: '1' });
    off = await run('api.spec.js', { ...base, TESTCHIMP_DISABLE_FLAG_CAPTURE: '1' });
    noFlags = await run('api.spec.js', { ...base, TESTCHIMP_ENABLE_API_CAPTURE: '1', TESTCHIMP_DISABLE_FLAG_CAPTURE: '1' });
  });

  test('request fixture', () => {
    const t = on.get('request fixture');
    assert.deepEqual(calls(t), [
      'GET /api/get',
      'POST /api/post',
      'PUT /api/put',
      'PATCH /api/patch',
      'DELETE /api/delete',
      'GET /api/missing',
    ]);
    const [get, post, , , , missing] = all(t);
    assert.deepEqual(get.queryParams, { q: '1' });
    assert.equal(post.requestPayload.jsonBody, '{"sku":1}');
    assert.equal(missing.responseCode, 404);
  });

  test('contexts the test creates', () => {
    assert.deepEqual(calls(on.get('contexts the test creates')), ['GET /api/from-playwright', 'POST /api/from-import']);
  });

  test('response disposed right after the call', () => {
    const [i] = all(on.get('response disposed right after the call'));
    assert.equal(JSON.parse(i.responsePayload.jsonBody).path, '/api/dispose-response');
  });

  test('context disposed right after the call', () => {
    const [i] = all(on.get('context disposed right after the call'));
    assert.equal(JSON.parse(i.responsePayload.jsonBody).path, '/api/dispose-context');
  });

  test('beforeEach is recorded, beforeAll is not', () => {
    assert.deepEqual(calls(on.get('hook calls')), ['GET /api/before-each', 'GET /api/in-test', 'GET /api/after-each']);
    for (const t of on.values()) assert.ok(!calls(t).includes('GET /api/before-all'));
  });

  test('failOnStatusCode and connection errors still reject', () => {
    const seen = on.get('errors').observed;
    assert.match(seen.status, /404/);
    assert.match(seen.connection, /ECONNREFUSED/);
    assert.deepEqual(noFlags.get('errors').observed, off.get('errors').observed);
    assert.deepEqual(calls(on.get('errors')), []);
  });

  test('parallel calls', () => {
    const seen = calls(on.get('parallel calls'));
    assert.equal(seen.length, 10);
    assert.equal(new Set(seen).size, 10);
  });

  test('a second test in the same worker starts empty', () => {
    const t = on.get('second test');
    assert.deepEqual(t.attachments, []);
    assert.equal(t.observed.hooked, true);
  });

  test('step locations', () => {
    let located = 0;
    for (const [title, t] of noFlags) {
      assert.ok(t.steps.length > 0, `${title} has no pw:api steps`);
      // Steps Playwright's own fixtures make, such as creating the request context, carry no location.
      for (const step of t.steps.filter((s) => s.file)) {
        located += 1;
        assert.equal(path.basename(step.file), 'api.spec.js', `${title}: ${JSON.stringify(step)}`);
      }
      assert.deepEqual(t.steps, off.get(title).steps, title);
    }
    assert.ok(located > 0);
  });

  test('capture off', () => {
    for (const t of off.values()) assert.deepEqual(t.attachments, []);
    assert.equal(off.get('second test').observed.hooked, false);
  });
});

describe('page tests', { timeout: 180_000 }, () => {
  test('page.request, context.request and route.fetch', async (t) => {
    const missing = chromiumMissingReason();
    if (missing) {
      t.skip(missing);
      return;
    }
    const out = await run('page.spec.js', { TESTCHIMP_ENABLE_API_CAPTURE: '1' });
    assert.deepEqual(calls(out.get('page and context request')), ['GET /api/page-request', 'POST /api/context-request']);
    assert.deepEqual(calls(out.get('route fetch')), ['GET /api/routed']);
    const both = out.get('page and request');
    assert.equal(both.attachments.length, 2);
    assert.deepEqual(calls(both).sort(), ['GET /api/browser', 'GET /api/direct']);
  });
});
