'use strict';

/**
 * GET /api/v1/feed — one feed for all of OpenVibe (feed.item@1).
 *
 *   GET /api/v1/feed?kind=&site=&q=&following=1&cursor=&limit=
 *   GET /api/v1/feed/search?q=&kind=&site=&kinds=&sites=&following=1&limit=   the same scope as the feed
 *   GET /api/v1/feed/examples
 *   GET /api/v1/feed/wall?limit=&cursor=          the menu's older wall, the same rows and ids
 *   GET /api/v1/feed/sites                        each site's live line ("79 new today", "3 live now"), kept 5 minutes
 *
 * Signed out returns public items only; signed in reads the person's follows (Following).
 * Every feed is chronological, with complete hour groups formed before pagination. A private or
 * follower-only item never reaches a signed-out answer, and never anyone but its author or a follower.
 * The menu asks the same handler through /api/frame/feed (server/frame/service.js); Community's
 * /api/v1/feed proxies it, so the menu and Pulse show the same ids.
 */
const express = require('express');
const store = require('./store');
const { cardOf, groupItem, searchExamples, wallItem } = require('./card');
const { createPictures } = require('./pictures');
const { createFeedSources } = require('./sources');
const { createEffects } = require('./effects');
const { createEventsPull } = require('./events');
const session = require('../auth/session');
const { couponOfferPage } = require('./coupon-offers');
const { ACTIVE: LEVELS_ACTIVE } = require('../levels/store');

const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const KINDS = ['post', 'pic', 'clip', 'video', 'live', 'stream', 'rundown', 'quest', 'member', 'chat', 'event', 'wiki', 'update', 'work', 'deal', 'news', 'report', 'poll', 'game', 'meme', 'paste', 'episode', 'space', 'avatar', 'banner', 'follow', 'site'];
const SITE_RE = /^[a-z0-9][a-z0-9:-]{0,39}$/;
// A cursor is [occurred_at, id] and, from 11-12, the bursts the pages before already showed ("deal|deals|2026-11-12T18"):
// the next page leaves their rows out, so a Deals poll is one card however many pages it spans.
const BURST_KEY = /^(deal|news|event|work)\|[a-z][a-z0-9-]{0,30}\|\d{4}-\d\d-\d\dT\d\d$/;
// A shown run's card id as a cursor key: g:deal:deals:2026-11-12T18 → deal|deals|2026-11-12T18; g:work:<hour> → work|work|<hour>.
const runKeyOf = (id) => {
    let m = /^g:(deal|news|event):([a-z][a-z0-9-]{0,30}):(\d{4}-\d\d-\d\dT\d\d)$/.exec(String(id || ''));
    if (m) return `${m[1]}|${m[2]}|${m[3]}`;
    m = /^g:work:(\d{4}-\d\d-\d\dT\d\d)$/.exec(String(id || ''));
    return m ? `work|work|${m[1]}` : null;
};
// And, from 11-20, the rows earlier pages showed below the cursor (a ranked page shows older cards ahead of newer ones,
// and the next page, which starts at the newest row not shown, met them again: 15 of the first 120 public cards were
// repeats). Row ids, the newest SEEN_MAX kept.
const SEEN_MAX = 60;
const encodeCursor = ([at, id], done = [], seen = []) => {
    const parts = [new Date(at).toISOString(), Number(id)];
    if (done.length || seen.length) parts.push(done.slice(0, 8));
    if (seen.length) parts.push(seen.slice(-SEEN_MAX));
    return Buffer.from(JSON.stringify(parts)).toString('base64url');
};
const decodeCursor = (v) => {
    if (!v || typeof v !== 'string' || v.length > 1600) return null;
    try {
        const [at, id, done, seen] = JSON.parse(Buffer.from(v, 'base64url').toString('utf8'));
        if (typeof at !== 'string' || !Number.isSafeInteger(id) || id <= 0) return null;
        const kept = Array.isArray(done) ? done.filter((k) => typeof k === 'string' && BURST_KEY.test(k)).slice(0, 8) : [];
        const rows = Array.isArray(seen) ? seen.filter((n) => Number.isSafeInteger(n) && n > 0).slice(-SEEN_MAX) : [];
        return Object.assign([at, id], { done: kept, seen: rows });
    } catch { return null; }
};
const burstsOf = (keys) => keys.map((k) => { const [kind, site, hour] = k.split('|'); return { kind, site, hour }; });
/**
 * The scope a caller asked for: a chip's singular kind or site, or a site's own Feed page's lists (kinds=live,video),
 * known values only, eight at most; a valid singular wins over its list, and a blank singular is the All chip. A
 * filter that was given but names nothing valid closes the answer (`closed`), never the wider feed, whatever the
 * other filter says (12-21: kind=nonsense or site=Not.A.Site beside a valid list answered the whole feed).
 *
 * Following keeps its three states apart: absent (`following: null`, the whole feed), an explicit off (`false`: a blank,
 * 0, false, no or off) and on (`true`: 1, true, yes or on). Anything else (following=maybe, a repeated following=1&
 * following=1) is not a choice of All: it closes the answer like an invalid chip (the review of #1596).
 */
