/**
 * Unit tests for capturing Playwright API client calls (`request` fixture, page.request, custom contexts).
 */
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ApiRequestRecorder,
  buildRequestPayload,
  shouldSkipApiResponse,
  wasRedirected,
} = require('../dist/api-coverage/request-capture');

afterEach(() => {
  delete process.env.TESTCHIMP_API_COVERAGE_BODY_TIMEOUT_MS;
});

function fakeResponse({ url = 'http://h/api/x', status = 200, contentType = 'application/json', body = '{"ok":true}', headers = {}, text } = {}) {
  return {
    url: () => url,
    status: () => status,
    headers: () => ({ ...(contentType ? { 'content-type': contentType } : {}), ...headers }),
    text: text || (async () => body),
  };
}

function call(urlOrRequest = 'http://h/api/x', options = {}) {
  return { urlOrRequest, options, startedAtMillis: Date.now() };
}

function recorder(opts = {}) {
  return new ApiRequestRecorder({ urlRegex: null, capturePayloads: true, ...opts });
}

async function recordOne(c, r, opts) {
  const rec = recorder(opts);
  await rec.record(c, r);
  return rec.finish(1000);
}

test('records method, path, query, status and JSON bodies', async () => {
  const url = 'http://h/api/orders?x=1';
  const c = call(url, { method: 'POST', data: { sku: 1 } });
  const [i] = await recordOne(c, fakeResponse({ url, status: 201 }));
  assert.equal(i.endpoint, '/api/orders');
  assert.equal(i.httpMethod, 'POST');
  assert.deepEqual(i.queryParams, { x: '1' });
  assert.equal(i.responseCode, 201);
  assert.deepEqual(i.requestPayload, { kind: 'JSON', contentType: 'application/json', jsonBody: '{"sku":1}' });
  assert.equal(i.responsePayload.jsonBody, '{"ok":true}');
  assert.equal(i.startedAtMillis, c.startedAtMillis);
  assert.ok(i.responseTimeMs >= 0);
  assert.equal(i.testMode, 'AUTOMATION');
  assert.equal(i.interactionType, 'REAL');
});

test('lower-case fetch method is upper-cased', async () => {
  const [i] = await recordOne(call('http://h/api/x', { method: 'patch' }), fakeResponse());
  assert.equal(i.httpMethod, 'PATCH');
  const [g] = await recordOne(call(), fakeResponse());
  assert.equal(g.httpMethod, 'GET');
});

test('request payload: object, array, number and boolean data are JSON', () => {
  for (const data of [{ a: 1 }, [1, 2], 7, false]) {
    assert.deepEqual(buildRequestPayload(call('/x', { data })), {
      kind: 'JSON',
      contentType: 'application/json',
      jsonBody: JSON.stringify(data),
    });
  }
  const custom = buildRequestPayload(call('/x', { data: { a: 1 }, headers: { 'Content-Type': 'application/vnd.x+json' } }));
  assert.equal(custom.contentType, 'application/vnd.x+json');
  const big = buildRequestPayload(call('/x', { data: { a: 'z'.repeat(70000) } }));
  assert.equal(big.jsonBody.length, 65536);
});

test('request payload: string data uses the explicit content-type header', () => {
  const xml = buildRequestPayload(call('/x', { data: '<a/>', headers: { 'CONTENT-TYPE': 'application/xml' } }));
  assert.deepEqual(xml, { kind: 'XML', contentType: 'application/xml', xmlBody: '<a/>' });
  assert.equal(buildRequestPayload(call('/x', { data: '{"a":1}' })).kind, 'JSON');
  assert.equal(buildRequestPayload(call('/x', { data: 'plain' })), undefined);
});

test('request payload: Buffer data is decoded only for text types', () => {
  const data = Buffer.from('{"a":1}');
  const json = buildRequestPayload(call('/x', { data, headers: { 'content-type': 'application/json' } }));
  assert.equal(json.jsonBody, '{"a":1}');
  assert.equal(buildRequestPayload(call('/x', { data })).kind, 'OMITTED');
  assert.deepEqual(buildRequestPayload(call('/x', { data, headers: { 'content-type': 'image/png' } })), {
    kind: 'OMITTED',
    contentType: 'image/png',
  });
});

test('request payload: form object or FormData is form-urlencoded', () => {
  const obj = buildRequestPayload(call('/x', { form: { user: 'a', n: 2 } }));
  assert.equal(obj.kind, 'FORM_URLENCODED');
  assert.deepEqual(obj.formFields, { user: 'a', n: '2' });
  const fd = new FormData();
  fd.append('user', 'b');
  assert.deepEqual(buildRequestPayload(call('/x', { form: fd })).formFields, { user: 'b' });
});

