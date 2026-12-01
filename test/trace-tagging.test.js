/**
 * Unit tests for test attribution headers (plans/trace-coverage-box.md, section 5).
 * Tagging must be a no-op unless it is turned on, must reach only allowlisted origins, must never override a header
 * the test set itself, and must never fail a test.
 */
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tags = () => require('../dist/trace-tagging/tags');

const ENV_KEYS = ['TESTCHIMP_ENABLE_TRACE_TAGGING', 'TESTCHIMP_TRACE_TAG_ORIGINS', 'TESTCHIMP_JOB_MANIFEST_PATH', 'TESTCHIMP_TESTS_FOLDER'];

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  tags().resetTraceTaggingWarningsForTests();
});

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});

const IDENTITY = { executionId: 'exec-123', testId: 'test-abc' };

function taggingFor(origins, identity = IDENTITY, baseURL) {
  const m = tags();
  return {
    origins: new Set(origins),
    headers: m.traceTagHeaders(identity),
    baseURL,
  };
}

test('tagging is off by default and only turns on with an explicit flag', () => {
  const m = tags();
  assert.equal(m.isTraceTaggingEnabled({}), false);
  assert.equal(m.isTraceTaggingEnabled({ TESTCHIMP_ENABLE_TRACE_TAGGING: '0' }), false);
  assert.equal(m.isTraceTaggingEnabled({ TESTCHIMP_ENABLE_TRACE_TAGGING: 'maybe' }), false);
  assert.equal(m.isTraceTaggingEnabled({ TESTCHIMP_ENABLE_TRACE_TAGGING: '1' }), true);
  assert.equal(m.isTraceTaggingEnabled({ TESTCHIMP_ENABLE_TRACE_TAGGING: 'TRUE' }), true);
});

test('prepareTraceTagging returns nothing when the flag is off, even with origins set', () => {
  process.env.TESTCHIMP_TRACE_TAG_ORIGINS = 'https://shop.example.com';
  const info = { file: '/x/tests/a.spec.ts', title: 't', titlePath: [], project: { rootDir: os.tmpdir() } };
  assert.equal(tags().prepareTraceTagging(info, os.tmpdir(), {}), undefined);
});

test('parseTraceTagOrigins keeps bare http(s) origins and reports everything else', () => {
  const { origins, rejected } = tags().parseTraceTagOrigins(
    ' https://Shop.Example.com/ , http://localhost:3000, https://api.example.com/v1, https://*.example.com, ftp://files.example.com, not a url, https://u:p@x.example.com, https://a.example.com?x=1, '
  );
  assert.deepEqual([...origins].sort(), ['http://localhost:3000', 'https://shop.example.com']);
  assert.deepEqual(rejected.sort(), [
    'ftp://files.example.com',
    'https://*.example.com',
    'https://a.example.com?x=1',
    'https://api.example.com/v1',
    'https://u:p@x.example.com',
    'not a url',
  ].sort());
});

test('parseTraceTagOrigins with no value yields an empty allowlist', () => {
  assert.equal(tags().parseTraceTagOrigins(undefined).origins.size, 0);
  assert.equal(tags().parseTraceTagOrigins('').origins.size, 0);
});

test('identity headers carry only the ids the run knows', () => {
  const m = tags();
  assert.deepEqual(m.traceTagHeaders({ executionId: 'e1', testId: 't1' }), {
    'x-testchimp-execution-id': 'e1',
    'x-testchimp-test-id': 't1',
  });
  assert.deepEqual(m.traceTagHeaders({ testId: 't1' }), { 'x-testchimp-test-id': 't1' });
  assert.deepEqual(m.traceTagHeaders({}), {});
});

test('unsafe manifest ids are dropped rather than sent as header values', () => {
  const m = tags();
  assert.equal(m.safeTraceId('  ok-1.2:3  '), 'ok-1.2:3');
  assert.equal(m.safeTraceId('has space'), undefined);
  assert.equal(m.safeTraceId('bad\r\ninjected: 1'), undefined);
  assert.equal(m.safeTraceId('x'.repeat(129)), undefined);
  assert.equal(m.safeTraceId(''), undefined);
  assert.deepEqual(m.identityFromManifestEntry({ jobId: 'bad id', testId: 'ok' }), { testId: 'ok' });
});

