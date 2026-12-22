'use strict';
// 12-21: a site's feed needs no withdrawal receipts. Eight site PRs (Coupons, Deals, Wiki, Reviews, Meme, News, Tours,
// Bot) waited on the same three gaps in server/feed/site-feeds.js; each is checked here on the real store:
//   1. a list believed whole removes every row this reader alone stored for the site that it does not name (the oldest
//      item, the last item, a genuine empty list), and only then: a list cut by its producer (49 of 50), continued,
//      partial, restored, without a total, or with an item this reader refuses removes nothing, and a later 304 keeps
//      it so. Network's own cards, other collectors' rows and rows they share stay; a URL twin is the row it updated;
//   2. the slow sweep asks only this reader's own rows outside the list, only on the site's canonical public origin
//      (never the loopback transport, a subdomain or credentials): 404/410 removes the row only while it is still
//      this reader's and unchanged; anything else keeps it; at most once a day, a few rows a pass, nothing under a drill;
//   3. an edited item updates its words, picture and price in place and keeps its place; a price left out keeps the
//      stored one (never $0), a stated 0 is a genuine 0.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createSiteFeeds, SWEEP_BUDGET } = require('../server/feed/site-feeds');

const FEED = '/api/v1/feed/public';
const ids = async (db, service) => (await db.prepare('SELECT source_id FROM feed_items WHERE source_service = ? ORDER BY source_id').all(service)).map((x) => x.source_id);

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-21T12:00:00Z');
    const lists = {};   // origin → () => body
    const tags = {};    // origin → the ETag its list answers with
    const pages = {};   // href → async (method) => Response
    const asked = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        const method = opts.method || 'GET';
        asked.push(`${method} ${u.href}`);
        if (u.pathname === FEED) {
            if (!lists[u.origin]) return new Response('{}', { status: 404 });
            const inm = opts.headers && opts.headers['If-None-Match'];
            if (tags[u.origin] && inm === tags[u.origin]) return new Response(null, { status: 304 });
            return new Response(JSON.stringify(lists[u.origin]()), { status: 200, headers: { 'content-type': 'application/json', ...(tags[u.origin] ? { etag: tags[u.origin] } : {}) } });
        }
        const page = pages[u.href];
        if (!page) return new Response('ok', { status: 200 });
        return await page(method);
    };
    const sites = [
        { id: 'coupons', name: 'Coupons', url: 'https://openvibe.coupons' },
        { id: 'deals', name: 'Deals', url: 'https://openvibe.deals' },
        { id: 'news', name: 'News', url: 'https://openvibe.news' },
    ];
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites, drill: false });
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [] });
    lists['https://openvibe.news'] = () => ({ site: 'news', items: [] });
    const coupon = (id, hour) => ({ id, type: 'coupon', kind: 'deal', title: `Coupon ${id}`, url: `https://openvibe.coupons/c/${id}`, at: `2026-12-21T${hour}:00:00Z` });
    const pass = async () => { t += 5 * 60 * 1000; await feeds.run(); };

    // ── 1. a whole list, and only a whole list ─────────────────────────────────────────────────────────────────────
    // Network's own card for the site, and an independent collector's row of the same type (neither from the list).
    await store.upsertItem(db, { source_service: 'coupons', source_type: 'stat', source_id: 'week', kind: 'report', title: 'Coupons this week', url: 'https://openvibe.coupons/stats', site: 'coupons', site_name: 'Coupons', origin: 'system', occurred_at: '2026-12-21T07:00:00Z' });
    await store.upsertItem(db, { source_service: 'coupons', source_type: 'coupon', source_id: 'collected', kind: 'deal', title: 'A collected coupon', url: 'https://openvibe.coupons/c/collected', site: 'coupons', site_name: 'Coupons', origin: 'system', occurred_at: '2026-12-21T08:00:00Z' });
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', site_name: 'Coupons', items: [coupon('c2', '11'), coupon('c1', '10'), coupon('c3', '09')] });
    await feeds.run();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c1', 'c2', 'c3', 'collected', 'week'], 'the first list is stored');
    const via = async (id) => (await db.prepare("SELECT via FROM feed_items WHERE source_service = 'coupons' AND source_id = ?").get(id)).via;
    assert.deepStrictEqual([await via('c1'), await via('collected'), await via('week')], ['site', null, null], 'the reader marks only the rows it created');

    // A page as long as the limit asked is not whole.
    const full = Array.from({ length: 50 }, (_, i) => coupon(`f${i}`, '11'));
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [coupon('c2', '11'), ...full.slice(1)], complete: true, total: 50 });
    await pass();
    assert.ok((await ids(db, 'coupons')).includes('c3'), 'a full page saying complete removes nothing outside its time');
    for (const f of full.slice(1)) await store.removeItem(db, 'coupons', 'coupon', f.id);

    // Lists that say `complete` but are not proven whole: c3 (older than the list, so the time-window rule keeps it)
    // must stay through every one of them, and through the 304 that follows.
    const head = [coupon('c2', '11'), coupon('c1', '10')];
    const unproven = [
        ['cut by its producer (49 of 50: a bad row dropped)', { complete: true, total: 3 }],
        ['continued', { complete: true, total: 2, next: 'cursor-2' }],
        ['has_more', { complete: true, total: 2, has_more: true }],
        ['partial (an outage on the site)', { complete: true, total: 2, partial: true }],
        ['without a total', { complete: true }],
        ['complete as a string', { complete: 'true', total: 2 }],
        ['with restored rows outside it', { complete: true, total: 2, restored: [coupon('c1', '10')] }],
    ];
    for (const [why, extra] of unproven) {
        lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: head, ...extra });
        await pass();
        assert.ok((await ids(db, 'coupons')).includes('c3'), `a list ${why} removes nothing beyond the time-window rule`);
    }
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [...head, { ...coupon('cx', '10'), url: 'https://elsewhere.example/c/cx' }], complete: true, total: 3 });
    await pass();
    assert.ok((await ids(db, 'coupons')).includes('c3'), 'a list with an item this reader refuses is not whole');
    // The Space case: a continued 49/50 answer, then 304 while it is unchanged: still nothing lost.
    tags['https://openvibe.coupons'] = '"space-49"';
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: head, complete: true, total: 3, next: 'p2' });
    await pass();
    asked.length = 0;
    await pass();
    assert.ok(asked.includes(`GET https://openvibe.coupons${FEED}?limit=50`), 'the next pass asks again');
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c1', 'c2', 'c3', 'collected', 'week'], 'a continued list and the 304 after it keep every still-public card');
    delete tags['https://openvibe.coupons'];

    // A proven whole list removes the oldest item; the collector's row of the same type and Network's card stay.
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: head, complete: true, total: 2 });
    await pass();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c1', 'c2', 'collected', 'week'], 'a whole list removes the oldest item; other producers\' rows stay');

    // A row the reader created that a collector then wrote is shared, so the reader alone no longer removes it.
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [coupon('c5', '08'), ...head], complete: true, total: 3 });
    await pass();
    await store.upsertItem(db, { source_service: 'coupons', source_type: 'coupon', source_id: 'c5', kind: 'deal', title: 'Coupon c5 (collected)', url: 'https://openvibe.coupons/c/c5', site: 'coupons', site_name: 'Coupons', origin: 'system', occurred_at: '2026-12-21T08:00:00Z' });
    assert.strictEqual(await via('c5'), null, 'another producer\'s write makes the row shared');
    // The newest item leaves, then a genuine empty list empties what the reader alone stored.
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [coupon('c1', '10')], complete: true, total: 1 });
    await pass();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c1', 'c5', 'collected', 'week'], 'the newest item leaves; the shared row stays');
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [], complete: true, total: 0 });
    await pass();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c5', 'collected', 'week'], 'a genuine empty list removes the last item, and only the reader\'s own');
    // Without the flag an empty list removes nothing.
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [coupon('c9', '10')] });
    await pass();
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [] });
    await pass();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c5', 'c9', 'collected', 'week'], 'an empty list without the flag keeps what it had');

    // URL twins: an item re-keyed by its site updates the row already at its address; that row is the item.
    const story = (id, hour, url) => ({ id, type: 'story', kind: 'news', title: `Story ${id}`, url, at: `2026-12-21T${hour}:00:00Z` });
    const U = 'https://openvibe.news/s/kettles';
    lists['https://openvibe.news'] = () => ({ site: 'news', items: [story('s-old', '11', U)] });
    await pass();
    lists['https://openvibe.news'] = () => ({ site: 'news', items: [story('s-new', '10', U)] });
    await pass();
    assert.deepStrictEqual(await ids(db, 'news'), ['s-old'], 'the time-window rule keeps the twin the item updated');
    lists['https://openvibe.news'] = () => ({ site: 'news', items: [story('s-new', '10', U)], complete: true, total: 1 });
    await pass();
    assert.deepStrictEqual(await ids(db, 'news'), ['s-old'], 'a whole list keeps the twin the item updated');
    // A twin a collector stored stays the collector's (shared), so the site's whole list never removes it.
    const V = 'https://openvibe.news/s/teapots';
    await store.upsertItem(db, { source_service: 'news', source_type: 'story', source_id: 'c-col', kind: 'news', title: 'Teapots', url: V, site: 'news', site_name: 'News', origin: 'system', occurred_at: '2026-12-21T09:00:00Z' });
    lists['https://openvibe.news'] = () => ({ site: 'news', items: [story('s-new', '10', U), story('s-v', '09', V)], complete: true, total: 2 });
    await pass();
    assert.deepStrictEqual(await ids(db, 'news'), ['c-col', 's-old'], 'the collector\'s twin takes the item');
    lists['https://openvibe.news'] = () => ({ site: 'news', items: [], complete: true, total: 0 });
    await pass();
    assert.deepStrictEqual(await ids(db, 'news'), ['c-col'], 'a genuine empty list removes the reader\'s own twin, never the collector\'s');

    // ── 3. edits and prices ────────────────────────────────────────────────────────────────────────────────────────
    const deal = (id, hour, extra = {}) => ({ id, type: 'offer', kind: 'deal', title: `Deal ${id}`, text: 'Half off', url: `https://openvibe.deals/o/${id}`, picture: `https://openvibe.deals/p/${id}.jpg`, at: `2026-12-21T${hour}:00:00Z`, price: { amount: 10, currency: 'usd' }, ...extra });
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d2', '11'), deal('d1', '10', { price: { amount: 17, currency: 'USD' }, was: 23 })] });
    await pass();
    const rank = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'deals' ORDER BY occurred_at DESC, id DESC").all()).map((x) => x.source_id);
    const priceOf = async (id) => {
        const r = await db.prepare("SELECT price_amount, price_currency, was_price FROM feed_items WHERE source_service = 'deals' AND source_id = ?").get(id);
        return [r.price_amount == null ? null : Number(r.price_amount), r.price_currency, r.was_price == null ? null : Number(r.was_price)];
    };
    const before = await db.prepare("SELECT occurred_at FROM feed_items WHERE source_service = 'deals' AND source_id = 'd1'").get();
    assert.deepStrictEqual(await priceOf('d1'), [17, 'USD', 23], 'a new item carries its price');
    assert.deepStrictEqual(await rank(), ['d2', 'd1']);
    // An edit that leaves the price out: the words change, the $17/$23 stays (never $0).
    const { price: _p, ...unpriced } = deal('d1', '10', { title: 'Blue kettle', text: 'Now in blue', picture: 'https://openvibe.deals/p/d1-new.jpg', store: 'Kettle Shop' });
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [unpriced, deal('d2', '11')] });
    await pass();
    const after = await db.prepare("SELECT title, text, picture_url, store_name, occurred_at FROM feed_items WHERE source_service = 'deals' AND source_id = 'd1'").get();
    assert.deepStrictEqual([after.title, after.text, after.picture_url, after.store_name], ['Blue kettle', 'Now in blue', 'https://openvibe.deals/p/d1-new.jpg', 'Kettle Shop'], 'the edit updates the stored copy');
    assert.deepStrictEqual(await priceOf('d1'), [17, 'USD', 23], 'a price left out keeps the stored $17 and was-$23');
    assert.strictEqual(new Date(after.occurred_at).toISOString(), new Date(before.occurred_at).toISOString(), 'the edit keeps the item\'s time');
    assert.deepStrictEqual(await rank(), ['d2', 'd1'], 'and its place in the feed');
    // A new price and was-price replace it; a stated 0 is a genuine free offer (the was-price, left out, stays).
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d1', '10', { price: { amount: '8.00', currency: 'USD' }, was: 10 }), deal('d2', '11')] });
    await pass();
    assert.deepStrictEqual(await priceOf('d1'), [8, 'USD', 10], 'an edited price and was-price arrive');
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d1', '10', { price: { amount: 0, currency: 'USD' } }), deal('d2', '11')] });
    await pass();
    assert.deepStrictEqual(await priceOf('d1'), [0, 'USD', 10], 'a stated 0 is stored as 0');
    // The store itself: nothing stated is nothing (a collector's unpriced row is not $0), and is no erasure.
    const row = { source_service: 'deals', source_type: 'offer', source_id: 'x1', kind: 'deal', title: 'An offer', url: 'https://openvibe.deals/o/x1', site: 'deals', site_name: 'Deals', origin: 'system', occurred_at: '2026-12-21T09:00:00Z' };
    await store.upsertItem(db, { ...row, price_amount: null, price_currency: null, was_price: null });
    assert.deepStrictEqual(await priceOf('x1'), [null, null, null], 'an unpriced offer has no price, not $0');
    await store.upsertItem(db, { ...row, price_amount: 17, price_currency: 'USD', was_price: 23 });
    await store.upsertItem(db, { ...row, price_amount: null, price_currency: null, was_price: '' });
    assert.deepStrictEqual(await priceOf('x1'), [17, 'USD', 23], 'a later unpriced read keeps $17/$23');
    await store.upsertItem(db, { ...row, price_amount: 0, price_currency: 'USD', was_price: 0 });
    assert.deepStrictEqual(await priceOf('x1'), [0, 'USD', 0], 'a stated 0 replaces it');

    // ── 2. the slow sweep ──────────────────────────────────────────────────────────────────────────────────────────
    // Tours is read over a loopback transport (as Work's OV_WORK_URL can be); its canonical origin is the public one.
    const LOOP = 'http://127.0.0.1:4555';
    const tours = { id: 'tours', name: 'Tours', url: 'https://openvibe.tours', fetchUrl: LOOP };
    const tf = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [tours], drill: false });
    const tour = (id, url = `https://openvibe.tours/t/${id}`) => ({ id, type: 'tour', title: `Tour ${id}`, url, at: '2026-12-20T10:00:00Z' });
    const mine = ['gone', 'gone410', 'ok', 'offsite', 'error', 'moved', 'later', 'stale', 'shared'];
    const first = [...mine.map((id) => tour(id)), tour('loop', 'https://127.0.0.1:4555/t/loop'), tour('sub', 'https://cdn.openvibe.tours/t/sub'), tour('cred', 'https://u:p@openvibe.tours/t/cred')];
    lists[LOOP] = () => ({ site: 'tours', items: first });
    await tf.run();
    // A collector's row of the site (not the reader's), whose page is gone too.
    await store.upsertItem(db, { source_service: 'tours', source_type: 'tour', source_id: 'collected', kind: 'update', title: 'Collected tour', url: 'https://openvibe.tours/t/collected', site: 'tours', site_name: 'Tours', origin: 'system', occurred_at: '2026-12-20T10:00:00Z' });
    lists[LOOP] = () => ({ site: 'tours', items: [{ id: 'listed', type: 'tour', title: 'Listed tour', url: 'https://openvibe.tours/t/listed', at: '2026-12-21T11:00:00Z' }] });
    await tf.run();
    const toursRow = (id, extra = {}) => ({ source_service: 'tours', source_type: 'tour', source_id: id, kind: 'update', title: `Tour ${id}`, url: `https://openvibe.tours/t/${id}`, site: 'tours', site_name: 'Tours', origin: 'system', occurred_at: '2026-12-20T10:00:00Z', ...extra });
    for (const id of ['gone', 'collected', 'loop', 'sub', 'cred']) pages[`https://openvibe.tours/t/${id}`] = async () => new Response(null, { status: 404 });
    pages['https://127.0.0.1:4555/t/loop'] = async () => new Response(null, { status: 404 });
    pages['https://cdn.openvibe.tours/t/sub'] = async () => new Response(null, { status: 404 });
    pages['https://openvibe.tours/t/gone410'] = async (m) => new Response(null, { status: m === 'HEAD' ? 405 : 410 });
    pages['https://openvibe.tours/t/offsite'] = async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/404' } });
    pages['https://openvibe.tours/t/error'] = async () => new Response(null, { status: 500 });
    pages['https://openvibe.tours/t/moved'] = async () => new Response(null, { status: 301, headers: { location: '/t/moved-here' } });
    pages['https://openvibe.tours/t/moved-here'] = async () => new Response(null, { status: 404 });
    // While these two pages are asked, the row changes: the reader rewrites one (an edit), a collector writes the other.
    pages['https://openvibe.tours/t/stale'] = async () => { await store.upsertItem(db, toursRow('stale', { title: 'Tour stale, edited', via: 'site' })); return new Response(null, { status: 404 }); };
    pages['https://openvibe.tours/t/shared'] = async () => { await store.upsertItem(db, toursRow('shared', { title: 'Tour shared, collected' })); return new Response(null, { status: 404 }); };

    asked.length = 0;
    const off = await createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [tours], drill: true }).sweep();
    assert.deepStrictEqual([off, asked], [{ asked: 0, removed: 0 }, []], 'off under a restore drill');
    process.env.NETWORK_DRILL = '1';
    assert.deepStrictEqual(await tf.sweep(), { asked: 0, removed: 0 }, 'NETWORK_DRILL turns it off too');
    delete process.env.NETWORK_DRILL;

    const passes = [];
    for (let i = 0; i < 4; i++) passes.push((await tf.sweep()).asked);
    assert.ok(passes.every((n) => n <= SWEEP_BUDGET), `a small budget per pass (${passes})`);
    assert.strictEqual(passes.reduce((a, b) => a + b, 0), mine.length, `every own row on the public origin is asked once (${passes})`);
    assert.strictEqual(passes[passes.length - 1], 0);
    assert.deepStrictEqual(await ids(db, 'tours'), ['collected', 'cred', 'error', 'later', 'listed', 'loop', 'offsite', 'ok', 'shared', 'stale', 'sub'],
        '404, 410 (GET after a refused HEAD) and a 404 behind an on-site redirect leave; 500, 200, an off-site redirect, a row changed or shared while asked, and rows off the public origin stay');
    const pagesAsked = asked.filter((a) => !a.includes(FEED));
    assert.ok(pagesAsked.includes('HEAD https://openvibe.tours/t/gone410') && pagesAsked.includes('GET https://openvibe.tours/t/gone410'), 'GET when HEAD is refused');
    assert.ok(pagesAsked.includes('HEAD https://openvibe.tours/t/moved-here'), 'a redirect on the origin is followed');
    assert.deepStrictEqual(pagesAsked.filter((a) => !a.startsWith('HEAD https://openvibe.tours/t/') && !a.startsWith('GET https://openvibe.tours/t/')), [],
        'only the canonical public origin is asked: never the loopback transport, a subdomain, credentials or an off-site redirect');
    assert.ok(!pagesAsked.some((a) => /\/t\/(listed|collected)$/.test(a)), 'a listed row and another producer\'s row are never asked');

    asked.length = 0;
    assert.strictEqual((await tf.sweep()).asked, 0, 'at most once a day per row');
    assert.deepStrictEqual(asked, []);
    t += 25 * 60 * 60 * 1000;
    let again = 0;
    for (let i = 0; i < 3; i++) again += (await tf.sweep()).asked;
    assert.strictEqual(again, 5, 'a day later the reader\'s own kept rows on the origin are asked again (the shared one no more)');
    console.log('feed-site-feeds-complete: a proven whole list, the bound sweep and edits keep a site\'s feed true without receipts');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
