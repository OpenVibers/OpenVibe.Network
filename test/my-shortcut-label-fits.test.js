'use strict';
// A shortcut's label fits its tile (12-09, UI note #417: "Notifications" was 73 px of text in a 72 px label).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'my.css'), 'utf8');
assert.match(css, /\.me-act-t \{[^}]*font-size: 13px; font-weight: 700; letter-spacing: -\.01em;/);
console.log('my-shortcut-label-fits: the shortcut labels are a hair tighter: passed');
