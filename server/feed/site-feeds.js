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
 *     ack         the poll asks for consumer acknowledgement (`X-Feed-Ack: 1`); a source that answers with an `ack`
 *                 token gets POST /api/v1/feed/public/ack only after this response has committed. If the
 *                 acknowledgement fails the ETag is not accepted, so the next poll re-reads and retries the ack.
 */
const store = require('./store');

const PATH = '/api/v1/feed/public';
const ACK_TOKEN = /^[0-9a-f]{32}$/;
const MISSING_WAIT_MS = 60 * 60 * 1000;
const WITHDRAW_BATCH = 2000;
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

function createSiteFeeds({ db, sites = [], fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, concurrency = 6 } = {}) {
    const state = new Map();   // site id → { etag, missingUntil }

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
        const request = async (b) => await fetchImpl(`${b}${PATH}?limit=50`, {
            redirect: 'error', signal: AbortSignal.timeout(5000),
            headers: { Accept: 'application/json', 'User-Agent': 'OpenVibe (the feed; https://openvibe.network/feed)', 'X-Feed-Ack': '1', ...(st.etag ? { 'If-None-Match': st.etag } : {}) },
        });
        let r = null;
        let rEndpoint = null;
        let absent = 0;
        let failed = false;
        for (const endpoint of endpoints) {
            let res = null;
            try { res = await request(endpoint); } catch { failed = true; continue; }
            if (res.status === 404) { absent++; continue; }
            if (res.ok || res.status === 304) { r = res; rEndpoint = endpoint; break; }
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
        state.set(site.id, { etag: null });
        // Apply the whole response atomically and accept its ETag only after every withdrawal/item/restore has
        // committed. A mid-batch failure rolls back cleanly and leaves the validator invalidated above.
        const videoFeed = site.id === 'media-hub';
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
                        if (res && res.created) created++;
                    }
                }
            }
            // What the site no longer lists, inside the time its list covers, leaves the feed (12-11: Design's first
            // list had 43 releases, its next one twelve): per type, only rows newer than the list's oldest item; older
            // ones are history. A source with explicit withdrawals owns its removals, so the cutoff never touches its
            // still-public history.
            if (!explicit) {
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
        const ackToken = typeof d.ack === 'string' && ACK_TOKEN.test(d.ack) ? d.ack : null;
        if (ackToken) {
            let acked = false;
            try {
                const ar = await fetchImpl(`${rEndpoint}${PATH}/ack?ack=${encodeURIComponent(ackToken)}`, {
                    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
                    headers: { 'User-Agent': 'OpenVibe (the feed; https://openvibe.network/feed)' },
                });
                acked = Boolean(ar && ar.ok);
            } catch { acked = false; }
            if (!acked) {
                // Keep the validator cleared: the next poll re-reads the body and retries the acknowledgement.
                if (log && log.warn) log.warn(`[Feed sources] ${site.id} feed: acknowledgement failed; re-reading next pass`);
                return { changed: true, created: applied.created, removed: applied.removed };
            }
        }
        state.set(site.id, { etag: r.headers.get('etag') || null });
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
