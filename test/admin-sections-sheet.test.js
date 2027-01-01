'use strict';
// The admin panel on a phone has a Sections sheet (11-29: thirty tabs in a strip that showed three). Since 01-01 the
// sheet holds the same grouped list a computer shows on the left, with its search: one list, so a hidden tab (an owner's,
// for another admin) is never in one and not the other. The button names the open section. (The list in a real Chrome:
// admin-nav-chrome.test.js.)
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const html = read('public/admin.html');
const css = read('public/css/admin.css');
const boot = read('public/js/admin/boot.js');

assert.ok(html.includes('id="admin-sections-btn" aria-haspopup="dialog"'), 'the Sections button');
assert.ok(/<dialog class="admin-sections" id="admin-sections" aria-labelledby="admin-sections-title">/.test(html), 'the sheet is a dialog');
assert.ok(!html.includes('tabs-scroll-btn') && !html.includes('section-tabs-shell'), 'no strip to page sideways any more');
assert.match(css, /@media \(max-width:900px\)\{\.admin-sections-btn\{display:inline-flex;align-items:center;gap:6px;min-height:44px;/, 'a phone shows the button, at a 44 px press');
assert.match(css, /\.admin-sections\[open\]\{display:flex;flex-direction:column;margin:auto auto 0\}/, 'the sheet rises from the bottom (and beats dialog[open]{margin:auto})');
assert.match(css, /\.section-tabs button\{\n\s*display:flex;align-items:center;gap:10px;width:100%;min-height:44px;/, 'each section is a 44 px row');

const fn = boot.slice(boot.indexOf('function filterAdminNav'), boot.indexOf('function openAdminSections'));
assert.match(fn, /tab\.hidden = !_adminTabAllowed\(tab\) \|\| /, 'an owner tab hidden from this admin is never listed, nor counted as found');
assert.match(fn, /return !\(id && OWNER_ONLY_TABS\.has\(id\) && currentUser && !currentUser\.is_owner\);/, 'the owner\'s tabs are the ones showTab bounces');
assert.match(fn, /group\.hidden = shown === 0;/, 'a group with nothing to show goes');
assert.match(fn, /\.filter\(\(n\) => n\.nodeType === 3\)/, 'names are the tab\'s own text, never a count beside it');
assert.match(boot, /grid\.appendChild\(nav\);/, 'the sheet shows the one list');
assert.match(boot, /home\.insertBefore\(nav, home\.firstChild\)/, 'and gives it back when it closes');
console.log('admin sections: one grouped list, on the left or in the phone\'s sheet');
