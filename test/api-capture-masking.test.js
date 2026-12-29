/** Secrets are masked before anything is attached or uploaded. Every value here is made up. */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  textToApiPayload,
  attachApiCoverageCapture,
  drainApiCoverageInteractions,
  PAYLOAD_MAX,
  maskedTarget,
} = require('../dist/api-coverage/capture');
const { ApiRequestRecorder, buildRequestPayload } = require('../dist/api-coverage/request-capture');

const JSON_CT = 'application/json';
const FORM_CT = 'application/x-www-form-urlencoded';
const FAKE_JWT = 'eyJmYWtlIjoxfQ.eyJmYWtlIjoyfQ.ZmFrZXNpZw';
const json = (value) => JSON.parse(textToApiPayload(JSON_CT, JSON.stringify(value)).jsonBody);
const omitted = (payload, contentType) => assert.deepEqual(payload, { kind: 'OMITTED', contentType });

/** What schema coverage can see: every field path with its JSON type. */
function shape(value, at = '$', out = []) {
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  out.push(`${at}:${type}`);
  if (type === 'array') value.forEach((v, i) => shape(v, `${at}[${i}]`, out));
  if (type === 'object') Object.keys(value).forEach((k) => shape(value[k], `${at}.${k}`, out));
  return out;
}

const SECRET_NAMES = [
  'password', 'passwd', 'pwd', 'passcode', 'secret', 'client_secret', 'clientSecret', 'Client-Secret', 'token',
  'access_token', 'refreshToken', 'id_token', 'auth-token', 'API_KEY', 'apiKey', 'private_key', 'Authorization',
  'cookie', 'Set-Cookie', 'sessionId', 'OTP', 'pin', 'CVV', 'card_number', 'cardNumber',
];

describe('masking JSON bodies', () => {
  it('masks every secret name, ignoring case, underscores and hyphens', () => {
    for (const name of SECRET_NAMES) {
      assert.deepEqual(json({ [name]: 'fake-value', keep: 'me' }), { [name]: '***', keep: 'me' }, name);
    }
  });

  it('keeps names that only contain a secret name', () => {
    const body = { tokenType: 'access', tokenCount: 3, passwordless: true, pinned: 'yes', secretary: 'Sam' };
    assert.deepEqual(json(body), body);
  });

  it('works at any depth and inside arrays, keeping every JSON type', () => {
    const body = {
      users: [{ name: 'a', password: 'fake-1', pin: 1234 }],
      deep: { er: { token: null, cvv: true } },
      secret: { list: ['fake-2', 7, false, null], inner: { note: 'fake-3' } },
      status: 'ACTIVE',
    };
    const masked = json(body);
    assert.deepEqual(masked, {
      users: [{ name: 'a', password: '***', pin: 0 }],
      deep: { er: { token: null, cvv: true } },
      secret: { list: ['***', 0, false, null], inner: { note: '***' } },
      status: 'ACTIVE',
    });
    assert.deepEqual(shape(masked), shape(body));
  });

  it('masks JWTs and bearer values under any name, also at the top', () => {
    assert.deepEqual(json({ data: FAKE_JWT, h: 'Bearer fake-abc', note: 'bearers of news' }), {
      data: '***',
      h: '***',
      note: 'bearers of news',
    });
    assert.equal(json(FAKE_JWT), '***');
    assert.deepEqual(json([FAKE_JWT]), ['***']);
  });

  it('keeps the bytes of a body in which nothing is masked', () => {
    for (const text of ['{ "id": 12345678901234567890, "price": 1.50, "a":{"a":":\\""} }', '[ 1.0 ]', ' {"password" : null} ']) {
      assert.equal(textToApiPayload(JSON_CT, text).jsonBody, text);
      assert.equal(textToApiPayload(undefined, text).jsonBody, text);
    }
  });

  it('writes the body out again when something is masked', () => {
    const text = '{ "price": 1.50, "password" : "fake\\"q", "a":1,"a":2 }';
    assert.equal(textToApiPayload(JSON_CT, text).jsonBody, '{"price":1.5,"password":"***","a":2}');
  });

  it('matches bracketed and dotted names by their parts', () => {
    assert.deepEqual(json({ 'user.password': 'fake', 'card[cvv]': '000' }), { 'user.password': '***', 'card[cvv]': '***' });
  });

  it('masks an unspecified content type that parses as JSON', () => {
    assert.equal(textToApiPayload(undefined, '{"token":"fake"}').jsonBody, '{"token":"***"}');
  });
});

