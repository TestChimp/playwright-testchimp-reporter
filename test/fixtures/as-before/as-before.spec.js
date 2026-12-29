// What was recorded before pages were added keeps what it had; what is added stays within its budget.
const { test, expect } = require('../recording-gaps/fixtures');

const B = process.env.TC_ORIGIN;
const call = (page, name) => page.evaluate((n) => window.run(n), name);
/** Keeps the page's script busy for a while, starting after this returns. */
const busy = (page, ms) =>
  page.evaluate((n) => void setTimeout(() => { const end = Date.now() + n; while (Date.now() < end); }, 0), ms);
const slowNavigation = async (page) => {
  const asked = page.waitForRequest(/slow/);
  page.goto(B + '/slow').catch(() => {});
  await asked;
};

test('a tab keeps its coverage while another is navigating', async ({ page, context }) => {
  const tab = await context.newPage();
  await tab.goto(B + '/');
  const loading = await context.newPage();
  await loading.goto(B + '/');
  await call(tab, 'fTab');
  await slowNavigation(loading);
  await page.goto(B + '/');
});

test('a tab keeps its coverage when its script is busy at the end', async ({ page, context }) => {
  const tab = await context.newPage();
  // 1.3.1 did not wait for a tab's recorder; give it the time so that both versions are compared fairly.
  await page.waitForTimeout(300);
  await tab.goto(B + '/');
  await call(tab, 'fBusyTab');
  await busy(tab, 900);
  await page.goto(B + '/');
});

test('only the navigating page of another context is skipped', async ({ browser }) => {
  const context = await browser.newContext();
  const healthy = await context.newPage();
  await healthy.goto(B + '/');
  const loading = await context.newPage();
  await loading.goto(B + '/');
  await call(healthy, 'fHealthy');
  await slowNavigation(loading);
  await context.close();
});

test.describe('page.coverage started by a shared fixture', () => {
  const measured = test.extend({
    own: [
      async ({ page }, use) => {
        await page.coverage.startJSCoverage({ resetOnNavigation: false });
        const ran = [];
        await use(ran);
        const entries = await page.coverage.stopJSCoverage();
        const names = entries.flatMap((e) => e.functions.filter((f) => f.ranges[0].count > 0).map((f) => f.functionName));
        for (const name of ran) expect(names).toContain(name);
      },
      { auto: true },
    ],
  });

  // What ran before a navigation is ours: the take before it happens as it did before.
  measured('default page under own coverage', async ({ page }) => {
    await page.goto(B + '/');
    await call(page, 'fMine');
    await page.goto(B + '/');
  });

  for (const other of ['tab', 'popup', 'context']) {
    measured(`own coverage survives a ${other}`, async ({ page, context, browser, own }) => {
      await page.goto(B + '/');
      await call(page, 'fMine');
      own.push('fMine');
      if (other === 'tab') await (await context.newPage()).close();
      if (other === 'context') {
        const second = await browser.newContext();
        await (await second.newPage()).goto(B + '/');
        await second.close();
      }
      if (other === 'popup') {
        const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => void window.open('/'))]);
        await popup.waitForLoadState();
        await popup.close();
      }
    });
  }
});

test('default page with its own debugger session', async ({ page, context }) => {
  const session = await context.newCDPSession(page);
  await session.send('Debugger.enable');
  await page.goto(B + '/');
  await call(page, 'fMine');
});

test('a map that never answers', async ({ browser }) => {
  test.setTimeout(5000);
  const page = await browser.newPage();
  await page.goto(B + '/mapped');
  await page.close();
});

test('many pages that cannot be waited for', async ({ browser }) => {
  for (let i = 0; i < 6; i++) {
    const page = await browser.newPage();
    await page.goto(B + '/');
    await slowNavigation(page);
    await page.context().close();
  }
});
