'use strict';
// The admin panel on a phone has a Sections sheet (11-29: thirty tabs in a strip that showed three). The sheet lists
// the tabs this person can see, by their own icon and name, and a tap opens that tab.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const html = read('public/admin.html');
const css = read('public/css/admin.css');
const boot = read('public/js/admin/boot.js');

assert.ok(html.includes('id="admin-sections-btn" aria-haspopup="dialog"'), 'the Sections button');
assert.ok(/<dialog class="admin-sections" id="admin-sections" aria-labelledby="admin-sections-title">/.test(html), 'the sheet is a dialog');
assert.match(css, /@media \(max-width:700px\)\{\.admin-sections-btn\{display:inline-flex;align-items:center;gap:6px;min-height:44px\}\}/, 'a phone shows the button, at a 44 px press');
assert.match(css, /\.admin-sections-item\{display:flex;align-items:center;gap:10px;min-height:48px;/, 'each section is a 48 px row');
assert.match(css, /\.admin-sections\{margin:auto;/, 'the sheet sits in the middle');

// Built from the strip: a hidden tab (owner-only for another admin) is never listed.
const fn = boot.slice(boot.indexOf('function openAdminSections'), boot.indexOf("document.addEventListener('DOMContentLoaded', () => {\n    const open"));
assert.match(fn, /if \(getComputedStyle\(tab\)\.display === 'none' \|\| tab\.hidden\) return;/, 'hidden tabs stay out');
assert.match(fn, /name\.textContent = \[\.\.\.tab\.childNodes\]\.filter\(\(n\) => n\.nodeType === 3\)/, 'names are the tab\'s own text, never markup');
assert.match(fn, /copy\.removeAttribute\('id'\);/, 'a count comes along as its own badge, with no second id');
assert.match(fn, /tab\.click\(\);/, 'a tap opens that tab');
console.log('admin sections: every section a person can open, from a phone');
