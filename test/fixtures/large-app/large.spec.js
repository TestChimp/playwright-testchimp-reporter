const { test } = require('../recording-gaps/fixtures');

const B = process.env.TC_ORIGIN;
for (const [title, count] of [['one context', 1], ['six contexts', 6]]) {
  test(title, async ({ browser }) => {
    for (let i = 0; i < count; i++) {
      const context = await browser.newContext();
      await (await context.newPage()).goto(B + '/large');
      await context.close();
    }
  });
}
