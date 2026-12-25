'use strict';
// Plan W3-FEED-02 ("preserve title/text on partial updates"), against what the producers really send (openvibe-contracts
// events/payloads and the public reads the collectors make):
//   1. a field left out keeps the card's; a field sent empty clears it, on a same-address row too, and an emptied
//      description never falls back to an older excerpt beside it;
//   2. a write older than the row's words (a late event, the loser of two overlapping writes) changes nothing: not the
//      words, not the card's time; a collector's read is the source as it is now;
//   3. a Blog post's and a Wiki page's edits and withdrawals reach the card by the id the producer names it with
//      (internal tombstones with no URL, a Blog row its RSS read keyed by address, a Wiki row its search read wrote);
//   4. pictures come from the Pics gallery read (mediahub.picture.uploaded is internal and carries no link or title);
//   5. both-orders-and-wiki-identity (review of #1595): each field by its own clock, so every order of the same writes
//      ends on the same card (a newer update that left the text out before an older one that cleared it; a site's list
//      cached from before a clear or a move); one Wiki page is one row, whoever writes it and whatever an earlier release
//      left behind;
//   6. an erased account's update, partial or not, stores no card (the erasure rule of main #1791).
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { eventToItems, apply } = require('../server/feed/events');
const { createFeedSources } = require('../server/feed/sources');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const fs = require('fs');
const path = require('path');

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
    assert.deepStrictEqual((await rowsAt('wiki', 'https://openvibe.wiki/food/pg_rye')).map((x) => [x.source_type, x.title]), [['page', 'Rye bread']],
        'the same key as when the read came first');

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
        { at: new Date().toISOString(), visibility: 'internal', subject: { type: 'page', id: 'pg_sourdough', revision: 2 } });
    assert.deepStrictEqual(await rowsAt('wiki', 'https://openvibe.wiki/food/pg_sourdough'), [], 'wiki.page.deleted takes out the search read\'s row');
    // A page the author marked noindex is still listed (Publishing's gate: noindex_requested keeps it out of search
    // engines, not out of feeds, and Wiki sends its events public): the search read leaves its card where it is.
    routes = { '/api/v1/search': { results: [page('pg_rye', { title: 'Rye bread', noindex: true })] } };
    await sources.wikiPages();
    assert.deepStrictEqual((await rowsAt('wiki', 'https://openvibe.wiki/food/pg_rye')).map((x) => x.source_type), ['page'], 'noindex is not a withdrawal');
    // The search read showing a page no longer published or public removes the Events row for it.
    routes = { '/api/v1/search': { results: [page('pg_rye', { title: 'Rye bread', visibility: 'members' })] } };
    await sources.wikiPages();
    assert.deepStrictEqual(await rowsAt('wiki', 'https://openvibe.wiki/food/pg_rye'), [], 'a page the read shows withdrawn leaves under its producer id');

    // A withdrawal sticks until Wiki lists the page again (independent retention/withdrawal check). Wiki's gate can hold a
    // published public page back (a rejected AI review): its wiki.page.updated is internal, but the search read still
    // returns the page as published and public, and a read fetched before a deletion can be written after it. Neither
    // read, nor a public event older than the withdrawal, brings the card back; Wiki's next public event does.
    const wikiPub = (type, id, { at, visibility = 'public', title = 'Held page' } = {}) => send(type, { canonical_url: `https://openvibe.wiki/food/${id}`,
        publication_state: 'published', indexability: { decision: visibility === 'public' ? 'index' : 'noindex', reasons: visibility === 'public' ? [] : ['ai_generated_unreviewed'] },
        space: 'food', slug: id, title, visibility: 'public' }, { at, visibility, subject: { type: 'page', id, revision: 2 } });
    const held = () => rowsAt('wiki', 'https://openvibe.wiki/food/pg_held');
    await wikiPub('wiki.page.published', 'pg_held', { at: ago(40) });
    assert.strictEqual((await held()).length, 1);
    await wikiPub('wiki.page.updated', 'pg_held', { at: ago(30), visibility: 'internal' });
    assert.deepStrictEqual(await held(), [], 'held by the gate: out');
    routes = { '/api/v1/search': { results: [page('pg_held', { title: 'Held page' })] } };
    await sources.wikiPages();
    assert.deepStrictEqual(await held(), [], 'the search read does not bring a held page back');
    await wikiPub('wiki.page.updated', 'pg_held', { at: ago(35), title: 'Held page, older' });
    assert.deepStrictEqual(await held(), [], 'a public event older than the withdrawal does not bring it back');
    await wikiPub('wiki.page.updated', 'pg_held', { at: ago(20), title: 'Held page, approved' });
    assert.deepStrictEqual((await held()).map((x) => x.title), ['Held page, approved'], 'listed again: back');
    await sources.wikiPages();
    assert.deepStrictEqual((await held()).map((x) => x.title), ['Held page'], 'and the read refreshes it again');
    // A read made before a deletion and written after it.
    await send('wiki.page.deleted', { canonical_url: null, publication_state: 'deleted', indexability: null, space: 'food', slug: 'pg_held', visibility: 'public' },
        { at: ago(1), visibility: 'internal', subject: { type: 'page', id: 'pg_held', revision: 2 } });
    await sources.wikiPages();
    assert.deepStrictEqual(await held(), [], 'a stale read does not bring a deleted page back');

    // A withdrawal older than the producer's newest public event for the page or post (delivered late, after it was listed
    // again) changes nothing: the newer event stands, and Wiki's read still refreshes the card. A newer withdrawal still
    // takes it out, and a public event older than that one does not bring it back.
    const late = () => rowsAt('wiki', 'https://openvibe.wiki/food/pg_late');
    await wikiPub('wiki.page.published', 'pg_late', { at: ago(30), title: 'Late page' });
    await wikiPub('wiki.page.updated', 'pg_late', { at: ago(10), title: 'Late page, approved' });
    await wikiPub('wiki.page.updated', 'pg_late', { at: ago(20), visibility: 'internal' });
    assert.deepStrictEqual((await late()).map((x) => x.title), ['Late page, approved'], 'a late, older hold does not take out a page listed since');
    routes = { '/api/v1/search': { results: [page('pg_late', { title: 'Late page, today' })] } };
    await sources.wikiPages();
    assert.deepStrictEqual((await late()).map((x) => x.title), ['Late page, today'], 'nor keep the read from refreshing it');
    await send('wiki.page.deleted', { canonical_url: null, publication_state: 'deleted', indexability: null, space: 'food', slug: 'pg_late', visibility: 'public' },
        { at: ago(25), visibility: 'internal', subject: { type: 'page', id: 'pg_late', revision: 2 } });
    assert.strictEqual((await late()).length, 1, 'a late, older deletion does not either');
    await wikiPub('wiki.page.updated', 'pg_late', { at: ago(5), visibility: 'internal' });
    assert.deepStrictEqual(await late(), [], 'a newer hold takes it out');
    const lateBlog = (type, { at, visibility = 'public', url = 'https://openvibe.blog/@alex/late', revision = 1 }) => send(type, { canonical_url: url,
        publication_state: type.endsWith('deleted') ? 'deleted' : type.endsWith('unpublished') ? 'unpublished' : 'published',
        indexability: url ? { decision: 'index', reasons: [] } : null, blog: { id: 'blg_1', handle: 'alex' }, visibility: 'public' },
    { at, visibility, subject: { type: 'post', id: 'pst_late', revision } });
    await lateBlog('blog.post.published', { at: ago(30) });
    await lateBlog('blog.post.published', { at: ago(10), revision: 2 });
    await lateBlog('blog.post.unpublished', { at: ago(20), visibility: 'internal', url: null });
    assert.ok(await row('blog', 'post', 'pst_late'), 'a late, older Blog unpublish does not take out a post listed since');
    await lateBlog('blog.post.deleted', { at: ago(25), visibility: 'internal' });
    assert.ok(await row('blog', 'post', 'pst_late'), 'nor a late, older deletion by its address');
    await lateBlog('blog.post.unpublished', { at: ago(5), visibility: 'internal', url: null });
    assert.strictEqual(await row('blog', 'post', 'pst_late'), undefined, 'a newer unpublish takes it out');
    await lateBlog('blog.post.published', { at: ago(8), revision: 2 });
    assert.strictEqual(await row('blog', 'post', 'pst_late'), undefined, 'a public Blog event older than the unpublish does not bring it back');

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

    // ── 5. both-orders-and-wiki-identity ─────────────────────────────────────────────────────────────────────────────
    // The same five Deals events in six arrival orders: every order ends on the newest title (the retitle, 40 min ago),
    // the newest words (the reword, 45), and the rest of the newest write (the retitle's counts and time). The clear (60)
    // is older than the reword, so it loses in every order; before the reword it clears whatever came first.
    const offer = (id, over) => ({ offer_id: id, url: `https://openvibe.deals/o/${id}`, ...over });
    const writes = {
        create: ['deals.offer.created', { title: 'Oak table', description: 'Solid oak, seats six' }, 100],
        clear: ['deals.offer.updated', { title: 'Oak table', description: '' }, 60],
        partial: ['deals.offer.updated', { counts: { likes: 7 } }, 50],
        reword: ['deals.offer.updated', { title: 'Oak table', description: 'With two chairs' }, 45],
        retitle: ['deals.offer.updated', { title: 'Oak table, sold', counts: { likes: 9 } }, 40],
    };
    const orders = [
        ['create', 'clear', 'partial', 'reword', 'retitle'], ['retitle', 'reword', 'partial', 'clear', 'create'],
        ['create', 'partial', 'clear', 'retitle', 'reword'], ['create', 'retitle', 'clear', 'partial', 'reword'],
        ['partial', 'create', 'reword', 'clear', 'retitle'], ['create', 'reword', 'retitle', 'partial', 'clear'],
    ];
    const card = (id) => db.prepare("SELECT title, text, counts, occurred_at FROM feed_items WHERE source_service = 'deals' AND source_type = 'offer' AND source_id = ?").get(id);
    for (const [n, order] of orders.entries()) {
        const id = `off_order_${n}`;
        for (const w of order) await send(writes[w][0], offer(id, writes[w][1]), { at: ago(writes[w][2]) });
        const c = await card(id);
        assert.deepStrictEqual([c.title, c.text, c.counts, new Date(c.occurred_at).toISOString()], ['Oak table, sold', 'With two chairs', { likes: 9 }, ago(40)],
            `every field by its own clock, in the order ${order.join(', ')}`);
    }
    // The reviewer's case on its own: a newer update that left the words out arrives before an older one that cleared them.
    await send('deals.offer.created', offer('off_clear', { title: 'Green chair', description: 'Velvet' }), { at: ago(100) });
    await send('deals.offer.updated', offer('off_clear', { counts: { likes: 3 } }), { at: ago(50) });
    await send('deals.offer.updated', offer('off_clear', { title: 'Green chair', description: '' }), { at: ago(60) });
    r = await card('off_clear');
    assert.deepStrictEqual([r.title, r.text, r.counts], ['Green chair', '', { likes: 3 }], 'the older clear still clears; the newer counts stay');

    // A site's list is the site when the list was made (generated_at): a copy made before a clear and a move (Deals'
    // event, 20 min ago) neither brings the words back nor moves the card back to its old address; a newer list does.
    let list = null;
    const siteFeeds = createSiteFeeds({ db, log: null, sites: [{ id: 'deals', name: 'Deals', url: 'https://openvibe.deals' }],
        fetchImpl: async () => new Response(JSON.stringify(list), { status: 200, headers: { 'content-type': 'application/json' } }) });
    const listed = (made, over = {}) => ({ site: 'deals', site_name: 'Deals', generated_at: ago(made), items: [{ id: 'off_lamp', type: 'offer', kind: 'deal',
        title: 'Brass lamp', text: 'Warm light, brass base', url: 'https://openvibe.deals/o/off_lamp', at: ago(120), ...over }] });
    list = listed(30);
    await siteFeeds.run();
    await send('deals.offer.updated', { offer_id: 'off_lamp', title: 'Brass lamp', description: '', url: 'https://openvibe.deals/o/off_lamp-moved' }, { at: ago(20) });
    await siteFeeds.run();
    r = await row('deals', 'offer', 'off_lamp');
    assert.deepStrictEqual([r.title, r.text, r.url], ['Brass lamp', '', 'https://openvibe.deals/o/off_lamp-moved'], 'a stale list undoes neither the clear nor the move');
    list = listed(10, { text: 'Now dimmable', url: 'https://openvibe.deals/o/off_lamp-moved' });
    await siteFeeds.run();
    r = await row('deals', 'offer', 'off_lamp');
    assert.deepStrictEqual([r.text, r.url], ['Now dimmable', 'https://openvibe.deals/o/off_lamp-moved'], 'a list made after the event sets the words');

    // One Wiki page, one row: an event and the search read at once, and the rows an earlier release left (wiki/post from
    // Events, often beside the search read's wiki/page) fold into wiki/page on the next write and in the migration.
    const wikiEvent = (id, title, at) => send('wiki.page.updated', { canonical_url: `https://openvibe.wiki/food/${id}`, publication_state: 'published',
        indexability: { decision: 'index', reasons: [] }, space: 'food', slug: id, title, visibility: 'public' }, { at, subject: { type: 'page', id, revision: 3 } });
    const wikiRows = (id) => db.prepare("SELECT source_type, title, text FROM feed_items WHERE source_service = 'wiki' AND source_id = ? ORDER BY source_type").all(id);
    routes = { '/api/v1/search': { results: [page('pg_both', { title: 'Both at once' })] } };
    await Promise.all([wikiEvent('pg_both', 'Both at once', ago(30)), sources.wikiPages()]);
    assert.deepStrictEqual((await wikiRows('pg_both')).map((x) => x.source_type), ['page'], 'concurrent writers: one row');
    const legacy = (type, id, title, text) => db.exec(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, text, url, site, site_name, occurred_at)
        VALUES ('wiki', '${type}', '${id}', 'wiki', '${title}', '${text}', 'https://openvibe.wiki/food/${id}', 'wiki', 'Wiki', now() - interval '2 hours')`);
    await legacy('post', 'pg_old', 'Old', 'Old words');
    await legacy('page', 'pg_old', 'Old', '');
    await wikiEvent('pg_old', 'Old page', ago(5));
    assert.deepStrictEqual(await wikiRows('pg_old'), [{ source_type: 'page', title: 'Old page', text: 'Old words' }], 'both old rows: folded into one, keeping the words');
    await legacy('post', 'pg_lone', 'Lone', 'Lone words');
    routes = { '/api/v1/search': { results: [page('pg_lone', { title: 'Lone page' })] } };
    await sources.wikiPages();
    assert.deepStrictEqual(await wikiRows('pg_lone'), [{ source_type: 'page', title: 'Lone page', text: 'Lone words' }], 'an old wiki/post row moves to wiki/page');
    await legacy('post', 'pg_mig', 'Mig', 'Mig words');
    await legacy('page', 'pg_mig', 'Mig', '');
    await legacy('post', 'pg_mig2', 'Mig two', '');
    await db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0143_feed_wiki_one_row.sql'), 'utf8'));
    assert.deepStrictEqual([...await wikiRows('pg_mig'), ...await wikiRows('pg_mig2')].map((x) => [x.source_type, x.title, x.text]),
        [['page', 'Mig', 'Mig words'], ['page', 'Mig two', '']], 'the migration folds the rows already there');

    // ── 6. An erased account (main #1791) ────────────────────────────────────────────────────────────────────────────
    // A partial update keeps what it left out, but only for someone still here: an erased account's update stores no
    // card, kept words or not.
    const GONE = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7X';
    await db.prepare("INSERT INTO users (username, display_name, password_hash, subject_id, deleted_at) VALUES ('gone-dealer', NULL, '!deleted', ?, now())").run(GONE);
    const gone = { subject: { type: 'user', id: GONE }, at: ago(20) };
    await send('deals.offer.created', { offer_id: 'off_gone', title: 'Red kettle', description: 'One litre', url: 'https://openvibe.deals/o/gone' }, gone);
    await send('deals.offer.updated', { offer_id: 'off_gone', url: 'https://openvibe.deals/o/gone' }, { ...gone, at: ago(10) });
    assert.strictEqual(await row('deals', 'offer', 'off_gone'), undefined, 'an erased account\'s update, partial or not, stores no card');

    // An event that states everything says nothing to keep.
    assert.strictEqual(eventToItems(envelope('deals.offer.created', { offer_id: 'off_3', title: 'T', description: 'D', url: 'https://openvibe.deals/o/3' })).items[0].keep, undefined);
    console.log('feed-partial-updates: kept, cleared and replaced as sent; late writes change nothing; Blog/Wiki withdrawals by producer id; real Pics; every order ends the same; one Wiki row');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
