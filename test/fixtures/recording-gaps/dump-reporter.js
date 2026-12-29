// Writes, per test, its status, the API calls attached to it and where each API step was called from.
const fs = require('node:fs');
const path = require('node:path');

module.exports = class {
  onTestEnd(test, result) {
    const steps = [];
    const walk = (step) => {
      if (step.category === 'pw:api' && step.location) {
        steps.push({ title: step.title, file: path.basename(step.location.file) });
      }
      step.steps.forEach(walk);
    };
    result.steps.forEach(walk);
    const api = result.attachments
      .filter((a) => a.name === 'testchimp-api-coverage')
      .flatMap((a) => JSON.parse(a.body.toString()))
      .map((i) => new URL(i.endpoint, 'http://x').pathname);
    fs.appendFileSync(process.env.TC_DUMP, JSON.stringify({ title: test.title, status: result.status, duration: result.duration, error: result.error?.message, api, steps }) + '\n');
  }
};
