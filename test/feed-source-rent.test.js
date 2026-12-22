'use strict';
// Plan card 31 (SRC-01), Rent: what OpenVibe.Rent really serves at /api/v1/feed/public, read by Network's site-feeds
// beyond its 50-row page. The model below follows Rent's server/feed-source.js (OpenVibe.Rent main, 12-22) rule for
// rule, on synthetic listings only:
//   items      active, unexpired listings, newest first by id (a ULID), at most `limit` (1..100), `at` = created_at
//   tracked    every listing any reader was ever served (rent_feed_publications), whatever its limit
//   withdrawn  every tracked listing that is no longer active and unexpired, sorted by id, never cleared
//   restored   every tracked listing that is live again or still live outside the page, current fields, newest first
//   ETag       a hash of the body without generated_at; a matching If-None-Match answers 304
// Checked: the page edge (cut through rows of one time), newest, oldest, a reader at 100 before Network's 50, an edit below the page, a withdrawal
// and its return at the original time, an unchanged 304, a failed write rolled back then retried without the
// validator, the last item, the empty list, and another site's rows left alone.
const assert = require('assert');
const crypto = require('crypto');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const store = require('../server/feed/store');
const { SITES } = require('../server/frame/sites');

const ORIGIN = 'https://openvibe.rent';   // Rent's ORIGIN in server/feed-source.js: every item link is on it
const BASE = Date.parse('2026-12-01T00:00:00.000Z');
const idOf = (n) => `rnt_01KS${'0'.repeat(20)}${String(n).padStart(2, '0')}`;
// Listings 8, 9 and 10 were posted in the same instant (a bulk import): Rent orders by id, so its 50-row page edge
// (at 10) cuts through rows that share one `at`.
const atOf = (n) => new Date(BASE + (n >= 8 && n <= 10 ? 10 : n) * 60_000).toISOString();

