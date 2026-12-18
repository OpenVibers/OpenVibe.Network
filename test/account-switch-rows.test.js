'use strict';
const assert = require('assert'), fs = require('fs'), path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'my.html'), 'utf8');
assert.match(html, /<label class="ovk-set-row ovk-set-switch">[\s\S]*?Public profile[\s\S]*?<input type="checkbox" role="switch" class="ovk-switch" id="pf-public"/);
assert.match(html, /<label class="ovk-set-row ovk-set-switch">[\s\S]*?Experience leaderboard[\s\S]*?<input type="checkbox" role="switch" class="ovk-switch" id="levels-board"/);
assert.ok(!/input[^>]+id="pf-public"[^>]+data-check|data-check[^>]*id="pf-public"/.test(html), 'the old checkbox rows are gone');
assert.match(html, /class="ovk-icon-btn" aria-label="Save changes"/);
assert.ok(!/>Save Changes</.test(html), 'no big Save Changes bar');
console.log('account-switch-rows: kit switch rows and icon save action');