test('mergeMissingHeaders keeps the test’s own headers, compared case-insensitively', () => {
  const m = tags();
  const merged = m.mergeMissingHeaders(
    { 'X-TestChimp-Execution-Id': 'mine', accept: 'application/json' },
    { 'x-testchimp-execution-id': 'theirs', 'x-testchimp-test-id': 't1' }
  );
  assert.deepEqual(merged, {
    'X-TestChimp-Execution-Id': 'mine',
    accept: 'application/json',
    'x-testchimp-test-id': 't1',
  });
});

test('tagsForUrl sends headers only to allowlisted origins', () => {
  const m = tags();
  const tagging = taggingFor(['https://shop.example.com']);
  assert.deepEqual(m.tagsForUrl('https://shop.example.com/api/cart?x=1', tagging), {
    'x-testchimp-execution-id': 'exec-123',
    'x-testchimp-test-id': 'test-abc',
  });
  // Same host, different scheme or port is a different origin.
  assert.deepEqual(m.tagsForUrl('http://shop.example.com/api/cart', tagging), {});
  assert.deepEqual(m.tagsForUrl('https://shop.example.com:8443/api', tagging), {});
  assert.deepEqual(m.tagsForUrl('https://evil.example.com/api', tagging), {});
  assert.deepEqual(m.tagsForUrl('https://shop.example.com.evil.net/', tagging), {});
});

test('tagsForUrl resolves relative URLs against the project baseURL', () => {
  const m = tags();
  const tagging = taggingFor(['https://shop.example.com'], IDENTITY, 'https://shop.example.com/');
  assert.equal(m.tagsForUrl('/api/cart', tagging)['x-testchimp-test-id'], 'test-abc');
  const other = taggingFor(['https://shop.example.com'], IDENTITY, 'https://other.example.com');
  assert.deepEqual(m.tagsForUrl('/api/cart', other), {});
});

test('attachTraceTagsToContext routes only allowlisted origins and sets the headers', async () => {
  const m = tags();
  const tagging = taggingFor(['https://shop.example.com']);
  const calls = [];
  const context = {
    async route(matcher, handler) {
      calls.push({ matcher, handler });
    },
  };

  assert.equal(await m.attachTraceTagsToContext(context, tagging), true);
  assert.equal(calls.length, 1);
  const { matcher, handler } = calls[0];
  assert.equal(matcher(new URL('https://shop.example.com/a')), true);
  assert.equal(matcher(new URL('https://other.example.com/a')), false);

  const fallbacks = [];
  const route = {
    async fallback(options) {
      fallbacks.push(options);
    },
  };
  const request = { headers: () => ({ accept: '*/*', 'x-testchimp-test-id': 'mine' }) };
  await handler(route, request);
  assert.deepEqual(fallbacks, [
    {
      headers: {
        accept: '*/*',
        'x-testchimp-test-id': 'mine',
        'x-testchimp-execution-id': 'exec-123',
      },
    },
  ]);
});

test('attachTraceTagsToContext registers once per context and does nothing without origins or identity', async () => {
  const m = tags();
  let routes = 0;
  const context = {
    async route() {
      routes += 1;
    },
  };
  await m.attachTraceTagsToContext(context, taggingFor(['https://shop.example.com']));
  await m.attachTraceTagsToContext(context, taggingFor(['https://shop.example.com']));
  assert.equal(routes, 1);

  const empty = { async route() { routes += 1; } };
  assert.equal(await m.attachTraceTagsToContext(empty, taggingFor([])), false);
  assert.equal(await m.attachTraceTagsToContext(empty, taggingFor(['https://shop.example.com'], {})), false);
  assert.equal(routes, 1);
});

test('a failing route handler falls back to the original request', async () => {
  const m = tags();
  let handler;
  await m.attachTraceTagsToContext(
    {
      async route(_matcher, h) {
        handler = h;
      },
    },
    taggingFor(['https://shop.example.com'])
  );
  const calls = [];
  const route = {
    async fallback(options) {
      calls.push(options);
      if (options) throw new Error('boom');
    },
  };
  await handler(route, { headers: () => ({}) });
  assert.equal(calls.length, 2);
  assert.equal(calls[1], undefined);
});

