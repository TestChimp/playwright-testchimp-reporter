const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const reporterPath = path.join(__dirname, '..', 'dist', 'testchimp-reporter.js');

/** 1x1 PNG */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function makeTestCase(overrides = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-reporter-'));
  const file = path.join(rootDir, 'tests', 'e2e', 'sample.spec.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '// fixture');
  const project = { name: 'chromium', use: {} };
  // Every Suite in the chain must implement project(); describe returns undefined, root returns project.
  const rootSuite = {
    type: 'suite',
    title: '',
    parent: undefined,
    project: () => project,
  };
  const describeSuite = {
    type: 'describe',
    title: '',
    parent: rootSuite,
    project: () => undefined,
  };
  return {
    id: overrides.id || 'test-id-1',
    title: overrides.title || 'sample test',
    retries: 0,
    location: { file, line: 1, column: 1 },
    titlePath: () => ['sample.spec.js', overrides.title || 'sample test'],
    parent: describeSuite,
    annotations: [],
    _rootDir: rootDir,
  };
}

function makeResult(status, screenshotPath) {
  return {
    status,
    duration: 10,
    retry: 0,
    startTime: new Date(),
    errors: [],
    error: status === 'failed' ? { message: 'boom' } : undefined,
    attachments: screenshotPath
      ? [
          {
            name: 'screenshot',
            contentType: 'image/png',
            path: screenshotPath,
          },
        ]
      : [],
    steps: [],
    annotations: [],
  };
}

describe('CI ingest drained by onEnd (Playwright fire-and-forget onTestEnd)', () => {
  const savedEnv = {};
  const envKeys = [
    'TESTCHIMP_API_KEY',
    'TESTCHIMP_BACKEND_URL',
    'TESTCHIMP_EXECUTION_MODE',
    'TESTCHIMP_TEST_RUN_ID',
    'EXPLORECHIMP_ENABLED',
  ];

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
    process.env.TESTCHIMP_API_KEY = 'test-key-not-secret';
    process.env.TESTCHIMP_BACKEND_URL = 'https://example.testchimp.invalid';
    delete process.env.TESTCHIMP_EXECUTION_MODE;
    delete process.env.TESTCHIMP_TEST_RUN_ID;
    delete process.env.EXPLORECHIMP_ENABLED;
    delete require.cache[require.resolve(reporterPath)];
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('awaits slow screenshot upload + ingest before completeBatchInvocation when onTestEnd is not awaited', async () => {
    const { TestChimpReporter } = require(reporterPath);
    const test = makeTestCase();
    const screenshotPath = path.join(test._rootDir, 'fail.png');
    fs.writeFileSync(screenshotPath, TINY_PNG);

    const order = [];
    let ingestedReport;
    let completedBatch;
    let resolveUpload;
    const uploadStarted = new Promise((r) => {
      resolveUpload = r;
    });

    const reporter = new TestChimpReporter({
      executionMode: 'ci',
      captureScreenshots: true,
      verbose: false,
      testsFolder: 'tests',
    });

    const suite = {
      tests: [test],
      suites: [],
    };
    const config = {
      rootDir: test._rootDir,
      projects: [],
    };

    reporter.onBegin(config, suite);
    assert.equal(reporter.isEnabled, true);

    // Replace live HTTP client with a slow upload + ordered ingest/completeBatch.
    const mockClient = {
      getBaseUrl: () => 'https://example.testchimp.invalid',
      uploadAttachment: async () => {
        order.push('upload_start');
        resolveUpload();
        await new Promise((r) => setTimeout(r, 80));
        order.push('upload_done');
        return { gcpPath: 'gs://bucket/shot.jpg' };
      },
      ingestExecutionReport: async (report) => {
        ingestedReport = report;
        order.push('ingest');
        return { jobId: 'job-1', testFound: true };
      },
      completeBatchInvocation: async (body) => {
        completedBatch = body;
        order.push('complete_batch');
        return { materialized: true };
      },
    };
    reporter.apiClient = mockClient;

    // Seed a step so screenshot attach has a target (failing or last-step fallback).
    reporter.onTestBegin(test, makeResult('passed'));
    const testKey = `${test.id}_attempt_0`;
    const execution = reporter.testExecutions.get(testKey);
    assert.ok(execution);
    execution.steps.push({
      stepId: 'step_1',
      description: 'expect visible',
      status: 2, // FAILURE_STEP_EXECUTION-ish; numeric ok for attach filter
      screenshotPath: undefined,
    });
    // Force FAILURE status enum value used by attachScreenshotsToFailingSteps
    const { StepExecutionStatus } = require(path.join(__dirname, '..', 'dist', 'types.js'));
    execution.steps[0].status = StepExecutionStatus.FAILURE_STEP_EXECUTION;

    const result = makeResult('failed', screenshotPath);

    // Simulate Playwright V2: fire-and-forget onTestEnd (do not await).
    reporter.onTestEnd(test, result);
    await uploadStarted;
    assert.ok(order.includes('upload_start'));
    assert.ok(!order.includes('ingest'), 'ingest must not finish before onEnd drains');

    await reporter.onEnd({ status: 'failed' });

    assert.deepEqual(
      order.filter((x) => x === 'upload_start' || x === 'upload_done' || x === 'ingest' || x === 'complete_batch'),
      ['upload_start', 'upload_done', 'ingest', 'complete_batch']
    );
    assert.equal(ingestedReport.durationMs, result.duration);
    assert.equal(completedBatch.testRunId, undefined);

    const fallbackExecution = { ...execution, startedAt: Date.now() - 123 };
    const fallbackReport = reporter.buildReport(
      test,
      { ...result, duration: undefined },
      fallbackExecution
    );
    assert.equal(
      fallbackReport.durationMs,
      fallbackReport.completedAtMillis - fallbackReport.startedAtMillis
    );
  });

  it('forwards TESTCHIMP_TEST_RUN_ID on batch completion with env precedence', async () => {
    process.env.TESTCHIMP_TEST_RUN_ID = 'run-from-env';
    const { TestChimpReporter } = require(reporterPath);
    const test = makeTestCase({ id: 'named-test-run' });
    const reporter = new TestChimpReporter({
      executionMode: 'ci',
      captureScreenshots: false,
      testsFolder: 'tests',
      testRunId: 'run-from-options',
    });
    reporter.onBegin(
      { rootDir: test._rootDir, projects: [] },
      { tests: [test], suites: [] }
    );

    let completedBatch;
    reporter.apiClient = {
      getBaseUrl: () => 'https://example.testchimp.invalid',
      completeBatchInvocation: async (body) => {
        completedBatch = body;
        return { materialized: true };
      },
    };

    await reporter.onEnd({ status: 'passed' });

    assert.equal(completedBatch.testRunId, 'run-from-env');
  });

  it('ingests under the trace-tagging execution id only when trace tagging is on', () => {
    const { TestChimpReporter } = require(reporterPath);
    const { stableJourneyExecutionId } = require(path.join(__dirname, '..', 'dist', 'utils.js'));
    const test = makeTestCase({ id: 'pw-trace-1' });
    const saved = process.env.TESTCHIMP_ENABLE_TRACE_TAGGING;
    try {
      const reporter = new TestChimpReporter({ executionMode: 'ci', captureScreenshots: false, testsFolder: 'tests' });
      reporter.onBegin({ rootDir: test._rootDir, projects: [] }, { tests: [test], suites: [] });
      const result = { ...makeResult('passed'), retry: 1 };
      reporter.onTestBegin(test, result);
      const execution = reporter.testExecutions.get(`${test.id}_attempt_1`);

      delete process.env.TESTCHIMP_ENABLE_TRACE_TAGGING;
      assert.equal(reporter.buildReport(test, result, execution).journeyExecutionId, undefined);

      process.env.TESTCHIMP_ENABLE_TRACE_TAGGING = '1';
      assert.equal(
        reporter.buildReport(test, result, execution).journeyExecutionId,
        stableJourneyExecutionId('pw-trace-1', reporter.batchInvocationId, 1)
      );
    } finally {
      if (saved === undefined) delete process.env.TESTCHIMP_ENABLE_TRACE_TAGGING;
      else process.env.TESTCHIMP_ENABLE_TRACE_TAGGING = saved;
    }
  });

  it('serializes the Playwright step start time', () => {
    const { TestChimpReporter } = require(reporterPath);
    const test = makeTestCase({ id: 'step-start-time' });
    const reporter = new TestChimpReporter({
      executionMode: 'ci',
      captureScreenshots: false,
      testsFolder: 'tests',
    });
    reporter.onBegin({ rootDir: test._rootDir, projects: [] }, { tests: [test], suites: [] });

    const result = makeResult('passed');
    const stepStartTime = new Date('2026-09-16T10:11:12.345Z');
    reporter.onTestBegin(test, result);
    reporter.onStepEnd(test, result, {
      category: 'test.step',
      title: 'call the API',
      duration: 25,
      startTime: stepStartTime,
    });

    const execution = reporter.testExecutions.get(`${test.id}_attempt_0`);
    assert.equal(execution.steps[0].startedAtMillis, stepStartTime.getTime());
  });

  it('enriches API interactions with the Playwright retry count before ingest', async () => {
    const { TestChimpReporter } = require(reporterPath);
    const test = makeTestCase({ id: 'api-retry-count' });
    const reporter = new TestChimpReporter({
      executionMode: 'ci',
      reportOnlyFinalAttempt: false,
      captureScreenshots: false,
      testsFolder: 'tests',
    });
    reporter.onBegin({ rootDir: test._rootDir, projects: [] }, { tests: [test], suites: [] });

    let ingestedInteractions;
    let ingestContext;
    reporter.apiClient = {
      getBaseUrl: () => 'https://example.testchimp.invalid',
      ingestExecutionReport: async () => ({
        jobId: 'job-api-retry',
        testId: 'resolved-test-id',
        testFound: true,
      }),
      ingestApiOperationInteractions: async (interactions, context) => {
        ingestedInteractions = interactions;
        ingestContext = context;
      },
    };

    const result = {
      ...makeResult('passed'),
      retry: 2,
      attachments: [
        {
          name: 'testchimp-api-coverage',
          contentType: 'application/json',
          body: Buffer.from(JSON.stringify([
            {
              endpoint: '/v1/items',
              httpMethod: 'POST',
              startedAtMillis: 1_797_500_000_000,
              requestPayload: { kind: 'OMITTED', contentType: 'multipart/form-data' },
            },
          ])),
        },
      ],
    };
    reporter.onTestBegin(test, result);
    await reporter.onTestEnd(test, result);

    assert.equal(ingestedInteractions.length, 1);
    assert.equal(ingestedInteractions[0].retryCount, 2);
    assert.equal(ingestedInteractions[0].startedAtMillis, 1_797_500_000_000);
    assert.deepEqual(ingestedInteractions[0].requestPayload, {
      kind: 'OMITTED',
      contentType: 'multipart/form-data',
    });
    assert.deepEqual(ingestContext.testLocator, {
      folderPath: ['e2e'],
      fileName: 'sample.spec.js',
      testSuite: [],
      testName: 'sample test',
    });
    assert.equal(ingestContext.batchInvocationId, reporter.batchInvocationId);
    assert.equal(ingestedInteractions[0].batchInvocationId, undefined);
  });

  it('failed screenshot upload still ingests that test and the rest of the batch', async () => {
    const { TestChimpReporter } = require(reporterPath);
    const { StepExecutionStatus } = require(path.join(__dirname, '..', 'dist', 'types.js'));
    const failing = makeTestCase({ id: 'test-id-fail-upload', title: 'upload fails' });
    const sibling = makeTestCase({ id: 'test-id-sibling', title: 'sibling still ingests' });
    const screenshotPath = path.join(failing._rootDir, 'fail.png');
    fs.writeFileSync(screenshotPath, TINY_PNG);

    const ingested = [];
    const reporter = new TestChimpReporter({
      executionMode: 'ci',
      captureScreenshots: true,
      verbose: false,
      testsFolder: 'tests',
    });
    reporter.onBegin(
      { rootDir: failing._rootDir, projects: [] },
      { tests: [failing, sibling], suites: [] }
    );
    reporter.apiClient = {
      getBaseUrl: () => 'https://example.testchimp.invalid',
      uploadAttachment: async () => {
        throw new Error('truncated multipart');
      },
      ingestExecutionReport: async (report) => {
        ingested.push(report.testName);
        return { jobId: `job-${report.testName}`, testFound: true };
      },
      completeBatchInvocation: async () => ({ materialized: true }),
    };

    const seedFailingStep = (testCase) => {
      reporter.onTestBegin(testCase, makeResult('passed'));
      const execution = reporter.testExecutions.get(`${testCase.id}_attempt_0`);
      execution.steps.push({
        stepId: 'step_1',
        description: 'expect visible',
        status: StepExecutionStatus.FAILURE_STEP_EXECUTION,
        screenshotPath: undefined,
      });
    };
    seedFailingStep(failing);
    seedFailingStep(sibling);

    reporter.onTestEnd(failing, makeResult('failed', screenshotPath));
    reporter.onTestEnd(sibling, makeResult('failed', screenshotPath));
    await reporter.onEnd({ status: 'failed' });

    assert.deepEqual(ingested.sort(), ['sibling still ingests', 'upload fails']);
  });
});
