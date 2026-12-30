'use strict';

/**
 * GET /api/v1/feed — one feed for all of OpenVibe (feed.item@1).
 *
 *   GET /api/v1/feed?kind=&site=&q=&following=1&cursor=&limit=
 *   GET /api/v1/feed/search?q=&kind=&site=&kinds=&sites=&following=1&limit=   the same scope as the feed
 *   GET /api/v1/feed/examples
 *   GET /api/v1/feed/wall?limit=&cursor=          the menu's older wall, the same rows and ids
 *   GET /api/v1/feed/sites                        each site's live line ("79 new today", "3 live now"), kept 5 minutes
 *   GET /api/v1/feed/badges/quests/:id.svg         a square public Quest emblem, from its configured origin
 *
 * Signed out returns public items only; signed in reads the person's follows (Following) and ranks
 * For you by follows, what they open (Network's cross-site history) and freshness. A private or
 * follower-only item never reaches a signed-out answer, and never anyone but its author or a follower.
 * The menu asks the same handler through /api/frame/feed (server/frame/service.js); Community's
 * /api/v1/feed proxies it, so the menu and Pulse show the same ids.
 */
const express = require('express');
const store = require('./store');
const { isAchievementRef } = require('./achievement-contract');
const { cardOf, oneCardPerPage, oneCardPerThing, foldWatched, foldRestarts, foldEpisodes, foldCards, rankCards, spreadCards, wallItem, bulkId, couponsRun, BULK_WORD, RUN_PAGE } = require('./card');
const { searchExamples, viewerLanguages } = require('./examples');
const { createPictures } = require('./pictures');
const { createQuestBadges } = require('./quest-badges');
const { createFeedSources } = require('./sources');
const peopleCounts = require('../frame/people-counts');
const { createEffects } = require('./effects');
const { createEventsPull } = require('./events');
const session = require('../auth/session');
const { couponOfferPage, couponRunUrl, couponOfferMatches } = require('./coupon-offers');
const { ACTIVE: LEVELS_ACTIVE } = require('../levels/store');
const alikeContract = require('./alike-contract');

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
// And, from 12-28, the keys of pastes alike earlier pages showed as one card (store.listItems foldAlike): the next pages
// leave the rest of those keys out while they still have rows below.
const SEEN_MAX = 60;
const encodeCursor = ([at, id], done = [], seen = [], alike = []) => {
    const parts = [new Date(at).toISOString(), Number(id)];
    if (done.length || seen.length || alike.length) parts.push(done.slice(0, 8));
    if (seen.length || alike.length) parts.push(seen.slice(-SEEN_MAX));
    if (alike.length) parts.push(alike.slice(-store.ALIKE_SHOWN_MAX));
    return Buffer.from(JSON.stringify(parts)).toString('base64url');
};
const decodeCursor = (v) => {
    if (!v || typeof v !== 'string' || v.length > 2400) return null;
    try {
        const [at, id, done, seen, alike] = JSON.parse(Buffer.from(v, 'base64url').toString('utf8'));
        if (typeof at !== 'string' || !Number.isSafeInteger(id) || id <= 0) return null;
        const kept = Array.isArray(done) ? done.filter((k) => typeof k === 'string' && BURST_KEY.test(k)).slice(0, 8) : [];
        const rows = Array.isArray(seen) ? seen.filter((n) => Number.isSafeInteger(n) && n > 0).slice(-SEEN_MAX) : [];
        const keys = Array.isArray(alike) ? alike.filter((k) => typeof k === 'string' && alikeContract.ALIKE_KEY.test(k)).slice(-store.ALIKE_SHOWN_MAX) : [];
        return Object.assign([at, id], { done: kept, seen: rows, alike: keys });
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

function createFeedApi({ db, config = {}, privateKey = null, issuer = null, publicKey = '', selfToken = null, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, presence = null, people = null, startCollectors = true, notifications = null } = {}) {
    // Production avatar checks use Media's origin, not a cached public image URL.
    const avatarFetch = fetchImpl === globalThis.fetch ? undefined : fetchImpl;
    // `checked`: the request's Media answers (server/profile/pictures.js), so this second pass re-reads only the database.
    async function currentAvatars(cards, rows, checked) {
        const publication = require('../profile/pictures');
        const live = await publication.filterVisible(db, rows.filter(publication.isAvatar), avatarFetch, checked);
        const ids = new Set(live.map((r) => `f:network:avatar:${r.source_id}`));
        return cards.filter((c) => !String(c.id).startsWith('f:network:avatar:') || ids.has(c.id));
    }
    const mediaSelfToken = typeof selfToken === 'function' ? selfToken : (privateKey && issuer ? require('../identity/self-token').createSelfTokens({ privateKey, issuer }) : null);
    // Topic alerts at publish time (R1220-0931-3): the caller's notification service (server/index.js passes its
    // instance), else this feed's own over the same db. That one is made on the first alert, not here: the service
    // prepares its statements when built, and a feed that never alerts (a route test's stand-in db) must not need them.
    let own = null;
    const ownNotifications = () => own || (own = new (require('../notifications/notification-service').NotificationService)(db));
    const notify = notifications || {
        create: (...args) => ownNotifications().create(...args),
        fromBlockedActor: (...args) => ownNotifications().fromBlockedActor(...args),
    };
    const counts = people || (presence && typeof presence.snapshot === 'function' ? peopleCounts.createPeopleCounts({ db, seen: presence, now }) : null);
    const sources = createFeedSources({ db, config, fetchImpl, now, log, presence, notifications: notify, selfToken: mediaSelfToken, people: counts });
    // Today's two Report cards say how many people are here now and today. Their row is written every half hour, so the
    // read puts this minute's numbers in them (the footer's and the menu's): true when a card carries them. A reading that
    // failed leaves the card as written. A where row from before this change (no stat.people) waits for its next write.
    async function currentPeople(cards, rows) {
        const day = new Date(now()).toISOString().slice(0, 10);
        const ours = cards.map((card, i) => [card, rows[i]]).filter(([, r]) => r && r.source_service === 'report'
            && (r.source_type === 'peak' || r.source_type === 'where') && r.source_id === `${r.source_type}:${day}`);
        if (!ours.length || !counts) return false;
        const c = await counts.read(now());
        let fresh = false;
        for (const [card, row] of ours) {
            let stat = row.stat;
            try { stat = typeof stat === 'string' ? JSON.parse(stat) : stat; } catch { stat = null; }
            stat = stat && typeof stat === 'object' ? stat : {};
            const others = ((card.stat && card.stat.facts) || []).filter((f) => f.label !== peopleCounts.WORDS.today && f.label !== peopleCounts.WORDS.signed_in);
            if (row.source_type === 'peak' && c.today && c.today.peak > 0) {
                card.title = peopleCounts.peakTitle(c.today.peak);
                card.counts = { ...card.counts, people: c.today.peak };
                card.stat = { ...(c.today.peak_at ? { at: c.today.peak_at } : {}), facts: [...peopleCounts.todayFacts(c.today), ...others].slice(0, 6) };
                fresh = true;
            } else if (row.source_type === 'where' && c.here_now && stat.people) {
                const bots = Number.isSafeInteger(stat.bots) && stat.bots >= 0 ? stat.bots : null;
                const where = peopleCounts.whereOf(c.here_now);
                card.title = peopleCounts.whereTitle({ online: c.here_now.n, bots, sites: where.sites });
                card.counts = { ...card.counts, people: c.here_now.n + (bots || 0) };
                card.stat = { at: c.at, facts: where.facts };
                fresh = true;
            }
        }
        return fresh;
    }
    const events = createEventsPull({ db, eventsUrl: config.eventsInternalUrl, privateKey, issuer, fetchImpl, log, now, notifications: notify, onDocument: (news) => sources.heard(news) });
    // The name effect a person wears (actor.fx): asked of OpenVibe.Inventory by the feed's own server,
    // so no site needs Inventory in its connect-src. Inventory down leaves the cards without one.
    const effects = createEffects({ baseUrl: (config.feed && config.feed.inventoryUrl) || '', fetchImpl, now });
    // A store's picture (Deals) on an address every site's img-src allows: Network's (server/feed/pictures.js).
    const pictures = createPictures({ privateKey, baseUrl: config.baseUrl || issuer || 'https://openvibe.network', now });
    const questBadges = createQuestBadges({ questUrl: config.feed?.questUrl, fetchImpl });
    let started = false;
    const daysAgo = (n) => new Date(now() - n * 86400000).toISOString();
    // A scoped read (a site's own Feed page, a chip, Following, a search): 60 days of every row, and back a year the rows
    // their site's latest whole read still answers for (store.listItems `reach`, feed_source_spans). An older row no read
    // reaches can be a thing its site has since hidden or deleted (the review of #1684: Community's collector removes
    // only within 30 days, a site's list without `withdrawn` only back to its oldest item), so it stays out.
    const scopedWindow = () => ({ since: daysAgo(60), reach: daysAgo(365) });
    const handleCouponOffers = couponOfferPage({ db });
    async function finishCouponRun(card, { hour }, q) {
        let count = card.group ? card.group.count : 1;
        try { count = Math.max(count, await store.countCouponOffers(db, { hour, q })); } catch { /* the known count */ }
        if (count < 2) return; // a real singleton keeps its own terms and link
        if (!card.group) {
            // The read met one offer of this hour (newer rows filled the rest of it, or a page ended there), but the hour
            // holds more: the hour's own group, from its first page of matching offers, in this card's place in time.
            let run = null;
            try {
                const { rows } = await store.listCouponOffers(db, { hour, q });
                [run] = rows.length > 1 ? foldCards(rows.map((r) => cardOf(r, null)), now()) : [];
            } catch { /* the one offer read */ }
            const one = { ...card };
            for (const key of Object.keys(card)) delete card[key];
            if (run && run.group) {
                delete run.bulk;
                Object.assign(card, run, { at: one.at });
            } else {
                Object.assign(card, one, {
                    id: bulkId('deal', 'coupons', hour), url: RUN_PAGE.coupons, text: '', media: null,
                    group: { count, items: [{ id: one.id, url: one.url, title: one.title, media: one.media }] },
                });
            }
        }
        card.group.count = count;
        card.counts = { ...card.counts, people: count };
        card.title = `${count.toLocaleString('en-US')} new deals this hour`;
        if (count > card.group.items.length) card.url = couponRunUrl({ hour, q });
    }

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
    // A signed-out answer that may carry a shared profile picture is never kept either: the owner's opt-out, a private
    // profile, a new picture or a Media takedown withdraws it at once (#1836), so no shared cache may hold it 30 seconds.
    const avatarAnswer = (req, res, rows) => {
        if (!personal(req) && rows.some(require('../profile/pictures').isAvatar)) res.set('Cache-Control', 'no-store');
    };

    async function page(req, { wall = false, res = null } = {}) {
        const { kind, site, kinds, sites, following: followingAsked, closed } = scopeOf(req.query);
        const following = followingAsked === true;
        const q = clean(req.query.q, 80);
        const want = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 40);
        const viewer = await viewerOf(req, { db, publicKey, config });
        if (following && !viewer) return { error: 'sign_in' };
        // A filter that was given but names nothing valid answers nothing, never the wider feed (scopeOf), and so does a
        // malformed Following selector. After the sign-in check, so a signed-out Following stays 401.
        if (closed) return { items: [], next_cursor: null };
        const followed = viewer && viewer.subject ? await store.followedSubjects(db, viewer.subject) : [];
        const before = decodeCursor(String(req.query.cursor || ''));
        // Pastes alike as one card (Community #819), once the pinned feed.item@1 can say so (alike-contract.js). Not for
        // words searched (each match is its own answer), ?all=1 (every row, e.g. the site filter Community) nor the wall
        // (its items have no field to say "more like this").
        const all = /^(1|true|yes|on)$/i.test(typeof req.query.all === 'string' ? req.query.all : '');
        const foldAlike = alikeContract.cardsKnown && !q && !all && !wall;
        const ownOrFollowed = new Set([...(viewer && viewer.subject ? [viewer.subject] : []), ...followed]);
        const foldsAlike = (r) => foldAlike && !!r.alike_key && !(r.actor_subject && ownOrFollowed.has(r.actor_subject));

        // The general feed (no kind, site, search or Following) reads people's things apart from the runs sources post with
        // no person (store.RUN_KINDS), and adds the newest one or two of those below.
        const general = !kind && !site && !kinds.length && !sites.length && !q && !following;
        // Every page reads 60 days. A scoped one (a site's own Feed page, a chip, Following, words) reaches back a year too,
        // as search does, for the rows their site's latest read still answers for (scopedWindow): a quiet site's things
        // are older than 60 days (12-22: Tips' two goals from August and Inventory's 50 items from October were stored,
        // yet ?site=tips and ?site=inventory answered nothing at all).
        const base = {
            kind, site, kinds, sites, q, followed, following, before, viewerSubject: viewer && viewer.subject,
            limit: Math.min(400, want * 6 + 40), ...(general ? { since: daysAgo(60) } : scopedWindow()), runsApart: general,
            foldAlike, alikeShown: before ? before.alike || [] : [],
        };
        const skip = before ? burstsOf(before.done || []) : [];
        let read = await store.listItems(db, { ...base, skipBursts: skip });
        // Past the bursts (2026-11-20: 397 of the newest 401 public rows were Deals polls, so every page, signed in or
        // not, read nothing else and folded to five cards). When the rows read fold to fewer things than the page needs,
        // read the same window again with those bursts left out (listItems leaves out up to eight), at most three times.
        // The bursts still show, as their one card each; everything else below them now shows too.
        const hourOf = (r) => (r.occurred_at ? new Date(r.occurred_at).toISOString().slice(0, 13) : '');
        const burstKey = (r) => (!r.actor_subject && BULK_WORD[r.kind] ? `${r.kind}|${r.site}|${hourOf(r)}` : null);
        for (let more = 0; more < 3 && read.hasMore; more++) {
            const things = new Set(read.rows.map((r) => burstKey(r) || `${r.source_service}:${r.source_type}:${r.source_id}`)).size;
            if (things >= want + 4) break;
            const skipped = new Set(skip.map((b) => `${b.kind}|${b.site}|${b.hour}`));
            const found = [...new Set(read.rows.map(burstKey).filter((k) => k && !skipped.has(k)))];
            if (!found.length || skip.length + found.length > 8) break;
            skip.push(...burstsOf(found));
            const again = await store.listItems(db, { ...base, skipBursts: skip });
            const had = new Set(read.rows.map((r) => r.id));
            const rows = read.rows.concat(again.rows.filter((r) => !had.has(r.id)));
            rows.sort((x, y) => (new Date(y.occurred_at) - new Date(x.occurred_at)) || (Number(y.id) - Number(x.id)));
            read = { rows, hasMore: again.hasMore };
        }
        // Rows an earlier page showed are left out (they ride in the cursor until the pages pass them).
        const seenBefore = new Set(before ? before.seen || [] : []);
        const metSeen = seenBefore.size ? read.rows.filter((r) => seenBefore.has(Number(r.id))) : [];
        if (metSeen.length) read = { ...read, rows: read.rows.filter((r) => !seenBefore.has(Number(r.id))) };
        const checked = new Map();
        read.rows = await require('../profile/pictures').filterVisible(db, read.rows, avatarFetch, checked);
        if (res) avatarAnswer(req, res, read.rows);
        const actors = await actorsFor(db, read.rows);
        // The name effect each of them wears: one Inventory read for the page, kept a minute.
        const tokens = await effects.effects([...actors.keys()]);
        for (const [subject, actor] of actors) {
            const token = tokens.get(subject);
            if (token) actor.fx = token;
        }
        let cards = read.rows.map((r) => cardOf(r, actors.get(r.actor_subject) || null));
        // A page with this minute's people numbers is kept no longer than the minute (frame/people-counts.js).
        if (await currentPeople(cards, read.rows) && res && res.get('Cache-Control') === 'public, max-age=30') {
            res.set('Cache-Control', `public, max-age=${Math.min(30, peopleCounts.secondsLeft(now()))}`);
        }
        // One card per page of a site (12-11): a post's publish event and its public-content read are one card. The rows
        // keep their places for paging; only the cards fold.
        const onePerPage = new Set(oneCardPerPage(cards));
        const keepIdx = cards.map((c, i) => (onePerPage.has(c) ? i : -1)).filter((i) => i >= 0);
        if (keepIdx.length !== cards.length) { read.rows = keepIdx.map((i) => read.rows[i]); cards = keepIdx.map((i) => cards[i]); }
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
        if (q) cards = cards.filter((c) => couponOfferMatches(c, q, now()));
        const folded = new Map();   // a watched card → the recording that took it (foldWatched)
        cards = foldCards(foldEpisodes(foldRestarts(foldWatched(oneCardPerThing(cards), folded), folded), folded), now());
        // The newest paste of a key is the card of them all: "N more like this", opening Community's list of them.
        // Community's count already is how many more beside the newest (its activity/service.js, pastes/alike.js:
        // thirteen alike → count 12), so it is the card's number as it is. The store folds the rest behind any mark, so
        // any count the collector keeps (markOf: 1 or more) says so on the card.
        const alikeRows = new Map();
        for (const r of read.rows) if (foldsAlike(r)) alikeRows.set(`f:${r.source_service}:${r.source_type}:${r.source_id}`, r);
        for (const c of cards) {
            const r = !c.group && alikeRows.get(c.id);
            const more = r ? Number(r.alike_count) : NaN;
            if (!r || !Number.isSafeInteger(more) || more < 1) continue;
            c.more_alike = more;
            c.alike_url = alikeContract.alikeUrl(r.alike_key);
        }
        // A page is a stretch of time, newest first (11-23, the owner: "Timestamps are still screwed up all over in the
        // feed": the menu drew Friday's cards, then "6 min ago", then Saturday's). A page used to keep the best-ranked cards
        // of what it read, and the next began at the newest card it left out, so every later page went back up to minutes
        // ago under older day lines. Now a page is the newest `want` cards below its cursor, and the next page starts
        // below its oldest. Nothing is left out to keep a page varied (a per-site cap of three dropped 213 of 242 Live
        // cards in a month, measured the same day): the folds above (a person's watched stream, episodes, runs of a kind)
        // and the menu's (back-to-back streams, the day's Report numbers, the same achievement by several people) keep it
        // varied. What is live now leads the first page whenever it started; later pages leave it out.
        const stamp = (c) => Date.parse(c.at || '') || 0;
        const newestFirst = (a, b) => (stamp(b) - stamp(a)) || String(a.id).localeCompare(String(b.id));
        const liveNow = (c) => c.kind === 'live' && c.live_now === true;
        cards.sort(newestFirst);
        const lead = before ? [] : cards.filter(liveNow);
        const kept = cards.filter((c) => !liveNow(c)).slice(0, want);
        const full = kept.length >= want;
        // The general feed's runs (2026-11-20): the newest Math.round(want / 10) (at least one) in the stretch this page
        // covers, from its top (the cursor, or now) down to its oldest card (or the read's end when there is more), one card
        // each, counted whole, in their place in time. The ones an earlier page showed ride in the cursor.
        if (general) {
            const lastRead = read.rows.length ? Date.parse(read.rows[read.rows.length - 1].occurred_at) : NaN;
            const from = full ? stamp(kept[kept.length - 1]) : (read.hasMore && Number.isFinite(lastRead) ? lastRead : Date.parse(base.since));
            try {
                const runs = await store.listRuns(db, { from, to: before ? Date.parse(before[0]) : null, skip, limit: Math.max(1, Math.round(want / 10)) });
                // A run's card takes its hour's newest row's time, which can be after this page's top (the hour began before
                // the cursor): that one belonged to the page above, and here it would sit above newer cards (production, 11-23:
                // "61 new deals" at 12:50 under a page that began at 12:38).
                const top = before ? Date.parse(before[0]) : Infinity;
                for (const run of runs) {
                    for (const c of foldCards((await store.runRows(db, run)).map((r) => cardOf(r, null)), now())) {
                        if (stamp(c) > top) continue;
                        // A run of jobs counts the whole hour, not the rows drawn (deals, news and events are counted below).
                        if (/^g:work:/.test(String(c.id || '')) && c.group && run.n > c.group.count) {
                            c.title = `${run.n.toLocaleString('en-US')} new jobs this hour`;
                            c.group.count = run.n;
                            c.counts = { ...c.counts, people: run.n };
                        }
                        kept.push(c);
                    }
                }
            } catch { /* people's things alone */ }
            kept.sort(newestFirst);
        }
        // A burst's card counts the whole hour, not just the rows this page read (11-12: three "112 new deals").
        for (const card of [...lead, ...kept].filter((c) => c.bulk)) {
            const b = card.bulk;
            delete card.bulk;
            if (couponsRun(b.kind, b.site)) { await finishCouponRun(card, b, q); continue; }
            let n = card.group ? card.group.count : 1;
            try { n = Math.max(n, await store.countBulk(db, b)); } catch { /* the page's own count */ }
            if (n < 2) continue;
            if (!card.group) card.group = { count: n, items: [{ id: card.id, url: card.url, title: card.title, media: card.media }] };
            // A run of deals shows each one's picture in its rows; one product's picture over "321 new deals" says nothing.
            card.media = null;
            if (RUN_PAGE[b.site]) card.url = RUN_PAGE[b.site];   // the site's list of new ones (plan §AB.46)
            card.id = bulkId(b.kind, b.site, b.hour);
            card.title = `${n.toLocaleString('en-US')} new ${b.many} this hour`;   // the run is one UTC hour (12-11: "90 new deals" beside "2,054 new deals today" read as a contradiction)
            card.group.count = n;
            card.counts = { ...card.counts, people: n };
        }
        const items = [...lead, ...kept].map(pictures.card);
        // A run's card (g:…, an hour of deals or jobs) counts its own views (11-15, the owner: "why is there no view count
        // on everything on the feed?"): under feed:group:<id>, the ref the views beacon counts it by. Before, it showed its
        // first row's views, and nothing counted the run, so it stayed at 0.
        const runs = items.filter((c) => /^g:[A-Za-z0-9_.:-]{1,80}$/.test(String(c.id || '')));
        if (runs.length) {
            try {
                const held = runs.map((c) => ({ ref: { service: 'feed', kind: 'group', id: c.id.slice(2) }, counts: {} }));
                await require('../views/counts').attachCounts(held);
                // Views only: feed.item@1's counts name views, likes, comments, watchers and people (no "engaged").
                runs.forEach((c, i) => { c.counts = { ...(c.counts || {}), views: Math.max(0, Number(held[i].counts && held[i].counts.views) || 0) }; });
            } catch { /* the count it had */ }
        }
        // The next page starts below the oldest row of a card this page kept, so it never goes back up above it (a page its
        // read could not fill goes on below everything it read); a row of a shown burst or group counts as shown.
        const idsOf = (list) => {
            const ids = new Set();
            for (const c of list) { ids.add(c.id); for (const it of (c.group && c.group.items) || []) ids.add(it.id); }
            for (const [watched, recording] of folded) if (ids.has(recording)) ids.add(watched);
            return ids;
        };
        const shown = idsOf(items);
        const inStretch = idsOf(kept);
        const rowIn = (ids, r) => {
            const hour = r.occurred_at ? new Date(r.occurred_at).toISOString().slice(0, 13) : '';
            return ids.has(`f:${r.source_service}:${r.source_type}:${r.source_id}`)
                || (!r.actor_subject && BULK_WORD[r.kind] && ids.has(bulkId(r.kind, r.site, hour)))
                || (r.kind === 'work' && ids.has(`g:work:${hour}`));
        };
        const rowShown = (r) => rowIn(shown, r);
        let edge = null;
        if (full) for (let i = read.rows.length - 1; i >= 0 && !edge; i--) if (rowIn(inStretch, read.rows[i])) edge = read.rows[i];
        if (!edge) edge = read.rows[read.rows.length - 1] || null;
        const below = (r) => { const at = Date.parse(r.occurred_at), e = Date.parse(edge.occurred_at); return at < e || (at === e && Number(r.id) < Number(edge.id)); };
        // The bursts shown so far ride in the cursor while the next page can still meet their rows (an hour that has not
        // ended before the cursor's time).
        const edgeAt = edge ? new Date(edge.occurred_at).toISOString() : '';
        const done = [...new Set([...(before ? before.done || [] : []),
            ...items.map((c) => runKeyOf(c.id)).filter(Boolean)])]
            .filter((k) => BURST_KEY.test(k) && `${k.split('|')[2]}:00:00.000Z` < edgeAt).slice(-8);
        // Shown rows the next page will still meet (below its start), and earlier pages' ones it has not passed.
        const seen = [];
        if (edge) {
            const passed = new Set(metSeen.filter((r) => !below(r)).map((r) => Number(r.id)));
            for (const n of seenBefore) if (!passed.has(n)) seen.push(n);
            for (const r of read.rows) if (below(r) && rowShown(r)) seen.push(Number(r.id));
        }
        // The keys of pastes alike shown so far, while rows of them are still below the next page's start.
        let alikeShown = [];
        if (edge && foldAlike) {
            const keys = [...new Set([...(before ? before.alike || [] : []), ...read.rows.filter((r) => foldsAlike(r) && rowShown(r)).map((r) => r.alike_key)])];
            try { alikeShown = await store.alikeKeysBelow(db, keys, [edge.occurred_at, edge.id]); } catch { alikeShown = keys.slice(-store.ALIKE_SHOWN_MAX); }
        }
        const next = edge && (read.hasMore || read.rows.some(below)) ? encodeCursor([edge.occurred_at, edge.id], done, [...new Set(seen)], alikeShown) : null;
        const current = await currentAvatars(items, read.rows, checked);
        if (wall) return { items: current.map(wallItem), next_cursor: next };
        return { items: current, next_cursor: next };
    }

    async function apiPage(req, res, opts) {
        headers(req, res);
        const out = await page(req, { ...opts, res });
        if (out.error === 'sign_in') return problem(res, 401, 'feed.sign_in_required', 'Sign in to see the people you follow');
        return res.json(out);
    }

    const handleFeed = (req, res, next) => apiPage(req, res).catch(next);
    const handleWall = (req, res, next) => apiPage(req, res, { wall: true }).catch(next);
    const handleExamples = async (req, res, next) => {
        try {
            headers(req, res);
            // People's things of the last week (runsApart: no hourly runs of deals or news), cut to their subjects by
            // ./examples.js; the viewer's first two languages first, so a shared cache keeps one answer per language.
            res.vary('Accept-Language');
            const read = await store.listItems(db, { limit: 200, runsApart: true, since: new Date(now() - 7 * 86400000).toISOString() });
            const checked = new Map();
            read.rows = await require('../profile/pictures').filterVisible(db, read.rows, avatarFetch, checked);
            avatarAnswer(req, res, read.rows);
            const actors = await actorsFor(db, read.rows);
            const pairs = read.rows.map((row) => ({ card: cardOf(row, actors.get(row.actor_subject) || null), row }));
            const current = new Set((await currentAvatars(pairs.map((p) => p.card), read.rows, checked)).map((c) => c.id));
            const items = pairs.filter((p) => current.has(p.card.id));
            res.json({ examples: searchExamples(items, { now: now(), languages: viewerLanguages(req.get('accept-language')) }) });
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
            const want = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 40);
            // 12-21 (the review of Shared #936: search widened a site's own feed): search keeps the feed's scope by the
            // feed's own rules (scopeOf): the chip's kind or site, a site's Feed page's kinds and sites, and Following
            // (people the person follows, a session needed), so searching a tab never answers from the wider feed.
            const { kind, site, kinds, sites, following: followingAsked, closed } = scopeOf(req.query);
            const following = followingAsked === true;
            const viewer = await viewerOf(req, { db, publicKey, config });
            if (following && !viewer) return problem(res, 401, 'feed.sign_in_required', 'Sign in to see the people you follow');
            if (closed) return res.json({ items: [], next_cursor: null });
            const followed = viewer && viewer.subject ? await store.followedSubjects(db, viewer.subject) : [];
            const read = await store.listItems(db, { q, kind, site, kinds, sites, followed, following, viewerSubject: viewer && viewer.subject, limit: 400, ...scopedWindow() });
            const checked = new Map();
            read.rows = await require('../profile/pictures').filterVisible(db, read.rows, avatarFetch, checked);
            avatarAnswer(req, res, read.rows);
            const actors = await actorsFor(db, read.rows);
            // Today's two Report cards say this minute's people numbers here too, as the feed and the footer do.
            const found = read.rows.map((r) => cardOf(r, actors.get(r.actor_subject) || null));
            if (await currentPeople(found, read.rows) && res.get('Cache-Control') === 'public, max-age=30') {
                res.set('Cache-Control', `public, max-age=${Math.min(30, peopleCounts.secondsLeft(now()))}`);
            }
            const cards = foldCards(oneCardPerThing(found).filter((c) => couponOfferMatches(c, q, now())), now());
            const kept = spreadCards(rankCards(cards, { followed: new Set(followed), now: now() })).slice(0, want);
            for (const card of kept) {
                const bulk = card.bulk;
                delete card.bulk;
                if (bulk && couponsRun(bulk.kind, bulk.site)) await finishCouponRun(card, bulk, q);
            }
            res.json({ items: (await currentAvatars(kept, read.rows, checked)).map(pictures.card), next_cursor: null });
        } catch (err) { next(err); }
    };
    const router = express.Router();
    router.get('/', handleFeed);
    router.get('/wall', handleWall);
    router.get('/examples', handleExamples);
    router.get('/sites', handleSites);
    router.get('/search', handleSearch);
    router.get('/picture', (req, res, next) => pictures.handle(req, res).catch(next));
    router.get('/badges/quests/:id.svg', (req, res, next) => questBadges.handle(req, res).catch(next));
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
            const row = await db.prepare(`SELECT ${store.COLUMNS} FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ? AND visibility = 'public' AND NOT EXISTS (SELECT 1 FROM users u WHERE u.subject_id = feed_items.actor_subject AND (u.deleted_at IS NOT NULL OR COALESCE(u.is_test, 0) = 1)) LIMIT 1`)
                .get(service, type, id);
            const avatar = service === 'network' && type === 'avatar';
            const cache = avatar || isAchievementRef(service, type) ? 'no-store' : 'public, max-age=60';
            if (!row || !await require('../profile/pictures').visible(db, row, avatarFetch)) { res.set('Cache-Control', cache); return res.status(404).send('{"error":"No such public item","code":"feed.not_found"}'); }
            const person = row.actor_subject ? await db.prepare('SELECT display_name, username FROM users WHERE subject_id = ? AND deleted_at IS NULL').get(row.actor_subject) : null;
            const card = cardOf(row, null);
            // Today's Report card by its reference says this minute's people numbers, as the feed does, kept no longer.
            res.set('Cache-Control', await currentPeople([card], [row]) ? `public, max-age=${Math.min(60, peopleCounts.secondsLeft(now()))}` : cache);
            return res.json({ item: { id: card.id, title: card.title, url: card.url, site: card.site, site_name: card.site_name, kind: card.kind,
                picture: card.media && card.media.thumb ? card.media.thumb : null, by: person?.display_name || person?.username || row.actor_name || null, subject: card.subject, at: card.at, ...(card.achievements ? { achievements: card.achievements } : {}) } });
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
