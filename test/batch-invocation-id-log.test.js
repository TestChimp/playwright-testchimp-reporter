const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const reporterPath = path.join(__dirname, '..', 'dist', 'testchimp-reporter.js');

describe('end of run output', () => {
  for (const [name, complete] of [
    ['the server returns no view url', async () => ({ materialized: true })],
    ['completing the batch fails', async () => { throw new Error('offline'); }],
  ]) {
    it(`prints the batch invocation id when ${name}`, async (t) => {
      process.env.TESTCHIMP_API_KEY = 'test-key-not-secret';
      process.env.TESTCHIMP_BACKEND_URL = 'https://example.testchimp.invalid';
      delete process.env.TESTCHIMP_EXECUTION_MODE;
      process.env.TESTCHIMP_BATCH_INVOCATION_ID = 'batch-123';
      const lines = [];
      t.mock.method(console, 'log', (line) => lines.push(String(line)));
      t.mock.method(console, 'error', () => {});

      const { TestChimpReporter } = require(reporterPath);
      const reporter = new TestChimpReporter({ executionMode: 'ci', testsFolder: 'tests' });
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-batch-log-'));
      await reporter.onBegin({ rootDir, projects: [] }, { tests: [], suites: [], allTests: () => [] });
      reporter.apiClient = { getBaseUrl: () => 'https://example.testchimp.invalid', completeBatchInvocation: complete };
      await reporter.onEnd({ status: 'passed' });
      delete process.env.TESTCHIMP_BATCH_INVOCATION_ID;

      assert.ok(lines.includes('[TestChimp] Batch invocation id: batch-123'), lines.join('\n'));
    });
  }
});
