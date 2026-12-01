const { test: base, expect } = require('@playwright/test');
const { installTestChimp } = require('../../../../dist/runtime');

const test = installTestChimp(base);
const FOREIGN = process.env.TC_FOREIGN_ORIGIN;

test('page requests', async ({ page }) => {
  await page.goto('/page/doc');
  await page.evaluate(async (foreign) => {
    await fetch('/page/xhr');
    await fetch(`${foreign}/page/foreign-xhr`, { mode: 'no-cors' });
  }, FOREIGN);
  await page.goto('/page/redirect-to-foreign');
  expect(page.url()).toBe(`${FOREIGN}/page/landed`);
});

test('request fixture', async ({ request }) => {
  expect((await request.get('/api/direct')).ok()).toBe(true);
  expect((await request.get(`${FOREIGN}/api/foreign`)).ok()).toBe(true);
  const offAllowlist = await request.get('/api/redirect-to-foreign');
  expect(offAllowlist.url()).toBe(`${FOREIGN}/api/landed`);
  const sameOrigin = await request.post('/api/redirect-same', { data: { a: 1 } });
  expect(sameOrigin.url()).toMatch(/\/api\/same-landed$/);
});
