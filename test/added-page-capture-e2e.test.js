/** API capture from pages the test opens, through the real fixtures and test runner. Needs Chromium. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { skip } = require('./fixtures/recording-gaps/run-suite');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'added-page-capture');

const DOC = `<!doctype html><script>
const name = new URLSearchParams(location.search).get('call');
if (name) fetch('/api/' + name).then((r) => r.text()).then(() => (window.done = true));
</script>`;
// Signs in and closes itself, as identity providers do.
const SIGNIN = `<!doctype html><button onclick="fetch('/api/signin', { method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'user=a&password=fake-pw' })
  .then((r) => r.text()).then(() => window.close())">Sign in</button>`;

let server;
let origin;
let dir;
let runs = 0;

function startServer() {
  return http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    req.resume();
    req.on('end', () => {
      if (pathname === '/doc' || pathname === '/signin') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(pathname === '/doc' ? DOC : SIGNIN);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (pathname === '/api/big-from-server') {
        return res.end(JSON.stringify({ file: Buffer.alloc(75000).toString('base64') }));
      }
      // Headers and part of the body, and nothing after.
      if (pathname === '/api/hang') return res.write('{"a":');
      return res.end(JSON.stringify({ path: pathname, access_token: 'fake-server-token' }));
    });
  });
}

async function run(extraEnv = {}, spec) {
  const out = path.join(dir, `run-${++runs}`);
  fs.mkdirSync(out);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TESTCHIMP|EXPLORECHIMP)_/.test(k)));
  Object.assign(env, {
    TC_ORIGIN: origin,
    TC_DUMP_FILE: path.join(out, 'dump.json'),
    TC_OUTPUT_DIR: path.join(out, 'results'),
    TESTCHIMP_ENABLE_API_CAPTURE: '1',
    ...(spec ? { TC_SPEC: spec } : {}),
    ...extraEnv,
  });
  let output = '';
  const child = spawn(
    process.execPath,
    [require.resolve('@playwright/test/cli'), 'test', '-c', path.join(FIXTURE_DIR, 'playwright.config.js'), '--timeout=20000'],
    { cwd: FIXTURE_DIR, env },
  );
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  await new Promise((resolve) => child.on('close', resolve));
  const tests = new Map(JSON.parse(fs.readFileSync(env.TC_DUMP_FILE, 'utf8')).map((t) => [t.title, t]));
  return { tests, output };
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-added-capture-'));
  server = startServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const all = (t) => t.attachments.flat();
const calls = (t) => all(t).map((i) => `${i.httpMethod} ${i.endpoint}`).sort();
const coverageOn = () => ({
  TESTCHIMP_ENABLE_CODE_COVERAGE: '1',
  TESTCHIMP_CODE_COVERAGE_ACTIVE: '1',
  TESTCHIMP_BATCH_INVOCATION_ID: 'added',
  TESTCHIMP_COVERAGE_DIR: path.join(dir, `coverage-${runs + 1}`),
  TESTCHIMP_COVERAGE_READY_TIMEOUT_MS: '100',
});

for (const [label, env] of [['code coverage off', () => ({})], ['code coverage on', coverageOn]]) {
  describe(`capture from pages the test opens, ${label}`, { skip, timeout: 180_000 }, () => {
    let result;
    before(async () => {
      result = await run(env());
    });
    const t = (title) => {
      const found = result.tests.get(title);
      assert.equal(found.status, 'passed', result.output);
      return found;
    };
    const is = (title, expected) => assert.deepEqual(calls(t(title)), expected.map((c) => (c.includes(' ') ? c : `POST /api/${c}`)).sort(), title);

    it('records a new context with its bodies, masked, though it closes right after', () => {
      is('a context the test creates, closed right after', ['context']);
      const [i] = all(t('a context the test creates, closed right after'));
      assert.equal(i.requestPayload.jsonBody, '{"user":"a","password":"***"}');
      assert.equal(i.responsePayload.jsonBody, '{"path":"/api/context","access_token":"***"}');
      assert.equal(i.interactionType, 'REAL');
      assert.ok(i.startedAtMillis > 0);
    });

    it('records browser.newPage, popups, tabs, launched and persistent browsers, and contexts left open', () => {
      is('browser.newPage', ['new-page']);
      is('a popup of the page fixture', ['main', 'GET /api/popup']);
      is('a new tab', ['tab']);
      is('a browser the test launches', ['launched']);
      is('a persistent context', ['persistent']);
      is('a context left open', ['left-open']);
    });

    it('records a sign-in popup with the password masked', () => {
      is('a sign-in popup', ['signin']);
      assert.equal(all(t('a sign-in popup'))[0].requestPayload.formFields.password, '***');
      assert.doesNotMatch(JSON.stringify([...result.tests.values()]), /fake-pw|fake-server-token/);
    });

    it('marks mocked calls, and unroute still works', () => {
      const types = all(t('routes on added pages')).map((i) => `${i.endpoint} ${i.interactionType}`);
      assert.deepEqual(types, ['/api/mocked-context MOCKED', '/api/mocked-page MOCKED', '/api/mocked-page REAL']);
    });

    it('keeps route steps pointing at the test', () => {
      const steps = t('routes on added pages').steps.filter((s) => /route/i.test(s.title));
      for (const step of steps) assert.match(step.file || '', /added\.spec\.js$/, step.title);
    });

    it('reports no call twice', () => {
      is('nothing twice', ['default', 'added', 'GET /api/from-client', 'GET /api/from-added-client']);
    });

    it('records test-scoped fixtures and beforeEach', () => {
      is('a test-scoped fixture', ['fixture-context']);
      is('a test with a beforeEach', ['before-each']);
    });

    it('leaves out pages of beforeAll and afterAll, also when tests use them', () => {
      is('first use of the beforeAll page', []);
      is('second use of the beforeAll page', ['own']);
    });

    it('leaves out a page kept from an earlier test', () => {
      is('creates a page', ['created-here']);
      is('uses the page of the test before', []);
    });

    it('leaves out worker fixtures', () => {
      is('a worker fixture', []);
    });

    it('does not hold up a test for a body that never ends', () => {
      const hang = t('a body that never ends');
      assert.ok(all(hang).length <= 1);
      // Well under the 1.5 s a body read may take: the close did not wait for it beyond the budget.
      assert.ok(hang.duration < 1400, `${hang.duration} ms`);
    });

    it('records a page the test measures and debugs itself, and contexts found over CDP', () => {
      is('an added page the test measures and debugs itself', ['measured']);
      is('a context that was there when the test connected over CDP', ['over-cdp']);
    });

    it('keeps at most 500 calls of a test', () => {
      assert.equal(all(t('many calls')).length, 500);
    });
  });
}

describe('capture from pages the test opens, other setups', { skip, timeout: 180_000 }, () => {
  const passed = (result) => {
    for (const t of result.tests.values()) assert.equal(t.status, 'passed', result.output);
    return result.tests;
  };

  it('takes about as long on large bodies as with capture off', async () => {
    const off = passed(await run({ TESTCHIMP_ENABLE_API_CAPTURE: '' }, 'big.spec.js'));
    const on = passed(await run({}, 'big.spec.js'));
    assert.equal(on.size, 3);
    for (const [title, t] of on) {
      assert.ok(t.duration < off.get(title).duration + 1000, `${title}: ${t.duration} ms, ${off.get(title).duration} ms off`);
      assert.equal(all(t).length, 1, title);
    }
  });

  it('keeps to TESTCHIMP_API_COVERAGE_URL_REGEX', async () => {
    const tests = passed(await run({ TESTCHIMP_API_COVERAGE_URL_REGEX: '/api/(popup|launched)' }));
    const seen = [...tests.values()].flatMap((t) => calls(t)).sort();
    assert.deepEqual(seen, ['GET /api/popup', 'POST /api/launched']);
  });

  it('does nothing with capture off', async () => {
    const tests = passed(await run({ TESTCHIMP_ENABLE_API_CAPTURE: '' }));
    assert.equal([...tests.values()].flatMap(all).length, 0);
  });

  it('reports each call once, and mocks as mocks, with two copies of the package', async () => {
    const copy = path.join(dir, 'second-copy');
    fs.cpSync(path.join(__dirname, '..', 'dist'), path.join(copy, 'dist'), { recursive: true });
    fs.symlinkSync(path.join(__dirname, '..', 'node_modules'), path.join(copy, 'node_modules'));
    const tests = passed(await run({ TC_SECOND_RUNTIME: path.join(copy, 'dist', 'runtime') }));
    assert.deepEqual(calls(tests.get('nothing twice')), [
      'GET /api/from-added-client',
      'GET /api/from-client',
      'POST /api/added',
      'POST /api/default',
    ]);
    assert.deepEqual(calls(tests.get('a popup of the page fixture')), ['GET /api/popup', 'POST /api/main']);
    assert.deepEqual(
      all(tests.get('routes on added pages')).map((i) => i.interactionType),
      ['MOCKED', 'MOCKED', 'REAL'],
    );
    assert.deepEqual(calls(tests.get('second use of the beforeAll page')), ['POST /api/own']);
  });

  // Stands for a Playwright version that keeps these things elsewhere: a copy of the package that looks for them
  // under other names.
  for (const [what, from] of [
    ['is missing', /_timeoutManager/g],
    ['has another shape', /\.fixture\b/g],
  ]) {
    it(`captures only what 1.3.2 did, and says why once, when what it reads in Playwright ${what}`, async () => {
      const copy = path.join(dir, `changed-${runs}`);
      fs.cpSync(path.join(__dirname, '..', 'dist'), path.join(copy, 'dist'), { recursive: true });
      fs.symlinkSync(path.join(__dirname, '..', 'node_modules'), path.join(copy, 'node_modules'));
      const file = path.join(copy, 'dist', 'api-coverage', 'added-pages.js');
      const source = fs.readFileSync(file, 'utf8');
      assert.match(source, from);
      // Older Playwright keeps the fixture in `_fixture`, newer in `.fixture`.
      fs.writeFileSync(file, source.replace(from, '$&Gone').replace(/\b_fixture\b/g, '_fixtureGone'));

      const result = await run({ TC_RUNTIME: path.join(copy, 'dist', 'runtime') });
      const tests = passed(result);
      assert.deepEqual(calls(tests.get('nothing twice')), [
        'GET /api/from-added-client',
        'GET /api/from-client',
        'POST /api/default',
      ]);
      assert.deepEqual(calls(tests.get('a popup of the page fixture')), ['POST /api/main']);
      for (const title of ['a worker fixture', 'a context the test creates, closed right after', 'second use of the beforeAll page']) {
        assert.deepEqual(calls(tests.get(title)), [], title);
      }
      const lines = result.output.split('\n').filter((l) => l.includes('[TestChimp] API capture'));
      assert.equal(lines.length, 1, result.output);
      assert.match(lines[0], /only the page and request fixtures are captured/);
    });
  }
});
