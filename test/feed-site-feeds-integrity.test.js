'use strict';
// Review of #1600 (a site's list needs no withdrawal receipts), on the real store:
//   1. the migration that adds feed_items.via/checked_at applies to a database that already ran main's migrations
//      (0127_feed_item_misses and later): the SDK's runner refuses a migration numbered below an applied one, so an
//      older number stops Network at boot;
//   2. a price before belongs to the price it was stated beside: an edit that states a new amount without one drops
//      the stored price before (a card never shows "$25, was $23" the site no longer says), while the same price
//      restated without it keeps it;
//   3. the sweep's page of candidates is not filled by MediaHub's videos (which it never asks), so MediaHub's other
//      own rows still get their turn;
//   4. one bad read removes nothing (SRC-01), a whole list's included: a single answer that says `complete` and names
//      nothing (an empty replica) leaves receipts, keeps no ETag, and the next good read keeps every row and the facts
//      it no longer restates; the second whole read in a row that misses a row removes it;
//   5. one 404/410 from a row's page removes nothing (a site restarting, a lookup that failed as "not found"): a row
//      outside the list never comes back, so only the same answer an hour later, the row unchanged, removes it; any
//      other answer, or a rewrite, clears the first one;
//   6. main's Today rule (feed_today_tombstones, #1580) holds on this reader's own removals too: a Today event a whole
//      list stops naming, or whose page is gone, leaves a position receipt, so the event listed again returns at its
//      original feed id and time; the feed read carries Today's service token, the sweep's page checks never do.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const quiet = { log() {}, warn() {}, error() {} };
const MIGRATIONS = path.join(__dirname, '..', 'migrations');

