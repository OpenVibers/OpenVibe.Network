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
 *     silence     without `withdrawn`, a row the list stops naming leaves only when the response proves the list was
 *                 not cut for its type (SRC-01: a bounded list must not turn silence into a deletion). A list can be
 *                 cut by the page limit (LIMIT) and by a site's own cap per type (Design: twelve releases, in its
 *                 changelog's order, not by time), and neither cut is visible, so the proof is: a clean response (no
 *                 continuation or partial mark, every item one this reader takes, every `at` an ISO time), under the
 *                 limit, naming fewer of that type than the last clean response did (a cap that held more then is
 *                 not full now, so everything of the type the site still has is listed). Then, per type, only rows
 *                 strictly newer than its oldest listed row leave; rows at that time may sit past a cut and stay.
 *                 A listed item keeps the row it is stored as (a post whose address is already a row updates that
 *                 row, store.upsertItem), and so does a `restored` item. Anything less keeps every row.
 */
const store = require('./store');

const PATH = '/api/v1/feed/public';
const LIMIT = 50;
const MISSING_WAIT_MS = 60 * 60 * 1000;
const WITHDRAW_BATCH = 2000;
const ID = /^[A-Za-z0-9._:~-]{1,160}$/;
const TYPE = /^[a-z][a-z0-9_-]{0,39}$/;
// A response that says it goes on (a cursor, a next page, a cut) is not the whole list.
const CONTINUED = ['next', 'next_cursor', 'cursor', 'more', 'has_more', 'partial', 'truncated'];
// The time a site states, as openvibe-shared/feed-source serves it; a looser date ('Dec 10, 2026') proves no cutoff.
const ISO_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const KINDS = new Set(['post', 'pic', 'clip', 'video', 'live', 'meme', 'deal', 'work', 'game', 'wiki', 'news', 'poll', 'update', 'stream', 'event', 'quest', 'report']);

function onSite(url, base) {
    try {
        const u = new URL(String(url || ''));
        const host = new URL(base).hostname;
        return u.protocol === 'https:' && (u.hostname === host || u.hostname.endsWith(`.${host}`)) ? u.href : null;
    } catch { return null; }
}
const https = (v) => { try { const u = new URL(String(v || '')); return u.protocol === 'https:' ? u.href : null; } catch { return null; } };