const FOLLOWING_ON = /^(1|true|yes|on)$/i, FOLLOWING_OFF = /^(|0|false|no|off)$/i;
function scopeOf(query) {
    const given = (k) => Object.prototype.hasOwnProperty.call(query, k);
    // A repeated parameter (kind=a&kind=b) is not one value: it closes the answer rather than picking one.
    const one = (k) => (!given(k) ? '' : typeof query[k] === 'string' ? query[k].trim() : null);
    const list = (v, ok) => [...new Set(String(v || '').split(',').map((x) => x.trim()).filter(ok))].slice(0, 8);
    const kindAsked = one('kind'), siteAsked = one('site');
    const kind = kindAsked && KINDS.includes(kindAsked) ? kindAsked : '';
    const site = siteAsked && SITE_RE.test(siteAsked) ? siteAsked : '';
    const kinds = kind ? [] : list(query.kinds, (x) => KINDS.includes(x));
    const sites = site ? [] : list(query.sites, (x) => SITE_RE.test(x));
    const followingAsked = one('following');
    const following = !given('following') ? null
        : followingAsked !== null && FOLLOWING_ON.test(followingAsked) ? true
            : followingAsked !== null && FOLLOWING_OFF.test(followingAsked) ? false : undefined;
    const closed = kindAsked === null || siteAsked === null || (!!kindAsked && !kind) || (!!siteAsked && !site)
        || (!kind && given('kinds') && !kinds.length) || (!site && given('sites') && !sites.length)
        || following === undefined;
    return { kind, site, kinds, sites, following: following === undefined ? false : following, closed };
}
const problem = (res, status, code, detail) => res.status(status).json({ type: `https://openvibe.network/problems/${code}`, title: status === 401 ? 'Unauthorized' : 'Bad request', status, code, detail });

/** The person asking, when they carry a live session (Bearer or page cookie); never a service token. */
async function viewerOf(req, { db, publicKey, config }) {
    try {
        const token = session.sessionToken(req);
        if (!token) return null;
        const v = await session.verifySession(token, { db, publicKey, config });
        if (!v || !v.user) return null;
        return { id: v.user.id, subject: v.user.subject_id || null };
    } catch { return null; }
}

/**
 * The people the rows name, in one query: their name, their picture, their username (handle) and their
 * level (feed.item@1 1.1.0). The level is the one the leaderboard shows — person_levels.level, one for
 * a person who has no row yet — and null for a person who hides it from the leaderboard (the same rule
 * server/profile/card.js follows) or whose account the board leaves out (store ACTIVE).
 */