/** Names are split into words; the last one or two decide. */
const MASKED = [
  'newPassword', 'confirm_password', 'currentPassword', 'sessionToken', 'x-api-key', 'X-Auth-Token', 'refresh-token',
  'apiKey', 'APIKey', 'user.password', 'password2', 'oauth2Token', 'passphrase', 'clientSecret', 'client_secret', 'otp',
  'pin', 'pinCode', 'pin_code', 'cvv', 'cvc', 'cookie', 'Set-Cookie', 'Proxy-Authorization', 'credential',
  'awsCredentials', 'signature', 'x-hub-signature', 'privateKey', 'ssh_private_key', 'accessKey', 'secretKey',
  'AWS_SECRET_ACCESS_KEY', 'sessionId', 'PHPSESSID_session_id', 'cardNumber', 'card number', 'jwt', 'JWT', 'apikey',
  'sid', 'user[password]', 'password[0]', 'secret[value]',
  // The password family anywhere in a name.
  'passwordConfirmation', 'password_confirmation', 'passwordRepeat', 'password_again', 'confirmPasswordInput',
  'passwdConfirm', 'pwdValue', 'passcodeEntry', 'passphraseBackup', 'password_reset_code', 'user[password_again]',
  // Written as one word.
  'sessionid', 'setcookie', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'clientsecret', 'privatekey',
  'cardnumber',
  // Any secret word or pair anywhere in a name.
  'tokenValue', 'tokenString', 'secretValue', 'secretName', 'apiKeyValue', 'apikeyValue', 'cookieHeader',
  'otpCode', 'pinNumber', 'cvvNumber', 'cvcCode', 'authorizationHeader', 'credentialJson', 'signatureValue',
  'jwtIssuer', 'privateKeyPem', 'accessKeyId', 'secretKeyBase', 'sessionIdValue', 'cardNumberLast4',
  // Plurals.
  'passwords', 'passwords[0]', 'tokens', 'secrets', 'cookies', 'credentials', 'apiKeys', 'api_keys', 'privateKeys',
  'cardNumbers', 'sessionIds', 'signatures', 'otps', 'pins', 'clientSecrets', 'refreshtokens',
  // One word with no separators, ending in a secret word.
  'newpassword', 'currentpassword', 'confirmpassword', 'userpassword', 'userpasswords', 'csrftoken', 'CSRFTOKEN',
  'csrfmiddlewaretoken', 'sessiontoken', 'authtoken', 'secretkey', 'accesskey', 'apisecret', 'xapikey', 'apikeys',
  'mypasswd', 'userpasscode', 'walletpassphrase', 'sessioncookie', 'appprivatekey', 'awssecretkey',
  'proxyauthorization', 'awscredential', 'hubsignature', 'usersessionid', 'JSESSIONID', 'PHPSESSID',
  // The same for each word of a name.
  'x-csrftoken', 'X-XSRF-TOKEN', 'X-CSRFToken', 'my_authtoken', 'x-userpassword', 'app.sharedsecrets',
  'connect.sid', 'user_sid', 'creditcard', 'creditcardnumber', 'newcardnumber', 'cardno', 'card_no', 'cardNo',
  'credit_card', 'userCreditCard',
  'passwordResetUrl', 'tokenUrl', 'token_endpoint', 'secretEndpoint',
];
const KEPT = [
  'topt', 'tokenizer', 'passwordpolicy', 'tokenexpiresat', 'primarykey', 'publickey', 'turkey', 'hotpin', 'mycvv',
  'secretaries',
  'keys', 'ids', 'numbers', 'sessions', 'tokenTypes_count', 'passwordsCount', 'secretsEnabled', 'status', 'access',
  'tokenType', 'tokenCount', 'passwordless', 'passwordPolicy', 'pinned', 'secretary', 'keyboard', 'monkey',
  'cookieConsent', 'key', 'primaryKey', 'publicKey', 'session', 'id', 'userId', 'cardHolder', 'number', 'code',
  'zipCode', 'passwordRules', 'passwordLength', 'password_strength', 'passwordHint', 'passwordType',
  'passwordChanged', 'passwordChangedAt', 'password_changed_at', 'passwordExpires', 'passwordExpiry',
  'passwordExpiresAt', 'passwordRequired', 'passwordEnabled', 'passwordReset', 'passwordCount',
  'spin', 'opinion', 'aside', 'sidebar', 'user.name', 'items[0]',
  // A describing last word: it is about a secret and does not hold one.
  'tokenPolicy', 'tokenRules', 'tokenLength', 'tokenStrength', 'tokenHint', 'tokenChanged', 'tokenIssuedAt',
  'tokenExpiresAt', 'tokenExpires', 'tokenExpiry', 'tokenTtl', 'tokenLifetime', 'otpRequired',
  'secretRotationEnabled', 'tokenReset', 'tokenFormat', 'tokenKind', 'apiKeyType',
  'signatureRequired',
];

