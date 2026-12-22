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
 *     complete    `complete: true` with `total` (12-21): the list is everything the site has public. Believed only when
 *                 it is validated as the whole list: `total` is a whole number equal to the items served, fewer than
 *                 the limit asked, no continuation (next, cursor, more, has_more, partial, truncated), no `restored`
 *                 (nothing lies outside a whole list), and every item one this reader takes. A list the site cut
 *                 (49 of 50 after dropping a bad row), continued, partial or unknown removes nothing beyond the rules
 *                 above. A believed list removes every row this reader alone stored for the site (feed_items.via
 *                 'site', see store.upsertItem) that is not the stored identity of an item it serves (a URL twin is
 *                 the row the item updated); an empty list too, and instead of the time-window rule. Rows another
 *                 collector wrote, or shares, and rows stored before `via` existed stay.
 *     edits       an item already stored (same type and id) updates its words, picture and price (`price: { amount,
 *                 currency }`, `was`, `store`, as feed.item@1) and keeps its time, so its place in the feed holds.
 *
 *   sweep() → { asked, removed }: the slow check for what a site stops listing without saying so. A stored row of a
 *                 site, stored by this reader alone (via 'site') and outside that site's current list, is asked at its
 *                 own address. Only on the site's canonical public origin (linkUrl || url: https, the same host and
 *                 port, under its path; never a subdomain, an IP literal, an internal name, the fetch transport or
 *                 credentials): HEAD, then GET when HEAD is refused (405/501), no body read; five seconds, redirects
 *                 followed only on that origin. 404 or 410 removes it, and only while it is still this reader's own,
 *                 unlisted and unchanged since it was asked (same id, address and updated_at); anything else keeps
 *                 it. Each row at most once a day (feed_items.checked_at), SWEEP_BUDGET rows a pass. Off under a
 *                 restore drill (NETWORK_DRILL, or { drill: true }).
 */
const net = require('net');
const { isInternalName } = require('openvibe-shared/egress');
const store = require('./store');

