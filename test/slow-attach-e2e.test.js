/** A slow machine: the `page` fixture waits for its recorder as it always has; pages added since give up early. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { skip, createSuiteRunner } = require('./fixtures/recording-gaps/run-suite');

const runner = createSuiteRunner(['fLoad', 'fOwn']);
before(() => runner.start());
after(() => runner.stop());

describe('attaching takes a second and a half', { skip }, () => {
  let run;
  before(async () => {
    run = await runner.run('slow-attach', { TC_SLOW_ATTACH_MS: '1500' });
  });

  it('records the first load of the `page` fixture', () => {
    const t = run.tests.get('the page fixture');
    assert.equal(t.status, 'passed', t.error);
    assert.deepEqual(t.functions, ['fLoad']);
  });

  it('gives up on an extra page in time and says so', () => {
    const t = run.tests.get('an extra page');
    assert.equal(t.status, 'passed', t.error);
    assert.deepEqual(t.functions, []);
    assert.match(run.output, /\[TestChimp\] code coverage: .* missing\./);
  });

  it('spends one budget on extra pages, however many', async () => {
    const slow = await runner.run('slow-attach', { TC_SLOW_ATTACH_MS: '600' });
    const t = slow.tests.get('eight extra pages in turn');
    assert.equal(t.status, 'passed', t.error);
    assert.ok(t.duration < 2000, `${t.duration} ms`);
  });
});
