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

const ENV_KEYS = [
  'TESTCHIMP_ENABLE_TRACE_TAGGING',
  'TESTCHIMP_TRACE_TAG_ORIGINS',
  'TESTCHIMP_JOB_MANIFEST_PATH',
  'TESTCHIMP_TESTS_FOLDER',
  'TESTCHIMP_BATCH_INVOCATION_ID',
];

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

test('originsUrlPattern matches only the allowlisted origins, so other requests are never routed', () => {
  const pattern = tags().originsUrlPattern(['https://shop.example.com', 'http://localhost:3000', 'http://[::1]:8080']);
  assert.ok(pattern instanceof RegExp);
  assert.equal(pattern.test('https://shop.example.com/'), true);
  assert.equal(pattern.test('https://shop.example.com/api/cart?x=1'), true);
  assert.equal(pattern.test('http://localhost:3000/a'), true);
  assert.equal(pattern.test('http://[::1]:8080/a'), true);
  assert.equal(pattern.test('https://shop.example.com.evil.net/'), false);
  assert.equal(pattern.test('https://shopxexample.com/'), false);
  assert.equal(pattern.test('http://localhost:30001/'), false);
  assert.equal(pattern.test('https://other.example.com/?u=https://shop.example.com/'), false);
});

function fakeContext() {
  const routes = [];
  return {
    routes,
    async route(matcher, handler) {
      routes.push({ matcher, handler });
    },
  };
}

function fakeRoute() {
  const fallbacks = [];
  return {
    fallbacks,
    async fallback(options) {
      fallbacks.push(options);
    },
  };
}

test('attachTraceTagsToContext routes only allowlisted origins and sets the headers', async () => {
  const m = tags();
  const tagging = taggingFor(['https://shop.example.com']);
  const context = fakeContext();

  assert.equal(await m.attachTraceTagsToContext(context, tagging), true);
  assert.equal(context.routes.length, 1);
  const { matcher, handler } = context.routes[0];
  assert.ok(matcher instanceof RegExp, 'a RegExp keeps Playwright from sending every request to the handler');
  assert.equal(matcher.test('https://shop.example.com/a'), true);
  assert.equal(matcher.test('https://other.example.com/a'), false);

  const route = fakeRoute();
  const request = { url: () => 'https://shop.example.com/a', headers: () => ({ accept: '*/*', 'x-testchimp-test-id': 'mine' }) };
  await handler(route, request);
  assert.deepEqual(route.fallbacks, [
    {
      headers: {
        accept: '*/*',
        'x-testchimp-test-id': 'mine',
        'x-testchimp-execution-id': 'exec-123',
      },
    },
  ]);
});

test('a context reused by a second test sends the second test’s ids, and nothing after a test ends', async () => {
  const m = tags();
  const context = fakeContext();
  const first = taggingFor(['https://shop.example.com'], { executionId: 'exec-1', testId: 'test-1' });
  const second = taggingFor(['https://shop.example.com'], { executionId: 'exec-2', testId: 'test-2' });
  const request = { url: () => 'https://shop.example.com/a', headers: () => ({}) };
  const send = async () => {
    const route = fakeRoute();
    await context.routes[0].handler(route, request);
    return route.fallbacks[0];
  };

  assert.equal(await m.attachTraceTagsToContext(context, first), true);
  assert.deepEqual((await send()).headers, { 'x-testchimp-execution-id': 'exec-1', 'x-testchimp-test-id': 'test-1' });
  m.detachTraceTagsFromContext(context, first);
  assert.equal(await send(), undefined, 'between tests the request goes out untouched');

  assert.equal(await m.attachTraceTagsToContext(context, second), true);
  assert.equal(context.routes.length, 1, 'the route is registered once per context');
  assert.deepEqual((await send()).headers, { 'x-testchimp-execution-id': 'exec-2', 'x-testchimp-test-id': 'test-2' });

  // A late detach from the first test must not switch off the second one.
  m.detachTraceTagsFromContext(context, first);
  assert.equal((await send()).headers['x-testchimp-test-id'], 'test-2');
  m.detachTraceTagsFromContext(context, second);
  assert.equal(await send(), undefined);
});

test('attachTraceTagsToContext does nothing without origins or identity', async () => {
  const m = tags();
  const empty = fakeContext();
  assert.equal(await m.attachTraceTagsToContext(empty, taggingFor([])), false);
  assert.equal(await m.attachTraceTagsToContext(empty, taggingFor(['https://shop.example.com'], {})), false);
  assert.equal(empty.routes.length, 0);
});

