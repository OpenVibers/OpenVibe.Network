'use strict';
// My Account's history (openvibe.my/#history): UI note #645 (Codex at 390 px, 12-12) saw every recent entry under
// "INVALID DATE" and "Invalid Date" beside each row. The list appended "Z" to every time, and the API sends ISO times
// that already end in Z since the PostgreSQL move ("…ZZ"). A time keeps its own zone; one without is UTC.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'security.js'), 'utf8');
const line = /const whenOf = \(iso\) => [^\n]+;/.exec(src);
assert.ok(line, 'the history list reads its times through whenOf');
const whenOf = new Function(`${line[0]} return whenOf;`)();

for (const iso of ['2026-12-12T23:30:00.000Z', '2026-12-12 23:30:00', '2026-12-12T23:30:00+00:00', '2026-12-12T15:30:00-08:00']) {
    const d = whenOf(iso);
    assert.ok(!Number.isNaN(d.getTime()), `a real date from ${iso}`);
    assert.strictEqual(d.toISOString(), '2026-12-12T23:30:00.000Z', `the same moment from ${iso}`);
}
const history = src.slice(src.indexOf('async function loadHistory'), src.indexOf('async function loadHistory') + 4000);
assert.ok(!/replace\('\s', 'T'\) \+ 'Z'\)\.toLocale/.test(history) && !/new Date\(String\(iso\)\.replace\(' ', 'T'\) \+ 'Z'\)/.test(history), 'no time gets a second Z');
console.log('my-history-dates: ISO with Z, a zone, or none: the same real moment, never Invalid Date');
