'use strict';
const assert = require('assert'), fs = require('fs'), path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'my.html'), 'utf8');
assert.match(html, /<label class="ovk-set-row ovk-set-switch">\s*<input type="checkbox" role="switch" class="ovk-switch" id="pf-public"[^>]*>[\s\S]*?Public profile[\s\S]*?<a id="pf-public-link"[^>]*>openvibe\.network\/@you<\/a>/);
assert.match(html, /<label class="ovk-set-row ovk-set-switch">\s*<input type="checkbox" role="switch" class="ovk-switch" id="levels-board"[^>]*>[\s\S]*?Experience leaderboard/);
assert.ok(!/input[^>]+id="pf-public"[^>]+data-check|data-check[^>]*id="pf-public"/.test(html), 'the old checkbox rows are gone');
// 2027-01-01: the save action says what it does; a lone tick under the switches read as a mark, not as a button.
assert.match(html, /<button type="submit" class="btn btn-primary">Save profile<\/button>/);
assert.ok(!/>Save Changes</.test(html), 'no big Save Changes bar');
console.log('account-switch-rows: kit switch rows and a save action with its word');
