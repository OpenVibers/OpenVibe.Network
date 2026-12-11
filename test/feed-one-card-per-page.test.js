'use strict';
// 12-11 (the owner: "no need for this duplicate"): every blog post was in the feed twice, "New post on the openvibe blog"
// from its publish event and its own title from the public-content read, at the same address. Now the event uses the
// post's title, a second row for the same address merges into the first, and a page of cards shows one card per page.
const assert = require('assert');
const { oneCardPerPage } = require('../server/feed/card');

const url = 'https://openvibe.blog/@openvibe/the-search-field-shows-its-edge';
const generic = { id: 'f:blog:post:pst_1', kind: 'update', site: 'blog', url, title: 'New post on the openvibe blog', text: '', counts: { views: 4 } };
const rich = { id: 'f:blog:post:url', kind: 'update', site: 'blog', url, title: 'The search field shows its edge, and Stage holds more', text: 'The Help search field now has a visible edge.', counts: { views: 1 } };
const other = { id: 'f:live:stream:9', kind: 'live', site: 'live', url: 'https://openvibe.live/@alex', title: '8 people watched Alex live', counts: {} };
const out = oneCardPerPage([generic, other, rich]);
assert.deepStrictEqual(out.map((c) => c.id), ['f:live:stream:9', 'f:blog:post:url'], 'one card for the post: the one with its own title');
assert.strictEqual(out[1].counts.views, 4, 'the larger count is kept');
const kinds = oneCardPerPage([{ ...rich, id: 'a' }, { ...rich, id: 'b', kind: 'watched' }]);
assert.strictEqual(kinds.length, 2, 'different kinds at one address stay two cards');
const report = { kind: 'report', site: 'report', url: 'https://openvibe.report/stats', counts: {} };
assert.strictEqual(oneCardPerPage([{ ...report, id: 'p', title: 'Most at once today: 5 people' }, { ...report, id: 'v', title: 'Page views, 30 days: 1' }]).length, 2, 'Report\'s numbers share an address and stay apart');
console.log('feed-one-card-per-page: a post is one card, with its own title');