describe('matching names by their words', () => {
  for (const [names, expected] of [[MASKED, '***'], [KEPT, 'fake-value']]) {
    const verb = expected === '***' ? 'masks' : 'keeps';

    it(`${verb} them in JSON at any depth`, () => {
      for (const name of names) {
        assert.deepEqual(json({ a: [{ [name]: 'fake-value' }] }), { a: [{ [name]: expected }] }, name);
      }
    });

    it(`${verb} them in form and multipart fields and in query parameters`, async () => {
      for (const name of names) {
        const encoded = `${encodeURIComponent(name)}=fake-value`;
        assert.equal(textToApiPayload(FORM_CT, encoded).formFields[name], expected, `form ${name}`);
        const form = new FormData();
        form.append(name, 'fake-value');
        const call = { urlOrRequest: '/a', options: { form }, startedAtMillis: 0 };
        assert.equal(buildRequestPayload(call).formFields[name], expected, `multipart ${name}`);
        assert.equal(maskedTarget(`https://x.test/a?${encoded}`).queryParams[name], expected, `query ${name}`);
      }
    });
  }

  it('drops an unparseable body that names one, and keeps one that does not', () => {
    for (const name of ['newPassword', 'X-Auth-Token', 'password2', 'pin_code']) {
      omitted(textToApiPayload('application/xml', `<a ${name}="fake">`), 'application/xml');
    }
    const kept = '<a tokenType="x" passwordPolicy="y" cookieConsent="z" keyboard="k">';
    assert.equal(textToApiPayload('application/xml', kept).xmlBody, kept);
  });
});

describe('extra names', () => {
  afterEach(() => delete process.env.TESTCHIMP_API_COVERAGE_MASK_FIELDS);

  it('come from TESTCHIMP_API_COVERAGE_MASK_FIELDS', () => {
    process.env.TESTCHIMP_API_COVERAGE_MASK_FIELDS = ' Tax_File-Number , ssn,';
    assert.deepEqual(json({ taxFileNumber: '000', SSN: 1, tax: 'x', password: 'fake' }), {
      taxFileNumber: '***',
      SSN: 0,
      tax: 'x',
      password: '***',
    });
  });
});

describe('masking form bodies', () => {
  it('masks fields by name and value', () => {
    const p = textToApiPayload(FORM_CT, `user=a&password=fake&user%5Bpin%5D=1&x=${FAKE_JWT}&tokenType=b`);
    assert.deepEqual(p.formFields, { user: 'a', password: '***', 'user[pin]': '***', x: '***', tokenType: 'b' });
  });

  it('drops a form that is not really a form and names a secret', () => {
    omitted(textToApiPayload(FORM_CT, '{"password":"fake"}'), FORM_CT);
    omitted(textToApiPayload(FORM_CT, FAKE_JWT), FORM_CT);
  });

  it('drops a form whose cut field mentions a secret', () => {
    omitted(textToApiPayload(FORM_CT, `blob=password fake ${'a'.repeat(PAYLOAD_MAX)}`), FORM_CT);
    const long = textToApiPayload(FORM_CT, `note=${'a'.repeat(PAYLOAD_MAX + 10)}&password=fake`);
    assert.equal(long.formFields.note.length, PAYLOAD_MAX);
    assert.equal(long.formFields.password, '***');
  });
});

