// Cases where recording and the test compete. Each must behave as it would without recording.
const { test, expect } = require('../recording-gaps/fixtures');

const B = process.env.TC_ORIGIN;
const call = (page, name) => page.evaluate((n) => window.run(n), name);
const QUICK = 800;
const timed = async (work) => {
  const since = Date.now();
  await work();
  return Date.now() - since;
};
/** Leaves a dialog open: a listener stops Playwright dismissing it. */
const openDialog = async (page) => {
  page.on('dialog', () => {});
  const shown = page.waitForEvent('dialog');
  await page.evaluate(() => void setTimeout(() => alert('stop'), 0));
  return shown;
};
const slowNavigation = async (page) => {
  const asked = page.waitForRequest(/slow/);
  const outcome = page.goto(B + '/slow').then(() => 'succeeded', () => 'rejected');
  await asked;
  return { outcome };
};

for (const what of ['page', 'context']) {
  test(`close a ${what} during a slow navigation`, async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(B + '/');
    const { outcome } = await slowNavigation(page);
    expect(await timed(() => (what === 'page' ? page : context).close())).toBeLessThan(QUICK);
    expect(await outcome).toBe('rejected');
    await context.close();
  });
}

test('close a tab with a dialog open', async ({ context }) => {
  const tab = await context.newPage();
  await tab.goto(B + '/');
  await openDialog(tab);
  expect(await timed(() => tab.close())).toBeLessThan(QUICK);
});

test('new page while another has a dialog open', async ({ page, context, browser }) => {
  await page.goto(B + '/');
  const dialog = await openDialog(page);
  expect(await timed(() => context.newPage())).toBeLessThan(QUICK);
  expect(await timed(() => browser.newPage())).toBeLessThan(QUICK);
  await dialog.dismiss();
});

test('close a context after a page crash', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(B + '/');
  const session = await context.newCDPSession(page);
  const crashed = page.waitForEvent('crash');
  session.send('Page.crash').catch(() => {});
  await crashed;
  expect(await timed(() => context.close())).toBeLessThan(QUICK);
});

test('pages that stop answering at the end of a test', async ({ context }) => {
  for (let i = 0; i < 4; i++) {
    const tab = await context.newPage();
    await tab.goto(B + '/');
    await tab.evaluate(() => void setTimeout(() => { for (;;); }, 0));
  }
});

test.describe('shared page left with a dialog', () => {
  let page;
  test.beforeAll(async ({ browser }) => {
    page = await browser.newPage();
    await page.goto(B + '/');
  });
  test.afterAll(async () => page.close());
  test('shared dialog: its test', async () => openDialog(page));
  test('shared dialog: next test with its own page', async ({ page: own }) => {
    await own.goto(B + '/?load=fOwn');
  });
  test('shared dialog: next test without a page', async () => {});
});

/** The test's own breakpoint, evaluated in the paused frame. */
const ownBreakpoint = async (page) => {
  await page.goto(B + '/');
  const session = await page.context().newCDPSession(page);
  await session.send('Debugger.enable');
  await session.send('Debugger.setBreakpointByUrl', { url: B + '/app.js', lineNumber: 0 });
  const paused = new Promise((resolve) => session.once('Debugger.paused', resolve));
  const result = page.evaluate(() => window.fLoad());
  const event = await paused;
  await page.waitForTimeout(100);
  const { result: seen } = await session.send('Debugger.evaluateOnCallFrame', {
    callFrameId: event.callFrames[0].callFrameId,
    expression: '40 + 2',
  });
  await session.send('Debugger.resume');
  expect(seen.value).toBe(42);
  expect(await result).toBe(1);
};

test('own breakpoint on the default page', async ({ page }) => ownBreakpoint(page));
test('own breakpoint on a new page', async ({ browser }) => {
  const page = await browser.newPage();
  await ownBreakpoint(page);
  await page.close();
});

for (const other of ['tab', 'context', 'popup']) {
  test(`own page.coverage is complete with a ${other}`, async ({ page, context, browser }) => {
    await page.goto(B + '/');
    await page.coverage.startJSCoverage({ resetOnNavigation: false });
    await call(page, 'fMine');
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
    const entries = await page.coverage.stopJSCoverage();
    const ran = entries.flatMap((e) => e.functions.filter((f) => f.ranges[0].count > 0).map((f) => f.functionName));
    expect(ran).toContain('fMine');
  });
}

test('a CDP session for something else does not stop recording', async ({ page, context }) => {
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  await page.goto(B + '/?load=fOwn');
});

// Awaited later, the report and the error must still point here.
test('goto awaited later', async ({ browser }) => {
  const page = await browser.newPage();
  const failed = page.goto('http://127.0.0.1:1/').catch((e) => e);
  await page.waitForTimeout(100);
  const error = await failed;
  expect(error.message).toMatch(/^page\.goto: /);
  const closing = page.close();
  await new Promise((r) => setTimeout(r, 100));
  await closing;
});

test('tab close awaited later', async ({ context }) => {
  const tab = await context.newPage();
  await tab.goto(B + '/');
  await call(tab, 'fClosedLater');
  const closing = tab.close();
  await new Promise((r) => setTimeout(r, 100));
  await closing;
});

test.describe('calls from pages the test opens itself', () => {
  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    await page.goto(B + '/?api=login');
    await page.waitForTimeout(150);
    await page.close();
  });
  test('API capture', async ({ page, browser }) => {
    await page.goto(B + '/?api=default');
    const other = await browser.newPage();
    await other.goto(B + '/?api=other');
    await other.waitForTimeout(150);
    await other.close();
  });
});
