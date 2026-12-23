'use strict';
// Plan card 31 (SRC-01), Inventory: what OpenVibe.Inventory really serves at /api/v1/feed/public, read by Network's
// site-feeds beyond its 50-row page, at both of Inventory's addresses: openvibe.my/inventory (where its pages live,
// tried first) and inventory.openvibe.network (its own host, the fallback). Nothing here is a model of Inventory:
// test/fixtures/inventory-feed holds Inventory's own producer byte for byte at the commit in its PIN.json
// (server/feed-source.js, server/urls.js, server/db.js, the definition store and the migrations), checked by git blob
// sha below. It runs on a database of its own behind Express on a loopback port, and Network's real reader and
// database read it. Items are synthetic and written with Inventory's own store (createDefinition, updateDefinition).
// test/feed-inventory.test.js checks how Network picks the two addresses; this one checks what comes back from them.
//
// Checked: both reader orders (a reader at limit=100 before Network's first read, and after it), the page edge cut
// through rows of one time, newest and oldest, an edit inside the page and one below it, a retirement and its return
// at the original time with the current fields, an unchanged 304, the first address down (the second answers 304 on
// the same validator), Inventory's database down (503 at both, the validator kept), a change during the outage that
// arrives after it, a failed write rolled back then retried without the validator, the last item, the empty list,
// another site's rows left alone, and a standalone Inventory read at its own host with its own links.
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

const INV = path.join(__dirname, 'fixtures', 'inventory-feed');
const PIN = JSON.parse(fs.readFileSync(path.join(INV, 'PIN.json'), 'utf8'));
const blobSha = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const invDb = require(path.join(INV, 'server', 'db.js'));
const { createInventory } = require(path.join(INV, 'server', 'inventory', 'store.js'));
const { createInventoryFeed } = require(path.join(INV, 'server', 'feed-source.js'));

const HUB = 'https://openvibe.my/inventory';
const HOST = 'https://inventory.openvibe.network';
const FEED = '/api/v1/feed/public';
const ISSUER = 'service:live';
const BASE = Date.parse('2026-12-01T00:00:00.000Z');
// Items 9, 10 and 11 were published in the same instant (a seed): Inventory orders by time, then id, so its 50-row
// page edge falls among rows that share one `published_at`, two of them on the page and one below it.
const atOf = (n) => new Date(BASE + (n >= 9 && n <= 11 ? 11 : n) * 60_000).toISOString();
const textOf = (description) => `Rare Badge: ${description}`;