describe('bodies that cannot be parsed, or are cut', () => {
  const big = 'a'.repeat(PAYLOAD_MAX);

  it('are dropped when they name a secret or carry a token', () => {
    for (const [ct, text] of [
      [JSON_CT, '{"password":"fake",'],
      [JSON_CT, ")]}'\n{\"client_secret\":\"fake\"}"],
      [JSON_CT, '{"pass\\u0077ord":"fake",'],
      [JSON_CT, `garbage ${FAKE_JWT}`],
      [JSON_CT, 'garbage Bearer fake-abcdef'],
      ['application/xml', '<a><password>fake</password></a>'],
      ['text/xml', '<a apiKey="fake"/>'],
    ]) {
      omitted(textToApiPayload(ct, text), ct);
    }
  });

  it('are kept when they do not and are within the size limit', () => {
    assert.equal(textToApiPayload(JSON_CT, '{"tokenType":"a",').jsonBody, '{"tokenType":"a",');
    assert.equal(textToApiPayload('application/xml', '<a><pinned>1</pinned></a>').xmlBody, '<a><pinned>1</pinned></a>');
    assert.equal(textToApiPayload(JSON_CT, JSON.stringify({ big })).jsonBody.length, PAYLOAD_MAX);
    assert.equal(textToApiPayload('text/plain', 'password=fake'), undefined);
  });
});

describe('every captured call', () => {
  const secrets = /fake-pw|fake-q|fake-resp|eyJmYWtl/;

  function response({ url, post, reqCt, body }) {
    const request = {
      url: () => url,
      method: () => 'POST',
      resourceType: () => 'fetch',
      headers: () => ({ 'content-type': reqCt, authorization: 'Bearer fake-q', cookie: 'sid=fake-q' }),
      postData: () => post,
    };
    return {
      request: () => request,
      status: () => 200,
      headers: () => ({ 'content-type': JSON_CT, 'set-cookie': 'sid=fake-resp' }),
      text: async () => body,
    };
  }

  it('from a page: query, path, request and response', async () => {
    const handlers = {};
    const page = { on: (e, f) => (handlers[e] = f) };
    attachApiCoverageCapture(page);
    handlers.response(
      response({
        url: `https://x.test/reset/${FAKE_JWT}?access_token=fake-q&page=2&code=${FAKE_JWT}`,
        post: '{"password":"fake-pw"}',
        reqCt: JSON_CT,
        body: '{"refresh_token":"fake-resp","ok":true}',
      }),
    );
    const [i] = await drainApiCoverageInteractions(page);
    assert.equal(i.endpoint, '/reset/***');
    assert.deepEqual(i.queryParams, { access_token: '***', page: '2', code: '***' });
    assert.equal(i.requestPayload.jsonBody, '{"password":"***"}');
    assert.equal(i.responsePayload.jsonBody, '{"refresh_token":"***","ok":true}');
    assert.doesNotMatch(JSON.stringify(i), secrets);
  });

  it('from the API client: data object, form and response', async () => {
    const call = (options) => buildRequestPayload({ urlOrRequest: '/a', options, startedAtMillis: 0 });
    assert.equal(call({ data: { password: 'fake-pw', n: 1 } }).jsonBody, '{"password":"***","n":1}');
    assert.equal(call({ data: Buffer.from('{"token":"fake-pw"}'), headers: { 'content-type': JSON_CT } }).jsonBody, '{"token":"***"}');
    assert.deepEqual(call({ form: { password: 'fake-pw', pin: 12, user: 'a' } }).formFields, {
      password: '***',
      pin: '***',
      user: 'a',
    });
    const form = new FormData();
    form.append('client_secret', 'fake-pw');
    assert.deepEqual(call({ form }).formFields, { client_secret: '***' });
    assert.equal(call({ multipart: { password: 'fake-pw' } }).kind, 'OMITTED');

    const recorder = new ApiRequestRecorder({ urlRegex: null, capturePayloads: true });
    await recorder.record(
      { urlOrRequest: '/a', options: { data: { password: 'fake-pw' } }, startedAtMillis: Date.now() },
      {
        url: () => `https://x.test/a/${FAKE_JWT}?token=fake-q`,
        status: () => 200,
        headers: () => ({ 'content-type': JSON_CT }),
        text: async () => '{"sessionId":"fake-resp"}',
      },
    );
    const [i] = await recorder.finish(100);
    assert.equal(i.endpoint, '/a/***');
    assert.doesNotMatch(JSON.stringify(i), secrets);
  });

  it('gives the same schema coverage as before masking', () => {
    const body = { auth: { password: 'fake', otp: 123456 }, items: [{ token: 'fake', kind: 'A' }], cookie: { a: [null] } };
    assert.deepEqual(shape(json(body)), shape(body));
    const form = textToApiPayload(FORM_CT, 'password=fake&kind=A');
    assert.deepEqual(Object.keys(form.formFields), ['password', 'kind']);
  });

  it('never logs a value', () => {
    const lines = [];
    const originals = ['log', 'warn', 'error', 'debug', 'info'].map((k) => [k, console[k]]);
    originals.forEach(([k]) => (console[k] = (...a) => lines.push(a.join(' '))));
    try {
      textToApiPayload(JSON_CT, '{"password":"fake-pw"}');
      textToApiPayload(JSON_CT, '{"password":"fake-pw",');
      textToApiPayload(FORM_CT, 'password=fake-pw');
    } finally {
      originals.forEach(([k, f]) => (console[k] = f));
    }
    assert.deepEqual(lines, []);
  });
});

