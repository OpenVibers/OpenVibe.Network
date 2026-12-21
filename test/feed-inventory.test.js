'use strict';
// Inventory's default Network poll must keep the hub path/canonical links and still ingest through the standalone
// API (hub configs emit openvibe.my/inventory/<id> cards; standalone configs emit inventory.openvibe.network/items/<id>).
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createFeedSources } = require('../server/feed/sources');

const ID_HUB = 'itd_01JZ00000000000000000000H1';
const ID_STANDALONE = 'itd_01JZ00000000000000000000S1';
const HUB_FEED = 'https://openvibe.my/inventory/api/v1/feed/public?limit=50';
const STANDALONE_FEED = 'https://inventory.openvibe.network/api/v1/feed/public?limit=50';
const WRONG_HUB = 'https://openvibe.my/api/v1/feed/public?limit=50';

const item = (id, url) => ({
    id, type: 'item', kind: 'update', title: `Item ${id.slice(-1)}`, text: 'A public item.',
    url, at: '2026-12-21T08:00:00.000Z',
});

(async () => {
    const db = getDb();
    const asked = [];
    let mode = 'hub';
    const fetchImpl = async (url) => {
        const u = String(url);
        asked.push(u);
        if (u === HUB_FEED && mode === 'hub') {
            return new Response(JSON.stringify({
                site: 'inventory', site_name: 'Inventory',
                items: [item(ID_HUB, `https://openvibe.my/inventory/${ID_HUB}`)], withdrawn: [], restored: [],
            }), { status: 200, headers: { 'content-type': 'application/json', etag: '"inv-hub"' } });
        }
        if (u === STANDALONE_FEED) {
            return new Response(JSON.stringify({
                site: 'inventory', site_name: 'Inventory',
                items: [
                    item(ID_HUB, `https://openvibe.my/inventory/${ID_HUB}`),
                    item(ID_STANDALONE, `https://inventory.openvibe.network/items/${ID_STANDALONE}`),
                ],
                withdrawn: [], restored: [],
            }), { status: 200, headers: { 'content-type': 'application/json', etag: '"inv-standalone"' } });
        }
        return new Response('{"error":"not found"}', { status: 404, headers: { 'content-type': 'application/json' } });
    };
    const src = createFeedSources({
        db, fetchImpl, now: () => Date.parse('2026-12-21T09:00:00.000Z'), log: { warn() {} },
        config: { networkUrl: 'https://openvibe.network', feed: { todayUrl: 'https://today.test' } },
    });
    try {
        await db.prepare("DELETE FROM feed_items WHERE source_service = 'inventory'").run();
        await src.runOnce({ force: true });
        assert.ok(asked.includes(HUB_FEED), 'the default poll preserves the /inventory hub path');
        assert.ok(!asked.includes(WRONG_HUB), 'the origin-only /api/v1/feed/public path is never requested');
        const hubRows = await db.prepare("SELECT source_id, url FROM feed_items WHERE source_service = 'inventory'").all();
        assert.deepStrictEqual(hubRows.map((r) => [r.source_id, r.url]), [[ID_HUB, `https://openvibe.my/inventory/${ID_HUB}`]],
            'hub-canonical Inventory cards are accepted');

        // Hub path unavailable (standalone configuration): fall back to the standalone API and accept both canonical forms.
        mode = 'standalone';
        asked.length = 0;
        await db.prepare("DELETE FROM feed_items WHERE source_service = 'inventory'").run();
        await src.runOnce({ force: true });
        assert.ok(asked.includes(HUB_FEED), 'the configured hub path was tried first');
        assert.ok(asked.includes(STANDALONE_FEED), 'the standalone API is used as fallback');
        const rows = await db.prepare("SELECT source_id, url FROM feed_items WHERE source_service = 'inventory' ORDER BY source_id").all();
        assert.deepStrictEqual(rows.map((r) => [r.source_id, r.url]).sort(), [
            [ID_HUB, `https://openvibe.my/inventory/${ID_HUB}`],
            [ID_STANDALONE, `https://inventory.openvibe.network/items/${ID_STANDALONE}`],
        ].sort(), 'hub and standalone canonical cards both ingest');
        // Recovery and absence semantics: only two confirmed 404s may back off for an hour. A 404 from one endpoint
        // plus a connection failure from the other is transient and must recover on the very next poll, for both the
        // default openSites route and an explicit Inventory feed.sites route, cold and warm.
        const routes = [
            ['default', {}],
            ['explicit', { sites: [{ id: 'inventory', name: 'Inventory', url: 'https://openvibe.my/inventory' }] }],
        ];
        const resetInventory = async () => {
            await db.prepare("DELETE FROM feed_items WHERE source_service = 'inventory'").run();
        };
        const invRows = async () => await db.prepare("SELECT source_id, url FROM feed_items WHERE source_service = 'inventory' ORDER BY source_id").all();
        const json = (items, etag) => new Response(JSON.stringify({
            site: 'inventory', site_name: 'Inventory', items, withdrawn: [], restored: [],
        }), { status: 200, headers: { 'content-type': 'application/json', etag } });
        const notFound = () => new Response('{"error":"not found"}', { status: 404, headers: { 'content-type': 'application/json' } });
        const transient = () => { throw new TypeError('connection failed'); };
        const notModified = () => new Response(null, { status: 304, headers: { etag: '"inv-warm"' } });
        const hubCard = () => item(ID_HUB, `https://openvibe.my/inventory/${ID_HUB}`);
        const standaloneCard = () => item(ID_STANDALONE, `https://inventory.openvibe.network/items/${ID_STANDALONE}`);
        const harness = () => {
            const calls = [];
            let handlers = { hub: notFound, alt: notFound };
            const fetchImpl = async (url, opts = {}) => {
                const u = String(url);
                if (u !== HUB_FEED && u !== STANDALONE_FEED) return notFound();
                calls.push({ url: u, inm: (opts.headers && opts.headers['If-None-Match']) || null });
                return await handlers[u === HUB_FEED ? 'hub' : 'alt'](opts);
            };
            return { calls, set(next) { handlers = { ...handlers, ...next }; }, fetchImpl };
        };
        const makeSource = (feedExtra, h, clock) => createFeedSources({
            db, fetchImpl: h.fetchImpl, now: () => clock.t, log: { warn() {} },
            config: { networkUrl: 'https://openvibe.network', feed: { todayUrl: 'https://today.test', ...feedExtra } },
        });
        const invCalls = (calls) => calls.filter((c) => c.url === HUB_FEED || c.url === STANDALONE_FEED);

        for (const [label, feedExtra] of routes) {
            // Cold A: hub 404 + standalone connection failure -> failed (not missing); next poll recovers immediately.
            await resetInventory();
            let h = harness();
            let clock = { t: Date.parse('2026-12-21T09:00:00.000Z') };
            let source = makeSource(feedExtra, h, clock);
            h.set({ hub: notFound, alt: transient });
            await source.runOnce({ force: true });
            assert.deepStrictEqual(invCalls(h.calls).map((c) => c.url), [HUB_FEED, STANDALONE_FEED], `${label}: tries both endpoints`);
            assert.deepStrictEqual(await invRows(), [], `${label}: a 404 plus a connection failure is not a feed`);
            h.set({ hub: () => json([hubCard()], '"inv-cold-a"') });
            h.calls.length = 0;
            await source.runOnce({ force: true });
            assert.ok(invCalls(h.calls).some((c) => c.url === HUB_FEED), `${label}: cold recovery retries immediately instead of waiting an hour`);
            assert.deepStrictEqual((await invRows()).map((r) => r.source_id), [ID_HUB], `${label}: cold recovery ingests the card`);

            // Cold B: hub connection failure + standalone 404 -> failed; next poll falls through failing hub to standalone.
            await resetInventory();
            h = harness();
            source = makeSource(feedExtra, h, clock);
            h.set({ hub: transient, alt: notFound });
            await source.runOnce({ force: true });
            assert.deepStrictEqual(invCalls(h.calls).map((c) => c.url), [HUB_FEED, STANDALONE_FEED], `${label}: reverse failure tries both`);
            assert.deepStrictEqual(await invRows(), [], `${label}: reverse 404 plus connection failure is not a feed`);
            h.set({ alt: () => json([standaloneCard()], '"inv-cold-b"') });
            h.calls.length = 0;
            await source.runOnce({ force: true });
            assert.deepStrictEqual((await invRows()).map((r) => r.source_id), [ID_STANDALONE], `${label}: reverse recovery falls back and ingests`);

            // Warm: retain the ETag and answer 304 after one endpoint 404 + the other failing; fallback 304 works too.
            await resetInventory();
            h = harness();
            source = makeSource(feedExtra, h, clock);
            h.set({ hub: () => json([hubCard()], '"inv-warm"'), alt: notFound });
            await source.runOnce({ force: true });
            assert.deepStrictEqual((await invRows()).map((r) => r.source_id), [ID_HUB], `${label}: warm cache seeded`);
            h.set({ hub: notFound, alt: transient });
            h.calls.length = 0;
            await source.runOnce({ force: true });
            assert.deepStrictEqual(invCalls(h.calls).map((c) => c.url), [HUB_FEED, STANDALONE_FEED], `${label}: warm failure tries both`);
            h.set({ hub: (opts = {}) => (opts.headers && opts.headers['If-None-Match']) === '"inv-warm"' ? notModified() : notFound(), alt: transient });
            h.calls.length = 0;
            await source.runOnce({ force: true });
            assert.deepStrictEqual(invCalls(h.calls).map((c) => [c.url, c.inm]), [[HUB_FEED, '"inv-warm"']], `${label}: warm cache retries with its validator and is not skipped`);
            assert.deepStrictEqual((await invRows()).map((r) => r.source_id), [ID_HUB], `${label}: 304 keeps the warm card`);
            h.set({ hub: notFound, alt: (opts = {}) => (opts.headers && opts.headers['If-None-Match']) === '"inv-warm"' ? notModified() : notFound() });
            h.calls.length = 0;
            await source.runOnce({ force: true });
            assert.deepStrictEqual(invCalls(h.calls).map((c) => [c.url, c.inm]), [[HUB_FEED, '"inv-warm"'], [STANDALONE_FEED, '"inv-warm"']],
                `${label}: fallback 304 keeps the validator`);
            assert.deepStrictEqual((await invRows()).map((r) => r.source_id), [ID_HUB], `${label}: fallback 304 keeps the card`);

            // Genuine dual 404: both endpoints confirm absence, so the next poll within an hour is skipped and the
            // poll after the hour retries and recovers.
            await resetInventory();
            h = harness();
            clock = { t: Date.parse('2026-12-21T09:00:00.000Z') };
            source = makeSource(feedExtra, h, clock);
            h.set({ hub: notFound, alt: notFound });
            await source.runOnce({ force: true });
            assert.deepStrictEqual(invCalls(h.calls).map((c) => c.url), [HUB_FEED, STANDALONE_FEED], `${label}: dual 404 tries both`);
            h.calls.length = 0;
            clock.t += 5 * 60 * 1000;
            await source.runOnce({ force: true });
            assert.deepStrictEqual(invCalls(h.calls), [], `${label}: dual 404 backs off for the hour`);
            clock.t += 60 * 60 * 1000;
            h.set({ hub: () => json([hubCard()], '"inv-after-dual"') });
            await source.runOnce({ force: true });
            assert.ok(invCalls(h.calls).some((c) => c.url === HUB_FEED), `${label}: dual 404 retries after the hour`);
            assert.deepStrictEqual((await invRows()).map((r) => r.source_id), [ID_HUB], `${label}: recovered after the hour`);
        }

        console.log('feed-inventory: default ingestion preserves the hub path and canonical links; transient endpoint failures retry immediately');
        process.exit(0);
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
})();
