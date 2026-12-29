/** Masking runs in the test's own process, so it must stay quick on any body. Every value here is made up. */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { textToApiPayload, PAYLOAD_MAX } = require('../dist/api-coverage/capture');

const JSON_CT = 'application/json';
const FORM_CT = 'application/x-www-form-urlencoded';
// 1 MB of very many short strings takes most of 100 ms: each is searched for every secret word.
const limitFor = (text) => (text.length < 512 * 1024 ? 50 : 100);
const SIZES = [['the size limit', PAYLOAD_MAX], ['100 KB', 100 * 1024], ['1 MB', 1024 * 1024]];

const fill = (unit, size) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
const nested = (depth) => '{"a":'.repeat(depth) + '{"password":"fake-pw"}' + '}'.repeat(depth);
const records = (size) =>
  `[${Array(Math.ceil(size / 60)).fill('{"id":1,"name":"Sam","password":"fake-pw","ok":true}').join(',')}]`;

const BODIES = {
  'base64 of zeros': (n) => JSON.stringify({ file: Buffer.alloc((n * 3) / 4).toString('base64') }),
  'a run of capitals as a name': (n) => JSON.stringify({ [fill('A', n)]: 'x' }),
  'a run of "eyJ"': (n) => JSON.stringify({ data: fill('eyJ', n) }),
  'a long string of words': (n) => JSON.stringify({ note: fill('word ', n) }),
  'a long string of spaces after "Bearer"': (n) => JSON.stringify({ note: `x bearer${fill(' ', n)}` }),
  // Not deeper each: JSON.stringify slows with depth, and 1 MB of 1000-level nests takes it about 30 ms alone.
  'deeply nested JSON': (n) => `[${Array(Math.ceil(n / 600)).fill(nested(100)).join(',')}]`,
  'one very deep nest': (n) => nested(Math.ceil(n / 6)),
  'many records': records,
  'one long name full of secret words': (n) => JSON.stringify({ note: `${fill('tokenpin.password_', n)}Type: a` }),
  'many assignments that keep': (n) => JSON.stringify({ note: fill('tokenType=a&spin=1&', n) }),
  'secret words that assign nothing': (n) => JSON.stringify({ note: `: ${fill('password" pin token   ', n)}` }),
  'many short strings with colons': (n) => JSON.stringify(Array(Math.ceil(n / 12)).fill('at 12:30:00')),
  'JSON held in a string': (n) => JSON.stringify({ payload: records(n) }),
  'tokens inside a string': (n) => JSON.stringify({ note: fill('x Bearer y eyJ.a.b ', n) }),
  'starts of tokens with no token': (n) => JSON.stringify({ note: `x ${fill('Bearer  eyJ.. ', n)}` }),
  'many colons and quotes': (n) => JSON.stringify({ note: fill(':"\\', n) }),
};

/** The best of three, so that another process taking the CPU does not fail the test. */
function quickest(work) {
  let best = Infinity;
  let result;
  for (let i = 0; i < 3; i += 1) {
    const start = process.hrtime.bigint();
    result = work();
    best = Math.min(best, Number(process.hrtime.bigint() - start) / 1e6);
  }
  return { ms: best, result };
}

function quick(contentType, text, label) {
  const { ms, result } = quickest(() => textToApiPayload(contentType, text));
  assert.ok(ms < limitFor(text), `${label}: ${ms.toFixed(0)} ms`);
  assert.doesNotMatch(JSON.stringify(result) ?? '', /fake-pw/, label);
  return result;
}

describe('masking speed', () => {
  it('stays quick on 1 MB with extra names', () => {
    process.env.TESTCHIMP_API_COVERAGE_MASK_FIELDS = 'ssn,tax_file_number,date_of_birth';
    try {
      for (const make of Object.values(BODIES)) quick(JSON_CT, make(1024 * 1024), 'with extra names');
    } finally {
      delete process.env.TESTCHIMP_API_COVERAGE_MASK_FIELDS;
    }
  });

  for (const [size, n] of SIZES) {
    for (const [what, make] of Object.entries(BODIES)) {
      it(`JSON, ${what}, ${size}`, () => {
        quick(JSON_CT, make(n), what);
      });
    }

    it(`bodies that cannot be parsed, ${size}`, () => {
      for (const unit of ['A', 'eyJ', 'eyJ.', 'bearer ', 'api ', '\\u0041', '%41']) {
        quick(JSON_CT, `{${fill(unit, n - 1)}`, `json ${unit}`);
        quick('application/xml', fill(unit, n), `xml ${unit}`);
        quick(FORM_CT, `<${fill(unit, n - 1)}`, `not a form ${unit}`);
        quick(FORM_CT, `note=${fill(unit, n - 5)}`, `form ${unit}`);
      }
    });
  }

  it('drops a body over the size limit that cannot be parsed, without reading it, and keeps the call', () => {
    const big = fill('a', PAYLOAD_MAX);
    for (const [ct, text] of [[JSON_CT, `{${big}`], ['application/xml', `<a>${big}</a>`], [FORM_CT, `<${big}`]]) {
      assert.deepEqual(textToApiPayload(ct, text), { kind: 'OMITTED', contentType: ct });
    }
  });

  it('masks a large body that parses, then cuts it', () => {
    const { jsonBody } = textToApiPayload(JSON_CT, records(2 * PAYLOAD_MAX));
    assert.equal(jsonBody.length, PAYLOAD_MAX);
    assert.match(jsonBody, /"password":"\*\*\*"/);
    assert.doesNotMatch(jsonBody, /fake-pw/);
  });

  it('masks a token too long to test in full', () => {
    const long = `eyJ${fill('a', 100_000)}.b.c`;
    assert.equal(textToApiPayload(JSON_CT, JSON.stringify({ data: long })).jsonBody, '{"data":"***"}');
  });
});