test('request payload: multipart is omitted without reading it', () => {
  const multipart = {};
  Object.defineProperty(multipart, 'file', {
    enumerable: true,
    get() {
      throw new Error('must not be read');
    },
  });
  assert.deepEqual(buildRequestPayload(call('/x', { multipart })), {
    kind: 'OMITTED',
    contentType: 'multipart/form-data',
  });
});

test('request payload: a Playwright Request supplies method, url and body', async () => {
  const req = {
    url: () => 'http://h/api/x',
    method: () => 'PUT',
    headers: () => ({ 'content-type': 'application/json' }),
    postData: () => '{"r":1}',
  };
  const [i] = await recordOne(call(req), fakeResponse());
  assert.equal(i.httpMethod, 'PUT');
  assert.deepEqual(i.requestPayload, { kind: 'JSON', contentType: 'application/json', jsonBody: '{"r":1}' });
});

test('error status is recorded', async () => {
  const [i] = await recordOne(call(), fakeResponse({ status: 404, body: '{"error":"missing"}' }));
  assert.equal(i.responseCode, 404);
  assert.equal(i.responsePayload.jsonBody, '{"error":"missing"}');
});

test('POST that redirected is not recorded', async () => {
  const out = await recordOne(call('/login', { method: 'POST' }), fakeResponse({ url: 'http://h/home' }));
  assert.deepEqual(out, []);
});

test('GET that redirected is recorded against the final path', async () => {
  const [i] = await recordOne(call('/old'), fakeResponse({ url: 'http://h/new' }));
  assert.equal(i.endpoint, '/new');
});

test('wasRedirected', () => {
  assert.equal(wasRedirected('/a?x=1', 'http://h/a?x=1'), false);
  assert.equal(wasRedirected('users/1', 'http://h/v1/users/1'), false);
  assert.equal(wasRedirected('./users/1', 'http://h/v1/users/1'), false);
  assert.equal(wasRedirected('../users/1', 'http://h/other'), false);
  assert.equal(wasRedirected('/a b', 'http://h/a%20b'), false);
  assert.equal(wasRedirected('/a', 'http://h/b'), true);
  assert.equal(wasRedirected('http://h/a', 'http://other/a'), true);
  assert.equal(wasRedirected('users/1', 'http://h/v1/login'), true);
});

test('shouldSkipApiResponse', async () => {
  assert.equal(shouldSkipApiResponse('GET', 200, 'text/html'), true);
  assert.equal(shouldSkipApiResponse('GET', 500, 'text/html'), false);
  assert.equal(shouldSkipApiResponse('POST', 200, 'text/html'), false);
  assert.equal(shouldSkipApiResponse('GET', 200, 'application/json'), false);
  for (const ct of ['text/html; charset=utf-8', 'text/css', 'application/javascript', 'text/javascript', 'image/png', 'font/woff2', 'audio/mpeg', 'video/mp4']) {
    assert.equal(shouldSkipApiResponse('HEAD', 200, ct), true, ct);
  }
  assert.deepEqual(await recordOne(call(), fakeResponse({ contentType: 'text/html' })), []);
});

