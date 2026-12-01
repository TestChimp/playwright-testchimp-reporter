/**
 * Trace tagging through the real `installTestChimp` fixtures: runs the Playwright test runner on
 * test/fixtures/trace-tagging against two local servers (an allowlisted origin and a foreign one) and checks which
 * requests arrived with the attribution headers. Skipped when Playwright's Chromium is not installed.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'trace-tagging');
const EXEC = 'x-testchimp-execution-id';
const TEST = 'x-testchimp-test-id';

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

function startServer(name, log, routes) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    log.push({ server: name, path: pathname, method: req.method, exec: req.headers[EXEC] ?? null, test: req.headers[TEST] ?? null });
    const redirect = routes[pathname];
    if (redirect) {
      res.writeHead(302, { location: redirect() });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': pathname.endsWith('xhr') || pathname.startsWith('/api') ? 'text/plain' : 'text/html' });
    res.end('<html><body>ok</body></html>');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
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

test('installTestChimp tags allowlisted origins in a real browser and API context', { timeout: 180_000 }, async (t) => {
  const missing = chromiumMissingReason();
  if (missing) {
    t.skip(missing);
    return;
  }

  const log = [];
  let foreignOrigin;
  const foreign = await startServer('foreign', log, {});
  foreignOrigin = `http://127.0.0.1:${foreign.address().port}`;
  const allowed = await startServer('allowed', log, {
    '/page/redirect-to-foreign': () => `${foreignOrigin}/page/landed`,
    '/api/redirect-to-foreign': () => `${foreignOrigin}/api/landed`,
    '/api/redirect-same': () => '/api/same-landed',
  });
  // localhost vs 127.0.0.1 keeps the two servers on different origins.
  const allowedOrigin = `http://localhost:${allowed.address().port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tagging-browser-'));
  try {
    const entry = (fileName, testName, id) => ({
      fileId: fileName,
      testId: `smart-${id}`,
      folderPath: '',
      fileName,
      suitePath: [],
      testName,
      jobId: `job-${id}`,
    });
    const manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify([
        entry('tagging.spec.js', 'page requests', 'page'),
        entry('tagging.spec.js', 'request fixture', 'request'),
        entry('base-url-override.spec.js', 'per-file baseURL', 'override'),
        entry('extra-headers.spec.js', 'extraHTTPHeaders win', 'extra'),
      ])
    );

    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith('TESTCHIMP_') && !k.startsWith('EXPLORECHIMP_'))
    );
    Object.assign(env, {
      TESTCHIMP_ENABLE_TRACE_TAGGING: '1',
      TESTCHIMP_TRACE_TAG_ORIGINS: allowedOrigin,
      TESTCHIMP_JOB_MANIFEST_PATH: manifestPath,
      TC_ALLOWED_ORIGIN: allowedOrigin,
      TC_FOREIGN_ORIGIN: foreignOrigin,
    });

    const { code, output } = await runPlaywright(env);
    assert.equal(code, 0, `Playwright run failed:\n${output}`);

    const hit = (server, p) => {
      const found = log.filter((l) => l.server === server && l.path === p);
      assert.ok(found.length > 0, `${server} ${p} was never requested; log: ${JSON.stringify(log)}`);
      return found[found.length - 1];
    };
    const tagged = (id) => ({ exec: `job-${id}`, test: `smart-${id}` });
    const untagged = { exec: null, test: null };
    const tags = (l) => ({ exec: l.exec, test: l.test });

    // page fixture
    assert.deepEqual(tags(hit('allowed', '/page/doc')), tagged('page'));
    assert.deepEqual(tags(hit('allowed', '/page/xhr')), tagged('page'));
    assert.deepEqual(tags(hit('foreign', '/page/foreign-xhr')), untagged);
    assert.deepEqual(tags(hit('allowed', '/page/redirect-to-foreign')), tagged('page'));
    // Documented limitation (README): Playwright applies route header overrides to every hop of a browser
    // redirect, so a browser redirect off the allowlist keeps the tags. If this starts failing, update the README.
    assert.deepEqual(tags(hit('foreign', '/page/landed')), tagged('page'));

    // request fixture: redirects are followed hop by hop
    assert.deepEqual(tags(hit('allowed', '/api/direct')), tagged('request'));
    assert.deepEqual(tags(hit('foreign', '/api/foreign')), untagged);
    assert.deepEqual(tags(hit('allowed', '/api/redirect-to-foreign')), tagged('request'));
    assert.deepEqual(tags(hit('foreign', '/api/landed')), untagged);
    assert.equal(hit('allowed', '/api/redirect-same').method, 'POST');
    const sameLanded = hit('allowed', '/api/same-landed');
    assert.deepEqual(tags(sameLanded), tagged('request'));
    assert.equal(sameLanded.method, 'GET', '302 after POST is followed with GET, as Playwright does');

    // test.use({ baseURL }) sends relative calls to the foreign origin: they must not be tagged.
    assert.deepEqual(tags(hit('foreign', '/override/relative')), untagged);

    // test.use({ extraHTTPHeaders }) wins over the tag on both fixtures.
    assert.deepEqual(tags(hit('allowed', '/extra/api')), { exec: 'job-extra', test: 'set-by-test' });
    assert.deepEqual(tags(hit('allowed', '/extra/doc')), { exec: 'job-extra', test: 'set-by-test' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    allowed.close();
    foreign.close();
  }
});
