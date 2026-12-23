'use strict';
// Plan card 31 (SRC-01), Rent: what OpenVibe.Rent really serves at /api/v1/feed/public, read by Network's site-feeds
// beyond its 50-row page. Nothing here is a model of Rent: test/fixtures/rent-feed holds Rent's own producer byte for
// byte at the commit in its PIN.json (server/feed-source.js with its handler and SQL, server/listings/store.js and
// listings.js, server/db.js and the migrations behind rent_listings and rent_feed_publications), checked by git blob
// sha below. It runs on a database of its own (Rent's, as in production), behind Express on a loopback port, and
// Network's real reader and database read it. Listings are synthetic and written with Rent's own store functions.
//
// Checked: both reader orders (a reader at limit=100 before Network's first read, and after it), the restored rows
// Rent sends for listings below the page, the page edge cut through rows of one time, newest and oldest, a changed
// price and description below and inside the page, a withdrawal and its return at the original time, an expiry and
// a renewal, an unchanged 304, an outage (503) that keeps the validator and answers 304 after it, a change during
// the outage that arrives after it, a failed write rolled back then retried without the validator, the last item,
// the empty list, and another site's rows left alone.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { createTestDb } = require('openvibe-sdk/testing');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const feedStore = require('../server/feed/store');
const { SITES } = require('../server/frame/sites');

const RENT = path.join(__dirname, 'fixtures', 'rent-feed');
const PIN = JSON.parse(fs.readFileSync(path.join(RENT, 'PIN.json'), 'utf8'));
const blobSha = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const rentDb = require(path.join(RENT, 'server', 'db.js'));
const rentStore = require(path.join(RENT, 'server', 'listings', 'store.js'));
const rentFeed = require(path.join(RENT, 'server', 'feed-source.js'));

const DAY = 86_400_000;
const BASE = Date.parse('2026-12-01T00:00:00.000Z');
const idOf = (n) => `rnt_01KS${'0'.repeat(20)}${String(n).padStart(2, '0')}`;
// Listings 8, 9 and 10 were posted in the same instant (a bulk import): Rent orders by id, so its 50-row page edge
// (at 10) cuts through rows that share one `at`.
const atOf = (n) => new Date(BASE + (n >= 8 && n <= 10 ? 10 : n) * 60_000).toISOString();
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => idOf(a + i));
const textOf = (price, description) => `Apartment · ${price} EUR a month · Lisbon, PT · ${description}`;

