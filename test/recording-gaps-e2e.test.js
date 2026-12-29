/**
 * Which pages get recorded, through the real `installTestChimp` fixtures, the Playwright test runner and Chromium.
 * No reporter and no backend: the fixtures write raw coverage to a temporary folder, which is read directly.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSuiteRunner, skip, DIST, ROOT } = require('./fixtures/recording-gaps/run-suite');

const NAMES = [
  'fLoad', 'fCall', 'fOpener', 'fPopupLoad', 'fPopupCall', 'fTabLoad', 'fClosedTab', 'fNewPage', 'fNewContext',
  'fOverride', 'fBeforeAllFirst', 'fBeforeAllSecond', 'fPersistent', 'fLaunch',
];
const runner = createSuiteRunner(NAMES);
before(() => runner.start());
after(() => runner.stop());
const runSuite = (env, cwd) => runner.run('recording-gaps', env, cwd);

const EXPECTED = {
  'default page': { functions: ['fCall', 'fLoad'], api: ['/api/default'] },
  popup: { functions: ['fOpener', 'fPopupCall', 'fPopupLoad'], api: [] },
  'second tab': { functions: ['fTabLoad'], api: ['/api/tab'] },
  'tab the test closes': { functions: ['fClosedTab'], api: [] },
  'browser.newPage': { functions: ['fNewPage'], api: ['/api/newpage'] },
  'browser.newContext': { functions: ['fNewContext'], api: ['/api/newcontext'] },
  'overridden page fixture': { functions: ['fOverride'], api: ['/api/override'] },
  'first on a beforeAll page': { functions: ['fBeforeAllFirst'], api: [] },
  'second on a beforeAll page': { functions: ['fBeforeAllSecond'], api: [] },
  'persistent context': { functions: ['fPersistent'], api: ['/api/persistent'] },
  'chromium.launch': { functions: ['fLaunch'], api: ['/api/launch'] },
  'debugger statement': { functions: [], api: [] },
  markScreenState: { functions: [], api: [] },
};

function checkRecorded(tests) {
  const actual = {};
  for (const title of Object.keys(EXPECTED)) {
    const t = tests.get(title);
    actual[title] = { functions: t.functions, api: t.api };
  }
  assert.deepEqual(actual, EXPECTED);
}

describe('recording the pages a test opens', { skip }, () => {
  let single;
  before(async () => {
    single = await runSuite();
  });

  it('passes every test', () => {
    const failed = [...single.tests.values()].filter((t) => t.status !== 'passed').map((t) => t.title);
    assert.deepEqual(failed, [], single.output.slice(-3000));
  });

  for (const title of Object.keys(EXPECTED)) {
    it(`records ${title}`, () => {
      const t = single.tests.get(title);
      assert.deepEqual({ functions: t.functions, api: t.api }, EXPECTED[title]);
    });
  }

  it('leaves API step locations in the test file', () => {
    const steps = [...single.tests.values()].flatMap((t) => t.steps);
    const wrapped = steps.filter((s) => /navigate|goto|create page|newPage|create context|newContext|close|launch ?persistent/i.test(s.title));
    const elsewhere = wrapped.filter((s) => !/^pages\.spec\.js$/.test(s.file));
    assert.ok(wrapped.length > 10, `only ${wrapped.length} such steps`);
    assert.deepEqual(elsewhere, []);
  });

  for (const how of ['direct', 'extended', 'copy']) {
    it(`records the same when installed twice (${how})`, async (t) => {
      const env = { TC_TWICE: how };
      if (how === 'copy') {
        const copy = fs.mkdtempSync(path.join(runner.tempDir(), 'copy-'));
        fs.cpSync(DIST, path.join(copy, 'dist'), { recursive: true });
        fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'));
        env.TC_SECOND_DIST = path.join(copy, 'dist');
      }
      checkRecorded((await runSuite(env)).tests);
    });
  }

  it('markScreenState does not load another Playwright from the current folder', async () => {
    const cwd = fs.mkdtempSync(path.join(runner.tempDir(), 'cwd-'));
    const fake = path.join(cwd, 'node_modules', '@playwright', 'test');
    fs.mkdirSync(fake, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
    fs.writeFileSync(path.join(fake, 'index.js'), "throw new Error('second copy of @playwright/test');");
    const { tests, output } = await runSuite({}, cwd);
    assert.equal(tests.get('markScreenState').status, 'passed', output.slice(-3000));
  });
});
