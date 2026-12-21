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
        console.log('feed-inventory: default ingestion preserves the hub path and canonical links in both configurations');
        process.exit(0);
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
})();
