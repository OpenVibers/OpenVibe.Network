'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const spare = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'spare.js'), 'utf8');
assert.ok(spare.includes("'Use idle agent capacity for my tasks'"), 'the switch says what it enables');
assert.ok(spare.includes("spEl('details', 'sp-reset'"), 'the reset thresholds sit in a details block');
assert.ok(spare.includes('works through your list'), 'the lede leads with the result');
console.log('ui-notes-targets: Link spare usage wording: passed');
