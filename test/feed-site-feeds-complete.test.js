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
const { createFeedSources } = require('../server/feed/sources');
const { cardOf, foldCards } = require('../server/feed/card');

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
    // Like any silence, only on the second whole read in a row that misses it (SRC-01).
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: head, complete: true, total: 2 });
    await pass();
    assert.ok((await ids(db, 'coupons')).includes('c3'), 'one whole read that misses the oldest item leaves a receipt, not a removal');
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
    await pass();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c1', 'c5', 'collected', 'week'], 'the newest item leaves; the shared row stays');
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [], complete: true, total: 0 });
    await pass();
    await pass();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c5', 'collected', 'week'], 'a genuine empty list removes the last item, and only the reader\'s own');
    // Without the flag an empty list removes nothing.
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [coupon('c9', '10')] });
    await pass();
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [] });
    await pass();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c5', 'c9', 'collected', 'week'], 'an empty list without the flag keeps what it had');

    // partial-duplicate-304 (review of #1600): a list that names one item twice, or says it is partial or goes on, has
    // not shown that it covers everything inside its time, whether or not it says `complete`. Through two reads (the
    // two-read rule's second look) and the 304 that follows, every still-public row inside the list's time stays.
    const MEME = 'https://openvibe.meme';
    const mf = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'meme', name: 'Meme', url: MEME }], drill: false });
    const meme = (id, hour) => ({ id, type: 'meme', kind: 'meme', title: `Meme ${id}`, url: `${MEME}/m/${id}`, at: `2026-12-21T${hour}:00:00Z` });
    const [m4, m3, m2, m1] = [meme('m4', '11'), meme('m3', '10'), meme('m2', '09'), meme('m1', '08')];
    lists[MEME] = () => ({ site: 'meme', items: [m4, m3, m2, m1], complete: true, total: 4 });
    await mf.run();
    assert.deepStrictEqual(await ids(db, 'meme'), ['m1', 'm2', 'm3', 'm4'], 'partial-duplicate-304: the whole list is stored');
    const uncovered = [
        ['names one item twice and says complete (3 of 3 served, 2 distinct)', { items: [m4, m4, m1], complete: true, total: 3 }],
        ['names one item twice', { items: [m4, m1, m1] }],
        ['says it is partial', { items: [m4, m1], partial: true }],
        ['is truncated', { items: [m4, m1], truncated: true }],
        ['says complete: false', { items: [m4, m1], complete: false }],
        ['has more', { items: [m4, m1], has_more: true }],
        ['has a next page', { items: [m4, m1], next: '/api/v1/feed/public?cursor=2' }],
        ['has a next cursor', { items: [m4, m1], next_cursor: 'c2' }],
    ];
    for (const [i, [why, body]] of uncovered.entries()) {
        tags[MEME] = `"meme-${i}"`;
        lists[MEME] = () => ({ site: 'meme', ...body });
        for (let read = 0; read < 2; read++) { t += 5 * 60 * 1000; await mf.run(); }
        t += 5 * 60 * 1000;
        assert.strictEqual((await mf.run()).changed, 0, `partial-duplicate-304: a list that ${why} is answered 304 next`);
        assert.deepStrictEqual(await ids(db, 'meme'), ['m1', 'm2', 'm3', 'm4'], `partial-duplicate-304: a list that ${why}, read twice and then 304, keeps every still-public row`);
    }
    delete tags[MEME];
    // The control: the same items, distinct and proven whole, still remove what the list no longer names.
    lists[MEME] = () => ({ site: 'meme', items: [m4, m1], complete: true, total: 2 });
    for (let read = 0; read < 2; read++) { t += 5 * 60 * 1000; await mf.run(); }
    assert.deepStrictEqual(await ids(db, 'meme'), ['m1', 'm4'], 'partial-duplicate-304: a distinct, proven whole list still removes the rest');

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
    // A new price and was-price replace it; a stated 0 is a genuine free offer (a new amount that states no was-price
    // has none: the old one was stated beside the old price).
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d1', '10', { price: { amount: '8.00', currency: 'USD' }, was: 10 }), deal('d2', '11')] });
    await pass();
    assert.deepStrictEqual(await priceOf('d1'), [8, 'USD', 10], 'an edited price and was-price arrive');
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d1', '10', { price: { amount: 0, currency: 'USD' } }), deal('d2', '11')] });
    await pass();
    assert.deepStrictEqual(await priceOf('d1'), [0, 'USD', null], 'a stated 0 is stored as 0');
    // The store itself: nothing stated is nothing (a collector's unpriced row is not $0), and is no erasure.
    const row = { source_service: 'deals', source_type: 'offer', source_id: 'x1', kind: 'deal', title: 'An offer', url: 'https://openvibe.deals/o/x1', site: 'deals', site_name: 'Deals', origin: 'system', occurred_at: '2026-12-21T09:00:00Z' };
    await store.upsertItem(db, { ...row, price_amount: null, price_currency: null, was_price: null });
    assert.deepStrictEqual(await priceOf('x1'), [null, null, null], 'an unpriced offer has no price, not $0');
    await store.upsertItem(db, { ...row, price_amount: 17, price_currency: 'USD', was_price: 23 });
    await store.upsertItem(db, { ...row, price_amount: null, price_currency: null, was_price: '' });
    assert.deepStrictEqual(await priceOf('x1'), [17, 'USD', 23], 'a later unpriced read keeps $17/$23');
    await store.upsertItem(db, { ...row, price_amount: 0, price_currency: 'USD', was_price: 0 });
    assert.deepStrictEqual(await priceOf('x1'), [0, 'USD', 0], 'a stated 0 replaces it');

    // currency (review of #1600): an amount that is no number (blank, false, [], {}) is unknown, never $0; a price is its
    // amount and currency together; a new currency without a price before has none (the old one was in another currency).
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d3', '11', { price: { amount: 17, currency: 'USD' }, was: 23 })] });
    await pass();
    assert.deepStrictEqual(await priceOf('d3'), [17, 'USD', 23], 'currency: the stored price');
    const unknownAmounts = [['a blank', '  '], ['false', false], ['true', true], ['[]', []], ['[5]', [5]], ['{}', {}], ['null', null]];
    for (const [why, amount] of unknownAmounts) {
        lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d3', '11', { price: { amount, currency: 'USD' }, was: 0 })] });
        await pass();
        assert.deepStrictEqual(await priceOf('d3'), [17, 'USD', 23], `currency: an amount of ${why} is unknown and keeps $17/$23, never $0`);
    }
    for (const [why, price] of [['an amount without its currency', { amount: 30 }], ['a currency without its amount', { currency: 'EUR' }], ['a currency that is an array', { amount: 30, currency: ['EUR'] }]]) {
        lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d3', '11', { price, was: 40 })] });
        await pass();
        assert.deepStrictEqual(await priceOf('d3'), [17, 'USD', 23], `currency: ${why} is half a price and changes nothing`);
    }
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d3', '11', { price: { amount: 15, currency: 'EUR' } })] });
    await pass();
    assert.deepStrictEqual(await priceOf('d3'), [15, 'EUR', null], 'currency: a new currency without a price before has none (not $23 compared across currencies)');
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d3', '11', { price: { amount: 15, currency: 'GBP' }, was: 20 })] });
    await pass();
    assert.deepStrictEqual(await priceOf('d3'), [15, 'GBP', 20], 'currency: a new currency with its price before');
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d3', '11', { price: { amount: 14, currency: 'gbp' } })] });
    await pass();
    // A price before belongs to the price it was stated beside: a new amount that states none drops it (review of
    // f44d6e44: 17 USD was 23, then 25 USD, kept "was 23" under a higher price); the same price restated keeps it.
    assert.deepStrictEqual(await priceOf('d3'), [14, 'GBP', null], 'currency: a new amount without its price before drops the old one');
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d3', '11', { price: { amount: 14, currency: 'GBP' }, was: 20 })] });
    await pass();
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d3', '11', { price: { amount: 14, currency: 'gbp' } })] });
    await pass();
    assert.deepStrictEqual(await priceOf('d3'), [14, 'GBP', 20], 'currency: the same price restated keeps its price before');
    // The store, for every producer: half a price or a non-number is nothing, on a new row and on an edit.
    await store.upsertItem(db, { ...row, source_id: 'x2', url: 'https://openvibe.deals/o/x2', price_amount: false, price_currency: 'USD', was_price: [] });
    assert.deepStrictEqual(await priceOf('x2'), [null, null, null], 'currency: a false amount stores no price, not $0');
    await store.upsertItem(db, { ...row, source_id: 'x3', url: 'https://openvibe.deals/o/x3', price_amount: 5, price_currency: null, was_price: 9 });
    assert.deepStrictEqual(await priceOf('x3'), [null, null, null], 'currency: an amount without a currency stores no price');
    await store.upsertItem(db, { ...row, price_amount: ' ', price_currency: 'EUR', was_price: 4 });
    assert.deepStrictEqual(await priceOf('x1'), [0, 'USD', 0], 'currency: a blank amount with a new currency changes nothing');
    await store.upsertItem(db, { ...row, price_amount: null, price_currency: 'EUR', was_price: null });
    assert.deepStrictEqual(await priceOf('x1'), [0, 'USD', 0], 'currency: a currency alone never relabels the stored amount');
    await store.upsertItem(db, { ...row, price_amount: 12, price_currency: 'EUR' });
    assert.deepStrictEqual(await priceOf('x1'), [12, 'EUR', null], 'currency: a new currency drops the old price before');
    // The Deals collector reads the same way: an offer whose amount is null, blank or false is no $0 deal.
    const dealsSrc = createFeedSources({ db, now: () => t, log: { warn() {} }, config: { networkUrl: 'https://openvibe.network', feed: { dealsUrl: 'https://deals.test' } },
        fetchImpl: async (u) => ({ ok: true, status: 200, async json() {
            return String(u).includes('/api/v1/offers') ? { offers: [null, '', false].map((amount, i) => ({ id: `dq_${i}`, title: `Offer ${i}`, url: `https://openvibe.deals/d/q${i}`,
                created_at: '2026-12-21T09:00:00Z', feed: { price: { amount, currency: 'USD' }, was: null } })) } : {};
        } }) });
    await dealsSrc.dealOffers();
    for (const i of [0, 1, 2]) assert.deepStrictEqual(await priceOf(`dq_${i}`), [null, null, null], `currency: the Deals collector stores no $0 for offer ${i}`);
    // And a card never says an unknown price before is 0.
    const cardRow = async (id) => await db.prepare(`SELECT ${store.COLUMNS} FROM feed_items WHERE source_service = 'deals' AND source_id = ?`).get(id);
    await store.upsertItem(db, { ...row, source_id: 'x4', title: 'Another offer', url: 'https://openvibe.deals/o/x4', price_amount: 9, price_currency: 'USD', was_price: 11 });
    const folded = foldCards([await cardRow('x4'), await cardRow('x1'), await cardRow('dq_0')].map((r) => cardOf(r)), t);
    const group = folded.find((c) => c.group);
    assert.ok(group, 'currency: the deals fold into one run');
    const facts = Object.fromEntries(group.group.items.map((i) => [i.id.split(':').pop(), [i.price || null, i.was === undefined ? null : i.was]]));
    assert.deepStrictEqual(facts, { x4: [{ amount: 9, currency: 'USD' }, 11], x1: [{ amount: 12, currency: 'EUR' }, null], dq_0: [null, null] },
        'currency: a card shows a price before only beside its price, and an unknown one as nothing, never 0');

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
    // One 404/410 is a receipt (SRC-01); the same answer an hour later, the row unchanged, removes it.
    assert.deepStrictEqual(await ids(db, 'tours'), ['collected', 'cred', 'error', 'gone', 'gone410', 'later', 'listed', 'loop', 'moved', 'offsite', 'ok', 'shared', 'stale', 'sub'],
        'a first 404/410 removes nothing');
    t += 61 * 60 * 1000;
    let confirmed = 0;
    for (let i = 0; i < 2; i++) confirmed += (await tf.sweep()).asked;
    assert.strictEqual(confirmed, 3, 'an hour later only the rows that answered 404/410 are asked again');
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
