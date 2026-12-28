const path = require('node:path');
const base = require('@playwright/test');

const dist = process.env.TC_DIST;
const { installTestChimp } = require(path.join(dist, 'runtime.js'));

let test = installTestChimp(base.test);
// Installed again: directly, after `extend` (which drops any mark on the object), or from a second copy.
if (process.env.TC_TWICE === 'direct') test = installTestChimp(test);
if (process.env.TC_TWICE === 'extended') test = installTestChimp(test.extend({ another: async ({}, use) => use(1) }));
if (process.env.TC_TWICE === 'copy') {
  const second = require(path.join(process.env.TC_SECOND_DIST, 'runtime.js'));
  test = second.installTestChimp(test.extend({ another: async ({}, use) => use(1) }));
}

module.exports = { test, expect: base.expect, chromium: base.chromium };
