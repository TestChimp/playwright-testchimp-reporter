const { test: base } = require('@playwright/test');
const { installTestChimp } = require('../../../../dist/runtime');

const test = installTestChimp(base);
test.use({ extraHTTPHeaders: { 'x-testchimp-test-id': 'set-by-test' } });

test('extraHTTPHeaders win', async ({ request, page }) => {
  await request.get('/extra/api');
  await page.goto('/extra/doc');
});