(async () => {
    // The fixture is Rent's code at the pinned commit, unchanged: every file's git blob sha is the one Rent's tree has.
    assert.match(PIN.commit, /^[0-9a-f]{40}$/);
    assert.strictEqual(PIN.repo, 'OpenVibers/OpenVibe.Rent');
    for (const [file, sha] of Object.entries(PIN.files)) {
        assert.strictEqual(blobSha(fs.readFileSync(path.join(RENT, file))), sha, `${file} is Rent's file at ${PIN.commit.slice(0, 8)}`);
    }
    assert.deepStrictEqual(fs.readdirSync(path.join(RENT, 'migrations')).sort(), Object.keys(PIN.files).filter((f) => f.startsWith('migrations/')).map((f) => f.slice(11)).sort());

    const db = getDb();
    const rent = SITES.find((s) => s.id === 'rent');
    assert.ok(rent && rent.status === 'open', 'Rent is an open site, so site-feeds reads it');
    const siteUrl = rent.url && /^https:\/\//.test(rent.url) ? new URL(rent.url).origin : `https://${rent.host}`;
    assert.strictEqual(siteUrl, rentFeed.ORIGIN, 'Network reads Rent where Rent links its listings');

    // Rent's own database (PGlite, whatever store Network's tests use) with Rent's own migrations, and Rent's clock.
    const rentTest = await createTestDb({ migrations: rentDb.MIGRATIONS, store: 'pglite', service: 'rent', max: 2 });
    let rentNow = Date.parse('2026-12-22T00:00:00.000Z');
    let down = false;
    // An outage at Rent's database: every transaction fails, so Rent's handler answers its own 503.
    const flaky = new Proxy(rentTest.db, { get(target, key) {
        if (key === 'tx' && down) return async () => { throw new Error('connection refused'); };
        const v = target[key];
        return typeof v === 'function' ? v.bind(target) : v;
    } });
    const s = rentDb.createStore(flaky, { now: () => rentNow });
    const app = express();
    app.get(rentFeed.FEED_PATH, rentFeed.createRentFeedHandler({ s, log: null }));
    const server = await new Promise((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    const local = `http://127.0.0.1:${server.address().port}`;
    assert.strictEqual(rentFeed.FEED_PATH, '/api/v1/feed/public');

    const asked = [];
    let lastTag = null;
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        assert.strictEqual(`${u.origin}${u.pathname}`, `${rentFeed.ORIGIN}/api/v1/feed/public`, 'Network asks Rent\'s own address');
        asked.push((opts.headers && opts.headers['If-None-Match']) || null);
        const res = await fetch(`${local}${u.pathname}${u.search}`, opts);
        if (res.status === 200) lastTag = res.headers.get('etag');
        return res;
    };
    // Another reader of the same list (the site's own page, an agent at limit=100): a plain GET, no validator.
    const reader = async (limit) => { const res = await fetch(`${local}${rentFeed.FEED_PATH}?limit=${limit}`); assert.strictEqual(res.status, 200); return await res.json(); };
    const peek = async () => await reader(50);   // what Network's page holds now (a read records nothing new: the same 50)

    const add = async (n) => await rentStore.insert(s, { id: idOf(n), owner: 'user:usr_01KS00000000000000000000RT', kind: 'apartment',
        title: `Flat ${n}`, description: `Two rooms by the river, number ${n}.`, price: 1000 + n, currency: 'EUR', period: 'month',
        city: 'Lisbon', region: null, country: 'PT', neighbourhood: null, bedrooms: 2, available_from: null, contact_url: null,
        created_at: atOf(n), expires_at: new Date(rentNow + 30 * DAY).toISOString() });
    let t = Date.parse('2026-12-22T00:00:00.000Z');
    let feeds = null;
    // A fresh start: Rent's tables and Network's Rent rows emptied, and a reader with no validator yet.
    const fresh = async () => {
        await rentTest.db.exec('DELETE FROM rent_feed_publications');
        await rentTest.db.exec('DELETE FROM rent_listings');
        await db.prepare("DELETE FROM feed_items WHERE source_service IN ('rent', 'tools')").run();
        await feedStore.upsertItem(db, { source_service: 'tools', source_type: 'tool', source_id: 'tool_keep', kind: 'update', title: 'Another site',
            url: 'https://openvibe.tools/keep', site: 'tools', site_name: 'Tools', origin: 'system', visibility: 'public', occurred_at: atOf(0) });
        feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'rent', name: rent.name, url: siteUrl }] });
        for (let n = 0; n < 60; n++) await add(n);
    };
    const poll = async () => { t += 5 * 60_000; rentNow += 60_000; asked.length = 0; return await feeds.run(); };
    const rows = async () => await db.prepare("SELECT source_type, source_id, title, text, url, occurred_at FROM feed_items WHERE source_service = 'rent' ORDER BY source_id").all();
    const ids = async () => (await rows()).map((r) => r.source_id);
    const row = async (n) => (await rows()).find((r) => r.source_id === idOf(n));
    const atRow = async (n) => new Date((await row(n)).occurred_at).toISOString();
    const toolsLeft = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'tools'").all()).map((r) => r.source_id);

    // Reader order 1: a reader at limit=100 reads before Network's first read. All sixty are then tracked, so Rent's
    // 50-row answer carries the ten below the page in `restored`, and Network takes all sixty at their own times.
    await fresh();
    assert.strictEqual((await reader(100)).items.length, 60);
    let body = await peek();
    assert.deepStrictEqual(body.items.map((i) => i.id), range(10, 59).reverse(), 'Rent\'s page: the newest 50');
    assert.deepStrictEqual(body.restored.map((i) => i.id), range(0, 9).reverse(), 'the ten below the page come back in restored');
    assert.deepStrictEqual(body.withdrawn, []);
    let r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 60, [null]], 'the first read has no validator and takes all sixty');
    assert.deepStrictEqual(await ids(), range(0, 59));
    assert.strictEqual(await atRow(0), atOf(0), 'a restored row keeps the time it was posted');
    assert.strictEqual((await row(9)).text, textOf('1,009', 'Two rooms by the river, number 9.'));

    // Reader order 2, from a fresh start: Network reads first and gets the newest 50, nothing older.
    await fresh();
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 50, [null]]);
    assert.deepStrictEqual(await ids(), range(10, 59), 'newest 59 down to the page edge, 10');
    const first = await row(59);
    assert.strictEqual(first.url, `${rentFeed.ORIGIN}/listings/${idOf(59)}`);
    assert.strictEqual(first.source_type, 'listing');
    assert.strictEqual(first.title, 'Flat 59');
    assert.strictEqual(first.text, textOf('1,059', 'Two rooms by the river, number 59.'), 'Rent\'s own card line: kind, price, place, description');
    assert.strictEqual(new Date(first.occurred_at).toISOString(), atOf(59), 'a listing keeps the time it was posted');
    assert.strictEqual(await atRow(10), atOf(8), 'the edge row shares its instant with 8 and 9');

    // Nothing changed: the next read sends the validator and Rent answers 304.
    const tag1 = lastTag;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag1]], 'unchanged answers 304');
    assert.deepStrictEqual(await ids(), range(10, 59));

    // Then the reader at limit=100: the ten below Network's page are served once, so Rent's next answer to Network
    // differs (they are in `restored`) and Network takes them.
    assert.strictEqual((await reader(100)).items.length, 60);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 10, [tag1]], 'the old validator no longer matches');
    assert.deepStrictEqual(await ids(), range(0, 59), 'all sixty, 8 and 9 too');
    assert.strictEqual(await atRow(0), atOf(0), 'the oldest keeps its place');

    // A newer listing pushes 10 past the page edge: Rent replays it in restored, and it stays at its own time.
    await add(60);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created], [1, 1]);
    assert.ok((await peek()).restored.some((i) => i.id === idOf(10)), '10 is below the page now');
    assert.deepStrictEqual(await ids(), range(0, 60), 'newest added, nothing past the edge lost');
    assert.strictEqual(await atRow(10), atOf(10));

    // A changed price and description below the page reach the card through restored; it keeps its place.
    await rentStore.update(s, idOf(5), { price: 1250, description: 'Now with a garden and a new kitchen.' });
    r = await poll();
    assert.strictEqual(r.changed, 1);
    assert.strictEqual((await row(5)).text, textOf('1,250', 'Now with a garden and a new kitchen.'));
    assert.strictEqual((await row(5)).title, 'Flat 5');
    assert.strictEqual(await atRow(5), atOf(5));
    // And inside the page, through items.
    await rentStore.update(s, idOf(55), { price: 999.5, title: 'Flat 55, price lowered' });
    await poll();
    assert.strictEqual((await row(55)).title, 'Flat 55, price lowered');
    assert.strictEqual((await row(55)).text, textOf('999.50', 'Two rooms by the river, number 55.'));
    assert.strictEqual(await atRow(55), atOf(55));

    // The oldest is hidden: Rent withdraws it and only it leaves.
    await rentStore.setState(s, idOf(0), 'hidden');
    body = await peek();
    assert.deepStrictEqual(body.withdrawn, [{ id: idOf(0), type: 'listing' }]);
    await poll();
    assert.deepStrictEqual(await ids(), range(1, 60), 'the withdrawn oldest leaves; the rest of the history stays');
    // Shown again: Rent sends it in restored, back in its original place, not as a new post.
    await rentStore.setState(s, idOf(0), 'active');
    body = await peek();
    assert.deepStrictEqual([body.withdrawn, body.restored.some((i) => i.id === idOf(0))], [[], true]);
    await poll();
    assert.deepStrictEqual(await ids(), range(0, 60));
    assert.strictEqual(await atRow(0), atOf(0), 'republished at its original time');

    // Rent's database is down: Rent answers 503, nothing changes, and the next read still sends the old validator,
    // which Rent answers with 304 once it is back.
    const tag2 = lastTag;
    down = true;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]]);
    const outage = await fetch(`${local}${rentFeed.FEED_PATH}?limit=50`);
    assert.deepStrictEqual([outage.status, outage.headers.get('cache-control'), (await outage.json()).code], [503, 'no-store', 'feed.unavailable']);
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]], 'a second failed read keeps the validator too');
    down = false;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]], 'back up and unchanged: 304 on the old validator');
    assert.deepStrictEqual(await ids(), range(0, 60));
    // A change made during an outage arrives after it: the old validator no longer matches.
    down = true;
    await rentStore.update(s, idOf(3), { price: 1100, description: 'Painted while the list was down.' });
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]]);
    assert.strictEqual((await row(3)).text, textOf('1,003', 'Two rooms by the river, number 3.'), 'nothing applied during the outage');
    down = false;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [1, [tag2]]);
    assert.strictEqual((await row(3)).text, textOf('1,100', 'Painted while the list was down.'));
    assert.notStrictEqual(lastTag, tag2);

    // A write fails partway through Rent's answer: the whole answer rolls back, and the next read asks without a
    // validator, so the change is applied rather than skipped behind a 304.
    await rentStore.setState(s, idOf(60), 'removed');
    await rentStore.update(s, idOf(1), { title: 'Flat 1, price lowered', price: 950 });
    const upsert = feedStore.upsertItem;
    let calls = 0;
    feedStore.upsertItem = async (...a) => { if (++calls === 3) throw new Error('write failed'); return await upsert(...a); };
    try { r = await poll(); } finally { feedStore.upsertItem = upsert; }
    assert.strictEqual(r.changed, 0);
    assert.deepStrictEqual(await ids(), range(0, 60), 'rolled back: the withdrawal did not half apply');
    assert.strictEqual((await row(1)).title, 'Flat 1');
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [1, [null]], 'the retry has no validator');
    assert.deepStrictEqual(await ids(), range(0, 59));
    assert.strictEqual((await row(1)).title, 'Flat 1, price lowered');
    assert.strictEqual((await row(1)).text, textOf('950', 'Two rooms by the river, number 1.'));

    // The owner renews the newest; thirty days after posting the rest expire: the last listing stays, the rest leave.
    rentNow += 20 * DAY;
    await rentStore.renew(s, idOf(59));
    rentNow += 15 * DAY;
    body = await peek();
    assert.deepStrictEqual([body.items.map((i) => i.id), body.restored, body.withdrawn.length], [[idOf(59)], [], 60]);
    await poll();
    assert.deepStrictEqual(await ids(), [idOf(59)], 'only the last live listing is left');
    // The last one is removed too: an empty list empties Rent's rows and nothing else.
    await rentStore.setState(s, idOf(59), 'removed');
    r = await poll();
    assert.strictEqual(r.changed, 1);
    assert.deepStrictEqual(await ids(), [], 'the empty list removes the last item');
    assert.deepStrictEqual(await toolsLeft(), ['tool_keep'], 'another site\'s rows are untouched');
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [lastTag]], 'the empty list answers 304 too');
    assert.deepStrictEqual(await ids(), []);

    await new Promise((resolve) => server.close(resolve));
    await rentTest.close();
    console.log(`feed-source-rent: Rent's own producer (${PIN.commit.slice(0, 8)}) reads right past the page edge, in both reader orders, on 304, an outage, rollback, the last item and the empty list`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
