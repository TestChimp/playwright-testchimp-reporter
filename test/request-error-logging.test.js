const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const KEY = 'SENTINEL-KEY-4f1c9b7e';
const driver = path.join(__dirname, 'fixtures', 'request-errors', 'drive.js');

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const okBody = { jobId: 'exec-1', testFound: true, gcpPath: 'gs://x/y' };

/** How each way of failing answers a request. `refused` has no server at all. */
const failures = {
  refused: null,
  401: (req, res) => json(res, 401, { message: 'bad key' }),
  500: (req, res) => json(res, 500, { message: 'boom' }),
  timeout: () => {},
  'attachment upload': (req, res) =>
    req.url.includes('upload_attachment') ? req.socket.destroy() : json(res, 200, okBody),
};

const modes = {
  ci: { TESTCHIMP_EXECUTION_MODE: 'ci', TESTCHIMP_SMART_SMOKE_ENABLED: '1', EXPLORECHIMP_ENABLED: 'true' },
  platform: { TESTCHIMP_EXECUTION_MODE: 'platform', TESTCHIMP_PLATFORM_STEP_END_ENABLED: 'true', EXPLORECHIMP_ENABLED: 'true' },
  repair: { TESTCHIMP_EXECUTION_MODE: 'repair', TESTCHIMP_REPAIR_JOB_ID: 'job-1' },
};

async function run(handler, env) {
  const server = http.createServer((req, res) => {
    req.resume();
    (handler || (() => {}))(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  if (!handler) await new Promise((resolve) => server.close(resolve));
  const childEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(TESTCHIMP|EXPLORECHIMP)_/.test(k))
  );
  Object.assign(childEnv, env, {
    TESTCHIMP_API_KEY: KEY,
    TESTCHIMP_BACKEND_URL: url,
    TESTCHIMP_INGRESS_URL: url,
    TESTCHIMP_PLATFORM_BACKEND_URL: url,
    TESTCHIMP_ENABLE_CODE_COVERAGE: '0',
  });
  let output = '';
  const child = spawn(process.execPath, [driver], { env: childEnv });
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(killer);
  server.closeAllConnections();
  server.close();
  assert.equal(code, 0, `driver exited with ${code}:\n${output.slice(-3000)}`);
  return output;
}

describe('a failed request logs its status and message only', () => {
  for (const [failure, handler] of Object.entries(failures)) {
    for (const [mode, env] of Object.entries(modes)) {
      it(`${failure}, ${mode} mode`, async () => {
        const output = await run(handler, {
          ...env,
          ...(failure === 'timeout'
            ? { DRIVE_NO_UPLOADS: '1', TESTCHIMP_REQUEST_TIMEOUT_MS: '200', TESTCHIMP_LONG_REQUEST_TIMEOUT_MS: '200' }
            : {}),
        });
        const leaked = output.split('\n').filter((line) => line.includes(KEY));
        assert.equal(leaked.length, 0, `${leaked.length} line(s) hold request details`);
        // The run did reach the failing calls, and still says what went wrong.
        const expected = { refused: /ECONNREFUSED/, 401: /401/, 500: /500/, timeout: /timeout/, 'attachment upload': null }[failure];
        if (expected) assert.match(output, expected);
        else if (mode !== 'repair') assert.match(output, /upload_attachment error/);
      });
    }
  }
});
