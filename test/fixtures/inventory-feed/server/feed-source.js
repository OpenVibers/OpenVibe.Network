'use strict';

/**
 * Inventory's public site feed (plan 10c, feed coverage v2): the newest published item definitions as feed.item@1
 * cards, served at GET /api/v1/feed/public for OpenVibe.Network's site-feeds reader. Only public definition fields
 * are read: no instances, ownership, equipped sets, ledger, grants, subjects, credit names, issuers or attributes
 * leave this module. The page link is the site's canonical public item URL (server/urls.js, so the openvibe.my/inventory
 * base path survives while the standalone host keeps its /items/<id> pages).
 *
 * Withdrawals and restoration: every item actually served is recorded in the internal `inventory_feed_publications`
 * table (definition id only, never content). A later response carries `withdrawn: [{ type: 'item', id }]` for every
 * tracked definition that is no longer public (retired, deleted, malformed or missing its publication time), including
 * the oldest/newest edge, the last item, an empty feed, rows below the page limit and ETag/304 refreshes. A still-live
 * definition outside the page is active history and is never withdrawn. A previously withdrawn definition that becomes
 * public again outside the page is returned in `restored` at its original publication timestamp. A read is not
 * an acknowledgement: Network can lose the response or roll back its write. Keep withdrawal history even when the
 * item fits this page, so a later page can still reconcile it. Withdrawal wins before serialization and the ETag.
 */
const crypto = require('crypto');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');
const { DEF_RE } = require('./inventory/store');
const { urls } = require('./urls');

const SITE = 'inventory';
const SITE_NAME = 'Inventory';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const RARITY_LABEL = { common: 'Common', uncommon: 'Uncommon', rare: 'Rare', epic: 'Epic', legendary: 'Legendary' };
const TITLE_MAX = 200;
const TEXT_MAX = 500;
// Show at most 100 cards; scan a bounded window so malformed published rows cannot crowd out the requested newest items.
const SCAN_CAP = 400;
const TYPE = 'item';

const SELECT = `SELECT d.id, d.name, d.description, d.rarity, d.published_at, k.name AS kind_name
    FROM inventory_definitions d JOIN inventory_kinds k ON k.id = d.kind
    WHERE d.status = 'published' AND d.published_at IS NOT NULL AND d.published_at <> ''
    ORDER BY d.published_at DESC, d.id DESC LIMIT $1`;
const TRACKED_SELECT = `SELECT source_id, withdrawn FROM inventory_feed_publications ORDER BY source_id ASC`;
// One authoritative read of every candidate id (this page's snapshot plus tracked rows) decides eligibility
// for new, tracked and restored definitions together before anything is emitted or recorded.
const ELIGIBLE_ROWS = `SELECT d.id, d.name, d.description, d.rarity, d.published_at, k.name AS kind_name
    FROM inventory_definitions d JOIN inventory_kinds k ON k.id = d.kind
    WHERE d.id = ANY($1::text[]) AND d.status = 'published' AND d.published_at IS NOT NULL AND d.published_at <> ''`;
const MARK_WITHDRAWN_SQL = `UPDATE inventory_feed_publications SET withdrawn = true
    WHERE source_id = ANY($1::text[]) AND withdrawn = false`;
const INSERT_PUBLICATIONS_SQL = `INSERT INTO inventory_feed_publications (source_id)
    SELECT * FROM unnest($1::text[]) ON CONFLICT (source_id) DO NOTHING`;

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g;

/** Plain one-line text: HTML blocks and tags, control and bidi characters out, whitespace collapsed, length bounded. */
function cleanText(value, max) {
    let s = String(value == null ? '' : value);
    s = s.replace(/<!--[\s\S]*?-->/g, ' ');
    s = s.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
    s = s.replace(/<[^>]*>/g, ' ');
    s = s.replace(/[<>]/g, '');
    s = s.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
    return s.slice(0, max).trim();
}

