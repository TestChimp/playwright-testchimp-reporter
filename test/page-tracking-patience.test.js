// A recorder that is slow to start on a healthy page must not leave later, healthy reads without time.
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tracking, startTest, attached } = require('../dist/page-tracking.js');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

it('gives back the time once a slow recorder has started', async () => {
  const cdp = { send: async () => ({}), on() {}, off() {}, detach: async () => {} };
  const context = {
    browser: () => null,
    newCDPSession: () => delay(600).then(() => cdp),
  };
  const page = { context: () => context, mainFrame: () => null, on() {}, isClosed: () => false };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-patience-'));
  tracking().batchDir = dir;
  startTest();
  try {
    await attached(page);
    assert.equal(tracking().lostMs, 400);
    await delay(400);
    assert.equal(tracking().lostMs, 0);
  } finally {
    tracking().batchDir = undefined;
    tracking().pages.clear();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
