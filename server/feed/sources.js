'use strict';

/**
 * The public API collectors: the activity that has no Events topic of its own, read on a due basis.
 *
 * The feed never calls a site while a person is reading it (server/feed/api.js reads feed_items only).
 * These jobs fill that table:
 *   - OpenVibe.Community: GET /api/v1/activity (public, direct query, no Pulse store) → posts, pastes,
 *     accepted submissions and their counts. Community's own writes are not Events topics with words.
 *     A paste's `alike` mark (#819) is kept on its row (alike_key, alike_count).
 *   - OpenVibe.Today: GET /api/v1/events → one event card per scheduled stream or event.
 *   - OpenVibe.Network: its own users (never HTTP) → one grouped member card per day.
 *   - OpenVibe.Quest: /api/v1/profiles/:subject/badges for people recently active in the feed.
 *   - OpenVibe.Play: /api/v1/achievements/feed → public unlock cards.
 *   - OpenVibe.Meme: /api/v1/entries → public meme entries.
 *   - OpenVibe.Pics: /api/v1/gallery → public pictures.
 *   - OpenVibe.Live: /api/streams (live now), /api/content/feed (recordings and clips),
 *     /api/rundown/streams (rundown episodes); creator watch summaries from Network's own analytics.
 *   - OpenVibe.Space: /api/v1/apps/gallery → public spaces.
 *   - OpenVibe.Work: its own list at /api/v1/feed/public (site-feeds.js); the old hand-written /api/v1/jobs reader is retired.
 *   - OpenVibe.Deals: /api/v1/offers → new deals.
 *   - OpenVibe.News: /api/v1/stories → published stories.
 *   - OpenVibe.Report: /api/v1/stats → one report card per day, with Network's own online peak.
 *
 * Due-ness lives in feed_source_runs, so a restart does not skip a source and two processes do not
 * both fetch one. A minute timer only checks those rows.
 */
const { createSiteFeeds } = require('./site-feeds');
const { alertRecorded } = require('./events');
const topicAlerts = require('../notifications/topic-alerts');
const store = require('./store');
const peopleCounts = require('../frame/people-counts');
const { validate } = require('openvibe-contracts');
const { cardsKnown } = require('./achievement-contract');
const { markOf } = require('./alike-contract');
const { laterFrame } = require('./stream-pictures');

const MINUTE = 60_000;
const PICTURE_PAGES = 40;   // 1,000 offers a run at most (Deals answers 25 to a page)
const PICTURE_READS = 100;  // and up to 100 offers read one by one a run, four at a time
const DAY = 24 * 60 * MINUTE;
const QUEST_RECENT_MS = 14 * DAY;
const QUEST_CHECK_MS = 24 * 60 * MINUTE;
const TODAY_RECONCILE_KEY = 'today-reconcile';
const TODAY_RECONCILE_BUDGET_MS = 3000;
const TODAY_RECONCILE_READ_MS = 1500;
const TODAY_STATUSES = new Set(['scheduled', 'live', 'done', 'cancelled']);