function rentModel() {
    const listings = new Map();   // id → { id, n, title, city, price, state, expires }
    const tracked = new Set();
    let clock = Date.parse('2026-12-22T00:00:00.000Z');
    let down = false;
    const live = (l) => l && l.state === 'active' && l.expires > clock;
    const itemOf = (l) => ({ id: l.id, type: 'listing', kind: 'update', title: l.title, url: `${ORIGIN}/listings/${l.id}`,
        at: atOf(l.n), text: `Apartment · ${l.price} USD a month · ${l.city}` });
    function serve(limit) {
        const n = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 50));
        const page = [...listings.values()].filter(live).sort((a, b) => b.id.localeCompare(a.id)).slice(0, n);
        for (const l of page) tracked.add(l.id);
        const served = new Set(page.map((l) => l.id));
        const withdrawn = [...tracked].filter((id) => !live(listings.get(id))).sort().map((id) => ({ id, type: 'listing' }));
        const restored = [...tracked].filter((id) => live(listings.get(id)) && !served.has(id)).sort().reverse()
            .map((id) => itemOf(listings.get(id)));
        return { site: 'rent', site_name: 'Rent', items: page.map(itemOf), withdrawn, restored };
    }
    async function fetchImpl(url, opts = {}) {
        const u = new URL(url);
        assert.strictEqual(`${u.origin}${u.pathname}`, `${ORIGIN}/api/v1/feed/public`, 'Network asks Rent\'s own address');
        if (down) return new Response('{"error":"The list is not available right now","code":"feed.unavailable"}', { status: 503 });
        const body = JSON.stringify(serve(u.searchParams.get('limit')));
        const tag = `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`;
        const inm = String((opts.headers && opts.headers['If-None-Match']) || '').replace(/^W\//, '');
        if (inm && inm === tag) return new Response(null, { status: 304, headers: { etag: tag } });
        return new Response(`${body.slice(0, -1)},"generated_at":"${new Date(clock).toISOString()}"}`,
            { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', etag: tag, 'cache-control': 'public, max-age=60' } });
    }
    return {
        add(n) { listings.set(idOf(n), { id: idOf(n), n, title: `Flat ${n}`, city: 'Lisbon, PT', price: 1000 + n, state: 'active', expires: clock + 30 * 86_400_000 }); },
        get: (n) => listings.get(idOf(n)),
        tick(ms) { clock += ms; },
        set down(v) { down = v; },
        reader: (limit) => serve(limit),   // another reader of the same list (the site's own page, an agent at limit=100)
        fetchImpl,
    };
}

(async () => {
    const db = getDb();
    const rent = SITES.find((s) => s.id === 'rent');
    assert.ok(rent && rent.status === 'open', 'Rent is an open site, so site-feeds reads it');
    const siteUrl = rent.url && /^https:\/\//.test(rent.url) ? new URL(rent.url).origin : `https://${rent.host}`;
    assert.strictEqual(siteUrl, ORIGIN, 'Network reads Rent where Rent links its listings');

    await db.prepare("DELETE FROM feed_items WHERE source_service IN ('rent', 'tools')").run();
    await store.upsertItem(db, { source_service: 'tools', source_type: 'tool', source_id: 'tool_keep', kind: 'update', title: 'Another site',
        url: 'https://openvibe.tools/keep', site: 'tools', site_name: 'Tools', origin: 'system', visibility: 'public', occurred_at: atOf(0) });

    const model = rentModel();
    const asked = [];
    const fetchImpl = async (url, opts) => { asked.push((opts.headers && opts.headers['If-None-Match']) || null); return await model.fetchImpl(url, opts); };
    let t = Date.parse('2026-12-22T00:00:00.000Z');
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'rent', name: rent.name, url: siteUrl }] });
    const poll = async () => { t += 5 * 60_000; asked.length = 0; return await feeds.run(); };
    const rows = async () => await db.prepare("SELECT source_type, source_id, title, url, occurred_at FROM feed_items WHERE source_service = 'rent' ORDER BY source_id").all();
    const ids = async () => (await rows()).map((r) => r.source_id);
    const row = async (n) => (await rows()).find((r) => r.source_id === idOf(n));
    const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => idOf(a + i));
    const toolsLeft = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'tools'").all()).map((r) => r.source_id);

    // Sixty live listings. Network's first read asks for 50: the newest 50, nothing older yet.
    for (let n = 0; n < 60; n++) model.add(n);
    let r = await poll();
    assert.deepStrictEqual([r.changed, r.created], [1, 50]);
    assert.deepStrictEqual(asked, [null], 'the first read has no validator');
    assert.deepStrictEqual(await ids(), range(10, 59), 'newest 59 down to the page edge, 10');
    const first = await row(59);
    assert.strictEqual(first.url, `${ORIGIN}/listings/${idOf(59)}`);
    assert.strictEqual(first.source_type, 'listing');
    assert.strictEqual(new Date(first.occurred_at).toISOString(), atOf(59), 'a listing keeps the time it was posted');

    // Nothing changed: the next read sends the validator and Rent answers 304.
    r = await poll();
    assert.deepStrictEqual([r.changed, asked.length, typeof asked[0]], [0, 1, 'string'], 'unchanged answers 304');
    assert.deepStrictEqual(await ids(), range(10, 59));

    // A reader at limit=100 reads before Network: the ten below Network's page are now served once, so Rent sends them
    // in `restored` and Network takes them at their own times.
    assert.strictEqual(model.reader(100).items.length, 60);
    r = await poll();
    assert.strictEqual(r.changed, 1);
    assert.deepStrictEqual(await ids(), range(0, 59), 'the 100 reader first, then the 50 reader: all sixty, 8 and 9 too');
    assert.strictEqual(new Date((await row(0)).occurred_at).toISOString(), atOf(0), 'the oldest keeps its place');

    // A newer listing pushes 10 past the page edge: it stays, at its own time.
    model.add(60);
    await poll();
    assert.deepStrictEqual(await ids(), range(0, 60), 'newest added, nothing past the edge lost');
    assert.strictEqual(new Date((await row(10)).occurred_at).toISOString(), atOf(10));

    // An edit below the page reaches the card, which keeps its place.
    model.get(5).title = 'Flat 5, now with a garden';
    await poll();
    assert.strictEqual((await row(5)).title, 'Flat 5, now with a garden');
    assert.strictEqual(new Date((await row(5)).occurred_at).toISOString(), atOf(5));

    // The oldest is hidden: Rent withdraws it and only it leaves.
    model.get(0).state = 'hidden';
    await poll();
    assert.deepStrictEqual(await ids(), range(1, 60), 'the withdrawn oldest leaves; the rest of the history stays');
    // Shown again: back in its original place, not as a new post.
    model.get(0).state = 'active';
    await poll();
    assert.deepStrictEqual(await ids(), range(0, 60));
    assert.strictEqual(new Date((await row(0)).occurred_at).toISOString(), atOf(0), 'republished at its original time');

    // Rent is down: nothing changes, and the next read still sends the old validator (nothing was applied).
    model.down = true;
    r = await poll();
    assert.strictEqual(r.changed, 0);
    model.down = false;
    assert.deepStrictEqual(await ids(), range(0, 60));

    // A write fails partway through Rent's answer: the whole answer rolls back, and the next read asks without a
    // validator, so the change is applied rather than skipped behind a 304.
    model.get(60).state = 'removed';
    model.get(1).title = 'Flat 1, price lowered';
    const upsert = store.upsertItem;
    let calls = 0;
    store.upsertItem = async (...a) => { if (++calls === 3) throw new Error('write failed'); return await upsert(...a); };
    try { r = await poll(); } finally { store.upsertItem = upsert; }
    assert.strictEqual(r.changed, 0);
    assert.deepStrictEqual(await ids(), range(0, 60), 'rolled back: the withdrawal did not half apply');
    assert.strictEqual((await row(1)).title, 'Flat 1');
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [1, [null]], 'the retry has no validator');
    assert.deepStrictEqual(await ids(), range(0, 59));
    assert.strictEqual((await row(1)).title, 'Flat 1, price lowered');

    // Everything but one expires: the last listing stays, the rest leave.
    for (let n = 0; n < 59; n++) model.get(n).expires = 0;
    await poll();
    assert.deepStrictEqual(await ids(), [idOf(59)], 'only the last live listing is left');
    // The last one is removed too: an empty list empties Rent's rows and nothing else.
    model.get(59).state = 'removed';
    r = await poll();
    assert.strictEqual(r.changed, 1);
    assert.deepStrictEqual(await ids(), [], 'the empty list removes the last item');
    assert.deepStrictEqual(await toolsLeft(), ['tool_keep'], 'another site\'s rows are untouched');
    r = await poll();
    assert.deepStrictEqual([r.changed, typeof asked[0]], [0, 'string'], 'the empty list answers 304 too');
    assert.deepStrictEqual(await ids(), []);

    console.log('feed-source-rent: Rent\'s real list reads right past the page edge, on 304, rollback, the last item and the empty list');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
