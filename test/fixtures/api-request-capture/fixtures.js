const { test: base } = require('@playwright/test');
// TC_RUNTIME lets the same project run against a packed install outside the repo.
const { installTestChimp } = require(process.env.TC_RUNTIME || '../../../dist/runtime');

module.exports = { test: installTestChimp(base) };
