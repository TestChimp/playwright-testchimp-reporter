// A large download on each of the three paths capture reads, under a short test timeout.
const { test } = require('./fixtures');

const body = JSON.stringify({ file: Buffer.alloc(75000).toString('base64') });
const serve = (target) => target.route('**/api/big', (route) => route.fulfill({ contentType: 'application/json', body }));
const fetchBig = (page) => page.evaluate(() => fetch('/api/big').then((r) => r.text()));

test.beforeEach(() => test.setTimeout(10_000));

test('a large body on the page fixture', async ({ page }) => {
  await serve(page);
  await page.goto('/doc');
  await fetchBig(page);
});

test('a large body on an added page', async ({ browser }) => {
  const page = await browser.newPage();
  await serve(page);
  await page.goto(`${process.env.TC_ORIGIN}/doc`);
  await fetchBig(page);
  await page.close();
});

test('a large body through request', async ({ request }) => {
  await request.get('/api/big-from-server');
});