const PATH = '/api/v1/feed/public';
const LIMIT = 50;
const MISSING_WAIT_MS = 60 * 60 * 1000;
const WITHDRAW_BATCH = 2000;
const SWEEP_BUDGET = 6;
const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
const SWEEP_HOPS = 3;
const VIA = 'site';
// A response that says it goes on (a cursor, a next page, a cut) is not the whole list, whatever `complete` says.
const CONTINUED = ['next', 'next_cursor', 'cursor', 'more', 'has_more', 'partial', 'truncated'];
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

    /**
     * Where the sweep may ask: the site's canonical public origin only (never its fetch transport, which may be a
     * loopback address, and never a subdomain). → (url) → href or null; null for every url when the base is unfit.
     */
    function sweepScope(site) {
        let b;
        try { b = new URL(String(site.linkUrl || site.url || '')); } catch { return () => null; }
        if (b.protocol !== 'https:' || b.username || b.password || net.isIP(b.hostname.replace(/^\[|\]$/g, '')) || isInternalName(b.hostname)) return () => null;
        const prefix = b.pathname.replace(/\/+$/, '');
        return (v) => {
            try {
                const u = new URL(String(v || ''));
                if (u.protocol !== 'https:' || u.username || u.password || u.origin !== b.origin) return null;
                if (prefix && u.pathname !== prefix && !u.pathname.startsWith(`${prefix}/`)) return null;
                return u.href;
            } catch { return null; }
        };
    }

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
            occurred_at: new Date(at).toISOString(), via: VIA,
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
        // `complete`: the list is all the site has public, only when the response proves it is the whole list (see
        // the header): a stated total equal to what was served, under the limit, nothing continued or restored, and
        // every item one this reader takes. Anything less (a cut, a next page, an outage's partial answer) is unknown.
        const restoredList = Array.isArray(d.restored) ? d.restored : [];
        const continued = CONTINUED.some((k) => d[k] !== undefined && d[k] !== null && d[k] !== false);
        const complete = d.complete === true && Number.isSafeInteger(d.total) && d.total === d.items.length && d.items.length < LIMIT
            && !continued && restoredList.length === 0
            && d.items.every((it) => feedRow(site, bases, siteName, it) !== null);
        // What the response names, as stored: the row each item actually became (a URL twin is the older row it updated).
        const stored = new Set();
        const storedIds = new Map();   // list type → the stored ids of its items (the time-window rule keeps them)
        state.set(site.id, { etag: null });
        const keep = async (row, listType) => {
            const res = site.id === 'media-hub' && listType === 'video'
                ? await store.applyVideoSiteItem(db, row, { touch: true })
                : await store.upsertItem(db, row);
            if (res && res.item) {
                stored.add(`${res.item.source_type}:${res.item.source_id}`);
                if (!storedIds.has(listType)) storedIds.set(listType, []);
                storedIds.get(listType).push(String(res.item.source_id));
            }
            return res;
        };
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
                const res = await keep(site.id === 'work' ? { ...row, touch: true } : row, row.source_type);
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
                        const res = await keep({ ...row, touch: true }, row.source_type);
                        if (res && res.created) created++;
                    }
                }
            }
            // What the site no longer lists, inside the time its list covers, leaves the feed (12-11: Design's first
            // list had 43 releases, its next one twelve): per type, only rows newer than the list's oldest item; older
            // ones are history. A source with explicit withdrawals owns its removals, so the cutoff never touches its
            // still-public history. The rows an item updated (a URL twin under another id) are kept as listed. A
            // validated whole list does not need the window: it removes by ownership below, so another collector's row
            // inside the window stays.
            if (!explicit && !complete) {
                const taken = d.items.filter((it) => it && ID.test(String(it.id || '')) && TYPE.test(String(it.type || '')) && Number.isFinite(Date.parse(it.at)));
                const byType = new Map();
                for (const it of taken) {
                    const e = byType.get(it.type) || { ids: [], oldest: Infinity };
                    e.ids.push(String(it.id)); e.oldest = Math.min(e.oldest, Date.parse(it.at));
                    byType.set(it.type, e);
                }
                for (const [type, e] of byType) {
                    if (videoFeed && type === 'video') continue; // Video retirement uses its explicit receipt path.
                    removed += await store.removeMissing(db, site.id, type, [...e.ids, ...(storedIds.get(type) || [])], { since: new Date(e.oldest - 1).toISOString() });
                }
            }
            // A validated whole list: every row this reader alone stored for the site that is not what an item became
            // leaves (the oldest, the last, an empty list). Network's own cards and other collectors' rows stay; so do
            // rows stored before via existed (their owner is unknown), which the time-window rule of a list without the
            // flag, or a `withdrawn` entry, still removes.
            if (complete) {
                const own = await db.prepare('SELECT id, source_type, source_id FROM feed_items WHERE source_service = ? AND via = ?').all(site.id, VIA);
                for (const x of own) {
                    if (videoFeed && x.source_type === 'video') continue;
                    if (!stored.has(`${x.source_type}:${x.source_id}`)) removed += await store.removeOwned(db, x.id, VIA);
                }
            }
            return { created, removed };
        });
        state.set(site.id, { etag: r.headers.get('etag') || null });
        listed.set(site.id, stored);
        return { changed: true, created: applied.created, removed: applied.removed };
    }

    /** A row's own page on its site: 'gone' only on 404/410; any other answer, a timeout or an off-site redirect keeps it. */
    async function pageState(url, scope) {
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
            try { next = scope(new URL(String(res.headers.get('location') || ''), at).href); } catch { next = null; }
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
            const scope = sweepScope(site);
            // This reader's own rows only, never asked first, then the longest since; a page of candidates, the listed
            // ones skipped. updated_at as text: the deletion below needs the row unchanged, to the microsecond.
            const rows = await db.prepare(`SELECT id, source_type, source_id, url, updated_at::text AS stamp FROM feed_items
                    WHERE source_service = ? AND via = ? AND (checked_at IS NULL OR checked_at < ?)
                    ORDER BY checked_at ASC NULLS FIRST, occurred_at DESC LIMIT ?`)
                .all(site.id, VIA, before, budget + named.size);
            for (const row of rows) {
                if (out.asked >= budget) break;
                if (site.id === 'media-hub' && row.source_type === 'video') continue;
                const key = `${row.source_type}:${row.source_id}`;
                if (named.has(key)) continue;
                await db.prepare('UPDATE feed_items SET checked_at = ? WHERE id = ?').run(new Date(now()).toISOString(), row.id);
                const url = scope(row.url);
                if (!url) continue;
                out.asked++;
                if (await pageState(url, scope) !== 'gone') continue;
                // The site may have listed it again, or someone rewritten it, while the page was asked.
                if ((listed.get(site.id) || new Set()).has(key)) continue;
                out.removed += await store.removeOwned(db, row.id, VIA, { unchanged: { url: row.url, stamp: row.stamp } });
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
