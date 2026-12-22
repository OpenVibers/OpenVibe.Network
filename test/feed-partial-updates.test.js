'use strict';
// Plan W3-FEED-02 ("preserve title/text on partial updates"): an update event that leaves out the title or the text
// keeps the card's stored one. Before, a deals.offer.updated with only a new price turned "Blue kettle, half off" into
// "A deal" and erased its words, and a news.story.updated without a topic became "News: a new story". A text field sent
// empty is a real change and still clears; a new card with no title still takes its kind's plain line.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { eventToItems, apply } = require('../server/feed/events');

const A = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
const envelope = (type, payload, at = '2026-12-20T09:00:00.000Z') => ({
    event_id: 'evt_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W', event_type: type, version: 1, source: String(type).split('.')[0],
    actor: { type: 'user', id: A }, subject: { type: 'user', id: A }, timestamp: at, visibility: 'public', payload,
});

(async () => {
    const db = getDb();
    const send = async (type, payload, at) => apply(db, eventToItems(envelope(type, payload, at)));
    const row = (service, type, id) => db.prepare('SELECT title, text, occurred_at FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ?')
        .get(service, type, id);

    // A deal: created whole, then updated with only what changed.
    await send('deals.offer.created', { offer_id: 'off_1', title: 'Blue kettle, half off', description: 'Two litres, steel', url: 'https://openvibe.deals/o/1' });
    await send('deals.offer.updated', { offer_id: 'off_1', url: 'https://openvibe.deals/o/1', counts: { likes: 3 } }, '2026-12-20T10:00:00.000Z');
    let r = await row('deals', 'offer', 'off_1');
    assert.strictEqual(r.title, 'Blue kettle, half off', 'an update with no title keeps the title');
    assert.strictEqual(r.text, 'Two litres, steel', 'an update with no text field keeps the text');
    assert.strictEqual(new Date(r.occurred_at).toISOString(), '2026-12-20T10:00:00.000Z', 'the update still moves the card (touch)');

    // A new title is still taken; an empty description is a real change and clears the words.
    await send('deals.offer.updated', { offer_id: 'off_1', title: 'Blue kettle, 60% off', description: '', url: 'https://openvibe.deals/o/1' });
    r = await row('deals', 'offer', 'off_1');
    assert.strictEqual(r.title, 'Blue kettle, 60% off', 'a stated title replaces the old one');
    assert.ok(!r.text, 'an empty text field clears the old text');

    // A new card with no title still takes its kind's plain line.
    await send('deals.offer.created', { offer_id: 'off_2', url: 'https://openvibe.deals/o/2' });
    assert.strictEqual((await row('deals', 'offer', 'off_2')).title, 'A deal');

    // News: an update without a topic or title keeps the story's name, not "News: a new story".
    await send('news.story.published', { news_id: 'sty_1', topic: 'The river is open again', summary: 'Boats are back', url: 'https://openvibe.news/s/1' });
    await send('news.story.updated', { news_id: 'sty_1', url: 'https://openvibe.news/s/1' });
    r = await row('news', 'story', 'sty_1');
    assert.deepStrictEqual([r.title, r.text], ['News: The river is open again', 'Boats are back']);

    // Wiki and pictures: a re-sent event without its title keeps the page's and the picture's own name.
    await send('wiki.page.published', { page_id: 'pg_1', title: 'Sourdough starter', space: 'food', slug: 'starter', excerpt: 'Flour and water', url: 'https://openvibe.wiki/food/starter' });
    await send('wiki.page.updated', { page_id: 'pg_1', space: 'food', slug: 'starter', url: 'https://openvibe.wiki/food/starter' });
    r = await row('wiki', 'post', 'pg_1');
    assert.deepStrictEqual([r.title, r.text], ['Sourdough starter', 'Flour and water'], 'not "Wiki: food / starter"');
    await send('mediahub.picture.uploaded', { picture_id: 'pic_1', caption: 'Snow on the pier', url: 'https://openvibe.media/p/1' });
    await send('mediahub.picture.uploaded', { picture_id: 'pic_1', url: 'https://openvibe.media/p/1' });
    assert.strictEqual((await row('media-hub', 'picture', 'pic_1')).title, 'Snow on the pier', 'not "A picture"');

    // An event that states everything says nothing to keep.
    assert.strictEqual(eventToItems(envelope('deals.offer.created', { offer_id: 'off_3', title: 'T', description: 'D', url: 'https://openvibe.deals/o/3' })).items[0].keep, undefined);
    console.log('feed-partial-updates: an update keeps the title and text it left out; stated changes and empty text still apply');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
