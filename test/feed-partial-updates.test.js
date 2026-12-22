'use strict';
// Plan W3-FEED-02 ("preserve title/text on partial updates"), against what the producers really send (openvibe-contracts
// events/payloads and the public reads the collectors make):
//   1. a field left out keeps the card's; a field sent empty clears it, on a same-address row too, and an emptied
//      description never falls back to an older excerpt beside it;
//   2. a write older than the row's words (a late event, the loser of two overlapping writes) changes nothing: not the
//      words, not the card's time; a collector's read is the source as it is now;
//   3. a Blog post's and a Wiki page's edits and withdrawals reach the card by the id the producer names it with
//      (internal tombstones with no URL, a Blog row its RSS read keyed by address, a Wiki row its search read wrote);
//   4. pictures come from the Pics gallery read (mediahub.picture.uploaded is internal and carries no link or title).
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { eventToItems, apply } = require('../server/feed/events');
const { createFeedSources } = require('../server/feed/sources');

const A = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const envelope = (type, payload, { at = ago(60), visibility = 'public', subject = { type: 'user', id: A } } = {}) => ({
    event_id: 'evt_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W', event_type: type, version: 1, source: String(type).split('.')[0],
    actor: { type: 'user', id: A }, subject, timestamp: at, visibility, payload,
});
const respond = (body) => ({ ok: true, status: 200, async json() { return body; }, async text() { return String(body); } });

