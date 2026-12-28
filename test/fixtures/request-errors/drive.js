// Drives the reporter through every path that sends a request, in its own process, so the parent test
// reads exactly what a CI log would hold. Only ever given 127.0.0.1 URLs and a placeholder key.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dist = path.join(__dirname, '..', '..', '..', 'dist');
const { TestChimpReporter } = require(path.join(dist, 'testchimp-reporter.js'));

const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-request-errors-'));
const file = path.join(rootDir, 'tests', 'e2e', 'sample.spec.js');
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, '// fixture');
fs.writeFileSync(
  path.join(rootDir, 'manifest.json'),
  JSON.stringify([{ jobId: 'job-1', folderPath: ['e2e'], fileName: 'sample.spec.js', suitePath: [], testName: 'sample test' }])
);
process.env.TESTCHIMP_JOB_MANIFEST_PATH = path.join(rootDir, 'manifest.json');

const project = { name: 'chromium', use: {} };
const root = { type: 'suite', title: '', parent: undefined, project: () => project };
const describeSuite = { type: 'describe', title: '', parent: root, project: () => undefined };
const testCase = {
  id: 'test-1',
  title: 'sample test',
  retries: 0,
  annotations: [],
  location: { file, line: 1, column: 1 },
  titlePath: () => ['sample.spec.js', 'sample test'],
  parent: describeSuite,
};

const attach = (name, contentType, body) => ({ name, contentType, body: Buffer.from(body) });
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const attachments = [
  attach('testchimp-api-coverage', 'application/json', JSON.stringify([{ url: 'http://app.local/a', method: 'GET' }])),
  attach('testchimp-feature-flags', 'application/json', JSON.stringify({ evaluations: [{ flagKey: 'f', variantKey: 'v' }] })),
];
// Attachment uploads have a fixed two minute timeout, so the hanging server case leaves them out.
if (!process.env.DRIVE_NO_UPLOADS) {
  attachments.push(
    attach('screenshot', 'image/png', png),
    attach('trace', 'application/zip', 'trace'),
    attach('video', 'video/webm', 'video')
  );
}

(async () => {
  const reporter = new TestChimpReporter({ testsFolder: 'tests', verbose: true });
  await reporter.onBegin({ rootDir, projects: [] }, { title: '', tests: [], suites: [], allTests: () => [] });
  const result = {
    status: 'failed',
    duration: 10,
    retry: 0,
    startTime: new Date(),
    errors: [],
    error: { message: 'boom' },
    attachments,
    steps: [],
    annotations: [],
  };
  const step = { category: 'test.step', title: 'a step', startTime: new Date(), duration: 1, titlePath: () => ['a step'] };
  reporter.onTestBegin(testCase, result);
  reporter.onStepBegin?.(testCase, result, step);
  reporter.onStepEnd(testCase, result, step);
  await reporter.onTestEnd(testCase, result);
  await reporter.onEnd({ status: 'failed' });
  process.exit(0);
})();
