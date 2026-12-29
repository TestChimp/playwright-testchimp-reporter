const { chromium } = require('@playwright/test');
const { test, call, openAndCall } = require('./fixtures');

const origin = process.env.TC_ORIGIN;
const fake = { user: 'a', password: 'fake-pw' };

test('a context the test creates, closed right after', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await openAndCall(context, 'context', fake);
  await context.close();
});

test('browser.newPage', async ({ browser }) => {
  const page = await openAndCall(browser, 'new-page');
  await page.close();
});

test('a popup of the page fixture', async ({ page }) => {
  await page.goto('/doc');
  await call(page, 'main');
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => window.open('/doc?call=popup'))]);
  await popup.waitForFunction(() => window.done);
});

test('a sign-in popup', async ({ page }) => {
  await page.goto('/doc');
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => window.open('/signin'))]);
  await Promise.all([popup.waitForEvent('close'), popup.getByText('Sign in').click()]);
});

test('a new tab', async ({ page, context }) => {
  await page.goto('/doc');
  const tab = await openAndCall(context, 'tab');
  await tab.close();
});

test('a browser the test launches', async () => {
  const browser = await chromium.launch();
  await openAndCall(browser, 'launched');
  await browser.close();
});

test('a persistent context', async () => {
  const context = await chromium.launchPersistentContext('');
  await openAndCall(context, 'persistent');
  await context.close();
});

test('a context left open', async ({ browser }) => {
  const context = await browser.newContext();
  await openAndCall(context, 'left-open');
});

test('routes on added pages', async ({ browser }) => {
  const context = await browser.newContext();
  await context.route('**/api/mocked-context', (route) => route.fulfill({ json: { ok: true } }));
  const page = await context.newPage();
  const handler = (route) => route.fulfill({ json: { ok: true } });
  await page.route('**/api/mocked-page', handler);
  await page.goto(`${origin}/doc`);
  await call(page, 'mocked-context');
  await call(page, 'mocked-page');
  await page.unroute('**/api/mocked-page', handler);
  await call(page, 'mocked-page');
  await context.close();
});

test('nothing twice', async ({ page, browser }) => {
  await page.goto('/doc');
  await call(page, 'default');
  await page.request.get('/api/from-client');
  const other = await openAndCall(browser, 'added');
  await other.request.get('/api/from-added-client');
  await other.close();
});

test('a test-scoped fixture', async ({ otherUser }) => {});

test.describe('a beforeEach', () => {
  test.beforeEach(async ({ browser }) => {
    const page = await openAndCall(browser, 'before-each');
    await page.close();
  });
  test('a test with a beforeEach', async () => {});
});

test.describe('shared by hooks', () => {
  let shared;
  test.beforeAll(async ({ browser }) => {
    shared = await openAndCall(browser, 'before-all');
  });
  test.afterAll(async () => {
    await call(shared, 'after-all');
    await shared.close();
  });
  test('first use of the beforeAll page', async () => {
    await call(shared, 'shared-1');
  });
  test('second use of the beforeAll page', async () => {
    await call(shared, 'shared-2');
    const own = await openAndCall(shared.context().browser(), 'own');
    await own.close();
  });
});

test.describe('shared by tests', () => {
  let kept;
  test('creates a page', async ({ browser }) => {
    kept = await openAndCall(browser, 'created-here');
  });
  test('uses the page of the test before', async () => {
    await call(kept, 'used-later');
    await kept.close();
  });
});

test('a worker fixture', async ({ workerPage }) => {
  await call(workerPage, 'worker-used');
});

test('a body that never ends', async ({ browser }) => {
  const page = await openAndCall(browser, 'hang');
  await page.close();
});

test('many calls', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${origin}/doc`);
  await page.evaluate(async () => {
    for (let i = 0; i < 520; i += 1) await fetch(`/api/many-${i}`).then((r) => r.text());
  });
  await context.close();
});

test('an added page the test measures and debugs itself', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.coverage.startJSCoverage();
  await (await context.newCDPSession(page)).send('Debugger.enable');
  await page.goto(`${origin}/doc`);
  await call(page, 'measured');
  await page.coverage.stopJSCoverage();
  await context.close();
});

test('a context that was there when the test connected over CDP', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const launched = await chromium.launch({ args: [`--remote-debugging-port=${port}`] });
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = await openAndCall(browser.contexts()[0], 'over-cdp');
  await page.close();
  await browser.close();
  await launched.close();
});
