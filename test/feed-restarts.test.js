'use strict';
// A person's restarts are one stream (12-11: seven "went live: eink test" cards in eleven minutes, five "N people watched
// Alex live" in an hour). Another person's cards never join; a stream an hour and more later stays its own.
const assert = require('assert');
const { foldRestarts } = require('../server/feed/card');

const A = 'usr_01KKT9AC000000000000000000';
const D = 'usr_01M9J77V000000000000000000';
const went = (id, at, subject) => ({ id: `f:live:stream:${id}`, at, subject, title: `x went live: eink test`, counts: { views: 0 } });
const watched = (id, at, n, subject = A) => ({ id: `f:live:watched:${id}`, at, subject, title: `${n} ${n === 1 ? 'person' : 'people'} watched Alex live`, counts: { watchers: n } });
const other = { id: 'f:live:recording:9', at: '2026-12-11T15:00:00Z', subject: A, title: 'Recording' };

const cards = [
    watched(3296, '2026-12-11T16:33:00Z', 2), watched(3295, '2026-12-11T15:57:30Z', 3), watched(3294, '2026-12-11T15:57:00Z', 4),
    watched(3293, '2026-12-11T15:43:00Z', 2), watched(3292, '2026-12-11T15:41:00Z', 2), watched(3289, '2026-12-11T13:31:00Z', 7),
    watched(5000, '2026-12-11T16:00:00Z', 1, D),
    went(3288, '2026-12-11T09:46:30Z', D), went(3287, '2026-12-11T09:46:00Z', D), went(3286, '2026-12-11T09:37:00Z', D),
    went(3285, '2026-12-11T09:36:30Z', D), went(3284, '2026-12-11T09:36:00Z', D), went(3283, '2026-12-11T09:35:30Z', D), went(3282, '2026-12-11T09:35:00Z', D),
    went(3289, '2026-12-11T11:28:00Z', A), went(3100, '2026-12-11T08:00:00Z', D),
    other,
];
const folded = new Map();
const out = foldRestarts(cards, folded);
const ids = out.map((c) => c.id);
assert.deepStrictEqual(ids.filter((x) => /watched/.test(x)), ['f:live:watched:3296', 'f:live:watched:3289', 'f:live:watched:5000'], 'one card for 15:41-16:33, 13:31 alone, the other person alone');
const run = out.find((c) => c.id === 'f:live:watched:3296');
assert.strictEqual(run.counts.watchers, 4, 'the run keeps its peak');
assert.strictEqual(run.title, '4 people watched Alex live');
assert.deepStrictEqual(ids.filter((x) => /stream/.test(x)), ['f:live:stream:3288', 'f:live:stream:3289', 'f:live:stream:3100'], "thedonald's seven are one; 08:00 is another stream; Alex's is his own");
assert.ok(ids.includes('f:live:recording:9'), 'other cards untouched');
assert.strictEqual(folded.get('f:live:stream:3282'), 'f:live:stream:3288');
assert.strictEqual(folded.get('f:live:watched:3292'), 'f:live:watched:3296');
assert.strictEqual(foldRestarts([went(1, 'bad', D)]).length, 1, 'a card without a time stays');
console.log('feed-restarts: a person\'s restarts are one card, the peak kept, others untouched');
