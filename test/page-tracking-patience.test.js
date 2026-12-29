// One budget per test for waiting on added pages: answered or not, and never given back.
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tracking, startTest, attached, takeAtTestEnd, withinBudget } = require('../dist/page-tracking.js');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

it('does not give time back to the budget', async () => {
  const cdp = { send: async () => ({}), on() {}, off() {}, detach: async () => {} };
  const context = { browser: () => null, newCDPSession: () => delay(700).then(() => cdp) };
  const page = { context: () => context, mainFrame: () => null, on() {}, isClosed: () => false };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-budget-'));
  tracking().batchDir = dir;
  startTest();
  try {
    await attached(page);
    const spent = tracking().spentMs;
    assert.ok(spent >= 490, `${spent}`);
    await delay(400);
    assert.equal(tracking().spentMs, spent);
    const since = Date.now();
    assert.equal(await withinBudget(delay(200)), false);
    assert.ok(Date.now() - since < 100);
  } finally {
    tracking().batchDir = undefined;
    tracking().pages.clear();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('counts answered waits, and overlapping waits once', async () => {
  startTest();
  await Promise.all([withinBudget(delay(100)), withinBudget(delay(100))]);
  await withinBudget(delay(100));
  const spent = tracking().spentMs;
  assert.ok(spent >= 195 && spent < 290, `${spent}`);
});

it('does not wait at a test end for a recorder that a dialog keeps from starting', async () => {
  startTest();
  // A page whose dialog opened while its recorder was starting: `ready` does not settle while the dialog is open.
  const entry = { records: true, closed: false, dialog: true, ready: new Promise(() => {}), recorder: { recording: false } };
  const since = Date.now();
  await takeAtTestEnd(entry, true);
  assert.ok(Date.now() - since < 100, `${Date.now() - since} ms`);
});
