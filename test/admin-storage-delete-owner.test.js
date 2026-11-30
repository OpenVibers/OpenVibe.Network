'use strict';
// The admin Storage tab: every admin sees the recordings, only the owner gets the select boxes and the permanent
// delete (plan §K.10, the owner 11-13; Live's bulk delete routes refuse other staff).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'content.js'), 'utf8');
assert.match(src, /function storageOwner\(\) \{ return Boolean\(currentUser && currentUser\.is_owner\); \}/);
assert.match(src, /\$\{storageOwner\(\) \? '<button class="btn btn-sm btn-danger" id="vod-bulk-btn"/, 'the delete button is the owner\'s');
assert.match(src, /\$\{storageOwner\(\) \? '<th style="width:32px"><input type="checkbox"/, 'the select-all box is the owner\'s');
assert.match(src, /\$\{storageOwner\(\) \? `<td><input type="checkbox" aria-label="Select this recording/, 'each row\'s box is the owner\'s');
assert.ok(/only the owner deletes them\./.test(src), 'another admin is told why');

// The function itself, as the owner and as another admin.
const fn = src.slice(src.indexOf('function storageOwner()'), src.indexOf('async function loadStorage'));
const owner = vm.runInNewContext(fn + '; storageOwner()', { currentUser: { is_owner: true } });
const admin = vm.runInNewContext(fn + '; storageOwner()', { currentUser: { is_owner: false, role: 'admin' } });
assert.strictEqual(owner, true);
assert.strictEqual(admin, false);
console.log('admin storage: everyone sees it, the owner deletes');