(async () => {
    // The fixture is Inventory's code at the pinned commit, unchanged: every file's git blob sha is the one its tree has.
    assert.match(PIN.commit, /^[0-9a-f]{40}$/);
    assert.strictEqual(PIN.repo, 'OpenVibers/OpenVibe.Inventory');
    for (const [file, sha] of Object.entries(PIN.files)) {
        assert.strictEqual(blobSha(fs.readFileSync(path.join(INV, file))), sha, `${file} is Inventory's file at ${PIN.commit.slice(0, 8)}`);
    }
    assert.deepStrictEqual(fs.readdirSync(path.join(INV, 'migrations')).sort(), Object.keys(PIN.files).filter((f) => f.startsWith('migrations/')).map((f) => f.slice(11)).sort());

    // Network's two addresses for Inventory: its pages at openvibe.my/inventory, its own host behind them.
    const db = getDb();
    const site = SITES.find((s) => s.id === 'inventory');
    assert.ok(site && site.status === 'open', 'Inventory is an open site, so site-feeds reads it');
    assert.deepStrictEqual([site.url, `https://${site.host}`], [HUB, HOST]);

    let invTest = null;
    let inv = null;
    let feed = null;
    let invNow = Date.parse('2026-12-22T00:00:00.000Z');
    let down = false;   // Inventory's database: every feed transaction fails, so Inventory answers its own 503
    let hub = 'up';     // openvibe.my/inventory: 'up', 'refused' (the address is down) or '404' (it does not serve the feed)
    const app = express();
    app.get(FEED, (req, res) => feed.handler(req, res));
    const server = await new Promise((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    // fresh() can take five seconds or more on a loaded machine, and Node closes an idle kept-alive socket at five:
    // fetch then reuses the socket the server is closing, and Network's first read after fresh() fails with
    // ECONNRESET, falls to the second address, and the test goes red for the machine's load alone. This server
    // never closes an idle socket; the client drops its own.
    server.keepAliveTimeout = 0;
    const local = `http://127.0.0.1:${server.address().port}`;

    const asked = [];
    let lastTag = null;
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        const at = `${u.origin}${u.pathname}`;
        const where = at === `${HUB}${FEED}` ? 'hub' : at === `${HOST}${FEED}` ? 'host' : null;
        assert.ok(where, `Network asks one of Inventory's two addresses, not ${at}`);
        asked.push([where, (opts.headers && opts.headers['If-None-Match']) || null]);
        if (where === 'hub' && hub === 'refused') throw new TypeError('fetch failed');
        if (where === 'hub' && hub === '404') return new Response('{"error":"not found"}', { status: 404, headers: { 'content-type': 'application/json' } });
        // One Inventory process answers both: under openvibe.my its app strips the /inventory prefix (server/app.js).
        const res = await fetch(`${local}${FEED}${u.search}`, opts);
        if (res.status === 200) lastTag = res.headers.get('etag');
        return res;
    };
    const reader = async (limit) => { const res = await fetch(`${local}${FEED}?limit=${limit}`); assert.strictEqual(res.status, 200); return await res.json(); };
    const peek = async () => await reader(50);

    const idOf = new Map();   // n → itd_ id
    const nOf = new Map();
    let t = Date.parse('2026-12-22T00:00:00.000Z');
    let feeds = null;
    const add = async (n) => {
        const keep = invNow;
        invNow = Date.parse(atOf(n));
        const d = await inv.createDefinition(ISSUER, { kind: 'live.badge', name: `Badge ${n}`, description: `Star number ${n}.`, art: { token: `star-${n}` }, rarity: 'rare', publish: true });
        invNow = keep;
        idOf.set(n, d.id);
        nOf.set(d.id, n);
    };
    const edit = async (n, b) => await inv.updateDefinition(ISSUER, idOf.get(n), b);
    // Inventory has no route that publishes a retired item again; its own test does it in SQL, and so does this one.
    const republish = async (n) => await invTest.db.exec("UPDATE inventory_definitions SET status = 'published' WHERE id = $1", [idOf.get(n)]);
    // A fresh start: Inventory's own empty database with its migrations, configured at `baseUrl`, 60 items, and Network's
    // Inventory rows emptied, with a reader that has no validator yet.
    const fresh = async (baseUrl) => {
        if (invTest) await invTest.close();
        invTest = await createTestDb({ migrations: invDb.MIGRATIONS, store: 'pglite', service: 'inventory', max: 2 });
        const flaky = new Proxy(invTest.db, { get(target, key) {
            if (key === 'tx' && down) return async () => { throw new Error('connection refused'); };
            const v = target[key];
            return typeof v === 'function' ? v.bind(target) : v;
        } });
        const s = invDb.createStore(invTest.db, { now: () => invNow });
        inv = createInventory({ s, outbox: { emit: async () => {} }, log: null });
        await inv.upsertKind({ id: 'live.badge', name: 'Badge', slots: [], surfaces: [], stackable: false, issuer: ISSUER });
        feed = createInventoryFeed({ config: { baseUrl }, db: flaky, log: null, now: () => invNow });
        assert.strictEqual(feed.origin, new URL(baseUrl).origin);
        idOf.clear(); nOf.clear();
        await db.prepare("DELETE FROM feed_items WHERE source_service IN ('inventory', 'tools')").run();
        await feedStore.upsertItem(db, { source_service: 'tools', source_type: 'tool', source_id: 'tool_keep', kind: 'update', title: 'Another site',
            url: 'https://openvibe.tools/keep', site: 'tools', site_name: 'Tools', origin: 'system', visibility: 'public', occurred_at: atOf(0) });
        feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'inventory', name: site.name, url: HUB, linkUrl: HUB, altUrl: HOST }] });
        for (let n = 0; n < 60; n++) await add(n);
    };
    // Inventory's order (newest first, then the larger id), worked out here from what was written.
    const order = (ns) => [...ns].sort((a, b) => Date.parse(atOf(b)) - Date.parse(atOf(a)) || (idOf.get(a) < idOf.get(b) ? 1 : -1));
    const all = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const poll = async () => { t += 5 * 60_000; invNow += 60_000; asked.length = 0; return await feeds.run(); };
    const rows = async () => await db.prepare("SELECT source_type, source_id, title, text, url, occurred_at FROM feed_items WHERE source_service = 'inventory'").all();
    const held = async () => (await rows()).map((r) => nOf.get(r.source_id)).sort((a, b) => a - b);
    const row = async (n) => (await rows()).find((r) => r.source_id === idOf.get(n));
    const atRow = async (n) => new Date((await row(n)).occurred_at).toISOString();
    const toolsLeft = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'tools'").all()).map((r) => r.source_id);
    const sorted = (ns) => [...ns].sort((a, b) => a - b);

    // Reader order 1: a reader at limit=100 reads before Network's first read. Inventory replays below the page only
    // what it once withdrew, so its 50-row answer is the same as without that reader: Network takes the newest 50.
    await fresh(HUB);
    let page = order(all(0, 59)).slice(0, 50);
    assert.strictEqual((await reader(100)).items.length, 60);
    let body = await peek();
    assert.deepStrictEqual(body.items.map((i) => nOf.get(i.id)), page, 'Inventory\'s page: the newest 50');
    assert.deepStrictEqual([body.restored, body.withdrawn], [[], []]);
    let r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 50, [['hub', null]]], 'the first read asks openvibe.my/inventory, with no validator');
    assert.deepStrictEqual(await held(), sorted(page));

    // Reader order 2, from a fresh start: Network reads first, then the wide reader. The answer and its validator are
    // the same, so the wide read changes nothing Network sees.
    await fresh(HUB);
    page = order(all(0, 59)).slice(0, 50);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 50, [['hub', null]]]);
    assert.deepStrictEqual(await held(), sorted(page));
    const newest = await row(59);
    assert.strictEqual(newest.url, `${HUB}/${idOf.get(59)}`, 'the card links Inventory\'s page under openvibe.my');
    assert.deepStrictEqual([newest.source_type, newest.title, newest.text], ['item', 'Badge 59', textOf('Star number 59.')]);
    assert.strictEqual(new Date(newest.occurred_at).toISOString(), atOf(59), 'an item keeps the time it was published');
    const edge = page[49];
    assert.deepStrictEqual([page.slice(0, 48), page.slice(48).every((n) => n >= 9 && n <= 11)], [order(all(12, 59)), true], 'the page edge falls among the three rows of one instant');
    assert.strictEqual(await atRow(edge), atOf(11));
    const tag1 = lastTag;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [['hub', tag1]]], 'unchanged answers 304');
    assert.strictEqual((await reader(100)).items.length, 60);
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [['hub', tag1]]], 'a wide read after Network\'s leaves its answer as it was');

    // A newer item pushes the edge row below the page, while a row of the same instant stays on it. Inventory's list
    // owns its removals, so the row stays: silence inside the time the page covers is not a removal either.
    await add(60);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created], [1, 1]);
    assert.ok(!(await peek()).items.some((i) => i.id === idOf.get(edge)), 'the edge row is below the page now');
    assert.strictEqual(atOf(page[48]), atOf(edge), 'the page\'s oldest row shares the edge row\'s instant');
    assert.deepStrictEqual(await held(), sorted([...page, 60]), 'newest added, nothing past the edge lost');
    r = await poll();
    assert.deepStrictEqual([r.changed, await held()], [0, sorted([...page, 60])], 'nor on the next read');
    assert.strictEqual(await atRow(edge), atOf(edge));

    // An edit inside the page reaches the card, which keeps its place.
    await edit(55, { name: 'Badge 55, renamed', description: 'Now gold.' });
    r = await poll();
    assert.strictEqual(r.changed, 1);
    assert.deepStrictEqual([(await row(55)).title, (await row(55)).text, await atRow(55)], ['Badge 55, renamed', textOf('Now gold.'), atOf(55)]);
    // An edit below the page does not: Inventory replays below the page only what it withdrew, so its answer and
    // validator stay the same and Network's card keeps the old words (until the item is withdrawn and comes back).
    await edit(edge, { name: `Badge ${edge}, renamed`, description: 'Edited below the page.' });
    const tag2 = lastTag;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [['hub', tag2]]], 'an edit below the page changes nothing Inventory serves');
    assert.strictEqual((await row(edge)).title, `Badge ${edge}`);

    // The edited row below the page is retired: Inventory withdraws it and only it leaves.
    await edit(edge, { status: 'retired' });
    body = await peek();
    assert.deepStrictEqual(body.withdrawn, [{ id: idOf.get(edge), type: 'item' }]);
    await poll();
    assert.deepStrictEqual(await held(), sorted([...page, 60].filter((n) => n !== edge)), 'the withdrawn row leaves; the rest of the history stays');
    // Published again: it comes back in restored, at its original time, with its current words.
    await republish(edge);
    body = await peek();
    assert.deepStrictEqual([body.withdrawn, body.restored.map((i) => i.id)], [[], [idOf.get(edge)]]);
    await poll();
    assert.deepStrictEqual(await held(), sorted([...page, 60]));
    assert.deepStrictEqual([await atRow(edge), (await row(edge)).title, (await row(edge)).text], [atOf(edge), `Badge ${edge}, renamed`, textOf('Edited below the page.')], 'republished at its original time, with its current fields');
    // Inside the page too: the newest leaves, then comes back through items.
    await edit(60, { status: 'retired' });
    await poll();
    assert.ok(!(await held()).includes(60));
    await republish(60);
    await poll();
    assert.deepStrictEqual([(await held()).includes(60), await atRow(60)], [true, atOf(60)]);

    // openvibe.my/inventory is down: Network asks Inventory's own host with the same validator, and gets 304.
    const tag3 = lastTag;
    hub = 'refused';
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [['hub', tag3], ['host', tag3]]], 'the second address answers 304 on the same validator');
    assert.deepStrictEqual(await held(), sorted([...page, 60]));
    hub = 'up';

    // Inventory's database is down: both addresses answer 503, nothing changes, and the validator is kept, so the next
    // read is a 304 once Inventory is back.
    down = true;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [['hub', tag3], ['host', tag3]]]);
    const outage = await fetch(`${local}${FEED}?limit=50`);
    assert.deepStrictEqual([outage.status, outage.headers.get('cache-control'), (await outage.json()).code], [503, 'no-store', 'feed.unavailable']);
    down = false;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [['hub', tag3]]], 'back up and unchanged: 304 on the old validator');
    // A change made during an outage arrives after it.
    down = true;
    await edit(57, { description: 'Edited while the list was down.' });
    r = await poll();
    assert.strictEqual(r.changed, 0);
    assert.strictEqual((await row(57)).text, textOf('Star number 57.'), 'nothing applied during the outage');
    down = false;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [1, [['hub', tag3]]]);
    assert.strictEqual((await row(57)).text, textOf('Edited while the list was down.'));

    // A write fails partway through Inventory's answer: the whole answer rolls back, and the next read asks without a
    // validator, so the change is applied rather than skipped behind a 304.
    const gone = page[48];
    await edit(gone, { status: 'retired' });
    await edit(58, { name: 'Badge 58, renamed' });
    const upsert = feedStore.upsertItem;
    let calls = 0;
    feedStore.upsertItem = async (...a) => { if (++calls === 3) throw new Error('write failed'); return await upsert(...a); };
    try { r = await poll(); } finally { feedStore.upsertItem = upsert; }
    assert.strictEqual(r.changed, 0);
    assert.ok((await held()).includes(gone), 'rolled back: the withdrawal did not half apply');
    assert.strictEqual((await row(58)).title, 'Badge 58');
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [1, [['hub', null]]], 'the retry has no validator');
    assert.ok(!(await held()).includes(gone));
    assert.strictEqual((await row(58)).title, 'Badge 58, renamed');

    // Everything but the newest is retired: only that last item stays. Then it goes too: the empty list empties
    // Inventory's rows and nothing else, and answers 304 when asked again.
    for (const n of all(0, 59)) if (n !== gone) await edit(n, { status: 'retired' });
    body = await peek();
    assert.deepStrictEqual([body.items.map((i) => nOf.get(i.id)), body.restored], [[60], []]);
    await poll();
    assert.deepStrictEqual(await held(), [60], 'only the last live item is left');
    await edit(60, { status: 'retired' });
    r = await poll();
    assert.strictEqual(r.changed, 1);
    assert.deepStrictEqual(await held(), [], 'the empty list removes the last item');
    assert.deepStrictEqual(await toolsLeft(), ['tool_keep'], 'another site\'s rows are untouched');
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [['hub', lastTag]]], 'the empty list answers 304 too');

    // A standalone Inventory (its pages on its own host): openvibe.my/inventory does not serve the feed, so Network
    // reads inventory.openvibe.network, takes its /items/ links, and keeps reading there without backing off.
    hub = '404';
    await fresh(HOST);
    page = order(all(0, 59)).slice(0, 50);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 50, [['hub', null], ['host', null]]]);
    assert.deepStrictEqual(await held(), sorted(page));
    assert.strictEqual((await row(59)).url, `${HOST}/items/${idOf.get(59)}`, 'the card links Inventory\'s own host');
    const tag4 = lastTag;
    r = await poll();
    assert.deepStrictEqual([r.changed, r.missing, asked], [0, 0, [['hub', tag4], ['host', tag4]]], 'unchanged answers 304 at the second address');
    const last = page[49];
    await edit(last, { status: 'retired' });
    r = await poll();
    assert.deepStrictEqual([r.created, asked.map((a) => a[0])], [1, ['hub', 'host']]);
    assert.deepStrictEqual(await held(), sorted(order(all(0, 59).filter((n) => n !== last)).slice(0, 50)), 'through the second address, the retired row leaves and the next one moves up into the page');

    await new Promise((resolve) => server.close(resolve));
    await invTest.close();
    console.log(`feed-source-inventory: Inventory's own producer (${PIN.commit.slice(0, 8)}) reads right past the page edge at openvibe.my/inventory and inventory.openvibe.network`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