test('a failing route handler falls back to the original request', async () => {
  const m = tags();
  const context = fakeContext();
  await m.attachTraceTagsToContext(context, taggingFor(['https://shop.example.com']));
  const calls = [];
  const route = {
    async fallback(options) {
      calls.push(options);
      if (options) throw new Error('boom');
    },
  };
  await context.routes[0].handler(route, { url: () => 'https://shop.example.com/', headers: () => ({}) });
  assert.equal(calls.length, 2);
  assert.equal(calls[1], undefined);
});

/** A fake APIRequestContext whose `fetch` answers from a routing table keyed by absolute URL. */
function fakeApiContext(table = {}, baseURL = 'https://shop.example.com') {
  const seen = [];
  const respond = (url, options) => {
    const absolute = new URL(url, baseURL).toString();
    seen.push({ url: absolute, options });
    const entry = table[absolute] ?? { status: 200 };
    return {
      status: () => entry.status,
      headers: () => (entry.location ? { location: entry.location } : {}),
      url: () => absolute,
      async dispose() {},
    };
  };
  return {
    seen,
    baseURL,
    async fetch(url, options) {
      return respond(url, options);
    },
    async get(url, options) {
      return respond(url, { ...options, method: 'GET', via: 'get' });
    },
  };
}

test('wrapRequestContextForTraceTags adds headers to allowlisted calls and keeps explicit headers', async () => {
  const m = tags();
  const request = fakeApiContext();
  const wrapped = m.wrapRequestContextForTraceTags(request, taggingFor(['https://shop.example.com']));

  await wrapped.get('https://shop.example.com/api/a', { headers: { 'X-TestChimp-Test-Id': 'mine' } });
  await wrapped.fetch('https://shop.example.com/api/b');
  await wrapped.get('https://elsewhere.example.com/api/c');

  assert.deepEqual(request.seen[0].options.headers, {
    'X-TestChimp-Test-Id': 'mine',
    'x-testchimp-execution-id': 'exec-123',
  });
  assert.equal(request.seen[0].options.method, 'GET');
  assert.equal(request.seen[0].options.maxRedirects, 0, 'tagged calls follow redirects themselves');
  assert.deepEqual(request.seen[1].options.headers, {
    'x-testchimp-execution-id': 'exec-123',
    'x-testchimp-test-id': 'test-abc',
  });
  // Untagged calls reach the original method unchanged.
  assert.equal(request.seen[2].options.via, 'get');
  assert.equal(request.seen[2].options.headers, undefined);
  assert.equal(request.seen[2].options.maxRedirects, undefined);
  assert.equal(wrapped.baseURL, 'https://shop.example.com');
});

test('wrapRequestContextForTraceTags leaves relative URLs alone when there is no baseURL', async () => {
  const m = tags();
  const seen = [];
  const request = {
    async get(url, options) {
      seen.push({ url, options });
    },
  };
  await m.wrapRequestContextForTraceTags(request, taggingFor(['https://shop.example.com'])).get('/relative-without-base');
  assert.deepEqual(seen, [{ url: '/relative-without-base', options: undefined }]);
});

test('API redirects drop the tags on hops outside the allowlist and keep them on hops inside it', async () => {
  const m = tags();
  const request = fakeApiContext({
    'https://shop.example.com/login': { status: 302, location: 'https://idp.example.net/authorize' },
    'https://idp.example.net/authorize': { status: 302, location: 'https://shop.example.com/callback' },
  });
  const wrapped = m.wrapRequestContextForTraceTags(request, taggingFor(['https://shop.example.com'], IDENTITY, 'https://shop.example.com'));

  const response = await wrapped.get('/login', { headers: { accept: 'text/html' } });
  assert.equal(response.url(), 'https://shop.example.com/callback');
  assert.deepEqual(
    request.seen.map((s) => [s.url, s.options.headers['x-testchimp-test-id'] ?? null, s.options.headers.accept]),
    [
      ['https://shop.example.com/login', 'test-abc', 'text/html'],
      ['https://idp.example.net/authorize', null, 'text/html'],
      ['https://shop.example.com/callback', 'test-abc', 'text/html'],
    ]
  );
});