describe('secrets the re-review found', () => {
  const sent = (text) => textToApiPayload(JSON_CT, text).jsonBody;

  it('are not sent in an earlier copy of a repeated key', () => {
    assert.equal(sent('{"token":"LEAK","token":null}'), '{"token":null}');
    assert.equal(sent('{"a":{"password":"LEAK"},"a":1}'), '{"a":1}');
    assert.equal(sent('[{"b": {"x":"LEAK", "\\u0078":2}}]'), '[{"b":{"x":2}}]');
  });

  it('are masked inside a longer string, whatever the body size', () => {
    const value = {
      url: `https://x.test/?t=${FAKE_JWT}&n=1`,
      curl: "curl -H 'X: Bearer x' https://x.test",
      both: `sent bearer ${FAKE_JWT}, then ${FAKE_JWT}`,
      after: `x eyJx..${FAKE_JWT}`,
    };
    const masked = {
      url: 'https://x.test/?t=***&n=1',
      curl: "curl -H 'X: Bearer ***' https://x.test",
      both: 'sent bearer ***, then ***',
      after: 'x eyJx..***',
    };
    assert.deepEqual(json(value), masked);
    const large = sent(JSON.stringify({ ...value, big: 'a'.repeat(PAYLOAD_MAX) }));
    assert.ok(large.startsWith(JSON.stringify(masked).slice(0, -1)), large.slice(0, 300));
    const form = textToApiPayload(FORM_CT, new URLSearchParams(value).toString());
    assert.deepEqual(form.formFields, masked);
    assert.equal(maskedTarget(`https://x.test/a?next=${encodeURIComponent(value.url)}`).queryParams.next, masked.url);
  });

  it('are masked in a value that is cut', () => {
    const pad = 'a '.repeat(PAYLOAD_MAX / 2 - 10);
    const form = textToApiPayload(FORM_CT, new URLSearchParams({ note: pad + FAKE_JWT, b: 'eyJjdXQ', c: 'Bearer' + ' cut' }).toString());
    assert.doesNotMatch(JSON.stringify(form), /eyJ|cut/);
    const long = textToApiPayload(FORM_CT, `password=${'fake'.repeat(PAYLOAD_MAX)}`);
    assert.equal(long.formFields.password, '***');
    assert.deepEqual(json({ a: 'eyJjdXQ', b: 'eyJjdXQub2Zm.eyJ', c: 'Bearer cut' }), { a: '***', b: '***', c: '***' });
    for (const text of ['{"data":"eyJjdXQ', '{"data":"Bearer x']) omitted(textToApiPayload(JSON_CT, text), JSON_CT);
  });
});