const clean = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const https = (u) => {
    try { const x = new URL(String(u)); return x.protocol === 'https:' ? x.href.slice(0, 2000) : null; } catch { return null; }
};
const subject = (v) => (/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(v || '')) ? String(v) : null);
const sqlFrom = (v) => {
    const t = Date.parse(String(v == null ? '' : v));
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const siteName = (id) => ({ live: 'Live', today: 'Today', network: 'Network', quest: 'Quest', play: 'Games', games: 'Games', meme: 'Meme', pics: 'Pics', space: 'Space', work: 'Work', deals: 'Deals', news: 'News', report: 'Report', community: 'Community' })[id] || id;

/**
 * The open sites, each read at its own address (server/frame/sites.js): what site-feeds.js asks for a feed.
 * Inventory's public pages live at openvibe.my/inventory while its API/feed stays on the service host; keep the hub
 * path for canonical links and the standalone service host as the fallback transport so both configurations ingest.
 */
function openSites() {
    try {
        return require('../frame/sites').SITES.filter((x) => x.status === 'open' && x.host).map((x) => {
            const canonical = x.url && /^https:\/\//.test(x.url) ? String(x.url).replace(/\/+$/, '') : `https://${x.host}`;
            if (x.id === 'inventory') {
                const standalone = `https://${x.host}`;
                const hasHubPath = canonical !== standalone && new URL(canonical).pathname !== '/';
                return { id: x.id, name: x.name, url: hasHubPath ? canonical : standalone, linkUrl: canonical,
                    ...(hasHubPath ? { altUrl: standalone } : {}) };
            }
            return { id: x.id, name: x.name, url: x.url && /^https:\/\//.test(x.url) ? new URL(x.url).origin : `https://${x.host}` };
        });
    } catch { return []; }
}

function createFeedSources({ db, config = {}, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, presence = null, notifications = null, selfToken = null, people = null } = {}) {
    const feed = config.feed || {};
    // Every count of people here (the peak, the day's people, who is on now) is the one minute's reading the footer and
    // the menu show too (frame/people-counts.js).
    const counts = people || (presence && typeof presence.snapshot === 'function' ? peopleCounts.createPeopleCounts({ db, seen: presence, now }) : null);
    // Today keeps terminal withdrawal status (cancelled/erased) service-only. Network sends its own short-lived
    // service token only to OpenVibe.Today, never to any other site.
    const todayHeaders = () => {
        let token = null;
        try { token = typeof selfToken === 'function' ? selfToken('openvibe.today', ['today.feed.reconcile']) : null; } catch { token = null; }
        return token ? { Authorization: `Bearer ${token}` } : {};
    };
    // Every open site's own feed (12-11, site-feeds.js): a site joins the feed by publishing openvibe-shared/feed-source.
    // Work's configured transport (OV_WORK_URL, often loopback) stays separate from the canonical public link base,
    // while Inventory keeps its hub path for canonical links and the standalone host as fallback transport.
    const configuredSites = Array.isArray(feed.sites) ? feed.sites : openSites();
    const workTransport = String(feed.workUrl || '').replace(/\/+$/, '');
    const mappedSites = configuredSites.map((site) => {
        if (!site || typeof site !== 'object') return site;
        if (site.id === 'work') {
            const canonical = /^https:\/\//.test(String(site.url || '')) ? String(site.url).replace(/\/+$/, '') : 'https://openvibe.work';
            const transport = String(workTransport || site.fetchUrl || canonical).replace(/\/+$/, '');
            return transport === canonical ? { ...site, url: canonical } : { ...site, url: canonical, fetchUrl: transport };
        }
        if (site.id !== 'inventory') return site;
        const given = /^https?:\/\//.test(String(site.url || '')) ? String(site.url).replace(/\/+$/, '') : '';
        const poll = given || 'https://openvibe.my/inventory';
        const link = /^https:\/\//.test(String(site.linkUrl || '')) ? String(site.linkUrl).replace(/\/+$/, '')
            : (new URL(poll).hostname === 'openvibe.my' ? poll : 'https://openvibe.my/inventory');
        const alt = site.altUrl ? String(site.altUrl).replace(/\/+$/, '')
            : (new URL(poll).hostname === 'openvibe.my' ? 'https://inventory.openvibe.network' : '');
        return { ...site, url: poll, linkUrl: link, ...(alt && alt !== poll ? { altUrl: alt } : {}) };
    });
    const sites = mappedSites.map((site) => (site && site.id === 'today' ? { ...site, authHeaders: todayHeaders } : site));
    // The rows the readers below remove by their own two reads: a site list here that cannot be believed leaves their
    // receipts alone (site-feeds.js `legacy`), so its doubt never resets a chain this file is counting.
    const siteFeeds = createSiteFeeds({ db, fetchImpl, now, log, notifications, sites,
        legacy: { community: '*', pics: ['picture'], live: ['episode', 'recording', 'clip'], space: ['space'] } });
    const urls = {
        community: String(feed.communityUrl || (config.services && config.services.community && config.services.community.internalUrl) || 'https://openvibe.community').replace(/\/+$/, ''),
        today: String(feed.todayUrl || 'https://openvibe.today').replace(/\/+$/, ''),
        quest: String(feed.questUrl || 'https://openvibe.quest').replace(/\/+$/, ''),
        play: String(feed.playUrl || 'https://play.openvibe.network').replace(/\/+$/, ''),   // Play's API host (config.js)
        meme: String(feed.memeUrl || 'https://openvibe.meme').replace(/\/+$/, ''),
        pics: String(feed.picsUrl || 'https://openvibe.pics').replace(/\/+$/, ''),
        live: String(feed.liveUrl || (config.services && config.services.live && config.services.live.internalUrl) || 'https://openvibe.live').replace(/\/+$/, ''),
        space: String(feed.spaceUrl || 'https://openvibe.space').replace(/\/+$/, ''),
        deals: String(feed.dealsUrl || 'https://openvibe.deals').replace(/\/+$/, ''),
        news: String(feed.newsUrl || 'https://openvibe.news').replace(/\/+$/, ''),
        blog: String(feed.blogUrl || 'https://openvibe.blog').replace(/\/+$/, ''),
        wiki: String(feed.wikiUrl || 'https://openvibe.wiki').replace(/\/+$/, ''),
        report: String(feed.reportUrl || 'https://openvibe.report').replace(/\/+$/, ''),
    };
    // The links the feed builds itself go to each site's own public page (the owner, 11-14: "doesn't even bring you to
    // the right page"): a fetch base that is not https (an internal address) never becomes a link.
    const pub = (k, dflt) => (/^https:\/\//.test(urls[k]) ? urls[k] : dflt);
    let timer = null;
    let running = null;

    async function getJson(url, { timeoutMs = 10000, raw = false, redirect = 'follow' } = {}) {
        const res = await fetchImpl(url, { redirect, headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
        if (raw) return res;
        if (!res.ok) throw new Error(`${url} answered ${res.status}`);
        return await res.json();
    }
    async function getText(url, { timeoutMs = 10000 } = {}) {
        const res = await fetchImpl(url, { headers: { accept: 'application/rss+xml, application/xml, text/xml' }, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw new Error(`${url} answered ${res.status}`);
        return await res.text();
    }

    // Only stable subjects supplied by the publisher or an already-bound stream id are evidence
    // of creation. Never reconstruct historical authors from a handle or feed_channel_people.
    async function upsert(it) { return await alerted(it, await store.upsertItem(db, it)); }
    // Topic alerts for what these hand-written readers record (review round 3 on #1555): the same path the events pull
    // and site lists take, so an item seen only here still reaches its topic's followers, once per canonical item. Only
    // a row stored public alerts; an item whose source states no topics asks nothing.
    async function alerted(it, r) {
        if (notifications && r && r.item && r.item.visibility === 'public') {
            await alertRecorded(db, notifications, { ...it, visibility: 'public' }, r.item, { log, now: now() });
        }
        return r;
    }

    // What a source stopped listing leaves only when the next read of the same stretch misses it too (plan card 31,
    // SRC-01: one cut or half-written page must not remove a card). The first miss is a receipt (store.confirmMissing);
    // a row listed again loses it. The caller writes it in one transaction with the rest of its removals, so a read that
    // fails halfway leaves none. → rows removed
    async function goneTwice(service, type, keep, opts = {}) {
        return (await store.confirmMissing(db, service, type, keep, { ...opts, reads: 2 })).removed;
    }
    // A row its source still names but marks not public is no silence to doubt: it leaves on this read, as a site list's
    // `withdrawn` does (site-feeds.js). Only silence waits for a second read; a private episode or an unlisted picture
    // does not stay on the public feed until the next whole read. → rows removed
    async function withdrawNow(service, type, id) { return await store.removeItem(db, service, type, id); }

    // ── Community ─────────────────────────────────────────────
    /** Community's public activity, read directly from its tables: no Pulse store, no second pipeline. */
    async function communityActivity() {
        const since = new Date(now() - 30 * DAY).toISOString();
        const LIMIT = 1000;
        const out = await getJson(`${urls.community}/api/v1/activity?since=${encodeURIComponent(since)}&limit=${LIMIT}`);
        let created = 0;
        const listed = Array.isArray(out.items) ? out.items : [];
        const seen = new Map();   // type -> ids Community still lists
        let oldest = null;
        let named = 0;            // entries that name a row: only those are news (an answer of nameless entries is an empty one)
        for (const a of listed) {
            const id = clean(a && a.id, 120);
            const url = https(a && a.url);
            const title = clean(a && a.title, 300);
            if (id) named++;
            if (!id || !url || !title) continue;
            if (store.isItemDiscussionUrl(url)) continue;   // an item's discussion: the item's comments (store.js)
            const type = clean(a.type, 40) || 'post';
            const kind = a.kind || (type === 'paste' ? (a.picture_url ? 'pic' : 'paste') : type === 'thread' || type === 'status' ? 'post' : 'post');
            const r = await upsert({
                source_service: 'community', source_type: type, source_id: id, kind,
                title, text: clean(a.text, 280), url, site: 'community', site_name: 'Community',
                actor_subject: subject(a.actor), actor_name: clean(a.actor_name, 80) || null,
                origin: a.origin === 'ai' ? 'ai' : (a.origin === 'system' ? 'system' : 'user'),
                visibility: a.visibility === 'followers' ? 'followers' : 'public',
                picture_url: https(a.picture_url), media_ratio: Number(a.media_ratio) > 0 ? Number(a.media_ratio) : null,
                counts: a.counts && typeof a.counts === 'object' ? a.counts : {}, occurred_at: sqlFrom(a.at) || new Date().toISOString(),
            });
            if (r.created) created++;
            // Pastes alike (Community #819): the row keeps Community's mark, and a new count or key replaces it; an entry
            // without one clears it. Only a change is written.
            if (r.item && r.item.id) {
                const mark = markOf(a.alike);
                await db.prepare(`UPDATE feed_items SET alike_key = ?, alike_count = ?, updated_at = now()
                    WHERE id = ? AND (alike_key IS DISTINCT FROM ? OR alike_count IS DISTINCT FROM ?::integer)`)
                    .run(mark ? mark.key : null, mark ? mark.count : null, r.item.id, mark ? mark.key : null, mark ? mark.count : null);
            }
            if (!seen.has(type)) seen.set(type, new Set());
            seen.get(type).add(id);
            const at = sqlFrom(a.at);
            if (at && (!oldest || at < oldest)) oldest = at;
        }
        // What Community no longer lists leaves the feed (12-13, the owner's phone: two deleted "QA 1213" pastes stayed in
        // the menu's Feed, each opening "Paste not found"). Within the span this read covered: the 30-day window, or from
        // its oldest item when the list was cut at the limit. An empty or failed read removes nothing; one read that misses
        // a row leaves a receipt, the next one removes it (goneTwice).
        if (named) {
            const bound = listed.length >= LIMIT && oldest ? oldest : since;
            await db.tx(async () => {
                const types = (await db.prepare("SELECT DISTINCT source_type FROM feed_items WHERE source_service = 'community'").all()).map((r) => r.source_type);
                for (const type of types) await goneTwice('community', type, seen.get(type) || new Set(), { since: bound });
            });
        }
        return created;
    }

    // ── Today ─────────────────────────────────────────────────
    const todayCardPayload = (e, occurredAt = null, fallbackAt = now()) => {
        if (!e || typeof e !== 'object') return null;
        if (typeof e.id !== 'string' || !e.id || typeof e.title !== 'string' || !e.title.trim()) return null;
        if (e.visibility !== 'public' || e.status === 'cancelled') return null;
        const starts = Date.parse(String(e.starts_at || ''));
        if (!Number.isFinite(starts)) return null;
        const owner = subject(e.owner_subject);
        const whenLabel = `Starts ${new Date(starts).toISOString().replace('T', ' ').slice(0, 16)} UTC`;
        return {
            source_service: 'today', source_type: 'event', source_id: e.id, kind: 'event',
            title: `Coming up: ${clean(e.title, 140)}`, url: `${pub('today', 'https://openvibe.today')}/e/${encodeURIComponent(e.id)}`,
            site: 'today', site_name: 'Today', actor_subject: owner, origin: owner ? 'user' : 'system',
            text: [whenLabel, clean(e.description, 220)].filter(Boolean).join(' · '), starts_at: e.starts_at,
            occurred_at: sqlFrom(occurredAt) || sqlFrom(e.created_at) || new Date(fallbackAt).toISOString(),
            counts: Number.isSafeInteger(Number(e.attending)) && Number(e.attending) > 0 ? { people: Number(e.attending) } : {},
        };
    };

    async function readTodayState() {
        const row = await db.prepare('SELECT value FROM feed_state WHERE key = ?').get(TODAY_RECONCILE_KEY);
        let parsed = null;
        if (row && row.value != null) {
            if (typeof row.value === 'string') { try { parsed = JSON.parse(row.value); } catch { parsed = null; } }
            else if (typeof row.value === 'object') parsed = row.value;
        }
        const cursor = parsed && typeof parsed.cursor === 'string' ? parsed.cursor : '';
        const retryUntil = parsed && Number.isFinite(Number(parsed.retry_until)) ? Number(parsed.retry_until) : 0;
        return { cursor, retryUntil };
    }
    async function writeTodayState(cursor, retryUntil = 0) {
        await db.prepare(`INSERT INTO feed_state (key, value, updated_at) VALUES (?, ?, now())
            ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`).run(TODAY_RECONCILE_KEY, JSON.stringify({ cursor, retry_until: retryUntil || 0, at: new Date(now()).toISOString() }));
    }
    /** Absolute epoch-ms deadline from Retry-After (delay-seconds or HTTP-date), measured at response receipt. */
    function retryDeadline(res, atMs) {
        let raw = '';
        try { raw = res && res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('retry-after') || '') : ''; } catch { raw = ''; }
        raw = raw.trim();
        if (raw) {
            const secs = Number(raw);
            if (Number.isFinite(secs) && secs >= 0) return atMs + Math.round(secs * 1000);
            const when = Date.parse(raw);
            if (Number.isFinite(when)) return when;
        }
        return atMs + 60_000;
    }

    /** One explicit Today event read, bounded by the remaining poll budget; missing/invalid/partial reads retain cards. */
    async function readTodayEvent(id, deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { kind: 'unavailable' };
        const ms = Math.min(TODAY_RECONCILE_READ_MS, remaining);
        if (ms <= 0) return { kind: 'unavailable' };
        const controller = new AbortController();
        let timer = null;
        const timedOut = new Promise((resolve) => {
            timer = setTimeout(() => { try { controller.abort(); } catch { /* already aborted */ } resolve({ kind: 'unavailable' }); }, ms);
        });
        try {
            // Today answers the status-only receipt only to Network's own today.feed.reconcile token; without one
            // (no signing key configured, or minting failed) a receipt-shaped body is not Today's verified answer.
            const auth = todayHeaders();
            const authenticated = typeof auth.Authorization === 'string' && auth.Authorization.length > 'Bearer '.length;
            const request = Promise.resolve().then(() => fetchImpl(`${urls.today}/api/v1/events/${encodeURIComponent(id)}?feed_status=1`, {
                headers: { accept: 'application/json', ...auth }, signal: controller.signal,
            }));
            request.catch(() => {});
            const res = await Promise.race([request, timedOut]);
            if (!res || res.kind === 'unavailable' || typeof res.status !== 'number') return { kind: 'unavailable' };
            // Today's public API rate limit (429): stop this sweep at the first limited event and resume there
            // on the next poll; temporary failures are retained and retried, never treated as removals.
            if (res.status === 429) return { kind: 'rate_limited', retryUntil: retryDeadline(res, now()) };
            // An indistinguishable 404 (no publication proof), 410, 5xx, partial or invalid reply retains the card
            // and any recoverable position receipt: only a matching verified status-only receipt removes it.
            if (res.status !== 200) return { kind: 'unavailable' };
            const body = await res.json().catch(() => null);
            if (!body || typeof body !== 'object' || Array.isArray(body) || Array.isArray(body.events)) return { kind: 'unavailable' };
            if (typeof body.id !== 'string' || body.id !== id) return { kind: 'unavailable' };
            // Today's authenticated feed_status receipt: { id, status: 'removed'|'hidden', at } — only these keys.
            if (body.status === 'removed' || body.status === 'hidden') {
                if (!authenticated) return { kind: 'unavailable' };
                const keys = Object.keys(body);
                if (!keys.every((k) => k === 'id' || k === 'status' || k === 'at')) return { kind: 'unavailable' };
                if (typeof body.at !== 'string' || !Number.isFinite(Date.parse(body.at))) return { kind: 'unavailable' };
                return { kind: body.status };
            }
            // A public event returned by feed_status keeps the normal public event shape.
            if (typeof body.title !== 'string' || !body.title.trim() || !Number.isFinite(Date.parse(String(body.starts_at || '')))) return { kind: 'unavailable' };
            if (typeof body.status !== 'string' || !TODAY_STATUSES.has(body.status)) return { kind: 'unavailable' };
            // A Today without the feed_status handler (before #379 is live) answers by-ID with the ordinary event
            // wire, cancelled events included. A well-formed cancelled wire hides the card reversibly; it is not a
            // verified removal, so the saved position stays until Today's authenticated `removed` receipt says so.
            if (body.status === 'cancelled' && (body.visibility === 'public' || body.visibility === 'followers')) return { kind: 'cancelled' };
            if (body.visibility !== 'public') return { kind: 'unavailable' };
            return { kind: 'public', event: body };
        } catch {
            return { kind: 'unavailable' };
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async function todayEvents() {
        const at = now();
        let state;
        try { state = await readTodayState(); } catch { state = { cursor: '', retryUntil: 0 }; }
        // Respect a stored Retry-After/rate-limit cooldown even on forced polls: make no Today requests,
        // keep the saved cursor/progress and let the other feed sources keep running.
        if (state.retryUntil && at < state.retryUntil) return 0;
        let out = { events: [] };
        try {
            const listUrl = `${urls.today}/api/v1/events?from=${encodeURIComponent(new Date(at).toISOString())}&to=${encodeURIComponent(new Date(at + 60 * DAY).toISOString())}&limit=100`;
            const res = await getJson(listUrl, { raw: true });
            if (res && res.status === 429) {
                await writeTodayState(state.cursor, retryDeadline(res, now()));
                return 0;
            }
            if (!res || !res.ok) throw new Error(`${listUrl} answered ${res ? res.status : 'no response'}`);
            out = await res.json();
        } catch (err) {
            // An unavailable upcoming list must not stop the independent, bounded by-ID reconciliation below.
            if (log && log.warn) log.warn('[Feed sources] Today events:', err && err.message ? err.message : err);
        }
        let created = 0;
        const seen = new Set();
        for (const e of (Array.isArray(out && out.events) ? out.events : [])) {
            if (!e || typeof e.id !== 'string' || !e.id || typeof e.title !== 'string' || !e.title.trim()) continue;
            if (e.visibility !== 'public' || e.status === 'cancelled') continue;
            const starts = Date.parse(String(e.starts_at || ''));
            if (!Number.isFinite(starts) || starts <= at) continue;
            const payload = todayCardPayload(e, null, at);
            if (!payload) continue;
            const r = await upsert(payload);
            if (r.created) created++;
            seen.add(e.id);
        }
        // Reconcile pre-rollout Today cards: the old reader retained every card it once wrote, and Today's new
        // feed-withdrawal receipt starts empty, so cards whose event became followers-only, cancelled or deleted
        // would otherwise stay public forever. Walk every card/tombstone across polls with a cursor and a bounded
        // time budget: only an explicit matching Today result removes or restores a card; partial, generic, invalid
        // or unavailable reads retain it. Removed cards keep a private tombstone so a public event appearing again
        // outside the upcoming page can return at its original position, in either reader order.
        try {
            await db.prepare(`DELETE FROM feed_today_tombstones WHERE source_id IN
                (SELECT source_id FROM feed_items WHERE source_service = 'today' AND source_type = 'event')`).run();
            const tombRows = await db.prepare('SELECT source_id FROM feed_today_tombstones').all();
            const tombstoneIds = new Set((Array.isArray(tombRows) ? tombRows : []).map((row) => String(row && row.source_id || '')));
            const existing = await db.prepare(`SELECT source_id FROM feed_items WHERE source_service = 'today' AND source_type = 'event'
                UNION
                SELECT source_id FROM feed_today_tombstones
                ORDER BY source_id`).all();
            const candidates = (Array.isArray(existing) ? existing : [])
                .map((row) => String(row && row.source_id || ''))
                .filter((id) => /^[A-Za-z0-9._:~-]{1,160}$/.test(id) && !seen.has(id));
            if (candidates.length) {
                const saved = state.cursor;
                let start = saved ? candidates.findIndex((id) => id > saved) : 0;
                if (start < 0) start = 0;
                const deadline = Date.now() + TODAY_RECONCILE_BUDGET_MS;
                let idx = start;
                let examined = 0;
                let last = saved;
                let stopped = false;
                let retryAt = 0;
                while (examined < candidates.length) {
                    if (Date.now() >= deadline) { stopped = true; break; }
                    const id = candidates[idx];
                    idx = (idx + 1) % candidates.length;
                    examined++;
                    try {
                        const result = await readTodayEvent(id, deadline);
                        if (result.kind === 'rate_limited') {
                            // Leave this event and every later card for the next poll: keep the cursor at the
                            // last completed id (not the limited one), so the next sweep resumes right here,
                            // and pause Today requests until the response deadline has passed.
                            stopped = true;
                            retryAt = Number.isFinite(result.retryUntil) ? result.retryUntil : now() + 60_000;
                            break;
                        }
                        last = id;
                        if (result.kind === 'removed') {
                            // Matching removal Today verified to Network's service token: purge the active card and
                            // any already-hidden receipt. This is the only path that erases a saved position.
                            await store.purgeTodayEvent(db, id);
                            tombstoneIds.delete(id);
                        } else if (result.kind === 'hidden' || result.kind === 'cancelled') {
                            // Verified reversible hide, or a well-formed cancelled event wire: remove the active card
                            // and keep one recoverable position receipt (store.removeItem never purges one here).
                            await store.removeItem(db, 'today', 'event', id);
                        } else if (result.kind === 'public') {
                            const starts = Date.parse(String(result.event.starts_at || ''));
                            if (Number.isFinite(starts) && starts > at + 60 * DAY) {
                                // A public event moved beyond Today's 60-day upcoming window retires its stale
                                // legacy card reversibly and keeps the position receipt for when it returns.
                                await store.removeItem(db, 'today', 'event', id);
                            } else if (tombstoneIds.has(id)) {
                                const payload = todayCardPayload(result.event, null, at);
                                if (payload) {
                                    // store.upsertItem restores the original feed id and occurrence time from the tombstone.
                                    const r = await upsert(payload);
                                    if (r.created) created++;
                                    tombstoneIds.delete(id);
                                }
                            }
                        }
                    } catch {
                        // Retention on read failure; the next poll retries this card.
                        last = id;
                    }
                }
                await writeTodayState(stopped ? last : '', retryAt);
            }
        } catch { /* reconciliation never breaks the Today refresh */ }
        return created;
    }

    // ── Network members ───────────────────────────────────────
    // A day said the way people say it (11-20, the owner's register #908: no raw numbers in titles): "today",
    // "yesterday", else "on Nov 18" (UTC, the day the rows are grouped by).
    function dayWords(day, today) {
        if (day === today) return 'today';
        if (day === new Date(Date.parse(`${today}T12:00:00Z`) - DAY).toISOString().slice(0, 10)) return 'yesterday';
        return `on ${new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}`;
    }

    async function networkMembers() {
        const at = now();
        const rows = await db.prepare(`SELECT substring(created_at, 1, 10) AS day, COUNT(*) AS n FROM users
            WHERE COALESCE(is_test, 0) = 0 AND COALESCE(is_anon, 0) = 0 AND created_at >= ?
            GROUP BY substring(created_at, 1, 10) ORDER BY day DESC LIMIT 7`).all(new Date(at - 7 * DAY).toISOString().slice(0, 10));
        const total = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE COALESCE(is_test, 0) = 0 AND COALESCE(is_anon, 0) = 0').get();
        const today = new Date(at).toISOString().slice(0, 10);
        let created = 0;
        for (const row of rows) {
            const count = Number(row.n);
            const day = String(row.day || '');
            if (!Number.isInteger(count) || count <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
            const r = await upsert({
                source_service: 'network', source_type: 'members', source_id: day, kind: 'member',
                title: `${count} ${count === 1 ? 'person' : 'people'} joined ${dayWords(day, today)}`,
                url: `${config.networkUrl || 'https://openvibe.network'}/stats`, site: 'network', site_name: 'Network',
                actor_subject: null, origin: 'system', label: 'Network',
                text: Number(total && total.n) > 0 ? `${Number(total.n).toLocaleString('en-US')} people on OpenVibe so far` : '',
                occurred_at: day === today ? new Date(at).toISOString() : `${day}T12:00:00.000Z`,
            });
            if (r.created) created++;
        }
        return created;
    }

    // ── Quest badges ──────────────────────────────────────────
    async function questBadges() {
        const at = now();
        const people = await db.prepare(`SELECT DISTINCT i.actor_subject AS subject FROM feed_items i
            LEFT JOIN feed_quest_people q ON q.subject = i.actor_subject
            WHERE i.actor_subject IS NOT NULL AND i.origin = 'user' AND i.occurred_at >= ?
              AND (q.subject IS NULL OR q.checked_at < ?) ORDER BY i.actor_subject LIMIT 25`)
            .all(new Date(at - QUEST_RECENT_MS).toISOString(), new Date(at - QUEST_CHECK_MS).toISOString());
        let created = 0, read = 0;
        for (const p of people) {
            const who = subject(p.subject);
            if (!who) continue;
            // Quest answers 429 past its reads a minute: this person and everyone after wait for the next run instead of a
            // day. The first of a run had the whole allowance, so they are never the one who holds the others up.
            let busy = false, begun = false;
            try {
                const res = await fetchImpl(`${urls.quest}/api/v1/profiles/${encodeURIComponent(who)}/badges`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
                busy = res.status === 429;
                begun = !busy;
                if (res.ok) {
                    const body = await res.json();
                    const recent = (Array.isArray(body.badges) ? body.badges : [])
                        .filter((b) => b && typeof b.id === 'string' && b.id && typeof b.name === 'string' && b.name.trim())
                        .map((b) => ({ ...b, awarded: Date.parse(String(b.awarded_at || '')) }))
                        .filter((b) => Number.isFinite(b.awarded) && at - b.awarded <= QUEST_RECENT_MS)
                        .sort((a, b) => b.awarded - a.awarded).slice(0, cardsKnown ? 100 : 2);
                    const hours = new Map();
                    for (const b of recent) {
                        const group = `${who}~${Math.floor(b.awarded / 3600000)}`;
                        if (!hours.has(group)) hours.set(group, []);
                        hours.get(group).push(b);
                    }
                    for (const [group, inHour] of hours) {
                        // Until the pinned Contracts define achievement cards, the two newest badges stay sentences. After,
                        // a badge is left out only when the stored group represents it (store.upsertAchievement); every
                        // other badge of the hour, and every badge when Quest's group cannot be read, stays a sentence.
                        let represented = new Set();
                        if (cardsKnown) {
                            const reply = await fetchImpl(`${urls.quest}/api/v1/achievements/${encodeURIComponent(group)}`, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(8000) }).catch(() => null);
                            if (reply && reply.status === 429) { busy = true; break; }
                            if (reply && reply.ok) {
                                const card = (await reply.json().catch(() => ({}))).item;
                                if (card && card.id === `f:quest:achievement:${group}` && card.subject === who && validate('feed.item@1', card).valid && Array.isArray(card.achievements) && card.achievements.length) {
                                    // Only a catalog badge (Quest names its site) can be one of the group's quests.
                                    const badges = inHour.filter((b) => typeof b.site === 'string' && b.site).map((b) => ({ source_id: `${who}:${b.id}`, name: b.name }));
                                    const r = await store.upsertAchievement(db, { source_service: 'quest', source_type: 'achievement', source_id: group,
                                        kind: 'quest', title: card.title, url: card.url, site: 'quest', site_name: 'Quest', actor_subject: who,
                                        origin: 'user', visibility: 'public', occurred_at: card.at, achievements: card.achievements }, { badges });
                                    if (r.created) created++;
                                    represented = new Set(r.represented || []);
                                }
                            }
                        }
                        for (const b of inHour) {
                            if (represented.has(`${who}:${b.id}`)) continue;
                            const r = await upsert({ source_service: 'quest', source_type: 'badge', source_id: `${who}:${b.id}`, kind: 'quest',
                                title: `Finished a quest: ${clean(b.name, 90)}`, url: `${urls.quest}/`, site: 'quest', site_name: 'Quest',
                                actor_subject: who, origin: 'user', occurred_at: new Date(b.awarded).toISOString(), text: '' });
                            if (r.created) created++;
                        }
                    }
                }
            } catch (err) { log.warn && log.warn(`[Feed sources] Quest ${who}:`, err.message); }
            if (busy && (read > 0 || !begun)) break;
            read++;
            await db.prepare(`INSERT INTO feed_quest_people (subject, checked_at) VALUES (?, now()) ON CONFLICT (subject) DO UPDATE SET checked_at = now()`).run(who);
        }
        return created;
    }

    // ── Play achievements ─────────────────────────────────────
    async function playAchievements() {
        let cursor = null, created = 0, listed = 0, oldest = null;
        const seen = new Set();
        for (let page = 0; page < 20; page++) {
            const url = new URL('/api/v1/achievements/feed', urls.play);
            url.searchParams.set('limit', '100');
            if (cursor) url.searchParams.set('cursor', cursor);
            const out = await getJson(url.href);
            for (const a of (Array.isArray(out.items) ? out.items : [])) {
                const who = subject(a && a.player);
                const game = clean(a && a.title, 64);
                const id = clean(a && a.id, 80);
                const at = sqlFrom(a && a.unlocked_at);
                if (!who || !/^[a-z0-9-]{2,40}$/.test(game) || !/^[a-z0-9_-]{1,64}$/.test(id)) continue;
                listed++;
                if (!at) continue;
                const sourceId = `${who}:${game}:${id}`;
                seen.add(sourceId);
                if (!oldest || at < oldest) oldest = at;
                const r = await upsert({ source_service: 'games', source_type: 'achievement', source_id: sourceId, kind: 'game',
                    title: `Unlocked ${clean(a.name, 120)} in ${clean(a.title_name || game, 80)}`,
                    url: `https://openvibe.games/play?game=${encodeURIComponent(game)}`, site: 'games', site_name: 'Games',
                    actor_subject: who, origin: 'user', occurred_at: at, text: clean(a.description, 280) });
                if (r.created) created++;
            }
            cursor = typeof out.next === 'string' && out.next ? out.next : null;
            if (!cursor) break;
        }
        // What Play stopped listing leaves as the other readers' rows do (SRC-01): on the second read in a row that misses
        // it. An empty answer, or one that names no achievement, is no news that every one is gone; a read cut at 20 pages
        // asks only about the stretch it read, the whole list about all of them.
        if (listed && (!cursor || oldest)) await db.tx(() => goneTwice('games', 'achievement', seen, cursor ? { since: oldest } : {}));
        return created;
    }

    // ── Meme entries ──────────────────────────────────────────
    async function memeEntries() {
        let cursor = null, created = 0;
        for (let page = 0; page < 4; page++) {
            const url = new URL('/api/v1/entries', urls.meme);
            url.searchParams.set('limit', '50');
            if (cursor) url.searchParams.set('cursor', cursor);
            const out = await getJson(url.href);
            for (const e of (Array.isArray(out.entries) ? out.entries : [])) {
                const slug = clean(e && e.slug, 100);
                const title = clean(e && e.title, 300);
                if (!slug || !/^[A-Za-z0-9-]+$/.test(slug) || !title || (e.visibility && e.visibility !== 'public')) continue;
                const r = await upsert({ source_service: 'meme', source_type: 'meme', source_id: slug, kind: 'meme', title,
                    url: `${urls.meme}/m/${encodeURIComponent(slug)}`, site: 'meme', site_name: 'Meme',
                    actor_subject: null, origin: 'system', label: 'Meme',
                    occurred_at: sqlFrom(e.published_at || e.created_at) || new Date(now()).toISOString(),
                    text: clean(e.summary || e.description, 280) });
                if (r.created) created++;
            }
            cursor = typeof out.next_cursor === 'string' && out.next_cursor ? out.next_cursor : null;
            if (!cursor) break;
        }
        return created;
    }

    // ── Pics ──────────────────────────────────────────────────
    async function publicPictures() {
        const seen = new Set();
        const hidden = new Set();   // pictures the gallery names as unlisted: gone at once
        let cursor = null, created = 0, listed = 0;
        for (let page = 0; page < 20; page++) {
            const url = new URL('/api/v1/gallery', urls.pics);
            url.searchParams.set('sort', 'new');
            url.searchParams.set('limit', '30');
            if (cursor) url.searchParams.set('cursor', cursor);
            const out = await getJson(url.href);
            for (const p of (Array.isArray(out.pictures) ? out.pictures : [])) {
                const id = clean(p && p.id, 80);
                const links = p && p.links || {};
                // Only an entry that names a picture is news about the gallery: one without an id is no more than an empty list.
                if (!/^pic_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) continue;
                listed++;
                if (p.listed === false) { hidden.add(id); seen.delete(id); await withdrawNow('pics', 'picture', id); continue; }
                if (hidden.has(id) || !p.listed || !https(links.page) || !https(links.thumb)) continue;
                seen.add(id);
                // A gallery entry is the picture as it is now (pics.picture@1: title always, description when it has one):
                // an emptied title or description is the change; a field the entry leaves out keeps the card's.
                const keep = [...(p.title === undefined ? ['title'] : []), ...(p.description === undefined ? ['text'] : [])];
                const r = await upsert({ source_service: 'pics', source_type: 'picture', source_id: id, kind: 'pic',
                    title: clean(p.title, 160) || 'Picture on OpenVibe.Pics', url: https(links.page), site: 'pics', site_name: 'Pics',
                    picture_url: https(links.thumb), actor_name: clean(p.author, 80), actor_subject: null, origin: 'user',
                    occurred_at: sqlFrom(p.published_at) || new Date(now()).toISOString(), text: clean(p.description, 280),
                    media_ratio: Number(p.width) > 0 && Number(p.height) > 0 ? Number(p.width) / Number(p.height) : null,
                    ...(keep.length ? { keep } : {}) });
                if (r.created) created++;
            }
            cursor = typeof out.next === 'string' && out.next ? out.next : null;
            if (!cursor) break;
        }
        // A whole gallery read, not an empty one (a failing Pics answering [] is no news that every picture is gone).
        if (!cursor && listed) await db.tx(() => goneTwice('pics', 'picture', seen));
        return created;
    }

    // ── Rundown ───────────────────────────────────────────────
    async function rundownEpisodes() {
        let before = null, created = 0, listed = 0;
        const seen = new Set();
        const hidden = new Set();   // episodes Live names with an audience other than Everyone: gone at once
        for (let page = 0; page < 20; page++) {
            const url = new URL('/api/rundown/streams', urls.live);
            if (before) url.searchParams.set('before', before);
            const out = await getJson(url.href);
            for (const s of (Array.isArray(out.streams) ? out.streams : [])) {
                // Only an entry that names a stream is news about the Rundown: one without an id is no more than an empty list.
                if (!s || !Number.isSafeInteger(Number(s.stream_id)) || Number(s.stream_id) < 1) continue;
                listed++;
                const id = String(s.stream_id);
                if (s.episode && typeof s.episode.audience === 'string' && s.episode.audience !== 'public') {
                    hidden.add(id); seen.delete(id); await withdrawNow('live', 'episode', id); continue;
                }
                if (hidden.has(id) || s.live || !s.episode || s.episode.audience !== 'public') continue;
                const title = clean(s.episode.title || s.title, 160);
                if (!title) continue;
                seen.add(id);
                const prior = await db.prepare("SELECT actor_subject FROM feed_items WHERE source_service = 'live' AND source_type = 'stream' AND source_id = ?").get(id);
                const who = subject(s.user?.subject_id) || subject(s.creator_subject_id) || subject(prior?.actor_subject);
                const r = await upsert({ source_service: 'live', source_type: 'episode', source_id: id, kind: 'rundown',
                    title: `Rundown: ${title}`, url: `${pub('live', 'https://openvibe.live')}/rundown/e/${id}`, site: 'live', site_name: 'Live',
                    actor_subject: who, origin: who ? 'user' : 'system', label: who ? null : 'System',
                    occurred_at: sqlFrom(s.episode.aired_at || s.started_at) || new Date(now()).toISOString(),
                    text: clean(s.episode.logline, 280), picture_url: https(s.thumbnail_url) });
                if (r.created) created++;
            }
            before = typeof out.next === 'string' && out.next ? out.next : null;
            if (!before) break;
        }
        if (!before && listed) await db.tx(() => goneTwice('live', 'episode', seen));
        return created;
    }

    // ── Live: on air, recordings and clips ────────────────────
    // 11-20: Live's list is 48 pages (1,431 recordings and clips) and a run read 20, so the "gone from Live" step, which
    // waited for the end of the list, never ran: RePlayer009's deleted recording stayed in the feed, its preview a 404.
    // Each run now removes what is missing from the stretch it read (newer than the oldest item of that type it saw);
    // once an hour a run reads the whole list and removes anything missing from it.
    // 11-20: this sweep was 93 % of Live's /api/content/feed asks (20 pages every 3 minutes, ~154 ms each on Live). New
    // recordings and clips come in at the top, so a run reads the first 2 pages; every 30 minutes it reads 20 (counts
    // and removals further down), and hourly the whole list.
    let contentFullAt = 0, contentDeepAt = 0;
    // The owner, 2026-12-28: "when … they're publicized, it'll also … publicize those again though in the feed … like if they
    // do it after the fact". A recording made public (again) days after its stream is far down Live's list, which a run reads
    // two pages of: it came back within an hour, and its stream's "N people watched" not at all after two days. Live's
    // document for Search is the news (events.js documentNews): a run follows within a minute, reads down to it, and the
    // Rundown's episode and "N people watched" are read again too. Everything comes back at its own time, in order.
    const wanted = new Set();   // `${type}:${id}` a run is to read down to
    const soon = new Set();     // the sources due at the next tick, whatever their clock says
    let watchedWholeAt = 0;
    const WANT_PAGES = 60;
    /** What events.js heard about one recording or clip: { type, id, listed }. */
    async function heard({ type, id, listed }) {
        if (!listed) { if (type === 'recording') soon.add('ended-streams'); return; }
        if (await db.prepare("SELECT 1 AS here FROM feed_items WHERE source_service = 'live' AND source_type = ? AND source_id = ?").get(type, id)) return;   // a new title, say
        if (wanted.size < 500) wanted.add(`${type}:${id}`);
        soon.add('public-content');
        if (type === 'recording') { soon.add('rundown-episodes'); soon.add('watched-together'); watchedWholeAt = 0; }
    }
    async function publicContent() {
        const want = new Set(wanted);
        const seen = new Set();
        const oldest = { recording: null, clip: null };   // the oldest created_at read, per type: the stretch this run covered
        const full = now() - contentFullAt >= 60 * MINUTE;
        const deep = full || now() - contentDeepAt >= 30 * MINUTE;
        let cursor = null, created = 0, listed = 0;
        const live = await getJson(`${urls.live}/api/streams`);
        const onAir = new Map();
        const liveIds = new Set();
        const airing = [];
        for (const s of (Array.isArray(live.streams) ? live.streams : [])) {
            const id = Number(s && s.id), channel = clean(s && s.username, 64);
            const started = sqlFrom(s && s.started_at);
            if (!Number.isSafeInteger(id) || id < 1 || !/^[A-Za-z0-9_.-]{1,64}$/.test(channel) || !started) continue;
            if (!onAir.has(channel.toLowerCase())) onAir.set(channel.toLowerCase(), []);
            onAir.get(channel.toLowerCase()).push(Date.parse(started));
            liveIds.add(String(id));
            airing.push({ s, id, channel, started });
        }
        // Every stream a person has live (plan §I.10): two at once are two cards, each opening its own stream
        // (/@name/<slot>, Live's channelPath); one stream keeps the plain /@name.
        const liveBase = pub('live', 'https://openvibe.live');
        for (const { s, id, channel, started } of airing) {
            const name = clean(s.display_name || channel, 80);
            const who = subject(s.creator_subject_id);
            const slot = clean(s.managed_stream_slug, 64) || (Number.isSafeInteger(Number(s.managed_stream_id)) && Number(s.managed_stream_id) > 0 ? String(Number(s.managed_stream_id)) : '');
            const several = onAir.get(channel.toLowerCase()).length > 1;
            const url = `${liveBase}/@${encodeURIComponent(channel)}${several && /^[A-Za-z0-9_.-]{1,64}$/.test(slot) ? `/${encodeURIComponent(slot)}` : ''}`;
            const stream = { source_service: 'live', source_type: 'stream', source_id: String(id), kind: 'live',
                title: `${name} went live: ${clean(s.title, 160) || 'a stream'}`, url,
                site: 'live', site_name: 'Live', actor_name: name, actor_subject: who, origin: 'user',
                occurred_at: started, live_now: true };
            const r = await alerted({ ...stream, topics: topicAlerts.topicsOf(s) }, await store.upsertLiveItem(db, stream, { onAir: liveIds }));
            if (!r.item) continue; // an erased account's stream: no card, and no topic alert
            if (r.created) created++;
            // A reconnect kept the broadcast's first item: that item is the one on air now.
            liveIds.add(String(r.item.source_id));
            const shot = typeof s.thumbnail_url === 'string' && /^\/api\/thumbnails\/[A-Za-z0-9._-]{1,120}$/.test(s.thumbnail_url)
                ? `${liveBase}${s.thumbnail_url}` : https(s.thumbnail_url);
            const later = laterFrame(shot, r.item.source_id, started, liveBase, now());
            await db.prepare("UPDATE feed_items SET live_now = true, url = ?, picture_url = COALESCE(?, picture_url), later_picture_url = COALESCE(?, later_picture_url), updated_at = now() WHERE source_service = 'live' AND source_type = 'stream' AND source_id = ?").run(url, shot || null, later, String(r.item.source_id));
        }
        // Anything no longer on Live's list is a past broadcast, not "live now".
        const onAirRows = await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'live' AND source_type = 'stream' AND live_now = true").all();
        for (const row of onAirRows) if (!liveIds.has(String(row.source_id))) await db.prepare("UPDATE feed_items SET live_now = false, updated_at = now() WHERE source_service = 'live' AND source_type = 'stream' AND source_id = ?").run(String(row.source_id));
        // 12-12 (the owner's phone on an ended "went live" card that showed the streamer's face full width: "VOD or 'if no
        // thumbnail' put no img"): a stream's picture is its live frame, true only while it is on (Live clears the file an
        // hour after the end; an audio-only or bot stream's frame is the avatar it draws). An ended stream's card keeps no
        // frame: its recording is a card of its own, with the recording's picture.
        // 12-16 (the owner, on such a card: "so it doesnt look empty, add earliest thumbnail available from that stream itself,
        // have it update if empty at first"): its first frame, which Live keeps 30 days (/api/thumbnails/first-<id>.jpg: the
        // first frame, else the frame now, else the recording's picture, else a 404 the card answers with the site's art and
        // asks again). Never the streamer's face full width (the 12-12 rule).
        await db.prepare(`UPDATE feed_items SET picture_url = ?::text || source_id || '.jpg', updated_at = now() WHERE source_service = 'live' AND source_type = 'stream'
            AND live_now = false AND source_id ~ '^[0-9]{1,12}$' AND (picture_url IS NULL OR picture_url LIKE '%/api/thumbnails/stream-%')`).run(`${liveBase}/api/thumbnails/first-`);
        // The owner, same day, on an ended "went live" card: "live chat data + add chat replay". It opens /replay/<id> (Live's
        // way to the recording, where the chat replays beside it; the channel until Media has it), and carries the chat's
        // numbers from Network's own ended-stream analytics (creator_streams: messages, people who chatted).
        await db.prepare("UPDATE feed_items SET url = ?::text || source_id, updated_at = now() WHERE source_service = 'live' AND source_type = 'stream' AND live_now = false AND url NOT LIKE '%/replay/%' AND source_id ~ '^[0-9]{1,15}$'").run(`${liveBase}/replay/`);
        await db.prepare(`UPDATE feed_items f SET counts = f.counts || jsonb_build_object('chats', c.messages, 'chatters', COALESCE(c.unique_chatters, 0)), updated_at = now()
            FROM creator_streams c WHERE f.source_service = 'live' AND f.source_type = 'stream' AND f.live_now = false AND f.source_id = c.stream_id::text
            AND c.messages IS NOT NULL AND (f.counts->>'chats') IS DISTINCT FROM c.messages::text`).run();
        for (let page = 0; page < (full ? 200 : deep ? 20 : 2) || (want.size && page < WANT_PAGES); page++) {
            const url = new URL('/api/content/feed', urls.live);
            url.searchParams.set('sort', 'new');
            url.searchParams.set('window', 'all');
            url.searchParams.set('limit', '30');
            if (cursor) url.searchParams.set('cursor', cursor);
            const out = await getJson(url.href);
            if (out.partial || (out.sources && (out.sources.vods !== 'ok' || out.sources.clips !== 'ok'))) throw new Error('Live Content feed was partial; retaining prior cards');
            for (const v of (Array.isArray(out.items) ? out.items : [])) {
                if (!v || !['vod', 'clip'].includes(v.kind)) continue;
                const id = clean(v.id, 80);
                // Only an entry that names a recording or a clip is news about the list: others are no more than an empty one.
                if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) continue;
                listed++;
                const type = v.kind === 'vod' ? 'recording' : 'clip';
                want.delete(`${type}:${id}`); wanted.delete(`${type}:${id}`);
                if (!https(v.href)) continue;
                const at = sqlFrom(v.created_at);
                if (!at) continue;
                const channel = clean(v.channel && v.channel.username, 64);
                const current = onAir.get(channel.toLowerCase()) || [];
                if (type === 'recording' && current.some((started) => Number.isFinite(started) && Math.abs(Date.parse(at) - started) <= 10 * MINUTE)) continue;
                seen.add(`${type}:${id}`);
                if (!oldest[type] || at < oldest[type]) oldest[type] = at;
                const who = subject(type === 'recording' ? v.creator_subject_id : v.channel_subject_id);
                let prior = null;
                if (type === 'recording' && channel && who) {
                    const candidates = await db.prepare(`SELECT actor_subject, source_id FROM feed_items WHERE source_service = 'live' AND source_type = 'stream'
                        AND actor_subject = ? AND occurred_at BETWEEN ? AND ? ORDER BY occurred_at DESC LIMIT 20`)
                        .all(who, new Date(Date.parse(at) - 60 * MINUTE).toISOString(), new Date(Date.parse(at) + 60 * MINUTE).toISOString());
                    prior = candidates.find((row) => !liveIds.has(String(row.source_id))) || null;
                }
                const r = await upsert({ source_service: 'live', source_type: type, source_id: id, kind: type === 'recording' ? 'video' : 'clip',
                    title: `${type === 'recording' ? 'Recording: ' : ''}${clean(v.title, 150) || (type === 'recording' ? 'A stream' : 'A clip')}`,
                    url: https(v.href), site: 'live', site_name: 'Live', picture_url: https(v.thumbnail_url),
                    // The video that plays as the card scrolls into view (ov-home.js watchPreview; register #691): a clip's
                    // own video, a recording's six-second preview from Media (Live #1007), none until there is one.
                    preview_url: https(v.preview_url),
                    actor_subject: who, actor_name: clean(v.channel && v.channel.display_name, 80),
                    origin: 'user', occurred_at: at, text: clean(v.excerpt, 280),
                    media_length: Number(v.duration_seconds) > 0 ? Number(v.duration_seconds) : null,
                    counts: Number(v.views) > 0 ? { views: Number(v.views) } : {}, topics: topicAlerts.topicsOf(v) });
                if (r.created) created++;
                if (prior) await store.removeItem(db, 'live', 'stream', prior.source_id);
            }
            cursor = typeof out.next === 'string' && out.next ? out.next : null;
            if (!cursor) break;
        }
        // An empty answer is no news that every recording is gone; a whole read asks about all of them, a shorter one
        // about the stretch it read. Either way a row leaves on the second read in a row that misses it.
        if (listed) {
            await db.tx(async () => {
                for (const type of ['recording', 'clip']) {
                    const keep = new Set([...seen].filter((x) => x.startsWith(`${type}:`)).map((x) => x.split(':')[1]));
                    if (!cursor) await goneTwice('live', type, keep);
                    else if (oldest[type]) await goneTwice('live', type, keep, { since: oldest[type] });
                }
            });
        }
        for (const x of want) wanted.delete(x);   // Live's list does not have it: not asked for again
        if (!cursor && full) contentFullAt = now();
        if (deep) contentDeepAt = now();
        return created;
    }

    /**
     * Which of these ended streams Live still shows to everybody (its GET /api/streams/shown: a stream whose recording was
     * deleted, or is not public any more, is hidden). One Live did not answer for is `unknown`. → { hidden, unknown }
     */
    async function endedOnLive(ids) {
        const hidden = new Set(), unknown = new Set();
        for (let i = 0; i < ids.length; i += 100) {
            const asked = ids.slice(i, i + 100);
            const out = await getJson(`${urls.live}/api/streams/shown?ids=${asked.join(',')}`, { timeoutMs: 20000 });
            if (!out || !Array.isArray(out.shown) || !Array.isArray(out.hidden)) throw new Error('Live did not say which streams are shown');
            const gone = new Set(out.hidden.map(String)), shown = new Set(out.shown.map(String));
            for (const id of asked) { if (gone.has(id)) hidden.add(id); else if (!shown.has(id)) unknown.add(id); }
        }
        return { hidden, unknown };
    }

    // The owner, 2026-12-28, on "Alex went live" with the picture of a stream whose recording they had deleted: "These
    // should prolly clear from feed when vod is deleted"; and on 12-15: "when a user unlists something … it should unlist
    // from the feed". The recording's own card left (publicContent, live.index_document.deleted); the two cards about the
    // stream ("X went live", "N people watched X live") stayed. They go with it now: the last three days every two minutes,
    // every one once an hour. A stream that was never recorded, or is on air, keeps its cards; so does one Live cannot say
    // anything about right now. A recording made public again comes back as its own card, where it was.
    let endedWholeAt = 0;
    async function endedStreams() {
        const whole = now() - endedWholeAt >= 60 * MINUTE;
        const rows = await db.prepare(`SELECT source_id, max(occurred_at) AS at FROM feed_items WHERE source_service = 'live' AND source_type IN ('stream', 'watched')
            AND live_now IS NOT TRUE AND source_id ~ '^[0-9]{1,12}$' AND occurred_at >= ? GROUP BY source_id ORDER BY max(occurred_at) DESC LIMIT 5000`)
            .all(new Date(whole ? 0 : now() - 3 * DAY).toISOString());
        let removed = 0;
        if (rows.length) {
            const { hidden } = await endedOnLive(rows.map((r) => String(r.source_id)));
            for (const id of hidden) for (const type of ['stream', 'watched']) removed += await withdrawNow('live', type, id);
        }
        if (whole) endedWholeAt = now();
        return removed;
    }

    /** "312 people watched Maticus tonight": Network's own creator analytics for the streams that ended. */
    async function watchedTogether() {
        let created = 0;
        const rows = await db.prepare(`SELECT stream_id, creator_subject, title, ended_at, peak_viewers FROM creator_streams
            WHERE ended_at IS NOT NULL AND peak_viewers > 0 AND ended_at >= ? ORDER BY ended_at DESC LIMIT 40`)
            .all(new Date(now() - 7 * DAY).toISOString());
        // Once an hour, and when a recording was made public: the streams of the last month that have no card, so one whose
        // recording was hidden and is public again gets its card back.
        const whole = now() - watchedWholeAt >= 60 * MINUTE;
        if (whole) {
            const have = new Set(rows.map((s) => String(s.stream_id)));
            const without = await db.prepare(`SELECT c.stream_id, c.creator_subject, c.title, c.ended_at, c.peak_viewers FROM creator_streams c
                WHERE c.ended_at IS NOT NULL AND c.peak_viewers > 0 AND c.ended_at >= ? AND NOT EXISTS (SELECT 1 FROM feed_items f
                    WHERE f.source_service = 'live' AND f.source_type = 'watched' AND f.source_id = c.stream_id::text) ORDER BY c.ended_at DESC LIMIT 400`)
                .all(new Date(now() - 30 * DAY).toISOString());
            rows.push(...without.filter((s) => !have.has(String(s.stream_id))));
        }
        let onLive = null;
        if (rows.length) { try { onLive = await endedOnLive(rows.map((s) => String(s.stream_id))); } catch (err) { log.warn && log.warn('[Feed sources] watched-together: Live did not say which streams are shown:', err.message); } }
        for (const s of rows) {
            const sid = String(s.stream_id);
            if (onLive && onLive.hidden.has(sid)) { await withdrawNow('live', 'watched', sid); continue; }
            // Not known now: a card that stands is kept, none is made (it could be of a stream whose recording is gone).
            if ((!onLive || onLive.unknown.has(sid))
                && !(await db.prepare("SELECT 1 AS here FROM feed_items WHERE source_service = 'live' AND source_type = 'watched' AND source_id = ?").get(sid))) continue;
            const who = subject(s.creator_subject);
            const name = who ? await db.prepare('SELECT display_name, username FROM users WHERE subject_id = ?').get(who) : null;
            const label = clean(name && (name.display_name || name.username), 60) || 'a creator';
            const peak = Number(s.peak_viewers);
            if (!Number.isSafeInteger(peak) || peak <= 0) continue;
            const ended = sqlFrom(s.ended_at);
            if (!ended) continue;
            const r = await upsert({ source_service: 'live', source_type: 'watched', source_id: String(s.stream_id), kind: 'stream',
                // "Tonight" was wrong by day; and the stream is over, so the card opens its replay (Live's /replay/<id>: the
                // recording once Media has a public one, else the channel; 11-20).
                title: `${peak.toLocaleString('en-US')} ${peak === 1 ? 'person' : 'people'} watched ${label} live`,
                text: clean(s.title, 220), url: `https://openvibe.live/replay/${Number(s.stream_id)}`,
                // Its first frame (12-16), as an ended stream's card has.
                picture_url: `https://openvibe.live/api/thumbnails/first-${Number(s.stream_id)}.jpg`,
                site: 'live', site_name: 'Live', actor_subject: who, origin: 'user', occurred_at: ended,
                counts: { watchers: peak } });
            if (r.item && who) await db.prepare(`UPDATE feed_items w SET later_picture_url = s.later_picture_url FROM feed_items s
                WHERE w.source_service = 'live' AND w.source_type = 'watched' AND w.source_id = ? AND w.actor_subject = ?
                  AND s.source_service = 'live' AND s.source_type = 'stream' AND s.source_id = w.source_id AND s.actor_subject = w.actor_subject
                  AND s.visibility = 'public' AND s.later_picture_url IS NOT NULL`).run(String(s.stream_id), who);
            if (r.created) created++;
        }
        if (whole && onLive) watchedWholeAt = now();
        return created;
    }

    // ── Spaces ────────────────────────────────────────────────
    async function publicSpaces() {
        const seen = new Set();
        let cursor = null, created = 0, listed = 0;
        for (let page = 0; page < 20; page++) {
            const url = new URL('/api/v1/apps/gallery', urls.space);
            url.searchParams.set('limit', '100');
            if (cursor) url.searchParams.set('cursor', cursor);
            const out = await getJson(url.href);
            for (const s of (Array.isArray(out.spaces) ? out.spaces : [])) {
                const id = clean(s && s.id, 80);
                const at = Number(s && s.published_at);
                // Only an entry that names a space is news about the gallery: one without an id is no more than an empty list.
                if (!/^spc_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) continue;
                listed++;
                if (!Number.isFinite(at) || at <= 0 || !https(s.url)) continue;
                seen.add(id);
                const r = await upsert({ source_service: 'space', source_type: 'space', source_id: id, kind: 'space',
                    title: clean(s.name, 160) || 'New space', url: https(s.url), site: 'space', site_name: 'Space',
                    text: clean(s.description, 280), actor_name: clean(s.owner_name || s.owner_username, 80), actor_subject: null,
                    origin: 'user', occurred_at: new Date(at).toISOString() });
                if (r.created) created++;
            }
            cursor = typeof out.next_cursor === 'string' && out.next_cursor ? out.next_cursor : null;
            if (!cursor) break;
        }
        if (!cursor && listed) await db.tx(() => goneTwice('space', 'space', seen));
        return created;
    }

    /** What an offer costs, as the source's own feed export states it: the price now, the price it
     *  was, the shop that sells it and its picture (feed.item@1 1.1.0: group.items[].price / was / store,
     *  and the card's own picture). A half-stated price is no price at all. */
    function dealFacts(o) {
        const feed = (o && o.feed) || {};
        const p = (feed.price && typeof feed.price === 'object' && !Array.isArray(feed.price)) ? feed.price : {};
        // Both halves or no price; an amount of null, '', false or [] is unknown, never $0 (store.statedPrice), and the
        // price before is only read beside a price.
        const price = store.statedPrice(p.amount, p.currency);
        return {
            price_amount: price ? price.amount : null,
            price_currency: price ? price.currency : null,
            was_price: price ? store.statedAmount(feed.was) : null,
            store_name: clean(feed.store, 60) || null,
            picture_url: https(feed.media && feed.media.thumb),
        };
    }

    // ── Deals ─────────────────────────────────────────────────
    async function dealOffers() {
        const out = await getJson(`${urls.deals}/api/v1/offers?limit=40&sort=new`);
        let created = 0;
        for (const o of (Array.isArray(out.offers) ? out.offers : [])) {
            if (!o || o.status === 'expired' || o.expired_at) continue;
            const url = https(o.url);
            const title = clean(o.title, 180);
            if (!url || !title) continue;
            const votes = Number(o.votes);
            const facts = dealFacts(o);
            const r = await upsert({ source_service: 'deals', source_type: 'offer', source_id: clean(o.id, 100), kind: 'deal',
                title, text: clean(o.ai_summary || o.description, 280), url, site: 'deals', site_name: 'Deals',
                actor_subject: null, origin: 'system', label: 'Deals', media_ratio: null,
                ...facts,
                counts: Number.isSafeInteger(votes) && votes > 0 ? { likes: votes } : {},
                occurred_at: sqlFrom(o.created_at) || new Date(now()).toISOString() });
            if (r.created) created++;
        }
        return created;
    }

    /**
     * The pictures of offers this feed read before Deals stated them (plan §AB.43: 8,010 deals of the last week had none).
     * Deals lists its offers 25 to a page, newest first; each run reads up to PICTURE_PAGES pages past the first (the
     * poll above reads that one) and sets a picture where the row has none, until it passes the week. One run reads at
     * most PICTURE_PAGES pages; the next starts where it stopped, and starts over when nothing is left to fill.
     */
    let picturePage = 2;
    const pictureAsked = new Map();   // offer id → when its own read was asked (kept six hours)
    async function dealPictures() {
        const since = new Date(now() - 7 * DAY).toISOString();
        const missing = await db.prepare(`SELECT count(*) AS n FROM feed_items WHERE source_service = 'deals' AND source_type = 'offer'
            AND picture_url IS NULL AND occurred_at >= ?`).get(since);
        if (!missing || !Number(missing.n)) { picturePage = 2; return 0; }
        let filled = 0;
        for (let i = 0; i < PICTURE_PAGES; i++) {
            const out = await getJson(`${urls.deals}/api/v1/offers?sort=new&page=${picturePage}`);
            const offers = Array.isArray(out.offers) ? out.offers : [];
            for (const o of offers) {
                const id = clean(o && o.id, 100);
                const pic = https(o && o.feed && o.feed.media && o.feed.media.thumb);
                if (!id || !pic) continue;
                const r = await db.prepare(`UPDATE feed_items SET picture_url = ?, updated_at = now() WHERE source_service = 'deals'
                    AND source_type = 'offer' AND source_id = ? AND picture_url IS NULL`).run(pic, id);
                filled += Number(r.changes || 0);
            }
            const oldest = offers.length ? Date.parse(String(offers[offers.length - 1].created_at || '')) : NaN;
            if (!offers.length || (Number.isFinite(oldest) && oldest < Date.parse(since))) { picturePage = 2; break; }
            picturePage++;
        }
        // Deals' list leaves out a picture its offer read has (11-14: 7,252 of a week's deals still had none), so the
        // newest rows still without one are asked one by one, a few at a time; an offer asked lately is not asked again.
        const stale = now() - 6 * 60 * MINUTE;
        for (const [k, t] of pictureAsked) if (t < stale) pictureAsked.delete(k);
        const rows = await db.prepare(`SELECT source_id FROM feed_items WHERE source_service = 'deals' AND source_type = 'offer'
            AND picture_url IS NULL AND occurred_at >= ? ORDER BY occurred_at DESC LIMIT ?`).all(since, PICTURE_READS * 3);
        const ask = rows.map((r) => String(r.source_id)).filter((id) => /^dof_[0-9A-HJKMNP-TV-Z]{26}$/.test(id) && !pictureAsked.has(id)).slice(0, PICTURE_READS);
        for (let i = 0; i < ask.length; i += 4) {
            await Promise.all(ask.slice(i, i + 4).map(async (id) => {
                pictureAsked.set(id, now());
                try {
                    const one = await getJson(`${urls.deals}/api/v1/offers/${encodeURIComponent(id)}`, { timeoutMs: 8000 });
                    const o = (one && one.offer) || one;
                    const pic = https(o && o.feed && o.feed.media && o.feed.media.thumb);
                    if (!pic) return;
                    const r = await db.prepare(`UPDATE feed_items SET picture_url = ?, updated_at = now() WHERE source_service = 'deals'
                        AND source_type = 'offer' AND source_id = ? AND picture_url IS NULL`).run(pic, id);
                    filled += Number(r.changes || 0);
                } catch { /* asked again in six hours */ }
            }));
        }
        return filled;
    }

    // ── News ──────────────────────────────────────────────────
    async function newsStories() {
        const out = await getJson(`${urls.news}/api/v1/stories?limit=40`);
        let created = 0;
        for (const s of (Array.isArray(out.stories) ? out.stories : [])) {
            const id = clean(s && s.id, 100);
            const url = https(s && (s.url || s.canonical_url));
            const title = clean(s && s.title, 300);
            if (!id || !url || !title || (s.status && s.status !== 'published')) continue;
            const r = await upsert({ source_service: 'news', source_type: 'story', source_id: id, kind: 'news', title,
                text: clean(s.summary || s.excerpt, 280), url, site: 'news', site_name: 'News', actor_subject: null,
                origin: 'system', label: 'News', occurred_at: sqlFrom(s.published_at || s.created_at) || new Date(now()).toISOString(),
                topics: topicAlerts.topicsOf(s) });
            if (r.created) created++;
        }
        return created;
    }

    // ── Blog ──────────────────────────────────────────────────
    /** The blog's public RSS: its written posts, decoded to plain text. */
    async function blogPosts() {
        const xml = await getText(`${urls.blog}/feed.xml`);
        const decode = (s) => String(s == null ? '' : s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
            .replace(/<[^>]*>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
            .replace(/\s+/g, ' ').trim();
        const blocks = String(xml).split(/<item[\s>]/i).slice(1);
        let created = 0;
        for (const raw of blocks) {
            const body = raw.split(/<\/item>/i)[0];
            const title = decode((/<title>([\s\S]*?)<\/title>/i.exec(body) || [])[1]);
            const link = decode((/<link>([\s\S]*?)<\/link>/i.exec(body) || [])[1]);
            const date = Date.parse(decode((/<pubDate>([\s\S]*?)<\/pubDate>/i.exec(body) || [])[1]));
            const desc = decode((/<description>([\s\S]*?)<\/description>/i.exec(body) || [])[1]);
            const url = https(link);
            if (!title || !url) continue;
            // An item with no <description> says nothing about the words: the card keeps the ones it has.
            const r = await upsert({ source_service: 'blog', source_type: 'post', source_id: url, kind: 'update',
                title: clean(title, 300), text: clean(desc, 280), url, site: 'blog', site_name: 'Blog',
                ...(/<description[\s/>]/i.test(body) ? {} : { keep: ['text'] }),
                actor_subject: null, origin: 'system', label: 'Blog',
                occurred_at: Number.isFinite(date) ? new Date(date).toISOString() : new Date(now()).toISOString() });
            if (r.created) created++;
        }
        return created;
    }

    // ── Wiki ──────────────────────────────────────────────────
    /** Wiki's public search for a common word, filtered to pages published in the last 30 days. */
    let wikiReconcileAfter = 0;
    async function reconcileWikiPages() {
        const rows = await db.prepare(`SELECT id, source_id, source_type, url, occurred_at FROM feed_items
            WHERE source_service = 'wiki' AND source_type IN ('page', 'post') AND wiki_reconciled_at IS NULL AND id > ?
            ORDER BY id LIMIT 100`).all(wikiReconcileAfter);
        if (!rows.length) wikiReconcileAfter = 0;
        let corrected = 0;
        const deadline = Date.now() + 20000;
        for (const row of rows) {
            if (Date.now() >= deadline) break;
            wikiReconcileAfter = row.id;
            let url;
            try { url = new URL(row.url); } catch { continue; }
            if (url.hostname !== 'openvibe.wiki' || !/^\/w\/[^/]+\/[^/]+$/.test(url.pathname)) continue;
            let page;
            try { page = await getJson(`${urls.wiki}${url.pathname}.json`, { timeoutMs: Math.min(5000, deadline - Date.now()), redirect: 'error' }); }
            catch { continue; } // Unknown is not deleted; retry when Wiki answers.
            if (page.id !== row.source_id || page.url !== `${url.origin}${url.pathname}` || page.state !== 'published' || page.visibility !== 'public') continue;
            const at = sqlFrom(page.revision_published_at || page.published_at);
            if (!at) continue;
            const automated = page.authorship?.mode === 'ai' || page.authorship?.ai_assisted === true;
            // Compare the fetched row's timestamp: a concurrent genuine publication wins.
            const result = await db.prepare(`UPDATE feed_items SET occurred_at = ?,
                actor_subject = CASE WHEN ? THEN NULL ELSE actor_subject END,
                actor_name = CASE WHEN ? THEN NULL ELSE actor_name END,
                origin = CASE WHEN ? THEN 'system' ELSE origin END,
                label = CASE WHEN ? THEN 'Wiki' ELSE label END, wiki_reconciled_at = NOW()
                WHERE id = ? AND occurred_at = ? AND wiki_reconciled_at IS NULL`)
                .run(at, automated, automated, automated, automated, row.id, row.occurred_at);
            corrected += result.changes || 0;
        }
        return corrected;
    }

    async function wikiPages() {
        await reconcileWikiPages();
        const out = await getJson(`${urls.wiki}/api/v1/search?q=the&limit=50`);
        let created = 0;
        const since = now() - 30 * DAY;
        for (const p of (Array.isArray(out.results) ? out.results : [])) {
            if (!p) continue;
            // The page's id is the one Wiki's events name it by (the envelope subject, pg_…): its card is one row,
            // wiki/page/<id>, whichever wrote it first, and a page the search shows as no longer published or public
            // leaves the feed (with a wiki/post row an earlier release wrote). A noindex page is still listed (Publishing's
            // gate: noindex_requested keeps it out of search engines, not out of feeds, and Wiki's events for it are
            // public): this read does not add one, as before, and leaves the card its events wrote.
            const id = clean(p.id, 100);
            if (p.state !== 'published' || p.visibility !== 'public') {
                if (/^[A-Za-z0-9_.:-]{1,100}$/.test(id)) {
                    await store.removeItem(db, 'wiki', 'page', id);
                    await store.removeItem(db, 'wiki', 'post', id);
                }
                continue;
            }
            if (p.noindex) continue;
            const at = sqlFrom(p.revision_published_at || p.published_at || p.updated_at);
            if (!at || Date.parse(at) < since) continue;
            const url = https(p.url);
            const title = clean(p.title, 300);
            if (!url || !title) continue;
            // This read never sets a card's words (it leaves them to the page's own events): the card keeps what it has.
            // Nor can it see Wiki's listing gate: a page Wiki's events withdrew (held back, deleted after this read was
            // fetched) stays out until Wiki lists it again (store.upsertUnlessWithdrawn).
            const r = await store.upsertUnlessWithdrawn(db, { source_service: 'wiki', source_type: 'page', source_id: id, kind: 'wiki',
                title, text: '', keep: ['text'], url, site: 'wiki', site_name: 'Wiki',
                actor_subject: null, origin: 'system', label: 'Wiki', occurred_at: at, touch: true });
            if (r.created) created++;
        }
        return created;
    }

    // ── Report: the online peak and this window's numbers ─────
    async function samplePeak() {
        if (!counts) return 0;
        const c = await counts.read(now());
        // A part that could not be read writes nothing: an error is never a smaller day.
        if (!c.here_now || !c.today || c.today.peak <= 0) return 0;
        // The day's most so far with its time, also when that was between two samples.
        await db.prepare(`INSERT INTO feed_peaks (day, peak, peak_at, members_day, guests_day) VALUES (?, ?, ?::timestamptz, ?, ?)
            ON CONFLICT (day) DO UPDATE SET peak = GREATEST(feed_peaks.peak, excluded.peak),
                peak_at = CASE WHEN excluded.peak > feed_peaks.peak THEN excluded.peak_at ELSE feed_peaks.peak_at END,
                members_day = GREATEST(feed_peaks.members_day, excluded.members_day),
                guests_day = GREATEST(feed_peaks.guests_day, excluded.guests_day),
                updated_at = now()`).run(c.day, c.today.peak, c.today.peak_at, c.today.signed_in, c.today.guests);
        return 1;
    }

    /** A source's count, or null when it does not say one. Number(null) is 0: a number Report withheld was "Page views, 30 days: 0". */
    const countOf = (v) => (v == null || v === '' || !Number.isSafeInteger(Number(v)) || Number(v) < 0 ? null : Number(v));

    async function reportCard() {
        const at = now();
        let stats = null;
        try { stats = await getJson(`${urls.report}/api/v1/stats`); } catch (err) { log.warn && log.warn('[Feed sources] Report stats:', err.message); }
        const day = new Date(at).toISOString().slice(0, 10);
        const c = counts ? await counts.read(at) : null;
        const peak = c && c.today && c.today.peak > 0 ? c.today : null;
        let created = 0;
        if (peak) {
            // The time is not in the words: each reader's own clock says it (feed.item@1 1.2.0 stat.at, openvibe-shared
            // 4.248.0). The side numbers are today's: people (signed in and guests), signed in, page views, new
            // accounts, streaming now. Each is there only when its source answered.
            const todayOf = (daily) => { const d = (Array.isArray(daily) ? daily : []).find((x) => x && x.day === day); return d ? countOf(d.n) : null; };
            const facts = [
                ...peopleCounts.todayFacts(peak),
                stats ? (todayOf(stats.pageviews_daily) != null ? { label: 'page views today', n: todayOf(stats.pageviews_daily) } : null) : null,
                stats && stats.accounts ? (todayOf(stats.accounts.daily) != null ? { label: 'new accounts today', n: todayOf(stats.accounts.daily) } : null) : null,
                stats && stats.live && countOf(stats.live.live_now) != null ? { label: 'live now', n: countOf(stats.live.live_now) } : null,
            ].filter(Boolean);
            const key = `peak:${day}`;
            const r = await upsert({ source_service: 'report', source_type: 'peak', source_id: key, kind: 'report',
                title: peopleCounts.peakTitle(peak.peak),
                text: 'The most people on OpenVibe at the same moment today', url: `${urls.report}/stats`, site: 'report', site_name: 'Report',
                actor_subject: null, origin: 'system', label: 'Report', counts: { people: peak.peak },
                occurred_at: new Date(at).toISOString(), touch: true });
            await db.prepare("UPDATE feed_items SET stat = ? WHERE source_service = 'report' AND source_type = 'peak' AND source_id = ?")
                .run(JSON.stringify({ at: peak.peak_at, facts, people: 1 }), key);
            if (r.created) created++;
        }
        // Where people are right now (11-14, the owner: "show which sites people are on with this breakdown … across
        // sites"): the online count, and up to six sites with how many are on each (signed-in people and guests, counts
        // only), one card that keeps its place through the day.
        if (c && c.here_now) {
            const online = c.here_now.n;
            // And the bots (12-11, the owner: "42 online, 20 people, 22 bots … it still counts a bot in the total"): the
            // distinct bots Report saw in its last ten minutes (OpenVibe.Report server/traffic/now.js). People are
            // presence's members and guests, and a bot is never a guest (frame/seen.js), so the total is the sum.
            let botsNow = null;
            try {
                const n = await getJson(`${urls.report}/api/v1/traffic/now`);
                if (n && Array.isArray(n.bots)) botsNow = new Set(n.bots.filter((b) => b && typeof b === 'object').map((b) => `${b.who || ''}\u0001${b.agent || ''}`)).size;
            } catch (err) { log.warn && log.warn('[Feed sources] Report bots now:', err.message); }
            const { facts: named, sites } = peopleCounts.whereOf(c.here_now);
            if (online > 0 && named.length) {
                const key = `where:${day}`;
                const r = await upsert({ source_service: 'report', source_type: 'where', source_id: key, kind: 'report',
                    title: peopleCounts.whereTitle({ online, bots: botsNow, sites }),
                    text: botsNow != null ? 'People on OpenVibe right now, and the bots of the last ten minutes, counted apart' : 'Where people are on OpenVibe right now',
                    url: `${urls.report}/stats`, site: 'report', site_name: 'Report',
                    actor_subject: null, origin: 'system', label: 'Report', counts: { people: botsNow != null ? online + botsNow : online },
                    occurred_at: new Date(at).toISOString(), touch: true });
                await db.prepare("UPDATE feed_items SET stat = ? WHERE source_service = 'report' AND source_type = 'where' AND source_id = ?")
                    .run(JSON.stringify({ at: new Date(at).toISOString(), facts: named, people: 1, bots: botsNow, sites }), key);
                if (r.created) created++;
            }
        }
        const totals = stats && stats.totals;
        const views = totals ? countOf(totals.pageviews) : null;
        if (views > 0) {
            const pct = totals.change_pct == null ? NaN : Number(totals.change_pct);
            const r = await upsert({ source_service: 'report', source_type: 'views', source_id: `views:${day}`, kind: 'report',
                title: `Page views, 30 days: ${views.toLocaleString('en-US')}`,
                text: [countOf(totals.sites_open) ? `${countOf(totals.sites_open)} sites open` : '', countOf(totals.accounts) ? `${countOf(totals.accounts)} accounts` : '', Number.isFinite(pct) ? `${pct >= 0 ? '+' : ''}${pct}% on the 30 days before` : ''].filter(Boolean).join(' · '),
                url: `${urls.report}/`, site: 'report', site_name: 'Report', actor_subject: null, origin: 'system', label: 'Report',
                counts: { people: views }, trend: Number.isFinite(pct) ? { direction: pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat', pct: Math.abs(pct) } : undefined,
                occurred_at: new Date(at).toISOString(), touch: true });
            if (r.created) created++;
            // Per site (11-14, the owner: "per site breakdowns … each site tell us how many views it has … what's
            // trending"): the six busiest sites' views on the card, and a Trending card for the ones growing fastest.
            const sites = (Array.isArray(stats.sites) ? stats.sites : []).filter((x) => x && x.short && countOf(x.pageviews) > 0);
            const busiest = sites.slice().sort((a, b) => Number(b.pageviews) - Number(a.pageviews)).slice(0, 6);
            if (busiest.length) {
                await db.prepare("UPDATE feed_items SET stat = ? WHERE source_service = 'report' AND source_type = 'views' AND source_id = ?")
                    .run(JSON.stringify({ at: new Date(at).toISOString(), facts: busiest.map((x) => ({ label: `on ${x.short}`, n: Number(x.pageviews) })) }), `views:${day}`);
            }
            const before = (x) => Number(x.pageviews) / (1 + Number(x.change_pct) / 100);
            const rising = sites.filter((x) => Number(x.pageviews) >= 150 && Number.isFinite(Number(x.change_pct)) && Number(x.change_pct) >= 20 && before(x) >= 300)
                .sort((a, b) => Number(b.change_pct) - Number(a.change_pct)).slice(0, 6);
            if (rising.length) {
                const top = rising[0];
                const t = await upsert({ source_service: 'report', source_type: 'trending', source_id: `trending:${day}`, kind: 'report',
                    title: `Growing fastest: ${top.short}, ${Number(top.change_pct) >= 300 ? `${(1 + Number(top.change_pct) / 100).toFixed(1)}× its views` : `views up ${Math.round(Number(top.change_pct))}%`} this month`,
                    text: 'The OpenVibe sites growing fastest, by page views against the 30 days before',
                    url: `${urls.report}/stats`, site: 'report', site_name: 'Report', actor_subject: null, origin: 'system', label: 'Trending',
                    counts: { people: Number(top.pageviews) }, trend: { direction: 'up', pct: Math.round(Number(top.change_pct)) },
                    occurred_at: new Date(at).toISOString(), touch: true });
                await db.prepare("UPDATE feed_items SET stat = ? WHERE source_service = 'report' AND source_type = 'trending' AND source_id = ?")
                    .run(JSON.stringify({ at: new Date(at).toISOString(), facts: rising.map((x) => ({ label: `${x.short} +${Math.round(Number(x.change_pct))}%`, n: Number(x.pageviews) })) }), `trending:${day}`);
                if (t.created) created++;
            }
        }
        try {
            const traffic = await getJson(`${urls.report}/api/v1/traffic?days=1`);
            const t = traffic && traffic.totals;
            if (t && Number(t.total) > 0 && Number.isSafeInteger(Number(t.bots))) {
                const w = t.by_who || {};
                const kinds = [['person', 'people'], ['ai_crawler', 'AI crawlers'], ['search', 'search engines'], ['seo', 'SEO tools'], ['script', 'scripts'], ['preview', 'link previews'], ['ai_assistant', 'AI assistants'], ['bot', 'other bots']]
                    .filter(([k]) => Number(w[k]) > 0).map(([k, label]) => ({ label, n: Number(w[k]) }));
                const share = Math.round((Number(t.bots) / Number(t.total)) * 100);
                const r = await upsert({ source_service: 'report', source_type: 'bots', source_id: `bots:${day}`, kind: 'report',
                    title: `Bots today: ${Number(t.bots).toLocaleString('en-US')} requests, ${share}% of all requests`,
                    text: 'Requests from crawlers, AI, scripts and checks, counted apart from people', url: `${urls.report}/traffic`, site: 'report', site_name: 'Report',
                    actor_subject: null, origin: 'system', label: 'Report', counts: { people: Number(t.bots) },
                    occurred_at: new Date(at).toISOString(), touch: true });
                await db.prepare("UPDATE feed_items SET stat = ? WHERE source_service = 'report' AND source_type = 'bots' AND source_id = ?")
                    .run(JSON.stringify({ at: new Date(at).toISOString(), facts: kinds }), `bots:${day}`);
                if (r.created) created++;
            }
        } catch (err) { log.warn && log.warn('[Feed sources] Report traffic:', err.message); }
        return created;
    }

    const SOURCES = [
        { name: 'community-activity', every: 2 * MINUTE, run: communityActivity },
        { name: 'site-feeds', every: 5 * MINUTE, run: async () => (await siteFeeds.run()).created },
        // What a site stops listing without saying so: a few rows a pass asked at their own page (404/410 removes them).
        { name: 'site-feeds-sweep', every: 5 * MINUTE, run: async () => (await siteFeeds.sweep()).removed },
        { name: 'today-events', every: 10 * MINUTE, run: todayEvents },
        { name: 'network-members', every: 60 * MINUTE, run: networkMembers },
        { name: 'quest-badges', every: 15 * MINUTE, run: questBadges },
        { name: 'play-achievements', every: 10 * MINUTE, run: playAchievements },
        { name: 'meme-entries', every: 10 * MINUTE, run: memeEntries },
        { name: 'public-pictures', every: 5 * MINUTE, run: publicPictures },
        { name: 'rundown-episodes', every: 10 * MINUTE, run: rundownEpisodes },
        { name: 'public-content', every: 3 * MINUTE, run: publicContent },
        { name: 'watched-together', every: 10 * MINUTE, run: watchedTogether },
        { name: 'ended-streams', every: 2 * MINUTE, run: endedStreams },
        { name: 'public-spaces', every: 10 * MINUTE, run: publicSpaces },
        // work-jobs (Work's /api/v1/jobs?limit=60, a different clock and without salary, restoring rows the site
        // feed dropped) is gone: Work publishes its own list at /api/v1/feed/public, read by site-feeds (Work #490).
        { name: 'deal-offers', every: 10 * MINUTE, run: dealOffers },
        { name: 'deal-pictures', every: 5 * MINUTE, run: dealPictures },
        { name: 'news-stories', every: 10 * MINUTE, run: newsStories },
        // blog-posts (Blog's RSS: no picture, the address as the id) is gone: Blog publishes its own list (12-11, site-feeds).
        { name: 'wiki-pages', every: 10 * MINUTE, run: wikiPages },
        { name: 'online-peak', every: 2 * MINUTE, run: samplePeak },
        { name: 'report-card', every: 30 * MINUTE, run: reportCard },
    ];

    async function remember(name, { nextRun, lastRun, error = null }) {
        await db.prepare(`INSERT INTO feed_source_runs (name, next_run_at, last_run_at, last_error) VALUES (?, ?, ?, ?)
            ON CONFLICT (name) DO UPDATE SET next_run_at = excluded.next_run_at, last_run_at = excluded.last_run_at, last_error = excluded.last_error`)
            .run(name, nextRun, lastRun, error);
    }

    /** Run every source due now (all with { force: true }). → [{ name, items } | { name, error }] */
    async function runOnce({ force = false } = {}) {
        if (running) return running;
        running = (async () => {
            const at = now();
            const states = new Map((await db.prepare('SELECT * FROM feed_source_runs').all()).map((s) => [s.name, s]));
            const out = [];
            for (const source of SOURCES) {
                const state = states.get(source.name);
                const asked = soon.delete(source.name);
                if (!force && !asked && state && state.next_run_at && Date.parse(state.next_run_at) > at) continue;
                try {
                    const items = await source.run();
                    await remember(source.name, { nextRun: new Date(at + source.every).toISOString(), lastRun: new Date(at).toISOString() });
                    out.push({ name: source.name, items });
                } catch (err) {
                    log.warn && log.warn(`[Feed sources] ${source.name}:`, err.message);
                    await remember(source.name, { nextRun: new Date(at + source.every).toISOString(), lastRun: new Date(at).toISOString(), error: String(err.message).slice(0, 300) });
                    out.push({ name: source.name, error: err.message });
                }
            }
            return out;
        })().finally(() => { running = null; });
        return await running;
    }

    function start() {
        if (timer) return;
        const tick = () => { runOnce().catch((err) => log.warn && log.warn('[Feed sources]:', err.message)); };
        timer = setInterval(tick, MINUTE);
        if (timer.unref) timer.unref();
        const first = setTimeout(tick, 5000);
        if (first.unref) first.unref();
        timer.first = first;
    }
    function stop() {
        if (timer) clearInterval(timer);
        if (timer && timer.first) clearTimeout(timer.first);
        timer = null;
    }
    async function status() {
        return { sources: SOURCES.map((s) => s.name), runs: await db.prepare('SELECT * FROM feed_source_runs ORDER BY name').all() };
    }

    return { heard, runOnce, start, stop, status, SOURCES: SOURCES.map((s) => s.name), communityActivity, todayEvents, networkMembers, questBadges, playAchievements, memeEntries, publicPictures, rundownEpisodes, publicContent, watchedTogether, endedStreams, publicSpaces, dealOffers, dealPictures, newsStories, blogPosts, wikiPages, reconcileWikiPages, samplePeak, reportCard };
}

module.exports = { createFeedSources };
