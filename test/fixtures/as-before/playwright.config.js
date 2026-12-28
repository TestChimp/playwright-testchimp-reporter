const path = require('node:path');
module.exports = {
  testDir: __dirname,
  workers: 1,
  outputDir: process.env.TC_OUTPUT_DIR,
  reporter: [['list'], [path.join(__dirname, '..', 'recording-gaps', 'dump-reporter.js')]],
};