test('wrapRequestContextForTraceTags adds headers to allowlisted calls and keeps explicit headers', async () => {
  const m = tags();
  const seen = [];
  const request = {
    async get(url, options) {
      seen.push({ method: 'get', url, options });
      return { ok: true };
    },
    async fetch(url, options) {
      seen.push({ method: 'fetch', url, options });
      return { ok: true };
    },
    baseURL: 'https://shop.example.com',
  };
  const wrapped = m.wrapRequestContextForTraceTags(request, taggingFor(['https://shop.example.com']));

  await wrapped.get('https://shop.example.com/api/a', { headers: { 'X-TestChimp-Test-Id': 'mine' } });
  await wrapped.fetch('https://shop.example.com/api/b');
  await wrapped.get('https://elsewhere.example.com/api/c');
  await wrapped.get('/relative-without-base');

  assert.deepEqual(seen[0].options.headers, {
    'X-TestChimp-Test-Id': 'mine',
    'x-testchimp-execution-id': 'exec-123',
  });
  assert.deepEqual(seen[1].options.headers, {
    'x-testchimp-execution-id': 'exec-123',
    'x-testchimp-test-id': 'test-abc',
  });
  assert.equal(seen[2].options, undefined);
  assert.equal(seen[3].url, '/relative-without-base');
  assert.equal(seen[3].options, undefined);
  assert.equal(wrapped.baseURL, 'https://shop.example.com');
});

test('wrapRequestContextForTraceTags returns the original object when there is nothing to tag', () => {
  const m = tags();
  const request = { async get() {} };
  assert.equal(m.wrapRequestContextForTraceTags(request, taggingFor([])), request);
});

test('resolveTraceTagIdentity reads jobId and testId from the platform manifest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tagging-'));
  try {
    const manifest = [
      {
        fileId: 'f1',
        testId: 'smart-test-1',
        folderPath: 'checkout',
        fileName: 'cart.spec.ts',
        suitePath: [],
        testName: 'adds an item',
        jobId: 'job-exec-1',
      },
    ];
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', '.testchimp-job-manifest.json'), JSON.stringify(manifest));
    process.env.TESTCHIMP_TESTS_FOLDER = 'tests';

    const identity = tags().resolveTraceTagIdentity(
      { file: path.join(dir, 'tests', 'checkout', 'cart.spec.ts'), title: 'adds an item', titlePath: ['', 'adds an item'], project: { rootDir: dir } },
      dir
    );
    assert.deepEqual(identity, { executionId: 'job-exec-1', testId: 'smart-test-1' });

    const unknown = tags().resolveTraceTagIdentity(
      { file: path.join(dir, 'tests', 'other.spec.ts'), title: 'other', titlePath: ['', 'other'], project: { rootDir: dir } },
      dir
    );
    assert.deepEqual(unknown, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parallel tests in one process each keep their own execution and test ids', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tagging-parallel-'));
  try {
    const manifest = [
      { fileId: 'f1', testId: 'smart-cart', folderPath: 'shop', fileName: 'cart.spec.ts', suitePath: [], testName: 'adds an item', jobId: 'job-worker-0' },
      { fileId: 'f2', testId: 'smart-pay', folderPath: 'shop', fileName: 'pay.spec.ts', suitePath: [], testName: 'pays', jobId: 'job-worker-1' },
    ];
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', '.testchimp-job-manifest.json'), JSON.stringify(manifest));
    process.env.TESTCHIMP_TESTS_FOLDER = 'tests';
    process.env.TESTCHIMP_ENABLE_TRACE_TAGGING = '1';
    process.env.TESTCHIMP_TRACE_TAG_ORIGINS = 'https://shop.example.com';

    const info = (file, title) => ({
      file: path.join(dir, 'tests', 'shop', file),
      title,
      titlePath: ['', title],
      project: { rootDir: dir, use: {} },
    });
    const cart = info('cart.spec.ts', 'adds an item');
    const pay = info('pay.spec.ts', 'pays');

    // Interleave the lookups the way concurrent workers would, and look a test up again after the other one.
    const [a, b] = await Promise.all([
      Promise.resolve().then(() => tags().prepareTraceTagging(cart, dir)),
      Promise.resolve().then(() => tags().prepareTraceTagging(pay, dir)),
    ]);
    const again = tags().prepareTraceTagging(cart, dir);

    assert.equal(a.headers['x-testchimp-execution-id'], 'job-worker-0');
    assert.equal(a.headers['x-testchimp-test-id'], 'smart-cart');
    assert.equal(b.headers['x-testchimp-execution-id'], 'job-worker-1');
    assert.equal(b.headers['x-testchimp-test-id'], 'smart-pay');
    assert.deepEqual(again.headers, a.headers, 'a later lookup of the first test must not pick up the second one');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
