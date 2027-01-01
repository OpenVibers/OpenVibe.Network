'use strict';
// What is happening on the network right now, for the front door (plan T11, D93): who is live on OpenVibe.Live and its
// latest recordings (watched on OpenVibe.Video), the newest public pastes on OpenVibe.Community, the newest posts on
// OpenVibe.Blog, and the newest jobs, coupon codes, deals and places OpenVibe.Search holds for OpenVibe.Work,
// OpenVibe.Coupons, OpenVibe.Deals and OpenVibe.Reviews. Each
// comes from the service's own public API over loopback (fixed first-party addresses, never a URL anyone can choose), and
// the home page never waits for them: it renders what is known, and a read older than a minute starts one refresh in
// the background. A service that does not answer within two seconds simply contributes nothing this round.
//
// The same refresh reads two numbers Network knows itself (configure()): how many accounts exist and how many of the
// public services answered their last health check. Nothing here is estimated: a number nobody could read is left out.
const contracts = require('openvibe-contracts');

const TTL_MS = 60_000;
const DISCOVERY_MAX_AGE_MS = 2 * TTL_MS;
const TIMEOUT_MS = 2000;

const origin = (id, fallback) => { const m = contracts.services.get(id); return (m && m.internalOrigin) || fallback; };
const SOURCES = {
    live: process.env.OV_LIVE_INTERNAL_URL || 'http://127.0.0.1:3000',
    community: process.env.OV_COMMUNITY_INTERNAL_URL || 'http://127.0.0.1:4200',
    blog: process.env.OV_BLOG_INTERNAL_URL || 'http://127.0.0.1:4810',
    search: process.env.OV_SEARCH_INTERNAL_URL || origin('search', 'http://127.0.0.1:4710'),
};
const PUBLIC = { live: 'https://openvibe.live', video: 'https://openvibe.video', community: 'https://openvibe.community', blog: 'https://openvibe.blog', work: 'https://openvibe.work', coupons: 'https://openvibe.coupons' };

const EMPTY = { live: [], liveCount: 0, recordings: [], pastes: [], posts: [], jobs: [], codes: [], deals: [], places: [], counts: {}, popularity: null };
let state = { at: 0, version: 0, ...EMPTY };
let inflight = null;
// Tests switch the reads off; the page then shows the "nothing live" state.
let enabled = process.env.HOME_ACTIVITY !== 'off' && process.env.NODE_ENV !== 'test';
// Network's own numbers (server/index.js): accounts() → a count, services() → { up, live }.
const { ours } = require('../feed/pictures');
let readers = {};