/** One published definition row → a public feed card, or null if it is malformed. */
function feedItemOf(row, { url }) {
    if (!row || typeof row !== 'object' || !DEF_RE.test(String(row.id || ''))) return null;
    const at = Date.parse(String(row.published_at || ''));
    if (!Number.isFinite(at)) return null;
    const title = cleanText(row.name, TITLE_MAX);
    if (!title) return null;
    const rarity = RARITY_LABEL[row.rarity] || cleanText(row.rarity, 24);
    const kindName = cleanText(row.kind_name, 60);
    const lead = [rarity, kindName].filter(Boolean).join(' ');
    const description = cleanText(row.description, TEXT_MAX - 80);
    const text = cleanText(description ? `${lead ? `${lead}: ` : ''}${description}` : (lead || 'Item on OpenVibe.Inventory'), TEXT_MAX);
    if (!text) return null;
    return {
        item: {
            id: String(row.id), type: TYPE, kind: 'update', title, text,
            url: url.absolute(`/items/${row.id}`), at: new Date(at).toISOString(),
        },
        at,
    };
}

function clampLimit(value) {
    const asked = Number.parseInt(String(value == null ? DEFAULT_LIMIT : value), 10);
    return Number.isFinite(asked) ? Math.min(MAX_LIMIT, Math.max(1, asked)) : DEFAULT_LIMIT;
}

function sortEntries(entries) {
    entries.sort((a, b) => b.at - a.at || (a.item.id < b.item.id ? 1 : a.item.id > b.item.id ? -1 : 0));
    return entries;
}
function sortItems(items) {
    items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    return items;
}