test('API redirects follow Playwright’s method, body and credential rules', async () => {
  const m = tags();
  const request = fakeApiContext({
    'https://shop.example.com/form': { status: 302, location: '/after-302' },
    'https://shop.example.com/keep': { status: 307, location: '/after-307' },
    'https://shop.example.com/see-other': { status: 303, location: 'https://other.example.com/done' },
  });
  const wrapped = m.wrapRequestContextForTraceTags(request, taggingFor(['https://shop.example.com'], IDENTITY, 'https://shop.example.com'));
  const headers = { 'content-type': 'application/json', cookie: 'a=1', authorization: 'Bearer t' };

  await wrapped.fetch('/form', { method: 'post', data: { a: 1 }, params: { q: '1' }, headers });
  const [post, afterPost] = request.seen.splice(0);
  assert.equal(post.options.method, 'POST');
  assert.deepEqual(post.options.data, { a: 1 });
  assert.equal(afterPost.options.method, 'GET', '302 after POST becomes GET');
  assert.equal(afterPost.options.data, undefined);
  assert.equal(afterPost.options.params, undefined);
  assert.equal(afterPost.options.headers['content-type'], undefined);
  assert.equal(afterPost.options.headers.cookie, undefined);
  assert.equal(afterPost.options.headers.authorization, 'Bearer t', 'same-origin hop keeps authorization');

  await wrapped.fetch('/keep', { method: 'PUT', data: 'x', headers });
  const [, after307] = request.seen.splice(0);
  assert.equal(after307.options.method, 'PUT');
  assert.equal(after307.options.data, 'x');

  await wrapped.fetch('/see-other', { method: 'DELETE', headers });
  const [, after303] = request.seen.splice(0);
  assert.equal(after303.url, 'https://other.example.com/done');
  assert.equal(after303.options.method, 'GET');
  assert.equal(after303.options.headers.authorization, undefined, 'cross-origin hop drops authorization');
  assert.equal(after303.options.headers['x-testchimp-test-id'], undefined);
});

test('API redirects honour maxRedirects like Playwright', async () => {
  const m = tags();
  const loop = { 'https://shop.example.com/loop': { status: 302, location: '/loop' } };
  const tagging = taggingFor(['https://shop.example.com'], IDENTITY, 'https://shop.example.com');

  const request = fakeApiContext(loop);
  await assert.rejects(m.wrapRequestContextForTraceTags(request, tagging).get('/loop'), /Max redirect count exceeded/);
  assert.equal(request.seen.length, 21, 'the default allows 20 redirects');

  const limited = fakeApiContext(loop);
  await assert.rejects(m.wrapRequestContextForTraceTags(limited, tagging).get('/loop', { maxRedirects: 2 }), /Max redirect/);
  assert.equal(limited.seen.length, 3);

  const none = fakeApiContext(loop);
  const response = await m.wrapRequestContextForTraceTags(none, tagging).get('/loop', { maxRedirects: 0 });
  assert.equal(response.status(), 302, 'maxRedirects: 0 returns the redirect itself');
  assert.equal(none.seen.length, 1);
});

test('extraHTTPHeaders count as the test’s own headers on API calls', async () => {
  const m = tags();
  const request = fakeApiContext();
  const tagging = { ...taggingFor(['https://shop.example.com'], IDENTITY, 'https://shop.example.com'), extraHTTPHeaders: { 'X-TestChimp-Test-Id': 'from-use' } };
  await m.wrapRequestContextForTraceTags(request, tagging).get('/a');
  assert.deepEqual(request.seen[0].options.headers, { 'x-testchimp-execution-id': 'exec-123' });
});

test('wrapRequestContextForTraceTags returns the original object when there is nothing to tag', () => {
  const m = tags();
  const request = { async get() {} };
  assert.equal(m.wrapRequestContextForTraceTags(request, taggingFor([])), request);
});