const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
/** An explicit source view count (including an honest 0), or null when the source did not provide one. */
function sourceView(...values) {
    for (const v of values) {
        if (v === null || v === undefined || v === '') continue;
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) return Math.round(n);
    }
    return null;
}
// An empty value is no URL (new URL('', base) is the base itself: a stream with no thumbnail drew openvibe.live's home
// page as its picture, a blank box, instead of falling back to the streamer's avatar).
const abs = (base, u) => { if (u == null || String(u).trim() === '') return null; try { const x = new URL(String(u), base); return /^https:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
const onHost = (u, host) => { try { const x = new URL(String(u || '')); return x.protocol === 'https:' && x.hostname === host ? x.href : null; } catch { return null; } };

// The front door is the network's most public page, so it is stricter than the services it quotes: an item whose words
// read as adult content is left out. Such an item still lives on its own site; it is just not featured. (AI words that
// describe a person were left out too, under the owner's rule for public AI text; that rule ended on 2026-10-31.)
const ADULT = /(^|[^\w])18\s*\+|\b(adults?[- ]only|adult[- ](industry|content|work|entertainment)|nsfw|xxx|porn\w*|onlyfans|escorts?|webcam (models?|creators?|girls?)|cam ?girls?|sugar (daddy|baby)|nude\w*|sexy)\b/i;

async function getJson(url, fetchImpl) {
    try {
        const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
        return res.ok ? await res.json() : null;
    } catch { return null; }
}

/** A streamer's picture may live elsewhere (a Twitch avatar, the thumbnail of a stream imported from there): this page's img-src allows
 *  OpenVibe's own hosts, so another one goes through Network's signed picture address, as in the feed (readers.picture,
 *  server/feed/pictures.js). Before 12-29 it was an empty circle. */
function withPictures(s) {
    const shown = (u) => (!u || ours(u) ? u : readers.picture ? readers.picture(u) : null);
    return { ...s, avatar: shown(s.avatar), thumb: shown(s.thumb) };
}

function liveRows(body) {
    const rows = body && Array.isArray(body.streams) ? body.streams : [];
    return rows.filter((s) => s && s.is_live && !s.is_nsfw && s.username);
}

function liveStreams(body) {
    return liveRows(body)
        .map((s) => ({
            name: '@' + clip(s.display_name || s.username, 39),
            username: clip(s.username, 40),
            title: clip(s.ai_title || s.title || `${s.display_name || '@' + s.username} is live`, 90),
            url: `${PUBLIC.live}/@${encodeURIComponent(s.username)}`,
            thumb: abs(PUBLIC.live, s.thumbnail_url),
            avatar: abs(PUBLIC.live, s.avatar_url),
            viewers: Math.max(0, Number(s.total_viewer_count ?? s.viewer_count) || 0),
            category: clip(s.category || '', 24),
            // A stream's view-store ref: its impressions on the front door count under the same live:stream:<id> as
            // the player on OpenVibe.Live (when Live sent the numeric stream id).
            viewRef: /^\d{1,15}$/.test(String(s.id ?? '')) ? `live:stream:${s.id}` : null,
        }))
        .sort((a, b) => b.viewers - a.viewers)
        .slice(0, 4);
}

/** "1h 53m", "28 min": how long a recording runs. */
function runtime(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s >= 3600) { const m = Math.floor((s % 3600) / 60); return `${Math.floor(s / 3600)}h${m ? ` ${m}m` : ''}`; }
    return `${Math.max(1, Math.round(s / 60))} min`;
}

// The latest recordings worth opening: public, ready, at least ten minutes long, one per channel, so the row is a few
// different streams rather than one stream's parts. Each opens on OpenVibe.Video, where recordings are watched.
const MIN_RECORDING_S = 600;
function recordings(body) {
    const rows = body && Array.isArray(body.vods) ? body.vods : [];
    const seen = new Set();
    const out = [];
    for (const v of rows) {
        if (!v || !v.id || !v.username || v.status !== 'ready' || v.is_nsfw || v.visibility !== 'public' || v.is_public === false) continue;
        if ((Number(v.duration_seconds ?? v.duration) || 0) < MIN_RECORDING_S || seen.has(v.username)) continue;
        const title = clip(v.title || '', 80);
        if (!title || ADULT.test(title)) continue;
        seen.add(v.username);
        // What happens in it (Live's AI overview), one line.
        const about = clip(String(v.ai_overview || '').split(/(?<=[.!?])\s/)[0] || '', 120);
        out.push({
            title,
            url: `${PUBLIC.video}/v/${encodeURIComponent(v.id)}`,
            thumb: onHost(v.thumbnail_url, 'openvibe.media'),
            channel: clip(v.display_name || v.username, 40),
            username: clip(v.username, 40),
            length: runtime(v.duration_seconds ?? v.duration),
            seconds: Math.round(Number(v.duration_seconds ?? v.duration) || 0),
            avatar: onHost(v.avatar_url, 'openvibe.media'),
            views: sourceView(v.view_count),
            at: Date.parse(v.created_at) || null,
            about: about && !ADULT.test(about) ? about : '',
            // A recording opens on OpenVibe.Video, whose player records it as media:vod:<id>; the card shows the same
            // public number and records its own impression under the front door's site (network).
            viewRef: /^\d{1,15}$/.test(String(v.id ?? '')) ? `media:vod:${v.id}` : null,
        });
        if (out.length === 4) break;
    }
    return out;
}

function publicPastes(body) {
    const rows = body && Array.isArray(body.pastes) ? body.pastes : [];
    return rows
        .filter((p) => p && p.visibility === 'public' && !p.is_nsfw && !p.burn_after_read && p.slug)
        .filter((p) => !ADULT.test(`${p.title || ''} ${p.ai_summary || ''}`))
        .map((p) => {
            const shot = p.type === 'screenshot';
            // A screenshot's card is its picture: only a text or code paste's summary is quoted.
            const summary = shot ? '' : clip(p.ai_summary || '', 110);
            return {
                title: clip(p.title || 'Untitled paste', 70),
                url: `${PUBLIC.community}/p/${encodeURIComponent(p.slug)}`,
                kind: shot ? 'Screenshot' : (p.language && p.language !== 'text' ? p.language : 'Text'),
                summary,
                shot: shot ? onHost(p.screenshot_url, 'openvibe.media') : null,
                by: clip(p.display_name || p.username || '', 40),
                username: clip(p.username || '', 40),
                avatar: onHost(p.avatar_url, 'openvibe.media'),
                views: sourceView(p.views, p.unique_views),
                likes: Math.max(0, Number(p.likes) || 0),
                at: Date.parse(p.created_at) || null,
                // Community's view-store ref for a paste is its slug (community:paste:<slug>).
                viewRef: `community:paste:${p.slug}`,
            };
        })
        .slice(0, 4);
}

function blogPosts(body) {
    const rows = body && Array.isArray(body.items) ? body.items : [];
    return rows
        .filter((i) => i && i.url && abs(PUBLIC.blog, i.url))
        // With its picture (JSON Feed's image: the post's cover), 12-12 (Codex, UI note 598: the post showed no cover though
        // its feed item supplies one). Only an https address.
        .map((i) => {
            const url = abs(PUBLIC.blog, i.url);
            // Blog's JSON Feed id (publication.feedId) is stable across a post's slug changes.
            // Match Blog's own view-key id bound; never count a guessed URL or an older item without its id.
            const id = typeof i.id === 'string' && i.id === i.id.trim()
                ? /^tag:openvibe\.blog,2026:post\/([A-Za-z0-9_-]{1,120})$/.exec(i.id)?.[1] : null;
            return { title: clip(i.title || 'Untitled', 80), url, summary: clip(i.summary || '', 120), date: i.date_published || null,
                image: typeof i.image === 'string' && /^https:\/\/[^\s"'<>]+$/.test(i.image) ? i.image : null,
                viewRef: id && url.startsWith(PUBLIC.blog + '/') ? `blog:post:${id}` : null, views: null };
        })
        .slice(0, 3);
}

// OpenVibe.Search documents (newest first when the query has no words): only public, indexable ones with a canonical
// address on the owning site.
function searchDocs(body, host) {
    const rows = body && Array.isArray(body.results) ? body.results : [];
    return rows.filter((d) => d && d.visibility === 'public' && d.indexable !== false && d.title && onHost(d.canonical_url, host));
}

function jobs(body) {
    return searchDocs(body, 'openvibe.work')
        .filter((d) => !ADULT.test(`${d.title} ${d.summary || ''}`))
        .map((d) => {
            const f = d.facets || {};
            const where = clip(f.location || d.summary || '', 48);
            const board = d.provenance && d.provenance[0] && d.provenance[0].label ? clip(d.provenance[0].label, 30) : '';
            // A remote job whose location already says so ("remote", "Remote (US)") is not "Remote · remote" (11-07 text lint).
            const saysRemote = /^\s*remote\b/i.test(where);
            const place = f.remote ? (saysRemote ? where.replace(/^\s*remote/i, 'Remote') : where ? `Remote · ${where}` : 'Remote') : where;
            return { title: clip(d.title, 90), url: onHost(d.canonical_url, 'openvibe.work'), where: place, board };
        })
        .slice(0, 4);
}

function coupons(body) {
    return searchDocs(body, 'openvibe.coupons')
        .filter((d) => !ADULT.test(d.title))
        .map((d) => {
            // Coupons titles read "CODE — what it takes off": the code is shown as a chip, the rest as the line.
            const m = /^(\S{2,32})\s+—\s+(.+)$/.exec(String(d.title).trim());
            return { code: m ? clip(m[1], 32) : '', title: clip(m ? m[2] : d.title, 90), url: onHost(d.canonical_url, 'openvibe.coupons') };
        })
        .slice(0, 4);
}

// 12-18 (the owner: "It's also like data aggregates sites, deals, compare, reviews"): the newest deals people share on
// OpenVibe.Deals (the product and the store) and places on OpenVibe.Reviews, from the same Search index as jobs
// and coupons. Deals' offer documents supply both status and price-observation freshness.
const PLACE_KINDS = new Set(['restaurant', 'place']);
function deals(body) {
    return searchDocs(body, 'openvibe.deals')
        .filter((d) => !ADULT.test(`${d.title} ${d.summary || ''}`) && d.facets?.status === 'active' && d.facets.freshness === 'fresh')
        .map((d) => ({ title: clip(d.title, 80), url: onHost(d.canonical_url, 'openvibe.deals'), store: clip((d.facets && d.facets.store) || '', 30) }))
        .slice(0, 4);
}
function places(body) {
    return searchDocs(body, 'openvibe.reviews')
        // Reviews indexes other entities too. Its summary is editorial prose or a description, not an address.
        .filter((d) => PLACE_KINDS.has(d.facets?.kind) && !ADULT.test(`${d.title} ${d.summary || ''}`))
        .map((d, i) => ({ d, i, rated: d.facets?.has_aggregate === true }))
        .sort((a, b) => (b.rated - a.rated) || (a.i - b.i))
        .map(({ d, rated }) => ({ title: clip(d.title, 80), url: onHost(d.canonical_url, 'openvibe.reviews'), kind: clip(d.facets?.kind, 24), summary: clip(d.summary, 48), rated }))
        .slice(0, 4);
}

/** Fill the view-store public count on each card that names a viewRef; a miss keeps the source's own fallback count. */
async function attachPublicViews(items, fetchImpl) {
    const holders = [];
    for (const it of items || []) {
        if (!it || typeof it.viewRef !== 'string') continue;
        const m = /^([a-z][a-z0-9-]{1,39}):([a-z][a-z0-9_]{1,39}):(.{1,200})$/.exec(it.viewRef);
        if (!m) continue;
        holders.push({ it, key: it.viewRef, ref: { service: m[1], kind: m[2], id: m[3] } });
    }
    if (!holders.length) return;
    let counts = null;
    try { counts = await require('../views/counts').fetchCounts(holders.map((h) => h.ref), { fetchImpl }); } catch { return; }
    if (!counts) return;
    for (const h of holders) {
        const row = counts[h.key];
        const raw = row && row.views;
        const views = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
        if (!Number.isFinite(views) || views < 0) continue;   // missing counter: keep the source's own count
        if (views > 0) { h.it.views = Math.round(views); continue; }
        // Media returns 0 for both a recorded zero and a missing counter. A positive source count is kept (the view
        // store has no record of that item yet); an explicit source zero is a real zero and stays visible; an
        // unknown source count stays unknown rather than becoming a fake zero.
        if (sourceView(h.it.views) === 0) h.it.views = 0;
    }
}

async function readCount(fn) {
    if (typeof fn !== 'function') return null;
    try { const v = await fn(); return v == null ? null : v; } catch { return null; }
}

/** One refresh of every source; older panels keep their last good list on failure. */
async function refresh({ fetch: fetchImpl = globalThis.fetch } = {}) {
    if (inflight) return inflight;
    inflight = (async () => {
        const q = (owner, type) => `${SOURCES.search}/api/v1/search?owner=${owner}&type=${type}&limit=12`;
        // The moment Live's answer arrived, not when this whole round ends: the other reads (two seconds each) and the
        // view counts after them (three) would otherwise date the count up to five seconds later than Live said it.
        let liveAnsweredAt = 0;
        const [live, vods, pastes, posts, work, codes, accounts, services, popularity, offers, entities] = await Promise.all([
            getJson(`${SOURCES.live}/api/streams`, fetchImpl).then((body) => { if (body) liveAnsweredAt = Date.now(); return body; }),
            getJson(`${SOURCES.live}/api/vods?limit=40`, fetchImpl),
            getJson(`${SOURCES.community}/api/pastes?limit=12`, fetchImpl),
            getJson(`${SOURCES.blog}/feed.json`, fetchImpl),
            getJson(q('work', 'job'), fetchImpl),
            getJson(q('coupons', 'coupon'), fetchImpl),
            readCount(readers.accounts),
            readCount(readers.services),
            readCount(readers.popularity),
            getJson(`${q('deals', 'offer')}&facet.status=active&facet.freshness=fresh`, fetchImpl),
            getJson(`${q('reviews', 'entity')}${[...PLACE_KINDS].map((kind) => `&facet.kind=${kind}`).join('')}`, fetchImpl),
        ]);
        const counts = { ...state.counts };
        if (Number.isFinite(Number(accounts)) && Number(accounts) > 0) counts.accounts = Number(accounts);
        if (services && Number(services.live) > 0) counts.services = { up: Math.max(0, Number(services.up) || 0), live: Number(services.live) };
        const liveNow = live ? liveStreams(live).map(withPictures) : state.live;
        const recordingsNow = vods ? recordings(vods) : state.recordings;
        const pastesNow = pastes ? publicPastes(pastes) : state.pastes;
        const postsNow = posts ? blogPosts(posts) : state.posts;
        // The one public view store gives the cards their counts; a Media outage keeps each source's own number.
        await attachPublicViews([...liveNow, ...recordingsNow, ...pastesNow, ...postsNow], fetchImpl);
        state = {
            at: Date.now(),
            version: state.version + 1,
            live: liveNow,
            liveCount: live ? liveRows(live).length : state.liveCount,
            // When Live last answered: a count older than two minutes is not "live now" (liveNow() below).
            liveAt: live ? liveAnsweredAt : state.liveAt,
            recordings: recordingsNow,
            pastes: pastesNow,
            posts: postsNow,
            jobs: work ? jobs(work) : state.jobs,
            codes: codes ? coupons(codes) : state.codes,
            // These cards describe current offers and review topics: a failed Search read cannot keep showing them.
            deals: deals(offers),
            places: places(entities),
            counts,
            // Visits per site this week (Network's open stats): the front door's intents are ordered by them.
            popularity: popularity && typeof popularity === 'object' ? popularity : state.popularity,
        };
        return state;
    })().finally(() => { inflight = null; });
    return inflight;
}

/**
 * How many public streams are live now, or null when that is not known: Live never answered, or its last answer is
 * older than two minutes (a failed read keeps the last list for the cards, but a stale count is not "live now").
 */
function liveNow(s = state, at = Date.now()) {
    const when = Number(s && s.liveAt);
    if (!Number.isFinite(when) || when <= 0 || at - when > DISCOVERY_MAX_AGE_MS) return null;
    const n = Number(s.liveCount);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** What is known now; starts a background refresh when it is older than a minute. */
function peek() {
    const age = Date.now() - state.at;
    // A quiet home may not have refreshed in hours. Invalidate cached HTML for these two panels even before a new
    // background request completes; keep the other panels' existing fallback behavior and refresh timestamp.
    if (age >= DISCOVERY_MAX_AGE_MS && (state.deals.length || state.places.length)) {
        state = { ...state, version: state.version + 1, deals: [], places: [] };
    }
    if (enabled && age > TTL_MS && !inflight) refresh().catch(() => {});   // floating-ok: refresh catches its own reads
    return state;
}

module.exports = {
    peek, refresh, liveNow, liveStreams, withPictures, recordings, publicPastes, blogPosts, jobs, coupons, deals, places, runtime, ADULT, attachPublicViews, sourceView,
    /** server/index.js: Network's own numbers, read on each refresh ({ accounts: async () => n, services: () => ({ up, live }),
     *  popularity: async () => ({ siteId: visits this week }), picture: (url) => an address this page may show }). */
    configure(r) { readers = { ...readers, ...(r || {}) }; },
    /** Tests: switch the background reads on or off. */
    setEnabled(on) { enabled = Boolean(on); },
    /** Tests: replace the snapshot. */
    _set(s) { state = { at: Date.now(), liveAt: Date.now(), version: state.version + 1, ...EMPTY, ...s }; },
};
