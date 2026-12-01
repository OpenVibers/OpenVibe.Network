'use strict';
// A feed card's title that is only a file name or a bare code ("1000012166" on a Community thread, "22845-00" on a deal)
// says nothing (plan §I.2, the owner 11-13): the card leads with the start of its text instead, or a plain line for its
// kind (a deal names its store). A real title, numbers and all, is kept.
const assert = require('assert');
const { readableTitle } = require('../server/feed/store');

const t = (title, kind, extra = {}) => readableTitle({ title, kind, ...extra });

assert.strictEqual(t('1000012166', 'post', { text: 'Lentil soup tonight, recipe inside' }), 'Lentil soup tonight, recipe inside');
assert.strictEqual(t('IMG_2041.jpg', 'picture'), 'A picture');
assert.strictEqual(t('PXL_20261130_224512345.mp4', 'video'), 'A video');
assert.strictEqual(t('22845-00', 'deal', { store_name: 'Best Buy' }), 'A deal at Best Buy');
assert.strictEqual(t('1364409-465', 'deal'), 'A deal');
assert.strictEqual(t('1000012166', 'thread', { text: '1000012166.jpg' }), 'A new thread', 'a text that is a file name too is no better');
const long = t('20261130_101010', 'post', { text: 'A very long first line about the robot driving into the kitchen and then all the way back out again past the fridge' });
assert.ok(long.length <= 80 && long.endsWith('…') && !/\s…$/.test(long), `cut at a word: ${long}`);
for (const kept of ['Lentil Soup', '2026 recap', 'Top 10 robots', '1999', 'GTA 6 trailer', '42']) assert.strictEqual(t(kept, 'post'), kept, kept);
assert.strictEqual(t('', 'post'), '', 'no title stays no title (the card has its own fallback)');
console.log('feed-readable-titles: file names and bare codes become the text or a plain line; real titles kept');
