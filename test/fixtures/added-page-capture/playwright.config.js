// Driven by test/added-page-capture-e2e.test.js, which starts the server and sets the env.
module.exports = {
  testDir: '.',
  testMatch: process.env.TC_SPEC || 'added.spec.js',
  outputDir: process.env.TC_OUTPUT_DIR,
  workers: 1,
  retries: 0,
  reporter: [['../api-request-capture/dump-reporter.js'], ['line']],
  use: {
    browserName: 'chromium',
    headless: true,
    baseURL: process.env.TC_ORIGIN,
    // Lets the suite run with an older Playwright against a browser that is already installed.
    ...(process.env.TC_EXECUTABLE ? { launchOptions: { executablePath: process.env.TC_EXECUTABLE } } : {}),
  },
};
