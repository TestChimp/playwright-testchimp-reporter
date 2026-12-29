/**
 * When recording and the user's test compete, recording gives way: through the real `installTestChimp` fixtures,
 * the Playwright test runner and Chromium, with code coverage and API capture on.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { skip, createSuiteRunner } = require('./fixtures/recording-gaps/run-suite');

const NAMES = ['fLoad', 'fOwn', 'fMine', 'fClosedLater'];
const LARGE = `${Array.from({ length: 8000 }, (_, i) => `function g${i}() { if (window.x) return 1; return 0; }`).join('\n')}
${Array.from({ length: 8000 }, (_, i) => `g${i}();`).join('')}`;

const runner = createSuiteRunner(NAMES, {
  '/large': ['text/html', '<!doctype html><script src="/large.js"></script>'],
  '/large.js': ['text/javascript', LARGE],
});

before(() => runner.start());
after(() => runner.stop());

describe('recording gives way to the test', { skip }, () => {
  let run;
  before(async () => {
    run = await runner.run('giving-way');
  });
  const get = (title) => {
    const t = run.tests.get(title);
    assert.ok(t, `no test "${title}"\n${run.output.slice(-3000)}`);
    return t;
  };
  const passes = (title) => assert.equal(get(title).status, 'passed', get(title).error);

  for (const title of [
    'close a page during a slow navigation',
    'close a context during a slow navigation',
    'close a tab with a dialog open',
    'new page while another has a dialog open',
    'close a context after a page crash',
    'own breakpoint on the default page',
    'own breakpoint on a new page',
    'own page.coverage is complete with a tab',
    'own page.coverage is complete with a context',
    'own page.coverage is complete with a popup',
    'goto awaited later',
  ]) {
    it(`passes: ${title}`, () => passes(title));
  }

  for (const [title, limit] of [
    ['pages that stop answering at the end of a test', 2000],
    ['shared dialog: its test', 1200],
    ['shared dialog: next test with its own page', 1500],
    ['shared dialog: next test without a page', 300],
  ]) {
    it(`is not slowed: ${title}`, () => {
      passes(title);
      assert.ok(get(title).duration < limit, `${get(title).duration} ms`);
    });
  }

  it('says in one line per test that coverage is missing', () => {
    assert.match(run.output, /\[TestChimp\] code coverage: .* missing\./);
  });

  it('keeps recording when the test uses CDP for something else, and on a close awaited later', () => {
    assert.deepEqual(get('a CDP session for something else does not stop recording').functions, ['fOwn']);
    assert.deepEqual(get('tab close awaited later').functions, ['fClosedLater']);
  });

  it('keeps step locations of calls awaited later', () => {
    for (const title of ['goto awaited later', 'tab close awaited later']) {
      const elsewhere = get(title).steps.filter((s) => /navigate|goto|close/i.test(s.title) && s.file !== 'giving-way.spec.js');
      assert.deepEqual(elsewhere, []);
    }
    const located = get('goto awaited later').steps.filter((s) => /navigate|goto/i.test(s.title));
    assert.equal(located.length, 1);
  });

  it('captures API calls of the `page` fixture and of a page the test opens', () => {
    assert.deepEqual([...get('API capture').api].sort(), ['/api/default', '/api/other']);
  });

  it('takes about as long per context for six contexts of a large app as for one', async () => {
    const large = await runner.run('large-app');
    const one = large.tests.get('one context');
    const six = large.tests.get('six contexts');
    assert.equal(one.status, 'passed', one.error);
    assert.equal(six.status, 'passed', six.error);
    assert.ok(six.duration < one.duration * 6 + 1000, `one: ${one.duration} ms, six: ${six.duration} ms`);
  });
});