test('prepareTraceTagging takes baseURL and extraHTTPHeaders from the test fixtures, not the project config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tagging-fixtures-'));
  try {
    const manifest = [{ fileId: 'f1', testId: 'smart-1', folderPath: '', fileName: 'a.spec.ts', suitePath: [], testName: 't', jobId: 'job-1' }];
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', '.testchimp-job-manifest.json'), JSON.stringify(manifest));
    process.env.TESTCHIMP_TESTS_FOLDER = 'tests';
    const env = { TESTCHIMP_ENABLE_TRACE_TAGGING: '1', TESTCHIMP_TRACE_TAG_ORIGINS: 'https://shop.example.com' };
    const info = {
      file: path.join(dir, 'tests', 'a.spec.ts'),
      title: 't',
      titlePath: ['', 't'],
      project: { rootDir: dir, use: { baseURL: 'https://project.example.com' } },
    };
    const tagging = tags().prepareTraceTagging(info, dir, env, {
      baseURL: 'https://shop.example.com',
      extraHTTPHeaders: { 'x-testchimp-test-id': 'mine' },
    });
    assert.equal(tagging.baseURL, 'https://shop.example.com');
    assert.deepEqual(tagging.extraHTTPHeaders, { 'x-testchimp-test-id': 'mine' });
    assert.equal(tags().prepareTraceTagging(info, dir, env).baseURL, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseTraceTagOrigins accepts hostnames with underscores', () => {
  const { origins, rejected } = tags().parseTraceTagOrigins('http://my_service:8080,https://api_gw.internal');
  assert.deepEqual([...origins].sort(), ['http://my_service:8080', 'https://api_gw.internal']);
  assert.deepEqual(rejected, []);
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

test('without a manifest, a run with a batch id sends the per-attempt execution id the reporter ingests under', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tagging-ci-'));
  try {
    const { stableJourneyExecutionId } = require('../dist/utils');
    const env = {
      TESTCHIMP_ENABLE_TRACE_TAGGING: '1',
      TESTCHIMP_TRACE_TAG_ORIGINS: 'https://shop.example.com',
      TESTCHIMP_BATCH_INVOCATION_ID: 'batch-1',
    };
    const info = (retry) => ({
      file: path.join(dir, 'tests', 'cart.spec.ts'),
      title: 'adds an item',
      titlePath: ['', 'adds an item'],
      project: { rootDir: dir },
      testId: 'pw-abc',
      retry,
    });

    const first = tags().prepareTraceTagging(info(0), dir, env);
    assert.deepEqual(first.headers, { 'x-testchimp-execution-id': stableJourneyExecutionId('pw-abc', 'batch-1', 0) });
    assert.deepEqual(first.identity, { executionId: stableJourneyExecutionId('pw-abc', 'batch-1', 0) });

    const retry = tags().prepareTraceTagging(info(1), dir, env);
    assert.notEqual(retry.headers['x-testchimp-execution-id'], first.headers['x-testchimp-execution-id']);

    const noBatch = { ...env };
    delete noBatch.TESTCHIMP_BATCH_INVOCATION_ID;
    assert.equal(tags().prepareTraceTagging(info(0), dir, noBatch), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('exposeTraceIdentityToPage sets window.__TC_TRACE_IDENTITY to the header execution id', async () => {
  const calls = [];
  const page = {
    addInitScript: async (fn, arg) => calls.push(['init', arg, fn]),
    evaluate: async (fn, arg) => calls.push(['eval', arg, fn]),
  };
  const tagging = { ...taggingFor(['https://shop.example.com'], { executionId: 'exec-9' }), identity: { executionId: 'exec-9' } };
  await tags().exposeTraceIdentityToPage(page, tagging);
  assert.deepEqual(calls.map(([kind, arg]) => [kind, arg]), [['init', { executionId: 'exec-9' }], ['eval', { executionId: 'exec-9' }]]);
  calls[0][2]({ executionId: 'exec-9' });
  assert.deepEqual(globalThis.__TC_TRACE_IDENTITY, { executionId: 'exec-9' });
  delete globalThis.__TC_TRACE_IDENTITY;

  const none = [];
  await tags().exposeTraceIdentityToPage({ addInitScript: async () => none.push(1), evaluate: async () => none.push(1) }, taggingFor([]));
  assert.equal(none.length, 0);
});

test('a manifest entry still wins over the per-attempt id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-tagging-manifest-wins-'));
  try {
    const manifest = [{ fileId: 'f1', testId: 'smart-1', folderPath: '', fileName: 'a.spec.ts', suitePath: [], testName: 't', jobId: 'job-1' }];
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tests', '.testchimp-job-manifest.json'), JSON.stringify(manifest));
    process.env.TESTCHIMP_TESTS_FOLDER = 'tests';
    const identity = tags().resolveTraceTagIdentity(
      { file: path.join(dir, 'tests', 'a.spec.ts'), title: 't', titlePath: ['', 't'], project: { rootDir: dir }, testId: 'pw-1', retry: 0 },
      dir,
      { TESTCHIMP_BATCH_INVOCATION_ID: 'batch-1' }
    );
    assert.deepEqual(identity, { executionId: 'job-1', testId: 'smart-1' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Manifest resolution only: interleaved lookups for two tests return each test's own entry. Real worker
// isolation and context reuse are covered by the fixture tests above and in trace-tagging-browser.test.js.
test('manifest lookups for two tests resolve to their own ids, in any order', async () => {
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