function createSiteFeeds({ db, sites = [], fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, concurrency = 6 } = {}) {
    const state = new Map();   // site id → { etag, missingUntil, counts: Map type → items named by the last clean list }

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
        return {
            source_service: site.id, source_type: String(it.type), source_id: String(it.id),
            kind: KINDS.has(it.kind) ? it.kind : 'update', title: String(it.title).slice(0, 300), text: it.text ? String(it.text).slice(0, 300) : null,
            url, site: site.id, site_name: siteName,
            actor_subject: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(actor.subject || '')) ? actor.subject : null,
            actor_name: actor.name ? String(actor.name).slice(0, 80) : null,
            origin: actor.subject || actor.name ? 'user' : 'system', visibility: 'public',
            picture_url: https(it.picture), counts: it.counts && typeof it.counts === 'object' ? it.counts : {},
            starts_at: Number.isFinite(startsMs) ? new Date(startsMs).toISOString() : null,
            occurred_at: new Date(at).toISOString(),
        };
    }

    async function readSite(site) {
        const st = state.get(site.id) || {};
        if (st.missingUntil && now() < st.missingUntil) return { skipped: true };
        const base = String(site.linkUrl || site.url).replace(/\/+$/, '');
        const fetchBase = String(site.fetchUrl || site.url).replace(/\/+$/, '');
        const altBase = site.altUrl ? String(site.altUrl).replace(/\/+$/, '') : null;
        const bases = [...new Set([base, fetchBase, altBase].filter(Boolean))];
        const endpoints = [...new Set([fetchBase, altBase].filter(Boolean))];
        const request = async (b) => await fetchImpl(`${b}${PATH}?limit=${LIMIT}`, {
            redirect: 'error', signal: AbortSignal.timeout(5000),
            headers: { Accept: 'application/json', 'User-Agent': 'OpenVibe (the feed; https://openvibe.network/feed)', ...(st.etag ? { 'If-None-Match': st.etag } : {}) },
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
        // Silence can only be read on a clean list (see the header): nothing marked as cut or continued, and every
        // item one this reader takes with an ISO time. A malformed row can carry any time, so it never sets a cutoff.
        const cut = CONTINUED.some((k) => d[k] !== undefined && d[k] !== null && d[k] !== false) || d.complete === false
            || (Number.isSafeInteger(d.total) && d.total > d.items.length);
        const clean = !explicit && !cut && d.items.every((it) => feedRow(site, bases, siteName, it) !== null && ISO_AT.test(String(it.at)));
        state.set(site.id, { etag: null, counts: st.counts });
        // Apply the whole response atomically and accept its ETag only after every withdrawal/item/restore has
        // committed. A mid-batch failure rolls back cleanly and leaves the validator invalidated above.
        const videoFeed = site.id === 'media-hub';
        const applied = await db.tx(async () => {
            let removed = 0;
            let created = 0;
            // What each type's items are stored as: the listed id, and the row an item actually updated (a URL twin).
            const kept = new Map();
            const keep = (type, res, row) => {
                if (!kept.has(type)) kept.set(type, new Set());
                kept.get(type).add(row.source_id);
                if (res && res.item && res.item.source_type === type) kept.get(type).add(String(res.item.source_id));
            };
            // Explicit withdrawals run first, in bounded batches, until every entry is handled. A key named here
            // never gets ingested below: withdrawal wins over items and restored.
            if (explicit) {
                for (let i = 0; i < d.withdrawn.length; i += WITHDRAW_BATCH) {
                    for (const w of d.withdrawn.slice(i, i + WITHDRAW_BATCH)) {
                        if (!w || typeof w !== 'object' || !ID.test(String(w.id || '')) || !TYPE.test(String(w.type || ''))) continue;
                        const type = String(w.type);
                        const id = String(w.id);
                        // A withdrawn media-hub video records the decision in feed_video_state under the per-video
                        // lock so a delayed mediahub.video.published event cannot recreate the card.
                        removed += videoFeed && type === 'video'
                            ? await store.withdrawVideoItem(db, id)
                            : await store.removeItem(db, site.id, type, id);
                    }
                }
            }
            for (const it of d.items.slice(0, 100)) {
                const row = feedRow(site, bases, siteName, it);
                if (!row) continue;
                if (withdrawnKeys.has(`${row.source_type}:${row.source_id}`)) continue;
                // Work's feed is the authoritative publication clock: a legacy card first written by the retired
                // reader may have first_seen_at where the listing's posted_at belongs, so overlapping rows move to it.
                // The Video feed also owns publication time, including cards from the pre-ledger event clock.
                const res = videoFeed && row.source_type === 'video'
                    ? await store.applyVideoSiteItem(db, row, { touch: true })
                    : await store.upsertItem(db, site.id === 'work' ? { ...row, touch: true } : row);
                keep(row.source_type, res, row);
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
                        const res = videoFeed && row.source_type === 'video'
                            ? await store.applyVideoSiteItem(db, row, { touch: true })
                            : await store.upsertItem(db, { ...row, touch: true });
                        keep(row.source_type, res, row);
                        if (res && res.created) created++;
                    }
                }
            }
            // What the site no longer lists leaves only on proof (SRC-01, see the header). Per type: the items it
            // names now (distinct keys) and their oldest time. A type the list names fewer of than the last clean list
            // did is not at any cap of the site's, and a clean list under the limit was not cut by the page, so every
            // row of that type the site still has is named: an unnamed row strictly newer than the type's oldest listed
            // row is gone. A row at that time may sit past a cut (date-only times, bulk imports) and stays; older rows
            // are history. A type named as often as before (or more) may be at a cap that dropped a still-public row
            // (Design: a new release pushes out the thirteenth, whatever its date): silence there proves nothing.
            const byType = new Map();
            if (clean) {
                for (const it of d.items) {
                    const e = byType.get(it.type) || { keys: new Set(), oldest: Infinity };
                    e.keys.add(String(it.id));
                    const at = Date.parse(it.at);
                    if (at < e.oldest) e.oldest = at;
                    byType.set(it.type, e);
                }
                const before = st.counts || new Map();
                if (d.items.length < LIMIT) {
                    for (const [type, e] of byType) {
                        if (!before.has(type) || e.keys.size >= before.get(type)) continue;
                        removed += await store.removeMissing(db, site.id, type, [...(kept.get(type) || [])], { since: new Date(e.oldest).toISOString() });
                    }
                }
            }
            const counts = clean ? new Map([...byType].map(([type, e]) => [type, e.keys.size])) : st.counts;
            return { created, removed, counts };
        });
        state.set(site.id, { etag: r.headers.get('etag') || null, counts: applied.counts });
        return { changed: true, created: applied.created, removed: applied.removed };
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
    return { run, PATH };
}

module.exports = { createSiteFeeds, PATH };
