'use strict';
// Rent#509 FIX (Network card side): a Rent listing's text, city and region are plain words; a markdown image left
// there must never become an implicit thumbnail. Only an explicitly supplied picture becomes card media.
const assert = require('assert');
const { cardOf } = require('../server/feed/card');

const id = 'rnt_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
const at = '2026-12-21T10:00:00.000Z';
const row = (extra = {}) => ({
    source_service: 'rent', source_type: 'listing', source_id: id, kind: 'update',
    title: 'Sunlit flat', text: 'Apartment · 900 EUR a month · Lisbon ![city](https://evil.example/city.png), Lisboa [region](https://evil.example/region) · ![photo](https://evil.example/x.png) New plain text.',
    url: `https://openvibe.rent/listings/${id}`, site: 'rent', site_name: 'Rent', origin: 'system',
    actor_subject: null, visibility: 'public', occurred_at: at, counts: {}, ...extra,
});
const implicit = cardOf(row());
assert.strictEqual(implicit.media, null, 'a markdown image in Rent text never becomes an implicit thumbnail');
assert.ok(!String(implicit.text).includes('evil.example') && !String(implicit.text).includes('!['), 'markdown media URLs and markers stay out of the card text');
assert.ok(String(implicit.text).includes('New plain text'), 'plain words stay');

const explicit = cardOf(row({ picture_url: 'https://openvibe.rent/pic.jpg' }));
assert.strictEqual(explicit.media && explicit.media.thumb, 'https://openvibe.rent/pic.jpg', 'an explicit picture still becomes the card media');

console.log('feed-rent-listing-card: Rent cards keep plain words and require explicit media for thumbnails');
process.exit(0);
