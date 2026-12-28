// Driven by test/api-request-capture-e2e.test.js, which starts the server and sets the env.
module.exports = {
  testDir: '.',
  testMatch: process.env.TC_SPEC || 'api.spec.js',
  outputDir: process.env.TC_OUTPUT_DIR,
  workers: 1,
  retries: 0,
  reporter: [['./dump-reporter.js'], ['line']],
  use: {
    browserName: 'chromium',
    headless: true,
    baseURL: process.env.TC_ORIGIN,
  },
};
