const { expect, request: apiRequest } = require('@playwright/test');
const { test } = require('./fixtures');

const origin = process.env.TC_ORIGIN;

async function observe(value) {
  await test.info().attach('observed', { body: JSON.stringify(value), contentType: 'application/json' });
}

async function errorOf(promise) {
  try {
    await promise;
  } catch (err) {
    return err.message;
  }
  throw new Error('expected a rejection');
}

test('request fixture', async ({ request }) => {
  await request.get('/api/get', { params: { q: '1' } });
  await request.post('/api/post', { data: { sku: 1 } });
  await request.put('/api/put', { data: { sku: 2 } });
  await request.fetch('/api/patch', { method: 'patch', data: { sku: 3 } });
  await request.delete('/api/delete');
  expect((await request.get('/api/missing')).status()).toBe(404);
});

test('second test', async ({ request }) => {
  await observe({ hooked: !!Object.getPrototypeOf(request)[Symbol.for('testchimp.apiRequestHook')] });
});

test('contexts the test creates', async ({ playwright }) => {
  const a = await playwright.request.newContext({ baseURL: origin });
  await a.get('/api/from-playwright');
  await a.dispose();
  const b = await apiRequest.newContext({ baseURL: origin });
  await b.post('/api/from-import', { data: { x: 1 } });
  await b.dispose();
});

test('response disposed right after the call', async ({ request }) => {
  const res = await request.get('/api/dispose-response');
  await res.dispose();
});

test('context disposed right after the call', async ({ playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: origin });
  await ctx.get('/api/dispose-context');
  await ctx.dispose();
});

test('errors', async ({ request }) => {
  const status = await errorOf(request.get('/api/missing', { failOnStatusCode: true }));
  const connection = await errorOf(request.get(`${process.env.TC_DEAD_ORIGIN}/api/dead`));
  await observe({ status, connection });
});

test('parallel calls', async ({ request }) => {
  await Promise.all(Array.from({ length: 10 }, (_, n) => request.get(`/api/parallel/${n}`)));
});

test.describe('hooks', () => {
  test.beforeAll(async ({ playwright }) => {
    const ctx = await playwright.request.newContext({ baseURL: origin });
    await ctx.get('/api/before-all');
    await ctx.dispose();
  });
  test.beforeEach(async ({ request }) => {
    await request.get('/api/before-each');
  });
  test.afterEach(async ({ request }) => {
    await request.get('/api/after-each');
  });
  test('hook calls', async ({ request }) => {
    await request.get('/api/in-test');
  });
});
