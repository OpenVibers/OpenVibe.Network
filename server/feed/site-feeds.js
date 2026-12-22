'use strict';
/**
 * Every site's own feed (12-11; the owner: the feed "is missing stuff and missing some sites and missing some data …
 * made more modular and useful"). 11 of 61 sites put anything in the feed in a week (Codex, feed-coverage-1211): this
 * file had a hand-written reader for a few. A site now publishes its newest public things with openvibe-shared/
 * feed-source at GET /api/v1/feed/public, and this reads every open site the same way, so a site joins the feed by
 * publishing that list, with no change here.
 *
 *   createSiteFeeds({ db, sites, fetchImpl, now, log }) → { run() → { asked, changed, created, missing } }
 *     sites       [{ id, url, fetchUrl? }]: the open sites (server/frame/sites.js), each read at
 *                 <fetchUrl || url>/api/v1/feed/public; `url` stays the canonical public link base when a
 *                 configured transport (e.g. OV_WORK_URL loopback) is not the public origin
 *     every pass  the sites that are due: a site with a list every pass (its ETag answers 304 while nothing changed), a
 *                 site without one (404) an hour later; six at a time, five seconds each
 *     each item   a row of feed_items: source_service the site, source_type and source_id the item's, the site's name,
 *                 public; a list that names another site, or a row that is not a thing of the site, is not taken
 *     withdrawn   optional [{ type, id }]: explicit withdrawals for rows the site no longer lists (last/oldest item,
 *                 empty feed, unlisted/hidden/cancelled work). Processed in bounded batches until every entry is
 *                 handled before the ETag is accepted; withdrawal wins over any same-key item/restored entry.
 *     restored    optional [item]: full items for republished rows that are outside the site's page limit; ingested
 *                 at their original timestamp even though they are not in the current page.
 *     explicit    a response with a `withdrawn` array owns its removals (all served rows are tracked by the source),
 *                 so the old generic per-type time-window removal is skipped and still-public history cannot be cut.
 *     complete    `complete: true` (12-21; a list shorter than the limit asked, openvibe-shared/feed-source says it):
 *                 the list is everything the site has public, so every row this reader stored for the site (via 'site')
 *                 or of a type the list names, and that is not in items/restored, leaves the feed; an empty list too.
 *                 Without the flag (or on a list as long as the limit) the rules above stay.
 *     edits       an item already stored (same type and id) updates its words, picture and price (`price: { amount,
 *                 currency }`, `was`, `store`, as feed.item@1) and keeps its time, so its place in the feed holds.
 *
 *   sweep() → { asked, removed }: the slow check for what a site stops listing without saying so. A stored row of a
 *                 site outside that site's current list is asked at its own https address on the site: HEAD, then GET
 *                 when HEAD is refused (405/501); five seconds, redirects followed only on the site. 404 or 410 removes
 *                 it, anything else keeps it. Each row at most once a day (feed_items.checked_at), SWEEP_BUDGET rows a
 *                 pass. Off under a restore drill (NETWORK_DRILL, or { drill: true }).
 */
const store = require('./store');

const PATH = '/api/v1/feed/public';
const LIMIT = 50;
const MISSING_WAIT_MS = 60 * 60 * 1000;
const WITHDRAW_BATCH = 2000;
const SWEEP_BUDGET = 6;
const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
const SWEEP_HOPS = 3;
const UA = 'OpenVibe (the feed; https://openvibe.network/feed)';
const drillOn = () => /^(1|true|on|yes)$/i.test(String(process.env.NETWORK_DRILL || '').trim());
const ID = /^[A-Za-z0-9._:~-]{1,160}$/;
const TYPE = /^[a-z][a-z0-9_-]{0,39}$/;
const KINDS = new Set(['post', 'pic', 'clip', 'video', 'live', 'meme', 'deal', 'work', 'game', 'wiki', 'news', 'poll', 'update', 'stream', 'event', 'quest', 'report']);

function onSite(url, base) {
    try {
        const u = new URL(String(url || ''));
        const host = new URL(base).hostname;
        return u.protocol === 'https:' && (u.hostname === host || u.hostname.endsWith(`.${host}`)) ? u.href : null;
    } catch { return null; }
}
const https = (v) => { try { const u = new URL(String(v || '')); return u.protocol === 'https:' ? u.href : null; } catch { return null; } };