test('url regex filters', async () => {
  const out = await recordOne(call('http://h/health'), fakeResponse({ url: 'http://h/health' }), { urlRegex: /\/api\// });
  assert.deepEqual(out, []);
});

test('mocked header marks the interaction MOCKED', async () => {
  const [i] = await recordOne(call(), fakeResponse({ headers: { 'x-testchimp-mocked': '1' } }));
  assert.equal(i.interactionType, 'MOCKED');
});

test('body read that hangs still records the call without a payload', async () => {
  process.env.TESTCHIMP_API_COVERAGE_BODY_TIMEOUT_MS = '50';
  const [i] = await recordOne(call(), fakeResponse({ text: () => new Promise(() => {}) }));
  assert.equal(i.endpoint, '/api/x');
  assert.equal(i.responsePayload, undefined);
});

test('record never throws', async () => {
  const rec = recorder();
  const broken = fakeResponse();
  broken.url = () => {
    throw new Error('disposed');
  };
  await rec.record(call(), broken);
  assert.deepEqual(await rec.finish(100), []);
});

test('finish returns within its timeout and later calls are ignored', async () => {
  const rec = recorder();
  await rec.record(call(), fakeResponse());
  let release;
  const slow = rec.record(call(), fakeResponse({ text: () => new Promise((r) => (release = r)) }));
  const start = Date.now();
  const out = await rec.finish(50);
  assert.ok(Date.now() - start < 1000);
  assert.equal(out.length, 1);
  release('{}');
  await slow;
  await rec.record(call(), fakeResponse());
  assert.equal(out.length, 1);
  assert.deepEqual(await rec.finish(50), []);
});

test('keeps the last 500', async () => {
  const rec = recorder({ capturePayloads: false });
  for (let n = 0; n < 510; n += 1) {
    const url = `http://h/api/${n}`;
    await rec.record(call(url), fakeResponse({ url }));
  }
  const out = await rec.finish(100);
  assert.equal(out.length, 500);
  assert.equal(out[0].endpoint, '/api/10');
  assert.equal(out[499].endpoint, '/api/509');
});

function makeTestCase() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-reporter-'));
  const file = path.join(rootDir, 'tests', 'e2e', 'sample.spec.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '// fixture');
  const project = { name: 'chromium', use: {} };
  const rootSuite = { type: 'suite', title: '', parent: undefined, project: () => project };
  return {
    id: 'test-id-1',
    title: 'sample test',
    retries: 0,
    location: { file, line: 1, column: 1 },
    titlePath: () => ['sample.spec.js', 'sample test'],
    parent: { type: 'describe', title: '', parent: rootSuite, project: () => undefined },
    annotations: [],
    _rootDir: rootDir,
  };
}

function makeResult(attachments) {
  return { status: 'passed', duration: 10, retry: 0, startTime: new Date(), errors: [], attachments, steps: [], annotations: [] };
}

function interaction(endpoint, startedAtMillis) {
  return { endpoint, httpMethod: 'GET', startedAtMillis };
}

function attachment(...interactions) {
  return { name: 'testchimp-api-coverage', contentType: 'application/json', body: Buffer.from(JSON.stringify(interactions)) };
}

describe('reporter ingest of API coverage attachments', () => {
  const saved = {};
  beforeEach(() => {
    for (const key of ['TESTCHIMP_API_KEY', 'TESTCHIMP_BACKEND_URL']) saved[key] = process.env[key];
    process.env.TESTCHIMP_API_KEY = 'test-key-not-secret';
    process.env.TESTCHIMP_BACKEND_URL = 'https://example.testchimp.invalid';
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function ingest(build) {
    const { TestChimpReporter } = require('../dist/testchimp-reporter');
    const tc = makeTestCase();
    try {
      const reporter = new TestChimpReporter({ executionMode: 'ci', captureScreenshots: false, testsFolder: 'tests' });
      reporter.onBegin({ rootDir: tc._rootDir, projects: [] }, { tests: [tc], suites: [] });
      const ingests = [];
      reporter.apiClient = {
        getBaseUrl: () => 'https://example.testchimp.invalid',
        ingestExecutionReport: async () => ({ jobId: 'job-1', testId: 'resolved', testFound: true }),
        ingestApiOperationInteractions: async (interactions) => {
          ingests.push(interactions.map((i) => i.endpoint));
        },
      };
      const result = makeResult(build(tc._rootDir));
      reporter.onTestBegin(tc, result);
      await reporter.onTestEnd(tc, result);
      return ingests;
    } finally {
      fs.rmSync(tc._rootDir, { recursive: true, force: true });
    }
  }

  test('two attachments give one ingest call with both sets', async () => {
    const ingests = await ingest(() => [
      attachment(interaction('/b', 20), interaction('/d', 40)),
      attachment(interaction('/a', 10), interaction('/c', 30)),
    ]);
    assert.deepEqual(ingests, [['/a', '/b', '/c', '/d']]);
  });

  test('one unreadable attachment does not lose the other', async () => {
    const ingests = await ingest((root) => [
      { name: 'testchimp-api-coverage', contentType: 'application/json', path: path.join(root, 'missing.json') },
      { name: 'testchimp-api-coverage', contentType: 'application/json', body: Buffer.from('not json') },
      attachment(interaction('/kept', 1)),
    ]);
    assert.deepEqual(ingests, [['/kept']]);
  });

  test('attachment given as a path instead of a body still works', async () => {
    const ingests = await ingest((root) => {
      const file = path.join(root, 'api.json');
      fs.writeFileSync(file, JSON.stringify([interaction('/from-path', 1)]));
      return [{ name: 'testchimp-api-coverage', contentType: 'application/json', path: file }];
    });
    assert.deepEqual(ingests, [['/from-path']]);
  });
});
