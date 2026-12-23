'use strict';
// Review of #1600 (a site's list needs no withdrawal receipts), on the real store:
//   1. the migration that adds feed_items.via/checked_at applies to a database that already ran main's migrations
//      (0127_feed_item_misses and later): the SDK's runner refuses a migration numbered below an applied one, so an
//      older number stops Network at boot;
//   2. a price before belongs to the price it was stated beside: an edit that states a new amount without one drops
//      the stored price before (a card never shows "$25, was $23" the site no longer says), while the same price
//      restated without it keeps it;
//   3. the sweep's page of candidates is not filled by MediaHub's videos (which it never asks), so MediaHub's other
//      own rows still get their turn.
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
        // What main has applied: every migration but this change's own.
        const mainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-network-main-migrations-'));
        for (const f of files) if (f !== sweepFile) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(mainDir, f));
        const prev = process.env.OV_TEST_SNAPSHOT;
        process.env.OV_TEST_SNAPSHOT = '0';
        const t = await createTestDb({ migrations: mainDir, store: 'pglite', service: 'network', log: quiet });
        if (prev === undefined) delete process.env.OV_TEST_SNAPSHOT; else process.env.OV_TEST_SNAPSHOT = prev;
        try {
            const r = await t.db.migrate({ dir: MIGRATIONS, log: quiet });
            assert.deepStrictEqual(r.applied.map((m) => `${m.id}_${m.name}`), [sweepFile.replace(/\.sql$/, '')], 'only the site-sweep migration is new');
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
        assert.strictEqual(r.removed, 1, 'the clip whose page is gone leaves');
        const left = await db.prepare("SELECT source_type, count(*)::int AS n FROM feed_items WHERE source_service = 'media-hub' GROUP BY source_type ORDER BY source_type").all();
        assert.deepStrictEqual(left.map((x) => [x.source_type, Number(x.n)]), [['video', 12]], 'every video stays; only the clip left');
    }

    console.log('feed-site-feeds-integrity: the migration follows main\'s, a price before stays with its price, MediaHub\'s other rows get swept');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
