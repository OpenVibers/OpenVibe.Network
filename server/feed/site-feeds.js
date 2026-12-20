'use strict';
/**
 * Every site's own feed (12-11; the owner: the feed "is missing stuff and missing some sites and missing some data …
 * made more modular and useful"). 11 of 61 sites put anything in the feed in a week (Codex, feed-coverage-1211): this
 * file had a hand-written reader for a few. A site now publishes its newest public things with openvibe-shared/
 * feed-source at GET /api/v1/feed/public, and this reads every open site the same way, so a site joins the feed by
 * publishing that list, with no change here.
 *
 *   createSiteFeeds({ db, sites, fetchImpl, now, log }) → { run() → { asked, changed, created, missing } }
 *     sites       [{ id, url }]: the open sites (server/frame/sites.js), each read at <url>/api/v1/feed/public
 *     every pass  the sites that are due: a site with a list every pass (its ETag answers 304 while nothing changed), a
 *                 site without one (404) an hour later; six at a time, five seconds each
 *     each item   a row of feed_items: source_service the site, source_type and source_id the item's, the site's name,
 *                 public; a list that names another site, or a row that is not a thing of the site, is not taken
 */
const store = require('./store');
const topicAlerts = require('../notifications/topic-alerts');

const PATH = '/api/v1/feed/public';
const MISSING_WAIT_MS = 60 * 60 * 1000;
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

function createSiteFeeds({ db, sites = [], fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, concurrency = 6, notifications = null } = {}) {
    const state = new Map();   // site id → { etag, missingUntil }

    async function readSite(site) {
        const st = state.get(site.id) || {};
        if (st.missingUntil && now() < st.missingUntil) return { skipped: true };
        const base = String(site.url).replace(/\/+$/, '');
        let r;
        try {
            r = await fetchImpl(`${base}${PATH}?limit=50`, {
                redirect: 'error', signal: AbortSignal.timeout(5000),
                headers: { Accept: 'application/json', 'User-Agent': 'OpenVibe (the feed; https://openvibe.network/feed)', ...(st.etag ? { 'If-None-Match': st.etag } : {}) },
            });
        } catch { return { failed: true }; }
        if (r.status === 304) return { unchanged: true };
        if (r.status === 404) { state.set(site.id, { missingUntil: now() + MISSING_WAIT_MS }); return { missing: true }; }
        if (!r.ok) return { failed: true };
        let d;
        try { d = await r.json(); } catch { return { failed: true }; }
        if (!d || d.site !== site.id || !Array.isArray(d.items)) return { failed: true };
        const siteName = String(d.site_name || site.name || site.id).slice(0, 40);
        let created = 0;
        for (const it of d.items.slice(0, 100)) {
            const url = it && onSite(it.url, base);
            const at = it && Date.parse(it.at);
            if (!url || !ID.test(String(it.id || '')) || !TYPE.test(String(it.type || '')) || !it.title || !Number.isFinite(at)) continue;
            const actor = it.actor && typeof it.actor === 'object' ? it.actor : {};
            const res = await store.upsertItem(db, {
                source_service: site.id, source_type: String(it.type), source_id: String(it.id),
                kind: KINDS.has(it.kind) ? it.kind : 'update', title: String(it.title).slice(0, 300), text: it.text ? String(it.text).slice(0, 300) : null,
                url, site: site.id, site_name: siteName,
                actor_subject: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(actor.subject || '')) ? actor.subject : null,
                actor_name: actor.name ? String(actor.name).slice(0, 80) : null,
                origin: actor.subject || actor.name ? 'user' : 'system', visibility: 'public',
                picture_url: https(it.picture), counts: it.counts && typeof it.counts === 'object' ? it.counts : {},
                occurred_at: new Date(at).toISOString(),
            });
            if (res && res.created) {
                created++;
                // A site's newly listed public item alerts its topic followers (R1220-0931-3);
                // the claim ledger keeps replays of the same list silent.
                if (notifications) {
                    try {
                        await topicAlerts.alertTopicItem({ db, notifications, item: {
                            key: `${site.id}:${String(it.type)}:${String(it.id)}`,
                            topics: it.topics, title: String(it.title).slice(0, 300), url,
                            service: site.id, visibility: 'public',
                            authorSubject: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(actor.subject || '')) ? actor.subject : null,
                        } });
                    } catch (err) { if (log.warn) log.warn('[site-feeds] topic alerts', err.message); }
                }
            }
        }
        // What the site no longer lists, inside the time its list covers, leaves the feed (12-11: Design's first list had 43
        // releases, its next one twelve): per type, only rows newer than the list's oldest item; older ones are history.
        const taken = d.items.filter((it) => it && ID.test(String(it.id || '')) && TYPE.test(String(it.type || '')) && Number.isFinite(Date.parse(it.at)));
        const byType = new Map();
        for (const it of taken) {
            const e = byType.get(it.type) || { ids: [], oldest: Infinity };
            e.ids.push(String(it.id)); e.oldest = Math.min(e.oldest, Date.parse(it.at));
            byType.set(it.type, e);
        }
        let removed = 0;
        for (const [type, e] of byType) removed += await store.removeMissing(db, site.id, type, e.ids, { since: new Date(e.oldest - 1).toISOString() });
        state.set(site.id, { etag: r.headers.get('etag') || null });
        return { changed: true, created, removed };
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