(async () => {
    // `node test/<file>` alone (no --import preload) still gets the suite's migrated database.
    if (!globalThis.__ovNetworkTestDb) await import('./helpers/pg-preload.mjs');
    const { getDb } = require('../server/db/database');
    const store = require('../server/feed/store');
    const { createSiteFeeds } = require('../server/feed/site-feeds');
    const db = getDb();

    // ── 1. the migration after main's ───────────────────────────────────────────────────────────────────────────
    {
        const { createTestDb } = require('openvibe-sdk/testing');
        const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'));
        const sweepFile = files.find((f) => /_feed_site_sweep\.sql$/.test(f));
        assert.ok(sweepFile, 'the site-sweep migration exists');
        // What main has applied: every migration numbered before this change's own. One numbered after it (a later
        // change's, e.g. 0149_topic_follows) is not applied there either, and runs after it (test/feed-migrations.test.js).
        const num = (f) => Number(f.slice(0, f.indexOf('_')));
        const earlier = files.filter((f) => num(f) < num(sweepFile));
        const later = files.filter((f) => num(f) > num(sweepFile)).sort((x, y) => num(x) - num(y)).map((f) => f.replace(/\.sql$/, ''));
        const mainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-network-main-migrations-'));
        for (const f of earlier) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(mainDir, f));
        const prev = process.env.OV_TEST_SNAPSHOT;
        process.env.OV_TEST_SNAPSHOT = '0';
        const t = await createTestDb({ migrations: mainDir, store: 'pglite', service: 'network', log: quiet });
        if (prev === undefined) delete process.env.OV_TEST_SNAPSHOT; else process.env.OV_TEST_SNAPSHOT = prev;
        try {
            const r = await t.db.migrate({ dir: MIGRATIONS, log: quiet });
            assert.deepStrictEqual(r.applied.map((m) => `${m.id}_${m.name}`), [sweepFile.replace(/\.sql$/, ''), ...later], 'the site-sweep migration is the first new one (then the later ones)');
            const cols = (await t.db.prepare(`SELECT column_name FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'feed_items' AND column_name IN ('via', 'checked_at') ORDER BY column_name`).all()).map((c) => c.column_name);
            assert.deepStrictEqual(cols, ['checked_at', 'via'], 'a database at main gets via and checked_at');
        } finally {
            await t.close();
            fs.rmSync(mainDir, { recursive: true, force: true });
        }
    }

    let t = Date.parse('2026-12-21T12:00:00Z');
    const lists = {};
    const pages = {};
    const asked = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        asked.push(`${opts.method || 'GET'} ${u.href}`);
        if (u.pathname === '/api/v1/feed/public') {
            if (!lists[u.origin]) return new Response('{}', { status: 404 });
            return new Response(JSON.stringify(lists[u.origin]()), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return pages[u.href] ? pages[u.href]() : new Response('ok', { status: 200 });
    };

    // ── 2. a price before belongs to its price ──────────────────────────────────────────────────────────────────
    {
        const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'deals', name: 'Deals', url: 'https://openvibe.deals' }] });
        const deal = (extra) => ({ id: 'd1', type: 'deal', kind: 'deal', title: 'A lamp', url: 'https://openvibe.deals/d/d1', at: '2026-12-21T10:00:00Z', ...extra });
        const facts = async () => {
            const r = await db.prepare("SELECT price_amount, price_currency, was_price FROM feed_items WHERE source_service = 'deals' AND source_id = 'd1'").get();
            return [r.price_amount == null ? null : Number(r.price_amount), r.price_currency, r.was_price == null ? null : Number(r.was_price)];
        };
        const read = async (item) => { lists['https://openvibe.deals'] = () => ({ site: 'deals', items: [item] }); t += 5 * 60 * 1000; await feeds.run(); };
        await read(deal({ price: { amount: 17, currency: 'USD' }, was: 23 }));
        assert.deepStrictEqual(await facts(), [17, 'USD', 23], 'the first read stores the price and the price before');
        await read(deal({ price: { amount: 17, currency: 'USD' } }));
        assert.deepStrictEqual(await facts(), [17, 'USD', 23], 'the same price restated without its price before keeps it');
        await read(deal({ title: 'A lamp (no price)' }));
        assert.deepStrictEqual(await facts(), [17, 'USD', 23], 'an edit that leaves the price out keeps both');
        await read(deal({ price: { amount: 25, currency: 'USD' } }));
        assert.deepStrictEqual(await facts(), [25, 'USD', null], 'a new amount without a price before drops the old one: never "$25, was $23"');
        await read(deal({ price: { amount: 20, currency: 'USD' }, was: 25 }));
        assert.deepStrictEqual(await facts(), [20, 'USD', 25], 'a new amount with its price before stores both');
        await read(deal({ price: { amount: '20.00', currency: 'usd' } }));
        assert.deepStrictEqual(await facts(), [20, 'USD', 25], 'the same amount written another way is the same price');
        // The Deals collector and every other writer go through the same store rule.
        await store.upsertItem(db, { source_service: 'deals', source_type: 'offer', source_id: 'o1', kind: 'deal', title: 'An offer', url: 'https://openvibe.deals/o/o1', origin: 'system', occurred_at: '2026-12-21T09:00:00Z', price_amount: 9, price_currency: 'EUR', was_price: 12 });
        await store.upsertItem(db, { source_service: 'deals', source_type: 'offer', source_id: 'o1', kind: 'deal', title: 'An offer', url: 'https://openvibe.deals/o/o1', origin: 'system', occurred_at: '2026-12-21T09:00:00Z', price_amount: 11, price_currency: 'EUR' });
        const o1 = await db.prepare("SELECT price_amount, was_price FROM feed_items WHERE source_service = 'deals' AND source_id = 'o1'").get();
        assert.deepStrictEqual([Number(o1.price_amount), o1.was_price], [11, null], 'store: a raised price keeps no price before from the old one');
    }

    // ── 3. MediaHub's videos do not fill the sweep's page ───────────────────────────────────────────────────────
    {
        const hub = { id: 'media-hub', name: 'MediaHub', url: 'https://openvibe.media' };
        const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [hub] });
        const at = (m) => `2026-12-21T11:${String(m).padStart(2, '0')}:00Z`;
        const video = (i) => ({ id: `v${i}`, type: 'video', kind: 'video', title: `Video ${i}`, url: `https://openvibe.media/v/v${i}`, at: at(10 + i) });
        const clip = { id: 'k1', type: 'clip', kind: 'clip', title: 'A clip', url: 'https://openvibe.media/k/k1', at: at(1) };
        lists['https://openvibe.media'] = () => ({ site: 'media-hub', items: [...Array.from({ length: 12 }, (_, i) => video(i)), clip] });
        t += 5 * 60 * 1000;
        await feeds.run();
        // The next list names only the two newest videos: the clip and ten videos are no longer listed.
        lists['https://openvibe.media'] = () => ({ site: 'media-hub', items: [video(11), video(10)] });
        t += 5 * 60 * 1000;
        await feeds.run();
        pages['https://openvibe.media/k/k1'] = () => new Response(null, { status: 404 });
        asked.length = 0;
        const r = await feeds.sweep();
        assert.ok(asked.includes('HEAD https://openvibe.media/k/k1'), `MediaHub's clip is asked even with ten unlisted videos ahead of it (${asked})`);
        assert.ok(!asked.some((a) => /\/v\/v\d+$/.test(a)), 'a MediaHub video is never asked (its explicit receipt path decides)');
        assert.strictEqual(r.removed, 0, 'one 404 is a receipt');
        t += 61 * 60 * 1000;
        assert.strictEqual((await feeds.sweep()).removed, 1, 'the clip whose page is still gone an hour later leaves');
        const left = await db.prepare("SELECT source_type, count(*)::int AS n FROM feed_items WHERE source_service = 'media-hub' GROUP BY source_type ORDER BY source_type").all();
        assert.deepStrictEqual(left.map((x) => [x.source_type, Number(x.n)]), [['video', 12]], 'every video stays; only the clip left');
    }

    // ── 4. one bad whole read removes nothing ───────────────────────────────────────────────────────────────────
    {
        const BASE = 'https://openvibe.reviews';
        const review = (id, h, extra = {}) => ({ id, type: 'review', kind: 'post', title: `Review ${id}`, url: `${BASE}/r/${id}`, at: `2026-12-21T${h}:00:00Z`, ...extra });
        const rows = async () => (await db.prepare("SELECT source_id, price_amount, was_price FROM feed_items WHERE source_service = 'reviews' ORDER BY source_id").all())
            .map((x) => [x.source_id, x.price_amount == null ? null : Number(x.price_amount), x.was_price == null ? null : Number(x.was_price)]);
        let tag = null;
        let lastInm = null;
        const plain = fetchImpl;
        const tagged = async (url, opts = {}) => {
            const u = new URL(url);
            if (u.origin === BASE && u.pathname === '/api/v1/feed/public') {
                lastInm = (opts.headers && opts.headers['If-None-Match']) || null;
                if (tag && lastInm === tag) return new Response(null, { status: 304 });
                return new Response(JSON.stringify(lists[BASE]()), { status: 200, headers: { 'content-type': 'application/json', ...(tag ? { etag: tag } : {}) } });
            }
            return await plain(url, opts);
        };
        const tf = createSiteFeeds({ db, fetchImpl: tagged, now: () => t, log: null, sites: [{ id: 'reviews', name: 'Reviews', url: BASE }] });
        const whole = { items: [review('r1', '11', { price: { amount: 10, currency: 'USD' }, was: 12 }), review('r2', '10'), review('r3', '09')], complete: true, total: 3 };
        lists[BASE] = () => ({ site: 'reviews', ...whole });
        t += 5 * 60 * 1000;
        await tf.run();
        assert.deepStrictEqual(await rows(), [['r1', 10, 12], ['r2', null, null], ['r3', null, null]], 'one-bad-read: the whole list is stored');
        // One answer that says complete and names nothing, with an ETag.
        tag = '"empty"';
        lists[BASE] = () => ({ site: 'reviews', items: [], complete: true, total: 0 });
        t += 5 * 60 * 1000;
        await tf.run();
        assert.deepStrictEqual(await rows(), [['r1', 10, 12], ['r2', null, null], ['r3', null, null]], 'one-bad-read: a single empty "complete" answer removes nothing');
        t += 5 * 60 * 1000;
        await tf.run();
        assert.strictEqual(lastInm, null, 'one-bad-read: while a miss waits, the ETag is not kept (the next read is a whole new answer, never a 304)');
        // That second read was the same empty answer: two whole reads in a row missed them, so they leave.
        assert.deepStrictEqual(await rows(), [], 'one-bad-read: the second whole read in a row that misses them removes them');
        // Again, but the good list comes back after one bad read, without restating r1's price.
        tag = null;
        lists[BASE] = () => ({ site: 'reviews', ...whole });
        t += 5 * 60 * 1000;
        await tf.run();
        lists[BASE] = () => ({ site: 'reviews', items: [], complete: true, total: 0 });
        t += 5 * 60 * 1000;
        await tf.run();
        lists[BASE] = () => ({ site: 'reviews', items: [review('r1', '11'), review('r2', '10'), review('r3', '09')], complete: true, total: 3 });
        t += 5 * 60 * 1000;
        const back = await tf.run();
        assert.strictEqual(back.created, 0, 'one-bad-read: the good read finds every row still there (nothing re-created)');
        assert.deepStrictEqual(await rows(), [['r1', 10, 12], ['r2', null, null], ['r3', null, null]], 'one-bad-read: and r1 keeps the price it no longer restates');
        // The receipts of a bad read do not count toward a later one: good read, bad read, good, bad: nothing leaves.
        for (const items of [[], whole.items, []]) {
            lists[BASE] = () => ({ site: 'reviews', items, complete: true, total: items.length });
            t += 5 * 60 * 1000;
            await tf.run();
        }
        assert.deepStrictEqual((await rows()).map((x) => x[0]), ['r1', 'r2', 'r3'], 'one-bad-read: a good read between two bad ones breaks the chain');
    }

    // ── 5. one 404 removes nothing ──────────────────────────────────────────────────────────────────────────────
    {
        const BASE = 'https://openvibe.wiki';
        const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'wiki', name: 'Wiki', url: BASE }] });
        const page = (id, h) => ({ id, type: 'page', kind: 'wiki', title: `Page ${id}`, url: `${BASE}/w/${id}`, at: `2026-12-21T${h}:00:00Z` });
        // History outside the list: rows this reader stored, which the list (its newest two) no longer names.
        lists[BASE] = () => ({ site: 'wiki', items: [page('h1', '05'), page('h2', '04'), page('h3', '03'), page('h4', '02')] });
        t += 5 * 60 * 1000;
        await feeds.run();
        lists[BASE] = () => ({ site: 'wiki', items: [page('n1', '11'), page('n2', '10')] });
        t += 5 * 60 * 1000;
        await feeds.run();
        const left = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'wiki' ORDER BY source_id").all()).map((x) => x.source_id);
        const answers = { h1: [404, 200], h2: [410, 404], h3: [404, 404], h4: [404, 404] };
        const n = { h1: 0, h2: 0, h3: 0, h4: 0 };
        for (const id of Object.keys(answers)) pages[`${BASE}/w/${id}`] = () => new Response(null, { status: answers[id][Math.min(n[id]++, 1)] });
        const first = await feeds.sweep();
        assert.deepStrictEqual([first.asked, first.removed], [4, 0], 'one-404: the first 404/410 removes nothing');
        assert.deepStrictEqual(await left(), ['h1', 'h2', 'h3', 'h4', 'n1', 'n2'], 'one-404: every row is still here');
        // h4 is rewritten by its site in between (an edit): its first 404 no longer counts.
        await store.upsertItem(db, { source_service: 'wiki', source_type: 'page', source_id: 'h4', kind: 'wiki', title: 'Page h4, edited', url: `${BASE}/w/h4`, site: 'wiki', site_name: 'Wiki', origin: 'system', occurred_at: '2026-12-21T02:00:00Z', via: 'site' });
        t += 30 * 60 * 1000;
        assert.strictEqual((await feeds.sweep()).asked, 0, 'one-404: not asked again within the hour');
        t += 31 * 60 * 1000;
        const second = await feeds.sweep();
        assert.deepStrictEqual(await left(), ['h1', 'h4', 'n1', 'n2'], 'one-404: 404 then 200 stays; 410 then 404, and 404 twice, leave; a rewritten row starts over');
        assert.strictEqual(second.removed, 2);
        const h1 = await db.prepare("SELECT gone_at FROM feed_items WHERE source_service = 'wiki' AND source_id = 'h1'").get();
        assert.strictEqual(h1.gone_at, null, 'one-404: a page that answers again clears its receipt');
        // h4's next 404 (its daily turn) is its first since the edit; the one an hour after that removes it.
        t += 25 * 60 * 60 * 1000;
        await feeds.sweep();
        assert.deepStrictEqual(await left(), ['h1', 'h4', 'n1', 'n2'], 'one-404: the edited row\'s first 404 since the edit removes nothing');
        t += 61 * 60 * 1000;
        await feeds.sweep();
        assert.deepStrictEqual(await left(), ['h1', 'n1', 'n2'], 'one-404: the edited row leaves on its second 404 after the edit');
    }

    // ── 6. a Today event this reader removes keeps its position ─────────────────────────────────────────────────
    {
        const BASE = 'https://openvibe.today';
        const heard = [];
        const withHeaders = async (url, opts = {}) => {
            heard.push({ href: new URL(url).href, auth: !!(opts.headers && opts.headers.Authorization) });
            return await fetchImpl(url, opts);
        };
        const today = { id: 'today', name: 'Today', url: BASE, authHeaders: () => ({ Authorization: 'Bearer test-only' }) };
        const feeds = createSiteFeeds({ db, fetchImpl: withHeaders, now: () => t, log: null, sites: [today] });
        const event = (id, h) => ({ id, type: 'event', kind: 'event', title: `Event ${id}`, url: `${BASE}/e/${id}`, at: `2026-12-21T${h}:00:00Z` });
        const row = async (id) => await db.prepare("SELECT id, occurred_at FROM feed_items WHERE source_service = 'today' AND source_type = 'event' AND source_id = ?").get(id);
        const receipt = async (id) => await db.prepare('SELECT feed_id, occurred_at FROM feed_today_tombstones WHERE source_id = ?').get(id);
        const read = async (list) => { lists[BASE] = () => ({ site: 'today', ...list }); t += 5 * 60 * 1000; await feeds.run(); };
        await read({ items: [event('e2', '11'), event('e1', '05')], complete: true, total: 2 });
        const e2 = await row('e2');
        assert.ok(e2 && await row('e1'), 'today: the whole list is stored');
        // A whole list that stops naming e2, twice: e2 leaves, and its place is kept.
        await read({ items: [event('e1', '05')], complete: true, total: 1 });
        await read({ items: [event('e1', '05')], complete: true, total: 1 });
        assert.strictEqual(await row('e2'), undefined, 'today: the second whole read that misses e2 removes it');
        const kept = await receipt('e2');
        assert.ok(kept, 'today: a complete list\'s removal leaves the position receipt (main\'s rule for every Today withdrawal)');
        assert.strictEqual(Number(kept.feed_id), Number(e2.id), 'today: the receipt holds e2\'s feed id');
        // Listed again (now with a later time): it returns at its original id and time, and the receipt is used up.
        await read({ items: [event('e2', '12')] });
        const back = await row('e2');
        assert.deepStrictEqual([Number(back.id), store.iso(back.occurred_at)], [Number(e2.id), store.iso(e2.occurred_at)], 'today: e2 returns at its original feed id and time');
        assert.strictEqual(await receipt('e2'), undefined, 'today: the restored card\'s receipt is gone');
        // e1 is no longer listed: its page answers 404 twice, an hour apart, so the sweep removes it, keeping its place.
        const e1 = await row('e1');
        pages[`${BASE}/e/e1`] = () => new Response(null, { status: 404 });
        heard.length = 0;
        await feeds.sweep();
        t += 61 * 60 * 1000;
        assert.strictEqual((await feeds.sweep()).removed, 1, 'today: e1, gone twice, leaves');
        const r1 = await receipt('e1');
        assert.ok(r1 && Number(r1.feed_id) === Number(e1.id), 'today: the sweep\'s removal leaves the position receipt');
        assert.ok(heard.some((h) => h.href === `${BASE}/e/e1`), 'today: the sweep asked e1\'s page');
        assert.ok(heard.every((h) => !h.auth), 'today: no page check carries Today\'s service token');
        heard.length = 0;
        await read({ items: [event('e2', '12')] });
        assert.ok(heard.length > 0 && heard.every((h) => h.auth), 'today: the feed read carries it');
    }

    console.log('feed-site-feeds-integrity: the migration follows main\'s, a price before stays with its price, MediaHub\'s other rows get swept, one bad read or one 404 removes nothing, a removed Today event keeps its place');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
