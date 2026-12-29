/** What 1.3.1 recorded behaves as it did; what was added stays within one budget per test. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { skip, createSuiteRunner } = require('./fixtures/recording-gaps/run-suite');

const runner = createSuiteRunner(['fMine', 'fTab', 'fBusyTab', 'fHealthy'], {
  '/mapped': ['text/html', '<!doctype html><script src="/mapped.js"></script>'],
  '/mapped.js': ['text/javascript', 'function mapped() {} mapped();\n//# sourceMappingURL=/never.map'],
  '/never.map': null,
});
before(() => runner.start());
after(() => runner.stop());

describe('as before, plus best effort', { skip }, () => {
  let run;
  before(async () => {
    run = await runner.run('as-before');
  });
  const passed = (title) => {
    const t = run.tests.get(title);
    assert.ok(t, run.output.slice(-3000));
    assert.equal(t.status, 'passed', t.error);
    return t;
  };

  for (const [title, names] of [
    ['a tab keeps its coverage while another is navigating', ['fTab']],
    ['a tab keeps its coverage when its script is busy at the end', ['fBusyTab']],
    ['only the navigating page of another context is skipped', ['fHealthy']],
    ['default page under own coverage', ['fMine']],
    ['default page with its own debugger session', ['fMine']],
  ]) {
    it(title, () => assert.deepEqual(passed(title).functions, names));
  }

  // The shared fixture itself checks that its own coverage is complete.
  for (const other of ['tab', 'popup', 'context']) {
    it(`own coverage survives a ${other}`, () => void passed(`own coverage survives a ${other}`));
  }

  it('does not hold a test for a source map only added pages need', () => {
    const t = passed('a map that never answers');
    assert.ok(t.duration < 1500, `${t.duration} ms`);
  });

  it('logs one line for a test however many pages are affected', () => {
    passed('many pages that cannot be waited for');
    const lines = run.output.split('\n').filter((l) => /code coverage: .* missing\./.test(l));
    // Six affected pages in that test; every other test has at most one line of its own.
    assert.ok(lines.length <= run.tests.size, lines.join('\n'));
    const last = run.output.slice(run.output.indexOf('many pages that cannot be waited for'));
    assert.ok(last.split('\n').filter((l) => /code coverage: .* missing\./.test(l)).length <= 1, last);
  });
});
