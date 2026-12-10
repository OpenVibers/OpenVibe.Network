'use strict';
// A card reached with Tab comes whole into its strip (12-09, UI note #450: the sixth Continue card showed 84 of 180 px; the
// strip's mandatory snapping pulled the focus scroll back). Proven in Chrome with a strip of eight 180 px cards: all whole.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'today.js'), 'utf8');
const tail = src.slice(src.indexOf("document.addEventListener('focusin'"));
assert.match(tail, /rail\.style\.scrollSnapType = 'none';/, 'no snapping while focus is in a strip');
assert.match(tail, /if \(c\.left < r\.left \+ pad\) rail\.scrollLeft -= r\.left \+ pad - c\.left;/, 'a card cut at the left comes in');
assert.match(tail, /else if \(c\.right > r\.right - pad\) rail\.scrollLeft \+= c\.right - \(r\.right - pad\);/, 'a card cut at the right comes in');
assert.match(tail, /document\.addEventListener\('focusout'[\s\S]*rail\.style\.scrollSnapType = '';/, 'snapping comes back when focus leaves');
console.log('today-rail-focus: a focused card comes whole into its strip: passed');
