const path = require('node:path');
const base = require('@playwright/test');

const dist = process.env.TC_DIST;
const { installTestChimp } = require(path.join(dist, 'runtime.js'));

// A machine on which Chromium takes this long to accept a CDP session.
const slow = Number(process.env.TC_SLOW_ATTACH_MS || 0);
const baseTest = !slow
  ? base.test
  : base.test.extend({
      _slowSessions: [
        async ({ browser }, use) => {
          const context = await browser.newContext();
          const proto = Object.getPrototypeOf(context);
          const original = proto.newCDPSession;
          proto.newCDPSession = async function (...args) {
            await new Promise((resolve) => setTimeout(resolve, slow));
            return original.apply(this, args);
          };
          await context.close();
          await use(undefined);
        },
        { scope: 'worker', auto: true },
      ],
    });

let test = installTestChimp(baseTest);
// Installed again: directly, after `extend` (which drops any mark on the object), or from a second copy.
if (process.env.TC_TWICE === 'direct') test = installTestChimp(test);
if (process.env.TC_TWICE === 'extended') test = installTestChimp(test.extend({ another: async ({}, use) => use(1) }));
if (process.env.TC_TWICE === 'copy') {
  const second = require(path.join(process.env.TC_SECOND_DIST, 'runtime.js'));
  test = second.installTestChimp(test.extend({ another: async ({}, use) => use(1) }));
}

module.exports = { test, expect: base.expect, chromium: base.chromium };
