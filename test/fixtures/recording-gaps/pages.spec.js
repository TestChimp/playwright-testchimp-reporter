const { test, expect, chromium } = require('./fixtures');

const B = process.env.TC_ORIGIN;
const call = (page, name) => page.evaluate((n) => window.run(n), name);
const settle = (page) => page.waitForTimeout(150);
const popupOf = async (page, url) => {
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate((u) => void window.open(u), url)]);
  await popup.waitForLoadState();
  return popup;
};

test('default page', async ({ page }) => {
  await page.goto(B + '/?load=fLoad&api=default');
  await call(page, 'fCall');
  await settle(page);
});

test('popup', async ({ page }) => {
  await page.goto(B + '/');
  await call(page, 'fOpener');
  const popup = await popupOf(page, '/?load=fPopupLoad');
  await page.waitForTimeout(300);
  await call(popup, 'fPopupCall');
  await popup.close();
});

test('second tab', async ({ context }) => {
  const tab = await context.newPage();
  await tab.goto(B + '/?load=fTabLoad&api=tab');
  await settle(tab);
});

test('tab the test closes', async ({ context }) => {
  const tab = await context.newPage();
  await tab.goto(B + '/');
  await call(tab, 'fClosedTab');
  await tab.close();
});

test('browser.newPage', async ({ browser }) => {
  const page = await browser.newPage();
  await page.goto(B + '/?api=newpage');
  await call(page, 'fNewPage');
  await settle(page);
  await page.close();
});

test('browser.newContext', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(B + '/?api=newcontext');
  await call(page, 'fNewContext');
  await settle(page);
  await context.close();
});

const overridden = test.extend({
  page: async ({ browser }, use) => {
    const context = await browser.newContext();
    await use(await context.newPage());
    await context.close();
  },
});
overridden('overridden page fixture', async ({ page }) => {
  await page.goto(B + '/?api=override');
  await call(page, 'fOverride');
  await settle(page);
});

test.describe('beforeAll', () => {
  let page;
  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage();
    await page.goto(B + '/');
  });
  test.afterAll(async () => page.close());
  test('first on a beforeAll page', async () => call(page, 'fBeforeAllFirst'));
  test('second on a beforeAll page', async () => call(page, 'fBeforeAllSecond'));
});

test('persistent context', async () => {
  const context = await chromium.launchPersistentContext('');
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(B + '/?api=persistent');
  await call(page, 'fPersistent');
  await settle(page);
  await context.close();
});

test('chromium.launch', async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(B + '/?api=launch');
  await call(page, 'fLaunch');
  await settle(page);
  await browser.close();
});

test('debugger statement', async ({ page }) => {
  await page.goto(B + '/');
  expect(await page.evaluate(() => { debugger; return 1; })).toBe(1);
});

test('markScreenState', async ({ page, markScreenState }) => {
  await page.goto(B + '/');
  await markScreenState('home');
});