describe('secrets held in string values', () => {
  const cases = {
    log: 'login password=LEAK',
    colon: "Authorization: Basic LEAK",
    encoded: 'next=%22client_secret%22%3A%22LEAK%22',
    pair: 'x-api-key = LEAK',
    plural: 'tokens: LEAK',
    escaped: '{\\"password\\":\\"LEAK',
    short: 'user=a&pin=LEAK',
    camel: 'userPin=LEAK',
    connection: 'Server=a;Oldpwd=LEAK',
    cut: '%20eyJLEAK',
    plus: '+Bearer+LEAK',
  };
  const inPlace = {
    tab: ['sent Bearer\tLEAK.', 'sent Bearer\t***'],
    percent: ['q=Bearer%20LEAK&n=1', 'q=Bearer%20***&n=1'],
    plussed: ['q=Bearer+LEAK&n=1', 'q=Bearer+***&n=1'],
  };
  const kept = ['spin=1 topt: 2 inside: 3', 'tokenType=a passwordPolicy: b', 'the password is required', 'at 12:30', '[1:2'];
  const big = 'a'.repeat(PAYLOAD_MAX);
  const bodies = (value) => {
    const small = json(value);
    const cut = textToApiPayload(JSON_CT, JSON.stringify({ ...value, big })).jsonBody;
    assert.ok(cut.startsWith(JSON.stringify(small).slice(0, -1)), cut.slice(0, 300));
    return small;
  };

  it('mask the whole value when a secret word is assigned in it, at any body size', () => {
    const expected = Object.fromEntries(Object.keys(cases).map((k) => [k, '***']));
    assert.deepEqual(bodies(cases), expected);
    assert.deepEqual(textToApiPayload(FORM_CT, new URLSearchParams(cases).toString()).formFields, expected);
    for (const value of Object.values(cases)) {
      assert.equal(maskedTarget(`https://x.test/a?q=${encodeURIComponent(value)}`).queryParams.q, '***', value);
    }
  });

  it('mask an encoded or tabbed bearer token where it stands', () => {
    const value = Object.fromEntries(Object.entries(inPlace).map(([k, v]) => [k, v[0]]));
    assert.deepEqual(bodies(value), Object.fromEntries(Object.entries(inPlace).map(([k, v]) => [k, v[1]])));
  });

  it('keep text that assigns no secret', () => {
    assert.deepEqual(json(kept), kept);
  });

  it('mask JSON held in a string by walking it, three deep', () => {
    const wrap = (value) => JSON.stringify({ n: 1, payload: value });
    const one = bodies({ payload: '{"password":"LEAK","keep":"me"}' });
    assert.equal(one.payload, '{"password":"***","keep":"me"}');
    assert.equal(json({ a: wrap(wrap('{"password":"LEAK"}')) }).a, wrap(wrap('{"password":"***"}')));
    assert.doesNotMatch(JSON.stringify(json({ a: wrap(wrap(wrap('{"password":"LEAK"}'))) })), /LEAK/);
    assert.equal(json({ a: ' { "keep" : 1.50 } ' }).a, ' { "keep" : 1.50 } ');
    assert.equal(json({ a: '{"token":"LEAK","token":null}' }).a, '{"token":null}');
    const form = textToApiPayload(FORM_CT, new URLSearchParams({ data: '[{"otp":1}]' }).toString());
    assert.equal(form.formFields.data, '[{"otp":0}]');
  });

  it('drop an unparseable body that holds one', () => {
    for (const text of ['{"a":"Bearer%20LEAK', '{"a":"Bearer+LEAK', '{"a":"Oldpwd=LEAK', '{"a":"%20eyJLEAK']) {
      omitted(textToApiPayload(JSON_CT, text), JSON_CT);
    }
  });
});