(async () => {
    const db = getDb();
    const send = async (type, payload, opts) => apply(db, eventToItems(envelope(type, payload, opts)));
    const row = (service, type, id) => db.prepare('SELECT source_id, title, text, url, occurred_at FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ?')
        .get(service, type, id);
    const rowsAt = (service, url) => db.prepare('SELECT source_type, source_id, title, text FROM feed_items WHERE source_service = ? AND url = ?').all(service, url);
    let routes = {};
    const sources = createFeedSources({ db, now: () => Date.now(), log: { warn() {} }, fetchImpl: async (u) => {
        const hit = Object.keys(routes).find((k) => String(u).includes(k));
        return hit ? respond(routes[hit]) : { ok: false, status: 404, async json() { return {}; } };
    }, config: { feed: { sites: [], picsUrl: 'https://pics.test', blogUrl: 'https://blog.test', wikiUrl: 'https://wiki.test' } } });

    // ── 1. Left out, sent empty, sent ────────────────────────────────────────────────────────────────────────────────
    // News (news.story.*@1: topic optional): an update without a topic keeps the story's name, not "News: a new story".
    await send('news.story.published', { news_id: 'sty_1', topic: 'The river is open again', summary: 'Boats are back', canonical_url: 'https://openvibe.news/s/1' }, { at: ago(90) });
    await send('news.story.updated', { news_id: 'sty_1', canonical_url: 'https://openvibe.news/s/1' }, { at: ago(80) });
    let r = await row('news', 'story', 'sty_1');
    assert.deepStrictEqual([r.title, r.text], ['News: The river is open again', 'Boats are back'], 'left out: kept');
    // An emptied first text field is the change: never the older excerpt riding beside it.
    await send('deals.offer.created', { offer_id: 'off_1', title: 'Blue kettle', description: 'Two litres, steel', excerpt: 'Two litres', url: 'https://openvibe.deals/o/1' }, { at: ago(90) });
    await send('deals.offer.updated', { offer_id: 'off_1', title: 'Blue kettle', description: '', excerpt: 'Two litres', url: 'https://openvibe.deals/o/1' }, { at: ago(80) });
    assert.ok(!(await row('deals', 'offer', 'off_1')).text, 'an emptied description clears; the stale excerpt does not come back');
    await send('deals.offer.updated', { offer_id: 'off_1', title: 'Blue kettle, 60% off', description: 'Now with a lid', url: 'https://openvibe.deals/o/1' }, { at: ago(70) });
    r = await row('deals', 'offer', 'off_1');
    assert.deepStrictEqual([r.title, r.text], ['Blue kettle, 60% off', 'Now with a lid'], 'sent: replaced');
    await send('deals.offer.created', { offer_id: 'off_2', url: 'https://openvibe.deals/o/2' });
    assert.strictEqual((await row('deals', 'offer', 'off_2')).title, 'A deal', 'a new card with no title takes its kind\'s plain line');

    // Same address (the Blog's RSS read and its events are one row): a description the read sends empty clears the words
    // there too; an item with no <description> keeps them.
    const rss = (desc) => `<rss><channel><item><title>Kettles, ranked</title><link>https://openvibe.blog/@alex/kettles</link>`
        + `<pubDate>${new Date(NOW - 3 * 3600_000).toUTCString()}</pubDate>${desc}</item></channel></rss>`;
    routes = { '/feed.xml': rss('<description>Six kettles, one winner.</description>') };
    await sources.blogPosts();
    await send('blog.post.published', { canonical_url: 'https://openvibe.blog/@alex/kettles', publication_state: 'published', indexability: { decision: 'index', reasons: [] }, blog: { id: 'blg_1', handle: 'alex' }, visibility: 'public' },
        { subject: { type: 'post', id: 'pst_kettles', revision: 1 } });
    r = await row('blog', 'post', 'pst_kettles');
    assert.ok(r, 'the RSS row takes the id the Blog names the post by');
    assert.deepStrictEqual([r.title, r.text], ['Kettles, ranked', 'Six kettles, one winner.'], 'the post\'s own title and words, not the event\'s stand-in');
    routes = { '/feed.xml': rss('') };
    await sources.blogPosts();
    assert.strictEqual((await row('blog', 'post', 'pst_kettles')).text, 'Six kettles, one winner.', 'no <description>: words kept');
    routes = { '/feed.xml': rss('<description></description>') };
    await sources.blogPosts();
    assert.ok(!(await row('blog', 'post', 'pst_kettles')).text, 'an empty <description> clears the words on the same-address row');
    assert.strictEqual((await rowsAt('blog', 'https://openvibe.blog/@alex/kettles')).length, 1, 'one row for the post');

    // ── 2. Late and overlapping writes ───────────────────────────────────────────────────────────────────────────────
    await send('news.story.updated', { news_id: 'sty_1', topic: 'The river is open, with tolls', canonical_url: 'https://openvibe.news/s/1' }, { at: ago(40) });
    await send('news.story.updated', { news_id: 'sty_1', topic: 'The river is closed', canonical_url: 'https://openvibe.news/s/1' }, { at: ago(50) });
    r = await row('news', 'story', 'sty_1');
    assert.strictEqual(r.title, 'News: The river is open, with tolls', 'a late event does not bring old words back');
    assert.strictEqual(new Date(r.occurred_at).toISOString(), ago(40), 'nor move the card back in time');
    await Promise.all([
        send('news.story.updated', { news_id: 'sty_1', topic: 'Tolls dropped', canonical_url: 'https://openvibe.news/s/1' }, { at: ago(20) }),
        send('news.story.updated', { news_id: 'sty_1', topic: 'Tolls doubled', canonical_url: 'https://openvibe.news/s/1' }, { at: ago(30) }),
    ]);
    r = await row('news', 'story', 'sty_1');
    assert.deepStrictEqual([r.title, new Date(r.occurred_at).toISOString()], ['News: Tolls dropped', ago(20)], 'of two overlapping writes the newer wins');

    // Collector, then a late event: the Wiki search read is the page as it is now; an older event for it neither brings an
    // old title back nor adds a second card for the same page.
    const page = (id, over = {}) => ({ id, space: 'food', slug: id, state: 'published', visibility: 'public', noindex: false,
        url: `https://openvibe.wiki/food/${id}`, revision_published_at: ago(15), ...over });
    routes = { '/api/v1/search': { results: [page('pg_sourdough', { title: 'Sourdough starter, day two' })] } };
    await sources.wikiPages();
    await send('wiki.page.updated', { canonical_url: 'https://openvibe.wiki/food/pg_sourdough', publication_state: 'published', indexability: { decision: 'index', reasons: [] }, space: 'food', slug: 'pg_sourdough', title: 'Sourdough starter', visibility: 'public' },
        { at: ago(25), subject: { type: 'page', id: 'pg_sourdough', revision: 2 } });
    assert.deepStrictEqual((await rowsAt('wiki', 'https://openvibe.wiki/food/pg_sourdough')).map((x) => [x.source_type, x.title]),
        [['page', 'Sourdough starter, day two']], 'one card, the read\'s title');
    // Event, then the collector: the read refreshes the Events row instead of adding its own.
    await send('wiki.page.published', { canonical_url: 'https://openvibe.wiki/food/pg_rye', publication_state: 'published', indexability: { decision: 'index', reasons: [] }, space: 'food', slug: 'pg_rye', title: 'Rye', visibility: 'public' },
        { at: ago(25), subject: { type: 'page', id: 'pg_rye', revision: 1 } });
    routes = { '/api/v1/search': { results: [page('pg_rye', { title: 'Rye bread' })] } };
    await sources.wikiPages();
    assert.deepStrictEqual((await rowsAt('wiki', 'https://openvibe.wiki/food/pg_rye')).map((x) => [x.source_type, x.title]), [['post', 'Rye bread']]);

    // ── 3. Edits and withdrawals by the producer's id ────────────────────────────────────────────────────────────────
    const blogEvent = (type, url, visibility = 'public') => send(type, { canonical_url: url, publication_state: type.endsWith('deleted') ? 'deleted' : type.endsWith('unpublished') ? 'unpublished' : 'published',
        indexability: url ? { decision: 'index', reasons: [] } : null, blog: { id: 'blg_1', handle: 'alex' }, visibility: 'public' },
    { visibility, subject: { type: 'post', id: 'pst_kettles', revision: 2 }, at: new Date().toISOString() });
    // An edit that moves the post (blog.post.updated: new revision or address, sent after the reads above) refreshes its
    // card and keeps its title.
    await blogEvent('blog.post.updated', 'https://openvibe.blog/@alex/kettles-2026');
    r = await row('blog', 'post', 'pst_kettles');
    assert.deepStrictEqual([r.url, r.title], ['https://openvibe.blog/@alex/kettles-2026', 'Kettles, ranked']);
    // Unpublished: an internal tombstone with no URL, by the post's id; the card leaves.
    await blogEvent('blog.post.unpublished', null, 'internal');
    assert.strictEqual(await row('blog', 'post', 'pst_kettles'), undefined, 'blog.post.unpublished takes the card out');
    // A post only the RSS read knows (keyed by its address) leaves on a deletion that names the address.
    routes = { '/feed.xml': rss('<description>x</description>').replace(/kettles/g, 'mugs') };
    await sources.blogPosts();
    assert.ok(await row('blog', 'post', 'https://openvibe.blog/@alex/mugs'));
    await send('blog.post.deleted', { canonical_url: 'https://openvibe.blog/@alex/mugs', publication_state: 'deleted', indexability: null, blog: { id: 'blg_1', handle: 'alex' }, visibility: 'public' },
        { visibility: 'internal', subject: { type: 'post', id: 'pst_mugs', revision: 1 } });
    assert.strictEqual(await row('blog', 'post', 'https://openvibe.blog/@alex/mugs'), undefined, 'blog.post.deleted by address');
    // A post edited out of public view (blog.post.updated, internal envelope) leaves too.
    await send('blog.post.published', { canonical_url: 'https://openvibe.blog/@alex/cups', publication_state: 'published', indexability: { decision: 'index', reasons: [] }, blog: { id: 'blg_1', handle: 'alex' }, visibility: 'public' },
        { subject: { type: 'post', id: 'pst_cups', revision: 1 } });
    assert.ok(await row('blog', 'post', 'pst_cups'));
    await send('blog.post.updated', { canonical_url: 'https://openvibe.blog/@alex/cups', publication_state: 'published', indexability: { decision: 'noindex', reasons: ['members_only'] }, blog: { id: 'blg_1', handle: 'alex' }, visibility: 'members' },
        { visibility: 'internal', subject: { type: 'post', id: 'pst_cups', revision: 2 } });
    assert.strictEqual(await row('blog', 'post', 'pst_cups'), undefined, 'no longer public: out');

    // Wiki: a deleted page's tombstone (internal, no URL) removes the card the search read wrote.
    await send('wiki.page.deleted', { canonical_url: null, publication_state: 'deleted', indexability: null, space: 'food', slug: 'pg_sourdough', visibility: 'public' },
        { visibility: 'internal', subject: { type: 'page', id: 'pg_sourdough', revision: 2 } });
    assert.deepStrictEqual(await rowsAt('wiki', 'https://openvibe.wiki/food/pg_sourdough'), [], 'wiki.page.deleted takes out the search read\'s row');
    // The search read showing a page no longer indexable removes the Events row for it.
    routes = { '/api/v1/search': { results: [page('pg_rye', { title: 'Rye bread', noindex: true })] } };
    await sources.wikiPages();
    assert.deepStrictEqual(await rowsAt('wiki', 'https://openvibe.wiki/food/pg_rye'), [], 'a page the read shows withdrawn leaves under its producer id');

    // ── 4. Pictures, as Pics really sends them ───────────────────────────────────────────────────────────────────────
    assert.deepStrictEqual(eventToItems(envelope('mediahub.picture.uploaded', { picture: 'pic_01ARZ3NDEKTSV4RRFFQ69G5FAV', owner: { type: 'user', id: A }, uploaded_at: ago(5) },
        { visibility: 'internal', subject: { type: 'picture', id: 'pic_01ARZ3NDEKTSV4RRFFQ69G5FAV' } })), { items: [], remove: [] }, 'the upload event adds no card');
    const PIC = 'pic_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const gallery = (over) => ({ pictures: [{ id: PIC, slug: 'Abcdef23', width: 800, height: 600, listed: true, tags: [], author: 'Alex', published_at: ago(10),
        links: { page: 'https://openvibe.pics/i/Abcdef23', thumb: 'https://openvibe.pics/i/Abcdef23/thumb.webp' }, ...over }], next: null });
    const pic = () => row('pics', 'picture', PIC);
    routes = { '/api/v1/gallery': gallery({ title: 'Snow on the pier', description: 'Morning, minus four' }) };
    await sources.publicPictures();
    assert.deepStrictEqual([(await pic()).title, (await pic()).text], ['Snow on the pier', 'Morning, minus four']);
    routes = { '/api/v1/gallery': gallery({ title: 'Snow on the pier' }) };
    await sources.publicPictures();
    assert.strictEqual((await pic()).text, 'Morning, minus four', 'a description the entry leaves out is kept');
    routes = { '/api/v1/gallery': gallery({ title: 'Snow on the pier', description: '' }) };
    await sources.publicPictures();
    assert.ok(!(await pic()).text, 'an emptied description clears');
    routes = { '/api/v1/gallery': gallery({ title: '', description: '' }) };
    await sources.publicPictures();
    assert.strictEqual((await pic()).title, 'Picture on OpenVibe.Pics', 'an emptied title is the picture untitled now');

    // An event that states everything says nothing to keep.
    assert.strictEqual(eventToItems(envelope('deals.offer.created', { offer_id: 'off_3', title: 'T', description: 'D', url: 'https://openvibe.deals/o/3' })).items[0].keep, undefined);
    console.log('feed-partial-updates: kept, cleared and replaced as sent; late writes change nothing; Blog/Wiki withdrawals by producer id; real Pics');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
