const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { findLoginSession } = require('../dist/testchimp-auth');
const { TestChimpApiClient } = require('../dist/api-client');

async function withServer(run) {
  const state = { refreshes: 0, reject: false, requests: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(value));
      };
      if (req.url === '/token') {
        if (state.reject) return send(400, { error: 'invalid_grant' });
        state.refreshes++;
        return send(200, { access_token: `access-${state.refreshes + 1}`, refresh_token: `refresh-${state.refreshes + 1}`, expires_in: 1800 });
      }
      state.requests.push({ url: req.url, headers: req.headers });
      send(200, {});
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(url, state);
  } finally {
    server.close();
  }
}

/** A repo with project.json and a home with the login file `testchimp login` writes. */
function setup(url, { expired = false, login = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-repo-'));
  fs.mkdirSync(path.join(repo, '.testchimp'));
  fs.writeFileSync(path.join(repo, '.testchimp', 'project.json'), JSON.stringify({ projectId: 'p-1', backendUrl: url }));
  if (login) {
    const record = { clientId: 'testchimp-cli', tokenEndpoint: `${url}/token`, accessToken: 'access-1', expiresAtMs: Date.now() + (expired ? -1 : 1_800_000), refreshToken: 'refresh-1', refreshTokenStore: 'file', hosts: [url] };
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ version: 1, logins: { [url]: record } }), { mode: 0o600 });
  }
  return { repo, env: { TESTCHIMP_HOME: home }, home };
}

test('no login session without a login', async () => {
  await withServer(async (url) => {
    const { repo, env } = setup(url, { login: false });
    assert.equal(findLoginSession(repo, env), null);
  });
});

test('a login session names the user and the project', async () => {
  await withServer(async (url) => {
    const { repo, env } = setup(url);
    const session = findLoginSession(path.join(repo, 'tests'), env);
    assert.equal(session.projectId, 'p-1');
    assert.deepEqual(await session.headers(`${url}/x`), { Authorization: 'Bearer access-1', 'TestChimp-Project-Id': 'p-1' });
  });
});

test('parallel callers refresh an expired token once and save the new one', async () => {
  await withServer(async (url, state) => {
    const { repo, env, home } = setup(url, { expired: true });
    const session = findLoginSession(repo, env);
    const all = await Promise.all(Array.from({ length: 8 }, () => session.headers(url)));
    assert.equal(state.refreshes, 1);
    assert.ok(all.every((h) => h.Authorization === 'Bearer access-2'));
    assert.match(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'), /refresh-2/);
  });
});

test('the token is never sent to an unapproved host', async () => {
  await withServer(async (url) => {
    const { repo, env } = setup(url);
    await assert.rejects(findLoginSession(repo, env).headers('https://attacker.example/x'), /not approved/);
  });
});

test('a refused refresh asks for a new login', async () => {
  await withServer(async (url, state) => {
    const { repo, env } = setup(url, { expired: true });
    state.reject = true;
    await assert.rejects(findLoginSession(repo, env).headers(url), /testchimp login/);
  });
});

test('the API client sends the login instead of a key', async () => {
  await withServer(async (url, state) => {
    const { repo, env } = setup(url);
    const client = new TestChimpApiClient(url, '', 'p-1', false, findLoginSession(repo, env));
    await client.client.post('/probe', {});
    const { headers } = state.requests.at(-1);
    assert.equal(headers.authorization, 'Bearer access-1');
    assert.equal(headers['testchimp-project-id'], 'p-1');
    assert.equal(headers['testchimp-api-key'], undefined);
  });
});

test('the API client still sends a key when given one', async () => {
  await withServer(async (url, state) => {
    const client = new TestChimpApiClient(url, 'ci-key', 'p-1');
    await client.client.post('/probe', {});
    const { headers } = state.requests.at(-1);
    assert.equal(headers['testchimp-api-key'], 'ci-key');
    assert.equal(headers.authorization, undefined);
  });
});
