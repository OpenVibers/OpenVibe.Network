'use strict';
// The admin panel's access-denied page offers a way back (UI note #196, Codex 12-09: only "Access Denied" and "Admin
// privileges required", no action): a sentence that says why, Back to your account (/profile, the account hub) and
// OpenVibe home.
//   node test/admin-denied.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const boot = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'boot.js'), 'utf8');
const i = boot.indexOf("if (!['admin', 'global_mod'].includes(currentUser.role)) {");
assert.ok(i > 0, 'the admin check is there');
const denied = boot.slice(i, boot.indexOf('return;', i));
assert.ok(denied.includes('Access Denied'), 'it says so');
assert.ok(/The admin panel is for OpenVibe staff\./.test(denied), 'and why');
assert.ok(/<a class="btn btn-primary" href="\/profile">Back to your account<\/a>/.test(denied), 'a way back to the account');
assert.ok(/<a class="btn" href="\/">OpenVibe home<\/a>/.test(denied), 'and home');
console.log('admin-denied: the access-denied page says why and offers a way back');
