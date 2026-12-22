'use strict';

/**
 * OpenVibe.Rent's public feed source for the one network feed (openvibe-shared/feed-source; plan section 10c, feed
 * coverage v2). Network's site-feeds polls GET /api/v1/feed/public on every open site, so Rent publishes its own
 * newest public listings here instead of relying on a hand-written reader in Network.
 *
 * Only what /api/v1/listings already shows without signing in: active, non-expired listings (state = 'active' AND
 * expires_at > now), newest first in the same ULID order as search(). Each row becomes feed.item@1 with its
 * canonical listing page URL, title, and a short plain-text line (kind, price, city/region/country and a description
 * excerpt). A listing with no usable time or title is skipped so the shared normaliseItem never gets a bad item.
 * No contact_url, owner, account, saved search, board, report or internal state ever leaves here; no actor or counts.
 *
 * Withdrawals and restorations: Network's site-feeds cannot infer removal of the last item of a type, the oldest
 * item, an empty feed or rows outside the normal missing-window path, nor a listing that returns behind a bounded page.
 * Every item actually served is recorded in the internal `rent_feed_publications` table (listing id and withdrawn
 * state only, never content). A later response includes `withdrawn: [{ type: 'listing', id }]` for each previously-
 * served listing that is no longer active and non-expired (hidden, removed, expired or past its deadline). Still-live
 * listings outside the page limit are never withdrawn. A withdrawn listing that becomes live again returns in `items`
 * with its original id/time/order when inside the page, or as a full feed item in `restored` while outside the page;
 * the withdrawn flag is never cleared by another reader's GET, so a wider page (e.g. limit=100) cannot consume a
 * renewal/restoration before Network's 50-item poll sees it. Withdrawals win over items and restored items and are
 * rechecked after all reads: the same listing is never sent as public and withdrawn in one cacheable response.
 */
const crypto = require('crypto');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');
const store = require('./listings/store');
const listings = require('./listings/listings');

const SITE = 'rent';
const SITE_NAME = 'Rent';
const ORIGIN = 'https://openvibe.rent';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const CONTROL = /[\u0000-\u001f\u007f]+/g;

/** Stored listing text has no markup by rule, but the feed is a second door: strip tags/scripts before serving. */
function stripMarkup(value) {
    return String(value == null ? '' : value)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[<>]/g, ' ');
}

/** Plain text: no markup, control characters or runs of spaces, bounded to max. */
const clean = (value, max) => stripMarkup(value).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();

/** Plain words: markdown images become their alt text, links their label, never a media URL. */
function stripInlineMarkdown(value) {
    let s = String(value == null ? '' : value);
    for (let i = 0; i < 6; i++) {
        const next = s
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, ' $1 ')
            .replace(/\[([^\]]*)\]\([^)]*\)/g, ' $1 ');
        if (next === s) break;
        s = next;
    }
    // Unmatched/obfuscated image or link markers never leave markdown syntax behind for a downstream reader.
    return s.replace(/!\[/g, ' ').replace(/\]\(/g, ' ');
}

/** Description, city and region as plain words: markdown images become their alt text, links their label, never a URL. */
function plainDescription(value, max) {
    return stripInlineMarkdown(String(value == null ? '' : value)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[<>]/g, ' '))
        .replace(CONTROL, ' ')
        .replace(/\s+/g, ' ')
        .replace(/\s+([,.;:!?])/g, '$1')
        .trim()
        .slice(0, max)
        .trim();
}

