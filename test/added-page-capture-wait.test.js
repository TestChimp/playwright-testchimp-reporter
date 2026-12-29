/** How long a close or a test end waits for the bodies of added pages. */
const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { captureWait, resetBudget, tracking, withinBudget } = require('../dist/page-tracking');
const { captureFor, setTestInfoSource } = require('../dist/api-coverage/added-pages');

const never = () => new Promise(() => {});
const timed = async (work) => {
  const since = Date.now();
  await work;
  return Date.now() - since;
};

describe('waiting for bodies', () => {
  let capture;
  beforeEach(() => {
    const info = {};
    setTestInfoSource(() => info);
    capture = captureFor(info);
    tracking().batchDir = undefined;
    resetBudget();
  });
  after(() => (tracking().batchDir = undefined));

  it('does not put a close off when nothing is being read', () => {
    assert.equal(captureWait(() => true), undefined);
  });

  it('takes no more than 500 ms of a test, however often', async () => {
    capture.pending.set(never(), {});
    const first = await timed(captureWait(() => true));
    assert.ok(first >= 450 && first < 800, `${first} ms`);
    assert.ok((await timed(captureWait(() => true))) < 50);
  });

  it('leaves half of the budget to code coverage', async () => {
    tracking().batchDir = 'unused';
    capture.pending.set(never(), {});
    const first = await timed(captureWait(() => true));
    assert.ok(first >= 200 && first < 400, `${first} ms`);
    assert.equal(captureWait(() => true), undefined);
    assert.equal(await withinBudget(new Promise((r) => setTimeout(r, 100))), true);
  });
});
