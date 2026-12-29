// Run with TC_SLOW_ATTACH_MS=1500: every CDP session takes that long to open.
const { test, expect } = require('../recording-gaps/fixtures');

const B = process.env.TC_ORIGIN;

test('the page fixture', async ({ page }) => {
  await page.goto(B + '/?load=fLoad');
});

test('an extra page', async ({ browser }) => {
  const since = Date.now();
  const page = await browser.newPage();
  expect(Date.now() - since).toBeLessThan(1300);
  await page.goto(B + '/?load=fOwn');
  await page.close();
});

test('eight extra pages in turn', async ({ browser }) => {
  for (let i = 0; i < 8; i++) {
    const page = await browser.newPage();
    await page.goto(B + '/');
    await page.close();
  }
});
