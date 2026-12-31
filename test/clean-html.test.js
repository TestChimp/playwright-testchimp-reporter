const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { cleanHtml } = require('../dist/explorechimp/clean-html.js');

const table = (rows) => `<table><tbody>${rows}</tbody></table>`;

describe('cleanHtml', () => {
  it('keeps empty table cells so later values stay under their headers', () => {
    const html = table('<tr><th>Time</th><th></th><th>Outcome</th></tr>'
      + '<tr><td class="cell">t1</td><td><span> </span></td><td>allowed</td></tr>');
    assert.equal(cleanHtml(html), table('<tr><th>Time</th><th></th><th>Outcome</th></tr>'
      + '<tr><td>t1</td><td></td><td>allowed</td></tr>'));
  });

  it('keeps colspan and rowspan', () => {
    const html = table('<tr><td rowspan="2">a</td><td colspan="2">b</td></tr>');
    assert.equal(cleanHtml(html), html);
  });

  it('still drops hidden cells and other empty elements', () => {
    const html = `<div></div>${table('<tr aria-hidden="true"><td>x</td></tr><tr><td>a</td><td style="display:none"></td></tr>')}`;
    assert.equal(cleanHtml(html), table('<tr><td>a</td></tr>'));
  });
});
