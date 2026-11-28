'use strict';
// The home's words are at least 12 px (the owner's floor; 11-28, a phone audit found "145k visits this week" at 11 px).
// The visit counts, the orbs' names, their small lines and the "soon" tags are 12 px now; the constellation's SVG text
// scales with its drawing and is not a CSS size.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const small = html.split('\n').filter((ln) => !(/cs-soon/.test(ln) && /text\{/.test(ln))).join('\n')
    .match(/font-size:\s*(?:(?:[0-9]|1[01])(?:\.\d+)?px|0?\.[0-6]\d*rem)/g) || [];
assert.deepStrictEqual(small, [], `no CSS size under 12 px on the home: ${small.join(', ')}`);
assert.ok(/\.intent-n\{[^}]*font-size:12px/.test(html), 'the visit counts are 12 px');
console.log('home-12px-floor: every word on the home is at least 12 px');
