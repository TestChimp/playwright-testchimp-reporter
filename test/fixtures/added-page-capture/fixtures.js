const { test: base, mergeTests } = require('@playwright/test');
const { installTestChimp } = require(process.env.TC_RUNTIME || '../../../dist/runtime');

/** Opens a page, posts `name` from it and returns the page. */
async function openAndCall(target, name, body) {
  const page = await target.newPage();
  await page.goto(`${process.env.TC_ORIGIN}/doc`);
  await call(page, name, body);
  return page;
}

function call(page, name, body = { n: name }) {
  return page.evaluate(
    ([path, payload]) =>
      fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload }).then((r) => r.status),
    [`/api/${name}`, JSON.stringify(body)],
  );
}

// TC_SECOND_RUNTIME: a second installed copy of the package, merged with the first.
const second = process.env.TC_SECOND_RUNTIME;
const installed = second
  ? mergeTests(installTestChimp(base), require(second).installTestChimp(base))
  : installTestChimp(base);

const test = installed.extend({
  // Signs in once per worker, and keeps a page for later tests.
  workerPage: [
    async ({ browser }, use) => {
      const signIn = await openAndCall(browser, 'worker-login');
      await signIn.close();
      const context = await browser.newContext();
      const page = await openAndCall(context, 'worker-kept');
      await use(page);
      await context.close();
    },
    { scope: 'worker' },
  ],
  otherUser: async ({ browser }, use) => {
    const context = await browser.newContext();
    const page = await openAndCall(context, 'fixture-context');
    await use(page);
    await context.close();
  },
});

module.exports = { test, call, openAndCall };
