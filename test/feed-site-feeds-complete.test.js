'use strict';
// 12-21: a site's feed needs no withdrawal receipts. Eight site PRs (Coupons, Deals, Wiki, Reviews, Meme, News, Tours,
// Bot) waited on the same three gaps in server/feed/site-feeds.js; each is checked here on the real store:
//   1. a list that says `complete: true` removes every stored row of the site it does not name (the oldest item, the
//      last item, an empty list), and never a card Network made itself;
//   2. the slow sweep asks a row outside the list at its own page: 404/410 removes it, anything else keeps it, at most
//      once a day, a few rows a pass, redirects only on the site, and nothing under a restore drill;
//   3. an edited item updates its words, picture and price in place, and keeps its place in the feed.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createSiteFeeds, SWEEP_BUDGET } = require('../server/feed/site-feeds');

const json = (body, tag) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...(tag ? { etag: tag } : {}) } });
const ids = async (db, service) => (await db.prepare('SELECT source_id FROM feed_items WHERE source_service = ? ORDER BY source_id').all(service)).map((x) => x.source_id);

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-21T12:00:00Z');
    const lists = {};
    const pages = {};
    const asked = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        const method = opts.method || 'GET';
        asked.push(`${method} ${u.href}`);
        if (u.pathname === '/api/v1/feed/public') return lists[u.origin] ? json(lists[u.origin]()) : new Response('{}', { status: 404 });
        const page = pages[u.href];
        if (!page) return new Response('ok', { status: 200 });
        return page(method);
    };
    const sites = [
        { id: 'coupons', name: 'Coupons', url: 'https://openvibe.coupons' },
        { id: 'deals', name: 'Deals', url: 'https://openvibe.deals' },
        { id: 'tours', name: 'Tours', url: 'https://openvibe.tours' },
    ];
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites, drill: false });
    // Every site has a list from the first pass (a 404 would make it wait an hour).
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [] });
    lists['https://openvibe.tours'] = () => ({ site: 'tours', items: [] });
    const coupon = (id, hour) => ({ id, type: 'coupon', kind: 'deal', title: `Coupon ${id}`, url: `https://openvibe.coupons/c/${id}`, at: `2026-12-21T${hour}:00:00Z` });

    // ── 1. complete: true ──────────────────────────────────────────────────────────────────────────────────────────
    // Network's own card for the site (not from its list) and a row an older reader left of the same type.
    await store.upsertItem(db, { source_service: 'coupons', source_type: 'stat', source_id: 'week', kind: 'report', title: 'Coupons this week', url: 'https://openvibe.coupons/stats', site: 'coupons', site_name: 'Coupons', origin: 'system', occurred_at: '2026-12-21T07:00:00Z' });
    await store.upsertItem(db, { source_service: 'coupons', source_type: 'coupon', source_id: 'legacy', kind: 'deal', title: 'An old coupon', url: 'https://openvibe.coupons/c/legacy', site: 'coupons', site_name: 'Coupons', origin: 'system', occurred_at: '2026-12-21T08:00:00Z' });
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', site_name: 'Coupons', items: [coupon('c2', '11'), coupon('c1', '10'), coupon('c3', '09')] });
    await feeds.run();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c1', 'c2', 'c3', 'legacy', 'week'], 'the first list is stored; older rows are history without the flag');

    // A list as long as the limit asked is not believed complete: only today's time-window rule applies.
    const full = Array.from({ length: 50 }, (_, i) => coupon(`f${i}`, '11'));
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [coupon('c2', '11'), ...full.slice(1)], complete: true });
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.ok((await ids(db, 'coupons')).includes('c3') && (await ids(db, 'coupons')).includes('legacy'), 'a full page saying complete removes nothing outside its time');
    for (const f of full.slice(1)) await store.removeItem(db, 'coupons', 'coupon', f.id);

    // The oldest item leaves: today's rule keeps it (older than the list), a complete list removes it, and the legacy row.
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [coupon('c2', '11'), coupon('c1', '10')], complete: true });
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c1', 'c2', 'week'], 'a complete list removes the oldest item and the legacy row; Network\'s own card stays');

    // The newest item leaves, then the last one: an empty complete list empties the site's feed.
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [coupon('c1', '10')], complete: true });
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c1', 'week'], 'the newest item leaves');
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [], complete: true });
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['week'], 'an empty complete list removes the last item');
    // Without the flag an empty list removes nothing (today's rule stays).
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [coupon('c9', '10')] });
    t += 5 * 60 * 1000;
    await feeds.run();
    lists['https://openvibe.coupons'] = () => ({ site: 'coupons', items: [] });
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c9', 'week'], 'an empty list without the flag keeps what it had');

    // ── 3. an edited item ──────────────────────────────────────────────────────────────────────────────────────────
    const deal = (id, hour, extra = {}) => ({ id, type: 'offer', kind: 'deal', title: `Deal ${id}`, text: 'Half off', url: `https://openvibe.deals/o/${id}`, picture: `https://openvibe.deals/p/${id}.jpg`, at: `2026-12-21T${hour}:00:00Z`, price: { amount: 10, currency: 'usd' }, ...extra });
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d2', '11'), deal('d1', '10')] });
    t += 5 * 60 * 1000;
    await feeds.run();
    const rank = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'deals' ORDER BY occurred_at DESC, id DESC").all()).map((x) => x.source_id);
    const before = await db.prepare("SELECT occurred_at, price_amount, price_currency FROM feed_items WHERE source_service = 'deals' AND source_id = 'd1'").get();
    assert.strictEqual(Number(before.price_amount), 10, 'a new item carries its price');
    assert.strictEqual(before.price_currency, 'USD');
    assert.deepStrictEqual(await rank(), ['d2', 'd1']);
    lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [deal('d1', '12', { title: 'Blue kettle, now 8', text: 'Now 20% off', picture: 'https://openvibe.deals/p/d1-new.jpg', price: { amount: '8.00', currency: 'USD' }, was: 10, store: 'Kettle Shop' }), deal('d2', '11')] });
    t += 5 * 60 * 1000;
    await feeds.run();
    const after = await db.prepare("SELECT title, text, picture_url, price_amount, price_currency, was_price, store_name, occurred_at FROM feed_items WHERE source_service = 'deals' AND source_id = 'd1'").get();
    assert.deepStrictEqual([after.title, after.text, after.picture_url, Number(after.price_amount), after.price_currency, Number(after.was_price), after.store_name],
        ['Blue kettle, now 8', 'Now 20% off', 'https://openvibe.deals/p/d1-new.jpg', 8, 'USD', 10, 'Kettle Shop'], 'the edit updates the stored copy');
    assert.strictEqual(new Date(after.occurred_at).toISOString(), new Date(before.occurred_at).toISOString(), 'the edit keeps the item\'s time');
    assert.deepStrictEqual(await rank(), ['d2', 'd1'], 'and its place in the feed');

    // ── 2. the slow sweep ──────────────────────────────────────────────────────────────────────────────────────────
    const tour = (id, extra = {}) => ({ source_service: 'tours', source_type: 'tour', source_id: id, kind: 'update', title: `Tour ${id}`, url: `https://openvibe.tours/t/${id}`, site: 'tours', site_name: 'Tours', origin: 'system', occurred_at: '2026-12-20T10:00:00Z', ...extra });
    for (const id of ['gone', 'gone410', 'ok', 'offsite', 'error', 'moved', 'later']) await store.upsertItem(db, tour(id));
    await store.upsertItem(db, tour('elsewhere', { url: 'https://evil.example/t/elsewhere' }));
    pages['https://openvibe.tours/t/gone'] = () => new Response(null, { status: 404 });
    pages['https://openvibe.tours/t/gone410'] = (m) => new Response(null, { status: m === 'HEAD' ? 405 : 410 });
    pages['https://openvibe.tours/t/offsite'] = () => new Response(null, { status: 302, headers: { location: 'https://evil.example/404' } });
    pages['https://openvibe.tours/t/error'] = () => new Response(null, { status: 500 });
    pages['https://openvibe.tours/t/moved'] = () => new Response(null, { status: 301, headers: { location: '/t/moved-here' } });
    pages['https://openvibe.tours/t/moved-here'] = () => new Response(null, { status: 404 });
    lists['https://openvibe.tours'] = () => ({ site: 'tours', items: [{ id: 'listed', type: 'tour', title: 'Listed tour', url: 'https://openvibe.tours/t/listed', at: '2026-12-21T11:00:00Z' }] });
    t += 5 * 60 * 1000;
    await feeds.run();

    asked.length = 0;
    const off = await createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites, drill: true }).sweep();
    assert.deepStrictEqual([off, asked], [{ asked: 0, removed: 0 }, []], 'off under a restore drill');
    process.env.NETWORK_DRILL = '1';
    assert.deepStrictEqual(await feeds.sweep(), { asked: 0, removed: 0 }, 'NETWORK_DRILL turns it off too');
    delete process.env.NETWORK_DRILL;

    // Outside the lists: Coupons' own card and c9 (its last list was empty, without the flag) and seven tours; the
    // off-site tour row is never asked. Six a pass, the sites in turn.
    const passes = [];
    for (let i = 0; i < 3; i++) passes.push((await feeds.sweep()).asked);
    assert.deepStrictEqual(passes, [SWEEP_BUDGET, 9 - SWEEP_BUDGET, 0], 'a small budget per pass; the rest on the next one');
    assert.deepStrictEqual(await ids(db, 'tours'), ['elsewhere', 'error', 'later', 'listed', 'offsite', 'ok'],
        '404, 410 (GET after a refused HEAD) and a 404 behind an on-site redirect leave; 500, an off-site redirect and 200 stay');
    assert.deepStrictEqual(await ids(db, 'coupons'), ['c9', 'week'], 'a page that answers 200 stays');
    assert.ok(asked.includes('HEAD https://openvibe.tours/t/gone410') && asked.includes('GET https://openvibe.tours/t/gone410'), 'GET when HEAD is refused');
    assert.ok(asked.includes('HEAD https://openvibe.tours/t/moved-here'), 'a redirect on the site is followed');
    assert.ok(!asked.some((a) => a.includes('evil.example')), 'never off the site: no off-site redirect followed, no off-site row asked');
    assert.ok(!asked.some((a) => a.includes('/t/listed') || a.includes('openvibe.deals/o/')), 'a row the site lists is never asked');

    asked.length = 0;
    assert.strictEqual((await feeds.sweep()).asked, 0, 'at most once a day per row');
    assert.deepStrictEqual(asked, []);
    t += 25 * 60 * 60 * 1000;
    let again = 0;
    for (let i = 0; i < 3; i++) again += (await feeds.sweep()).asked;
    assert.strictEqual(again, 6, 'a day later the six kept rows are asked again');
    console.log('feed-site-feeds-complete: a complete list, the slow sweep and edits keep a site\'s feed true without receipts');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