function createSiteFeeds({ db, sites = [], fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, concurrency = 6, drill = false } = {}) {
    const state = new Map();   // site id → { etag, missingUntil }
    const listed = new Map();  // site id → Set of 'type:id' the site's newest list (items and restored) names
    let sweepFrom = 0;         // the site the next sweep starts at, so every site gets its turn

    function basesOf(site) {
        const base = String(site.linkUrl || site.url).replace(/\/+$/, '');
        const fetchBase = String(site.fetchUrl || site.url).replace(/\/+$/, '');
        const altBase = site.altUrl ? String(site.altUrl).replace(/\/+$/, '') : null;
        return { base, fetchBase, altBase, bases: [...new Set([base, fetchBase, altBase].filter(Boolean))] };
    }
    const onAnyBase = (url, bases) => { for (const b of bases) { const u = onSite(url, b); if (u) return u; } return null; };

    function feedRow(site, bases, siteName, it) {
        let url = null;
        if (it && typeof it.url === 'string') {
            for (const base of bases) {
                const u = onSite(it.url, base);
                if (u) { url = u; break; }
            }
        }
        const at = it && Date.parse(it.at);
        if (!url || !ID.test(String(it.id || '')) || !TYPE.test(String(it.type || '')) || !it.title || !Number.isFinite(at)) return null;
        const actor = it.actor && typeof it.actor === 'object' ? it.actor : {};
        let startsMs = it.starts_at != null ? Date.parse(String(it.starts_at)) : NaN;
        // Today's feed item states its structured start when available; older/plain items only carry the card's
        // "Starts YYYY-MM-DD HH:MM UTC" label, which keeps the stored starts_at in sync on reschedule too.
        if (!Number.isFinite(startsMs) && site.id === 'today' && String(it.type) === 'event') {
            const label = /^Starts (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\b/.exec(String(it.text || ''));
            if (label) startsMs = Date.parse(`${label[1]}T${label[2]}:00Z`);
        }
        // What an offer costs, as feed.item@1 states it (price { amount, currency }, was, store); a half-stated price is none.
        const price = it.price && typeof it.price === 'object' ? it.price : {};
        const amount = price.amount == null || price.amount === '' ? NaN : Number(price.amount);
        const currency = String(price.currency || '').trim().toUpperCase();
        const priced = Number.isFinite(amount) && amount >= 0 && /^[A-Z]{3}$/.test(currency);
        const was = it.was == null || it.was === '' ? NaN : Number(it.was);
        return {
            source_service: site.id, source_type: String(it.type), source_id: String(it.id),
            kind: KINDS.has(it.kind) ? it.kind : 'update', title: String(it.title).slice(0, 300), text: it.text ? String(it.text).slice(0, 300) : null,
            url, site: site.id, site_name: siteName,
            actor_subject: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(actor.subject || '')) ? actor.subject : null,
            actor_name: actor.name ? String(actor.name).slice(0, 80) : null,
            origin: actor.subject || actor.name ? 'user' : 'system', visibility: 'public',
            picture_url: https(it.picture), counts: it.counts && typeof it.counts === 'object' ? it.counts : {},
            starts_at: Number.isFinite(startsMs) ? new Date(startsMs).toISOString() : null,
            price_amount: priced ? amount : null, price_currency: priced ? currency : null,
            was_price: priced && Number.isFinite(was) && was >= 0 ? was : null,
            store_name: typeof it.store === 'string' && it.store.trim() ? it.store.trim().slice(0, 60) : null,
            occurred_at: new Date(at).toISOString(),
        };
    }

    async function readSite(site) {
        const st = state.get(site.id) || {};
        if (st.missingUntil && now() < st.missingUntil) return { skipped: true };
        const { fetchBase, altBase, bases } = basesOf(site);
        const endpoints = [...new Set([fetchBase, altBase].filter(Boolean))];
        const request = async (b) => await fetchImpl(`${b}${PATH}?limit=${LIMIT}`, {
            redirect: 'error', signal: AbortSignal.timeout(5000),
            headers: { Accept: 'application/json', 'User-Agent': UA, ...(st.etag ? { 'If-None-Match': st.etag } : {}) },
        });
        let r = null;
        let absent = 0;
        let failed = false;
        for (const endpoint of endpoints) {
            let res = null;
            try { res = await request(endpoint); } catch { failed = true; continue; }
            if (res.status === 404) { absent++; continue; }
            if (res.ok || res.status === 304) { r = res; break; }
            failed = true;
        }
        if (!r) {
            // Back off only when every configured endpoint answered 404. A 404 from one endpoint plus a connection
            // failure (or another error) from the other is transient, so the next poll must retry immediately.
            if (!failed && endpoints.length > 0 && absent === endpoints.length) {
                state.set(site.id, { missingUntil: now() + MISSING_WAIT_MS });
                listed.delete(site.id);
                return { missing: true };
            }
            return { failed: true };
        }
        // A 304 is only meaningful when this reader actually sent the validator. Once a 200 response starts
        // applying, the old validator is invalidated BEFORE any write: if a write fails partway, the next poll
        // must ask unconditionally (200) instead of letting a source that reverted to its last public state
        // answer 304 and skip reconciliation of the rows this response was supposed to restore.
        if (r.status === 304) return st.etag ? { unchanged: true } : { failed: true };
        if (!r.ok) return { failed: true };
        let d;
        try { d = await r.json(); } catch { return { failed: true }; }
        if (!d || d.site !== site.id || !Array.isArray(d.items)) return { failed: true };
        const siteName = String(d.site_name || site.name || site.id).slice(0, 40);
        const explicit = Array.isArray(d.withdrawn);
        const withdrawnKeys = new Set();
        if (explicit) {
            for (const w of d.withdrawn) {
                if (!w || typeof w !== 'object' || !ID.test(String(w.id || '')) || !TYPE.test(String(w.type || ''))) continue;
                withdrawnKeys.add(`${String(w.type)}:${String(w.id)}`);
            }
        }
        // `complete`: the list is all the site has public. Only believed on a list shorter than the limit asked.
        const complete = d.complete === true && d.items.length < LIMIT;
        const keyOf = (it) => (it && ID.test(String(it.id || '')) && TYPE.test(String(it.type || '')) ? `${String(it.type)}:${String(it.id)}` : null);
        const named = new Set([...d.items, ...(Array.isArray(d.restored) ? d.restored : [])].map(keyOf).filter((k) => k && !withdrawnKeys.has(k)));
        state.set(site.id, { etag: null });
        // A row this reader stores is marked as its own (via 'site'): what a complete list may remove.
        const keep = async (row) => {
            const res = await store.upsertItem(db, row);
            if (res && res.item) await db.prepare("UPDATE feed_items SET via = 'site' WHERE id = ? AND via IS NULL").run(res.item.id);
            return res;
        };
        // Apply the whole response atomically and accept its ETag only after every withdrawal/item/restore has
        // committed. A mid-batch failure rolls back cleanly and leaves the validator invalidated above.
        const applied = await db.tx(async () => {
            let removed = 0;
            let created = 0;
            // Explicit withdrawals run first, in bounded batches, until every entry is handled. A key named here
            // never gets ingested below: withdrawal wins over items and restored.
            if (explicit) {
                for (let i = 0; i < d.withdrawn.length; i += WITHDRAW_BATCH) {
                    for (const w of d.withdrawn.slice(i, i + WITHDRAW_BATCH)) {
                        if (!w || typeof w !== 'object' || !ID.test(String(w.id || '')) || !TYPE.test(String(w.type || ''))) continue;
                        const type = String(w.type);
                        const id = String(w.id);
                        removed += await store.removeItem(db, site.id, type, id);
                    }
                }
            }
            for (const it of d.items.slice(0, 100)) {
                const row = feedRow(site, bases, siteName, it);
                if (!row) continue;
                if (withdrawnKeys.has(`${row.source_type}:${row.source_id}`)) continue;
                // Work's feed is the authoritative publication clock: a legacy card first written by the retired
                // reader may have first_seen_at where the listing's posted_at belongs, so overlapping rows move to it.
                const res = await keep(site.id === 'work' ? { ...row, touch: true } : row);
                if (res && res.created) created++;
            }
            // Republished rows outside the page window arrive as full items in `restored`; keep their original
            // timestamp (touch ensures an existing row is moved to the source's original publication time too).
            if (Array.isArray(d.restored)) {
                for (let i = 0; i < d.restored.length; i += WITHDRAW_BATCH) {
                    for (const it of d.restored.slice(i, i + WITHDRAW_BATCH)) {
                        const row = feedRow(site, bases, siteName, it);
                        if (!row) continue;
                        if (withdrawnKeys.has(`${row.source_type}:${row.source_id}`)) continue;
                        const res = await keep({ ...row, touch: true });
                        if (res && res.created) created++;
                    }
                }
            }
            // What the site no longer lists, inside the time its list covers, leaves the feed (12-11: Design's first
            // list had 43 releases, its next one twelve): per type, only rows newer than the list's oldest item; older
            // ones are history. A source with explicit withdrawals owns its removals, so the cutoff never touches its
            // still-public history. A complete list goes further: every row of the site this reader stored, or of a type
            // the list names, that the list does not name leaves (the last item, an empty list); Network's own cards stay.
            if (complete) {
                const types = new Set([...named].map((k) => k.slice(0, k.indexOf(':'))));
                const rows = await db.prepare('SELECT source_type, source_id, via FROM feed_items WHERE source_service = ?').all(site.id);
                for (const x of rows) {
                    if ((x.via === 'site' || types.has(String(x.source_type))) && !named.has(`${x.source_type}:${x.source_id}`)) {
                        removed += await store.removeItem(db, site.id, x.source_type, x.source_id);
                    }
                }
            } else if (!explicit) {
                const taken = d.items.filter((it) => it && ID.test(String(it.id || '')) && TYPE.test(String(it.type || '')) && Number.isFinite(Date.parse(it.at)));
                const byType = new Map();
                for (const it of taken) {
                    const e = byType.get(it.type) || { ids: [], oldest: Infinity };
                    e.ids.push(String(it.id)); e.oldest = Math.min(e.oldest, Date.parse(it.at));
                    byType.set(it.type, e);
                }
                for (const [type, e] of byType) removed += await store.removeMissing(db, site.id, type, e.ids, { since: new Date(e.oldest - 1).toISOString() });
            }
            return { created, removed };
        });
        state.set(site.id, { etag: r.headers.get('etag') || null });
        listed.set(site.id, named);
        return { changed: true, created: applied.created, removed: applied.removed };
    }

    /** A row's own page on its site: 'gone' only on 404/410; any other answer, a timeout or an off-site redirect keeps it. */
    async function pageState(url, bases) {
        let at = url;
        for (let hop = 0; hop <= SWEEP_HOPS; hop++) {
            let res = null;
            for (const method of ['HEAD', 'GET']) {
                try {
                    res = await fetchImpl(at, { method, redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { 'User-Agent': UA } });
                } catch { return 'kept'; }
                if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
                if (method === 'HEAD' && (res.status === 405 || res.status === 501)) continue;
                break;
            }
            if (res.status === 404 || res.status === 410) return 'gone';
            if (res.status < 300 || res.status >= 400) return 'kept';
            let next = null;
            try { next = onAnyBase(new URL(String(res.headers.get('location') || ''), at).href, bases); } catch { next = null; }
            if (!next) return 'kept';
            at = next;
        }
        return 'kept';
    }

    async function sweep({ budget = SWEEP_BUDGET } = {}) {
        const out = { asked: 0, removed: 0 };
        if (drill === true || drillOn()) return out;   // a restore drill asks nothing, whatever the caller says
        const open = sites.filter((s) => s && s.id && listed.has(s.id));
        const before = new Date(now() - SWEEP_EVERY_MS).toISOString();
        for (let n = 0; n < open.length && out.asked < budget; n++) {
            const site = open[(sweepFrom + n) % open.length];
            const named = listed.get(site.id);
            const { bases } = basesOf(site);
            // Rows never asked first, then the longest since; a page of candidates, the listed ones skipped.
            const rows = await db.prepare(`SELECT id, source_type, source_id, url FROM feed_items WHERE source_service = ?
                    AND (checked_at IS NULL OR checked_at < ?) ORDER BY checked_at ASC NULLS FIRST, occurred_at DESC LIMIT ?`)
                .all(site.id, before, budget + named.size);
            for (const row of rows) {
                if (out.asked >= budget) break;
                if (named.has(`${row.source_type}:${row.source_id}`)) continue;
                await db.prepare('UPDATE feed_items SET checked_at = ? WHERE id = ?').run(new Date(now()).toISOString(), row.id);
                const url = onAnyBase(row.url, bases);
                if (!url) continue;
                out.asked++;
                if (await pageState(url, bases) === 'gone') out.removed += await store.removeItem(db, site.id, row.source_type, row.source_id);
            }
        }
        sweepFrom = open.length ? (sweepFrom + 1) % open.length : 0;
        return out;
    }

    async function run() {
        const out = { asked: 0, changed: 0, created: 0, missing: 0 };
        const due = sites.filter((s) => s && s.id && /^https:\/\//.test(String(s.url || '')));
        for (let i = 0; i < due.length; i += concurrency) {
            const results = await Promise.all(due.slice(i, i + concurrency).map((s) => readSite(s).catch((err) => {
                if (log && log.warn) log.warn(`[Feed sources] ${s.id} feed: ${err && err.message}`);
                return { failed: true };
            })));
            for (const r of results) {
                if (r.skipped) continue;
                out.asked++;
                if (r.changed) { out.changed++; out.created += r.created; }
                if (r.missing) out.missing++;
            }
        }
        return out;
    }
    return { run, sweep, PATH };
}

module.exports = { createSiteFeeds, PATH, SWEEP_BUDGET };
