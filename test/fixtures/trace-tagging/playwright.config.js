// Driven by test/trace-tagging-browser.test.js, which starts the servers and sets the env.
module.exports = {
  testDir: './tests',
  workers: 1,
  retries: 0,
  reporter: 'line',
  use: {
    browserName: 'chromium',
    headless: true,
    baseURL: process.env.TC_ALLOWED_ORIGIN,
  },
};