describe('a secret named beside its value', () => {
  const big = 'a'.repeat(PAYLOAD_MAX);

  it('is masked, at any body size', () => {
    const body = { name: 'password', value: 'LEAK' };
    assert.deepEqual(json(body), { name: 'password', value: '***' });
    const cut = textToApiPayload(JSON_CT, JSON.stringify({ ...body, big })).jsonBody;
    assert.match(cut, /^\{"name":"password","value":"\*\*\*"/);
  });

  it('is masked in a header list, and others are kept', () => {
    const headers = [
      { name: 'Cookie', value: 'LEAK' },
      { Name: 'X-Api-Key', Value: 'LEAK' },
      { name: 'accept', value: 'text/html' },
    ];
    assert.deepEqual(json({ log: { headers } }).log.headers, [
      { name: 'Cookie', value: '***' },
      { Name: 'X-Api-Key', Value: '***' },
      { name: 'accept', value: 'text/html' },
    ]);
  });

  it('works for every naming and value key, keeping types', () => {
    for (const naming of ['name', 'key', 'field', 'param', 'parameter', 'header', 'label']) {
      for (const held of ['value', 'val', 'values', 'content', 'data', 'text']) {
        const masked = json({ [held]: 'LEAK', [naming]: 'sessionToken' });
        assert.deepEqual(masked, { [held]: '***', [naming]: 'sessionToken' }, `${naming} ${held}`);
      }
    }
    assert.deepEqual(json({ key: 'pin', values: [1, 'LEAK'], id: 2 }), { key: 'pin', values: [0, '***'], id: 2 });
    const kept = { name: 'tokenType', value: 'a', label: 7, data: 'b' };
    assert.deepEqual(json(kept), kept);
  });
});

describe('the whole name before an assignment decides', () => {
  const masked = [
    'a&password_confirmation=LEAK', 'a&password2=LEAK', 'a&user[password]=LEAK', 'tokenValue: LEAK', 'a&pin_code=LEAK',
    'user%5Bpassword%5D=LEAK', '%3Dpin_code%3DLEAK',
  ];
  const kept = [
    'a&password_confirmation_required=1', 'a&password2Hint=b', 'a&user[passwordPolicy]=c', 'tokenType: d',
    'a&spin_code=1', 'spin=1',
  ];

  it('masks the five names the re-review found, and keeps their counterparts', () => {
    assert.deepEqual(json(masked), masked.map(() => '***'));
    assert.deepEqual(json(kept), kept);
    for (const value of masked) {
      omitted(textToApiPayload('application/xml', `<a>${value}</a>`), 'application/xml');
    }
  });
});

describe('extra names inside strings and pairs', () => {
  afterEach(() => delete process.env.TESTCHIMP_API_COVERAGE_MASK_FIELDS);

  it('are masked like built-in names, at any body size', () => {
    process.env.TESTCHIMP_API_COVERAGE_MASK_FIELDS = 'ssn,Tax_File-Number';
    const body = {
      a: 'ssn=LEAK',
      b: 'login ssn: LEAK',
      c: 'x&user[ssn]=LEAK',
      d: 'tax_file_number=LEAK',
      e: '%22taxFileNumber%22%3A%22LEAK',
      headers: [{ name: 'SSN', value: 'LEAK' }],
      kept: 'ssnType=a',
    };
    const expected = { a: '***', b: '***', c: '***', d: '***', e: '***', headers: [{ name: 'SSN', value: '***' }], kept: 'ssnType=a' };
    for (const size of [10 * 1024, 100 * 1024]) {
      const sent = textToApiPayload(JSON_CT, JSON.stringify({ ...body, big: 'a'.repeat(size) })).jsonBody;
      assert.ok(sent.startsWith(JSON.stringify(expected).slice(0, -1)), `${size}: ${sent.slice(0, 300)}`);
    }
    omitted(textToApiPayload('application/xml', '<a>ssn=LEAK</a>'), 'application/xml');
  });
});