/** openvibe-shared/feed-source options plus the durable serve/handler for Inventory's feed. */
function createInventoryFeed({ config, db, log = console, now = () => Date.now() } = {}) {
    if (!db || typeof db.many !== 'function' || typeof db.exec !== 'function' || typeof db.tx !== 'function') {
        throw new TypeError('createInventoryFeed: db.many, db.exec and db.tx are required');
    }
    const url = urls(config);
    const origin = url.origin;

    async function list({ limit } = {}) {
        const n = clampLimit(limit);
        const rows = await db.many(SELECT, [Math.min(SCAN_CAP, n * 4)]);
        const found = [];
        for (const row of Array.isArray(rows) ? rows : []) {
            const entry = feedItemOf(row, { url });
            if (entry) found.push(entry);
        }
        sortEntries(found);
        return found.slice(0, n).map((entry) => entry.item);
    }

    async function serve({ limit } = {}) {
        const n = clampLimit(limit);
        return await db.tx(async () => {
            const pageRows = await db.many(SELECT, [Math.min(SCAN_CAP, n * 4)]);
            const found = [];
            for (const row of Array.isArray(pageRows) ? pageRows : []) {
                const entry = feedItemOf(row, { url });
                if (entry) found.push(entry);
            }
            sortEntries(found);
            const snapshotIds = found.map((entry) => entry.item.id);

            const tracked = await db.many(TRACKED_SELECT);
            const trackedIds = (Array.isArray(tracked) ? tracked : [])
                .map((tr) => String(tr && tr.source_id))
                .filter((id) => DEF_RE.test(id));

            // Re-read every candidate id (new items from the page snapshot and all tracked rows) in one
            // authoritative statement. A page-snapshot row that became private/retired is not kept by the
            // earlier snapshot, while eligible tied and aged history is still ordered consistently.
            const candidateIds = [...new Set([...snapshotIds, ...trackedIds])];
            let eligibleRows = [];
            if (candidateIds.length) eligibleRows = await db.many(ELIGIBLE_ROWS, [candidateIds]);
            const eligible = [];
            for (const row of Array.isArray(eligibleRows) ? eligibleRows : []) {
                const entry = feedItemOf(row, { url });
                if (entry) eligible.push(entry);
            }
            sortEntries(eligible);
            const eligibleById = new Map(eligible.map((entry) => [entry.item.id, entry]));
            const page = eligible.slice(0, n);
            const itemIds = new Set(page.map((entry) => entry.item.id));

            const withdrawn = [];
            const restored = [];
            for (const tr of Array.isArray(tracked) ? tracked : []) {
                const id = String(tr && tr.source_id);
                if (!DEF_RE.test(id)) continue;
                if (!eligibleById.has(id)) {
                    withdrawn.push({ id, type: TYPE });
                } else if (!itemIds.has(id) && tr.withdrawn === true) {
                    // The item is not in this response's page; replay it at its first publication clock.
                    restored.push(eligibleById.get(id).item);
                }
            }
            withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
            const withdrawnKeys = new Set(withdrawn.map((w) => `${w.type}:${w.id}`));
            const items = [];
            const seen = new Set();
            for (const entry of page) {
                const key = `${entry.item.type}:${entry.item.id}`;
                if (withdrawnKeys.has(key) || seen.has(key)) continue;
                seen.add(key);
                items.push(entry.item);
            }
            sortItems(items);
            const restoredItems = [];
            const restoredSeen = new Set();
            for (const item of restored) {
                const key = `${item.type}:${item.id}`;
                if (withdrawnKeys.has(key) || seen.has(key) || restoredSeen.has(key)) continue;
                restoredSeen.add(key);
                restoredItems.push(item);
            }
            sortItems(restoredItems);

            // Durable state is committed before the handler can answer 304: a retirement below the page limit
            // changes the response body thus its ETag, and the next unchanged conditional poll is the only 304.
            if (withdrawn.length) {
                await db.exec(MARK_WITHDRAWN_SQL, [withdrawn.map((w) => w.id)]);
            }
            if (items.length) {
                await db.exec(INSERT_PUBLICATIONS_SQL, [items.map((it) => it.id)]);
            }
            return { items, withdrawn, restored: restoredItems };
        });
    }

    async function inventoryFeedHandler(req, res) {
        res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        const limit = clampLimit(req.query && req.query.limit);
        let out;
        try {
            out = await serve({ limit });
        } catch (err) {
            if (log && log.warn) log.warn(`[feed-source] ${SITE}: ${err && err.message}`);
            res.set('Cache-Control', 'no-store');
            return res.status(503).send(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }));
        }
        const wseen = new Set();
        const withdrawn = [];
        for (const w of Array.isArray(out && out.withdrawn) ? out.withdrawn : []) {
            if (!w || w.type !== TYPE || !DEF_RE.test(String(w.id == null ? '' : w.id))) continue;
            const id = String(w.id);
            if (wseen.has(id)) continue;
            wseen.add(id);
            withdrawn.push({ id, type: TYPE });
        }
        withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
        const withdrawnKeys = new Set(withdrawn.map((w) => `${w.type}:${w.id}`));
        const seen = new Set();
        const items = [];
        for (const x of Array.isArray(out && out.items) ? out.items : []) {
            const it = normaliseItem(x, { origin });
            if (!it) continue;
            const key = `${it.type}:${it.id}`;
            if (withdrawnKeys.has(key) || seen.has(key)) continue;
            seen.add(key);
            items.push(it);
            if (items.length >= limit) break;
        }
        sortItems(items);
        const restored = [];
        const restoredSeen = new Set();
        for (const x of Array.isArray(out && out.restored) ? out.restored : []) {
            const it = normaliseItem(x, { origin });
            if (!it) continue;
            const key = `${it.type}:${it.id}`;
            if (withdrawnKeys.has(key) || seen.has(key) || restoredSeen.has(key)) continue;
            restoredSeen.add(key);
            restored.push(it);
        }
        sortItems(restored);
        const body = JSON.stringify({ site: SITE, site_name: SITE_NAME, items, withdrawn, restored });
        const tag = `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`;
        res.set({ 'Cache-Control': 'public, max-age=60', ETag: tag });
        const inm = String((req.get && req.get('if-none-match')) || '').replace(/^W\//, '');
        if (inm && inm === tag) return res.status(304).end();
        const t = typeof now === 'function' ? Number(now()) : Number(now);
        const ts = Number.isFinite(t) ? t : Date.now();
        return res.status(200).send(`${body.slice(0, -1)},"generated_at":"${new Date(ts).toISOString()}"}`);
    }

    return { site: SITE, siteName: SITE_NAME, origin, list, serve, handler: inventoryFeedHandler };
}

module.exports = { createInventoryFeed, feedItemOf, cleanText };
