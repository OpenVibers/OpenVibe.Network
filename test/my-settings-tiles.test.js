'use strict';
// openvibe.my → Settings on a phone (12-12, Codex's phone walk, UI note 577: fourteen 12 px text buttons over five ragged
// rows read as scattered links): the sections are a grid of tiles, three across, the icon over the name, each a 44 px+
// target; between a phone and a computer they wrap as 44 px pills; a computer keeps the sidebar.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'my.css'), 'utf8');
const phone = /@media \(max-width:640px\)\{([\s\S]*?)\n\}/.exec(css);
assert.ok(phone, 'a phone block');
assert.match(phone[1], /\.section-tabs\{display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/, 'three across');
assert.match(phone[1], /flex-direction:column;[^}]*min-height:52px;[^}]*font-size:12\.5px;[^}]*white-space:normal/, 'the icon over the name, a big target, a name that wraps');
assert.match(css, /@media \(max-width:999px\)\{[\s\S]*?min-height:44px;padding:8px 12px;font-size:13px\}/, 'between: 44 px pills');
assert.match(css, /@media \(min-width:1000px\)\{[\s\S]*?\.settings \.section-tabs\{position:sticky/, 'a computer keeps the sidebar');
console.log('my settings tiles: a grid of tiles on a phone, pills between, the sidebar on a computer');
