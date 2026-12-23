const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { findLoginSession } = require('@testchimp/auth');
const { TestChimpApiClient } = require('../dist/api-client');

async function withServer(run) {
  const state = { requests: [] };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const send = (status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(value));
      };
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
function setup(url) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-home-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-repo-'));
  fs.mkdirSync(path.join(repo, '.testchimp'));
  fs.writeFileSync(path.join(repo, '.testchimp', 'project.json'), JSON.stringify({ projectId: 'p-1', backendUrl: url }));
  const record = { clientId: 'testchimp-cli', tokenEndpoint: `${url}/token`, accessToken: 'access-1', expiresAtMs: Date.now() + 1_800_000, refreshToken: 'refresh-1', refreshTokenStore: 'file', hosts: [url] };
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ version: 1, logins: { [url]: record } }), { mode: 0o600 });
  return { repo, env: { TESTCHIMP_HOME: home }, home };
}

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