/** An ISO instant for a stored time, or null when it is missing or unparseable. */
function isoOf(value) {
    if (value instanceof Date) {
        const t = value.getTime();
        return Number.isFinite(t) ? new Date(t).toISOString() : null;
    }
    const t = Date.parse(String(value == null ? '' : value));
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function clampLimit(value) {
    const asked = Number.parseInt(value, 10);
    return Number.isFinite(asked) ? Math.min(MAX_LIMIT, Math.max(1, asked)) : DEFAULT_LIMIT;
}

/** One rent_listings row → one feed item, or null when it has no usable id, title or time. */
function itemOf(row) {
    if (!row || !listings.isListingId(row.id)) return null;
    const title = clean(row.title, 300);
    if (!title) return null;
    const at = isoOf(row.created_at) || isoOf(row.updated_at);
    if (!at) return null;
    const kind = clean(listings.KIND_TEXT[row.kind] || row.kind, 80);
    const price = clean(listings.priceText(row), 120);
    const place = plainDescription([row.city, row.region, row.country].filter(Boolean).join(', '), 160);
    const excerpt = plainDescription(row.description, 300);
    const text = [kind, price, place, excerpt].filter(Boolean).join(' · ').slice(0, 500).trim();
    const item = {
        id: row.id,
        type: 'listing',
        kind: 'update',
        title,
        url: `${ORIGIN}/listings/${encodeURIComponent(row.id)}`,
        at,
    };
    if (text && text.toLowerCase() !== title.toLowerCase()) item.text = text;
    return item;
}

/** The newest live public listings, bounded to 1..100. */
async function list(s, { limit = DEFAULT_LIMIT } = {}) {
    const n = clampLimit(limit);
    const rows = await store.listFeed(s, n);
    return (Array.isArray(rows) ? rows : []).map(itemOf).filter(Boolean);
}

/**
 * Current public items + explicit withdrawals for previously served listings that stopped being live/public +
 * restored listings that became live again outside the current page. Read, tracking, withdrawal and restored
 * queries run in one transaction so a listing cannot be recorded after hiding without appearing in withdrawals.
 * Withdrawal wins over items and restored: an overlap from a read race is removed before anything is recorded.
 */
async function serve(s, { limit = DEFAULT_LIMIT } = {}) {
    const n = clampLimit(limit);
    if (!s || !s.db || typeof s.db.tx !== 'function' || typeof s.db.query !== 'function') {
        throw new TypeError('serve: store db.tx and db.query are required');
    }
    return await s.db.tx(async () => {
        const now = s.iso();
        const rawItems = await list(s, { limit: n });
        // Record every current candidate BEFORE the final withdrawal check: a new listing hidden/removed between
        // reads is then explicitly withdrawn and filtered from items/restored rather than entering the cache.
        const candidateIds = [...new Set(rawItems.map((it) => it.id))];
        if (candidateIds.length) {
            await s.db.query(
                `INSERT INTO rent_feed_publications (source_id)
                 SELECT unnest($1::text[]) ON CONFLICT (source_id) DO NOTHING`,
                [candidateIds],
            );
        }
        // The withdrawn flag is never cleared by another GET: a wider reader (e.g. limit=100) must not consume a
        // renewal/restoration before Network's 50-item poll sees it; repeated polls/ETags stay stable. Every tracked
        // active listing outside this page is replayed with its current public fields (title/price/description) at its
        // original publication time, so edits below the page window reach Network in either reader order instead of
        // leaving stale card fields behind a 304.
        const restoredRows = await s.db.many(
            `SELECT l.id, l.kind, l.title, l.description, l.price, l.currency, l.period, l.city, l.region, l.country,
                    l.created_at, l.updated_at
               FROM rent_feed_publications p
               JOIN rent_listings l ON l.id = p.source_id
              WHERE l.state = 'active' AND l.expires_at > $1
              ORDER BY p.source_id DESC`,
            [now],
        );
        // Final withdrawal pass runs after item/restoration reads, rechecking new, known and restored listings
        // against current live state; withdrawal wins over both arrays before serialization/ETag.
        const checkNow = s.iso();
        await s.db.query(
            `UPDATE rent_feed_publications p
                SET withdrawn = true
              WHERE p.withdrawn = false
                AND NOT EXISTS (
                  SELECT 1 FROM rent_listings l
                  WHERE l.id = p.source_id AND l.state = 'active' AND l.expires_at > $1
                )`,
            [checkNow],
        );
        const rows = await s.db.many(
            `SELECT p.source_id
               FROM rent_feed_publications p
               LEFT JOIN rent_listings l
                 ON l.id = p.source_id AND l.state = 'active' AND l.expires_at > $1
              WHERE l.id IS NULL
              ORDER BY p.source_id ASC`,
            [checkNow],
        );
        const withdrawn = (Array.isArray(rows) ? rows : [])
            .filter((row) => row && row.source_id != null)
            .map((row) => ({ id: String(row.source_id), type: 'listing' }))
            .filter((row) => listings.isListingId(row.id));
        const withdrawnIds = new Set(withdrawn.map((row) => row.id));
        const items = rawItems.filter((it) => !withdrawnIds.has(it.id));
        const servedIds = new Set(items.map((it) => it.id));
        const restored = (Array.isArray(restoredRows) ? restoredRows : [])
            .filter((row) => !withdrawnIds.has(String(row.id)) && !servedIds.has(String(row.id)))
            .map(itemOf)
            .filter(Boolean);
        return { items, withdrawn, restored };
    });
}

/** HTTP handler for GET /api/v1/feed/public: public listings + withdrawals + restorations, ETag/304, CORS and 503. */
function createRentFeedHandler({ s, origin = ORIGIN, site = SITE, siteName = SITE_NAME, log = console, serve: serveFeed = serve } = {}) {
    if (!s || !s.db) throw new TypeError('createRentFeedHandler: store is required');
    return async function rentFeedHandler(req, res) {
        res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        const limit = clampLimit(req.query && req.query.limit);
        let out;
        try {
            out = await serveFeed(s, { limit });
        } catch (err) {
            if (log && log.warn) log.warn(`[feed-source] ${site}: ${err && err.message}`);
            res.set('Cache-Control', 'no-store');
            return res.status(503).send(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }));
        }
        const wseen = new Set();
        const withdrawn = [];
        for (const w of Array.isArray(out.withdrawn) ? out.withdrawn : []) {
            if (!w || !listings.isListingId(String(w.id || '')) || w.type !== 'listing') continue;
            const key = String(w.id);
            if (wseen.has(key)) continue;
            wseen.add(key);
            withdrawn.push({ id: key, type: 'listing' });
        }
        withdrawn.sort((a, b) => a.id.localeCompare(b.id));
        const withdrawnKeys = new Set(withdrawn.map((row) => `listing:${row.id}`));
        const seen = new Set();
        const items = [];
        for (const x of Array.isArray(out.items) ? out.items : []) {
            const it = normaliseItem(x, { origin });
            if (!it) continue;
            const key = `${it.type}:${it.id}`;
            if (withdrawnKeys.has(key) || seen.has(key)) continue;
            seen.add(key);
            items.push(it);
            if (items.length >= limit) break;
        }
        const itemKeys = new Set(items.map((it) => `${it.type}:${it.id}`));
        const rseen = new Set();
        const restored = [];
        for (const x of Array.isArray(out.restored) ? out.restored : []) {
            const it = normaliseItem(x, { origin });
            if (!it) continue;
            const key = `${it.type}:${it.id}`;
            if (withdrawnKeys.has(key) || itemKeys.has(key) || rseen.has(key)) continue;
            rseen.add(key);
            restored.push(it);
        }
        restored.sort((a, b) => b.id.localeCompare(a.id));
        const body = JSON.stringify({ site, site_name: clean(siteName, 40) || site, items, withdrawn, restored });
        const tag = `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`;
        res.set({ 'Cache-Control': 'public, max-age=60', ETag: tag });
        const inm = String((req.get && req.get('if-none-match')) || '').replace(/^W\//, '');
        if (inm && inm === tag) return res.status(304).end();
        return res.status(200).send(`${body.slice(0, -1)},"generated_at":"${s.iso()}"}`);
    };
}

module.exports = { list, serve, itemOf, createRentFeedHandler, SITE, SITE_NAME, ORIGIN, FEED_PATH };
