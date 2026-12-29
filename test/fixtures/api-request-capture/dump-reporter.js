const fs = require('node:fs');

function collectSteps(steps, out) {
  for (const step of steps || []) {
    if (step.category === 'pw:api') {
      out.push({ title: step.title, file: step.location && step.location.file, line: step.location && step.location.line });
    }
    collectSteps(step.steps, out);
  }
  return out;
}

function bodyOf(attachment) {
  const raw = attachment.body || fs.readFileSync(attachment.path);
  return JSON.parse(raw.toString('utf8'));
}

class DumpReporter {
  constructor() {
    this.tests = [];
  }

  printsToStdio() {
    return false;
  }

  onTestEnd(test, result) {
    const seen = result.attachments.find((a) => a.name === 'observed');
    this.tests.push({
      title: test.title,
      status: result.status,
      duration: result.duration,
      attachments: result.attachments.filter((a) => a.name === 'testchimp-api-coverage').map(bodyOf),
      observed: seen ? bodyOf(seen) : undefined,
      steps: collectSteps(result.steps, []),
    });
  }

  onEnd() {
    fs.writeFileSync(process.env.TC_DUMP_FILE, JSON.stringify(this.tests));
  }
}

module.exports = DumpReporter;
