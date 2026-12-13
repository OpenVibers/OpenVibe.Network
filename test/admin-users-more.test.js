'use strict';
// The admin users table keeps the account's own columns readable (12-13, Codex's note #723: six action buttons took
// 853 px of a 1,159 px table and the identity and date headings wrapped a letter or two at a time). The role and Ban stay
// in the row; Rename, Sign out on every device and the owner's email tools fold into one More menu, which closes on a
// press elsewhere or after an action.
//   node test/admin-users-more.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'users.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'admin.css'), 'utf8');

const cell = js.slice(js.indexOf('<td data-label="Account actions"'), js.indexOf('</td>', js.indexOf('<td data-label="Account actions"')));
const menu = cell.slice(cell.indexOf('<details class="admin-more">'));
const row = cell.slice(0, cell.indexOf('<details class="admin-more">'));
assert.ok(menu.length > 0, 'the row has a More menu');
assert.ok(/onchange="changeUserRole\(/.test(row) && /toggleBan\(/.test(row), 'the role and Ban stay in the row');
for (const fn of ['renameUser(', 'signOutUser(', 'editUserEmail(', 'sendUserReset(']) {
    assert.ok(menu.includes(fn), `${fn} is in the menu`);
    assert.ok(!row.includes(fn), `${fn} is no longer a row button`);
}
assert.ok(/currentUser\?\.is_owner \? `[\s\S]*editUserEmail\([\s\S]*sendUserReset\(/.test(menu), 'the email tools are the owner\'s only');
assert.ok(/<summary class="btn btn-sm btn-outline" aria-label="More for \$\{esc\(u\.username\)\}"/.test(menu), 'the menu is named for the account');
assert.ok(/document\.addEventListener\('click', \(e\) => \{\s*document\.querySelectorAll\('details\.admin-more\[open\]'\)/.test(js), 'a press elsewhere closes it');
assert.ok(/\.admin-more-pop \{ position: absolute; right: 0;/.test(css) && /\.admin-more-pop button \{[^}]*min-height: 40px;/.test(css), 'the menu has its own look');
console.log('admin-users-more: role and Ban in the row, the rest in More; the account columns keep their room');
