const { test } = require('./fixtures');

test('page and context request', async ({ page, context }) => {
  await page.request.get('/api/page-request');
  await context.request.post('/api/context-request', { data: { a: 1 } });
});

test('route fetch', async ({ page }) => {
  await page.goto('/doc');
  await page.route('**/api/routed', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  await page.evaluate(async () => (await fetch('/api/routed')).json());
});

test('page and request', async ({ page, request }) => {
  await page.goto('/doc');
  await page.evaluate(async () => (await fetch('/api/browser')).json());
  await request.get('/api/direct');
});
