const { test: base } = require('@playwright/test');
const { installTestChimp } = require('../../../../dist/runtime');

const test = installTestChimp(base);
test.use({ baseURL: process.env.TC_FOREIGN_ORIGIN });

test('per-file baseURL', async ({ request }) => {
  await request.get('/override/relative');
});