async function actorsFor(db, rows) {
    const subjects = [...new Set(rows.map((r) => r.actor_subject).filter((s) => /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(s || ''))))];
    if (!subjects.length) return new Map();
    const users = await db.prepare(`SELECT u.subject_id, u.display_name, u.username, u.avatar_url,
            COALESCE(l.level, 1) AS level, l.leaderboard, (${LEVELS_ACTIVE}) AS live
        FROM users u LEFT JOIN person_levels l ON l.user_id = u.id
        WHERE u.subject_id IN (${subjects.map(() => '?').join(', ')})`).all(...subjects);
    return new Map(users.map((u) => [u.subject_id, {
        name: u.display_name || u.username,
        avatar: u.avatar_url || null,
        handle: String(u.username || '').match(/^[A-Za-z0-9_.-]{1,40}$/) ? String(u.username) : null,
        // A person who hides their level from the leaderboard sends null; the level is never guessed. So does an
        // account the board and levels/batch leave out (erased, folded, banned or a guest): an erased tombstone has no
        // Levels row left, and must not read as a live person at level 1.
        level: u.leaderboard === false || !u.live ? null : Math.min(1000, Math.max(1, Number(u.level) || 1)),
    }]));
}

function createFeedApi({ db, config = {}, privateKey = null, issuer = null, publicKey = '', selfToken = null, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, presence = null, startCollectors = true } = {}) {
    const router = express.Router();
    const mediaSelfToken = typeof selfToken === 'function' ? selfToken : (privateKey && issuer ? require('../identity/self-token').createSelfTokens({ privateKey, issuer }) : null);
    const sources = createFeedSources({ db, config, fetchImpl, now, log, presence, selfToken: mediaSelfToken });
    const events = createEventsPull({ db, eventsUrl: config.eventsInternalUrl, privateKey, issuer, fetchImpl, log, now });
    // The name effect a person wears (actor.fx): asked of OpenVibe.Inventory by the feed's own server,
    // so no site needs Inventory in its connect-src. Inventory down leaves the cards without one.
    const effects = createEffects({ baseUrl: (config.feed && config.feed.inventoryUrl) || '', fetchImpl, now });
    // A store's picture (Deals) on an address every site's img-src allows: Network's (server/feed/pictures.js).
    const pictures = createPictures({ privateKey, baseUrl: config.baseUrl || issuer || 'https://openvibe.network', now });
    let started = false;
    const daysAgo = (n) => new Date(now() - n * 86400000).toISOString();
    // A scoped read (a site's own Feed page, a chip, Following, a search): 60 days of every row, and back a year the rows
    // their site's latest whole read still answers for (store.listItems `reach`, feed_source_spans). An older row no read
    // reaches can be a thing its site has since hidden or deleted (the review of #1684: Community's collector removes
    // only within 30 days, a site's list without `withdrawn` only back to its oldest item), so it stays out.
    const scopedWindow = () => ({ since: daysAgo(60), reach: daysAgo(365) });
    const handleCouponOffers = couponOfferPage({ db });
    // An answer that can be the person's own (their follows, a follower-only item, their likes, their 401) is never kept
    // by a shared cache: a Bearer, the page's session cookie (viewerOf reads both) or any Following selector makes it
    // private, no-store (the review of #1596: a cookie-signed search or feed went out public, max-age=30).
    const personal = (req) => !!req.get('authorization')
        || !!(req.cookies && req.cookies.ov_token) || /(?:^|;\s*)ov_token=/.test(String(req.get('cookie') || ''))
        || Object.prototype.hasOwnProperty.call(req.query || {}, 'following');
    const headers = (req, res) => {
        res.set({
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'Authorization',
            Vary: 'Authorization, Cookie',
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': personal(req) ? 'private, no-store' : 'public, max-age=30',
        });
    };

    async function page(req, { wall = false, groupId = null } = {}) {
        const { kind, site, kinds, sites, following: followingAsked, closed } = scopeOf(req.query);
        const following = followingAsked === true;
        const q = clean(req.query.q, 80);
        const want = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 40);
        const viewer = await viewerOf(req, { db, publicKey, config });
        if (following && !viewer) return { error: 'sign_in' };
        if (closed) return { items: [], next_cursor: null };
        const followed = viewer?.subject ? await store.followedSubjects(db, viewer.subject) : [];
        const before = decodeCursor(String(req.query.cursor || ''));
        const general = !kind && !site && !kinds.length && !sites.length && !q && !following;
        const read = await store.listItems(db, { kind, site, kinds, sites, q, followed, following, before,
            viewerSubject: viewer?.subject, limit: want, ...(general ? { since: daysAgo(60) } : scopedWindow()),
            grouped: !groupId, groupId });
        const actors = await actorsFor(db, read.rows);
        // The name effect each of them wears: one Inventory read for the page, kept a minute.
        const tokens = await effects.effects([...actors.keys()]);
        for (const [subject, actor] of actors) {
            const token = tokens.get(subject);
            if (token) actor.fx = token;
        }
        let cards = read.rows.map((r) => cardOf(r, actors.get(r.actor_subject) || null));
        // The one view store (Media) and the item reactions' likes (Community): counts.views and counts.engaged for
        // every card, counts.likes and liked too, batched, and only here — an outage leaves the source's own counts.
        // The person's Bearer goes to Community as the Frame's comment proxy sends it (never a cookie). The feed.item@1
        // schema has no ref field, so the ref is built beside the cards, never added to one.
        // The person's token for Community: the request's Bearer as sent, or none (signed out).
        const auth = /^Bearer [A-Za-z0-9._~+/=-]{10,4096}$/.test(String(req.get('authorization') || '')) ? req.get('authorization') : '';
        try {
            const held = cards.map((card, i) => ({
                counts: card.counts,
                ref: { service: read.rows[i].source_service, kind: read.rows[i].source_type, id: String(read.rows[i].source_id),
                    ...(read.rows[i].actor_subject ? { creator: String(read.rows[i].actor_subject) } : {}) },
            }));
            await require('../views/counts').attachCounts(held, { auth, viewerSubject: auth && viewer ? viewer.subject : null, selfToken: mediaSelfToken, timeoutMs: 200 });
            held.forEach((h, i) => {
                cards[i].counts = h.counts;
                if (h.liked === true) cards[i].liked = true;
            });
        } catch { /* a card without a count */ }

        const words = { wiki: 'pages', news: 'briefs and stories', update: 'posts', pic: 'pictures', clip: 'clips', video: 'videos', quest: 'achievements', deal: 'deals', work: 'jobs', event: 'events' };
        cards = cards.map((card, i) => {
            const row = read.rows[i];
            if (Number(row.group_count) <= 2 || !row.group_rows) return card;
            const members = typeof row.group_rows === 'string' ? JSON.parse(row.group_rows) : row.group_rows;
            const params = new URLSearchParams();
            for (const key of ['kind', 'site', 'kinds', 'sites', 'q', 'following']) if (typeof req.query[key] === 'string') params.set(key, req.query[key]);
            const url = `https://openvibe.network/api/v1/feed/groups/${row.id}${params.size ? '?' + params : ''}`;
            delete card.liked;
            return { ...card, id: `g:items:${row.id}`, counts: { people: Number(row.group_count) }, title: `${row.group_count} ${words[card.kind] || 'items'} ${row.actor_subject ? 'by ' + (card.actor?.name || row.actor_name || 'one author') : 'in OpenVibe.' + (row.site_name || row.site)}`,
                url, media: null, text: '',
                group: { count: Number(row.group_count), items: members.map((r) => {
                    const c = cardOf(r, actors.get(r.actor_subject) || null);
                    return groupItem(c);
                }) } };
        });
        const groups = cards.filter((card) => card.id.startsWith('g:items:'));
        if (groups.length) {
            try {
                const held = groups.map((card) => ({ ref: { service: 'feed', kind: 'group', id: card.id.slice(2) }, counts: {} }));
                await require('../views/counts').attachCounts(held, { selfToken: mediaSelfToken, timeoutMs: 200 });
                held.forEach((h, i) => { if (h.counts.views != null) groups[i].counts.views = h.counts.views; });
            } catch { /* Groups never borrow one member's views or reactions. */ }
        }
        const edge = read.rows.at(-1);
        const next = read.hasMore && edge ? encodeCursor([edge.occurred_at, edge.id]) : null;
        const items = cards.map(pictures.card);
        return { items: wall ? items.map(wallItem) : items, next_cursor: next };
    }

    router.get('/groups/:id', async (req, res, next) => {
        try {
            if (!/^[1-9][0-9]{0,15}$/.test(req.params.id)) return res.sendStatus(404);
            const out = await page(req, { groupId: Number(req.params.id) });
            if (out.error) return res.status(401).send('Sign in to see this group.');
            const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
            const params = new URLSearchParams(req.query);
            if (out.next_cursor) params.set('cursor', out.next_cursor);
            const body = `<main style="max-width:760px;margin:auto;padding:24px;overflow-wrap:anywhere"><h1>Feed group</h1>${out.items.length ? '<ul>' + out.items.map((c) => `<li style="margin:20px 0"><a style="display:inline-flex;align-items:center;min-height:44px" href="${esc(c.url)}">${esc(c.title)}</a><p>${esc(c.text)}</p><time>${esc(c.at)}</time></li>`).join('') + '</ul>' : '<p>No items are available in this group.</p>'}${out.next_cursor ? `<a style="display:inline-flex;align-items:center;min-height:44px" href="?${esc(params)}">More items</a>` : ''}</main>`;
            res.set('Cache-Control', 'private, no-store').type('html').send(require('openvibe-shared/shell').page({ name: 'network', service: 'network', title: 'Feed group', robots: 'noindex, nofollow', body }));
        } catch (err) { next(err); }
    });

    async function apiPage(req, res, opts) {
        headers(req, res);
        const out = await page(req, opts);
        if (out.error === 'sign_in') return problem(res, 401, 'feed.sign_in_required', 'Sign in to see the people you follow');
        return res.json(out);
    }

    const handleFeed = (req, res, next) => apiPage(req, res).catch(next);
    const handleWall = (req, res, next) => apiPage(req, res, { wall: true }).catch(next);
    const handleExamples = async (req, res, next) => {
        try {
            headers(req, res);
            const read = await store.listItems(db, { limit: 100, since: new Date(now() - 7 * 86400000).toISOString() });
            const actors = await actorsFor(db, read.rows);
            res.json({ examples: searchExamples(read.rows.map((r) => cardOf(r, actors.get(r.actor_subject) || null))) });
        } catch (err) { next(err); }
    };
    /**
     * Each site's live line for the card heads (plan §AB.46; the owner, 11-14: "needs more metrics"): what is new there
     * in the last day, or who is live now, counted from this feed's own public rows (no request to any site), and the
     * site's page to open. Kept five minutes; anyone may read it (counts only, never who).
     */
    const SITE_LINES = [
        // [site, source_service, source_type, noun (one, many), page]
        ['deals', 'deals', 'offer', ['new deal', 'new deals'], 'https://openvibe.deals/new'],
        ['work', 'work', 'job', ['new job', 'new jobs'], 'https://openvibe.work/jobs'],
        ['news', 'news', null, ['story', 'stories'], 'https://openvibe.news/'],
        ['pics', 'pics', null, ['new photo', 'new photos'], 'https://openvibe.pics/'],
        ['meme', 'meme', null, ['new meme', 'new memes'], 'https://openvibe.meme/'],
        ['community', 'community', null, ['new post', 'new posts'], 'https://openvibe.community/pulse'],
        ['wiki', 'wiki', null, ['page changed', 'pages changed'], 'https://openvibe.wiki/recent'],
        ['blog', 'blog', null, ['new post', 'new posts'], 'https://openvibe.blog/'],
    ];
    let sitesKept = null;
    async function siteLines() {
        if (sitesKept && now() - sitesKept.at < 5 * 60000) return sitesKept.data;
        const since = new Date(now() - 86400000).toISOString();
        const rows = await db.prepare(`SELECT source_service, source_type, count(*) AS n FROM feed_items
            WHERE visibility = 'public' AND occurred_at >= ? GROUP BY source_service, source_type`).all(since);
        const count = (service, type) => rows.filter((r) => r.source_service === service && (!type || r.source_type === type)).reduce((a, r) => a + Number(r.n || 0), 0);
        const sites = {};
        const on = await db.prepare("SELECT count(*) AS n FROM feed_items WHERE source_service = 'live' AND source_type = 'stream' AND live_now = true AND visibility = 'public'").get();
        const live = Number(on && on.n) || 0;
        const recordings = count('live', 'recording');
        if (live > 0) sites.live = { line: `${live.toLocaleString('en-US')} live now`, url: 'https://openvibe.live/' };
        else if (recordings > 0) sites.live = { line: `${recordings.toLocaleString('en-US')} ${recordings === 1 ? 'recording' : 'recordings'} today`, url: 'https://openvibe.video/' };
        for (const [site, service, type, [one, many], url] of SITE_LINES) {
            const n = count(service, type);
            if (n > 0) sites[site] = { line: `${n.toLocaleString('en-US')} ${n === 1 ? one : many} today`, url };
        }
        sitesKept = { at: now(), data: sites };
        return sites;
    }
    const handleSites = async (req, res, next) => {
        try {
            const sites = await siteLines();
            res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' }).json({ sites });
        } catch (err) { next(err); }
    };
    const handleSearch = async (req, res, next) => {
        try {
            headers(req, res);
            const q = clean(req.query.q, 80);
            if (!q) return problem(res, 400, 'feed.search_required', 'Enter a search term');
            await apiPage(req, res);
        } catch (err) { next(err); }
    };
    router.get('/', handleFeed);
    router.get('/wall', handleWall);
    router.get('/examples', handleExamples);
    router.get('/sites', handleSites);
    router.get('/search', handleSearch);
    router.get('/picture', (req, res, next) => pictures.handle(req, res).catch(next));
    // GET /api/v1/feed/items/ref?service=&type=&id= (12-11): one public item by its source, as a card, for Community's
    // forum (the Around OpenVibe board shows an item's title, picture and link over its thread). 404 for anything not
    // public. Public, cached a minute.
    router.get('/items/ref', async (req, res, next) => {
        try {
            const service = String(req.query.service || ''), type = String(req.query.type || ''), id = String(req.query.id || '');
            res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8' });
            if (!/^[a-z][a-z0-9-]{0,39}$/.test(service) || !/^[a-z][a-z0-9_-]{0,39}$/.test(type) || !/^[A-Za-z0-9._:~/-]{1,300}$/.test(id)) {
                return res.status(400).send('{"error":"service, type and id","code":"feed.ref_invalid"}');
            }
            const row = await db.prepare(`SELECT ${store.COLUMNS} FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ? AND visibility = 'public' LIMIT 1`)
                .get(service, type, id);
            if (!row) { res.set('Cache-Control', 'public, max-age=60'); return res.status(404).send('{"error":"No such public item","code":"feed.not_found"}'); }
            const card = cardOf(row, null);
            res.set('Cache-Control', 'public, max-age=60');
            return res.json({ item: { id: card.id, title: card.title, url: card.url, site: card.site, site_name: card.site_name, kind: card.kind,
                picture: card.media && card.media.thumb ? card.media.thumb : null, by: row.actor_name || null, at: card.at } });
        } catch (err) { return next(err); }
    });
    // 11-14: the cards a person saw, as views in Media's one store (feed/views-beacon.js); a beacon, so text/plain is read too.
    router.post('/views', express.json({ limit: '8kb' }), express.text({ type: 'text/plain', limit: '8kb' }), require('./views-beacon').handler());
    router.options('*', (req, res) => {
        res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '600' });
        res.status(204).end();
    });

    function start() {
        if (started || !startCollectors) return;
        started = true;
        sources.start();
        events.start();
    }
    function stop() { sources.stop(); events.stop(); }

    return { router, page, handleFeed, handleWall, handleSearch, handleExamples, handleSites, handleCouponOffers, start, stop, sources, events, viewerOf, pictures };
}

module.exports = { createFeedApi, viewerOf, actorsFor, encodeCursor, decodeCursor, scopeOf, KINDS };
