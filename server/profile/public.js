'use strict';
const pageLinks = require('../frame/page-links');
// ═══════════════════════════════════════════════════════════════
// Public profiles (plan T21 step 3): one page per person on the Network, and the same data as JSON for every site.
//
//   GET /@:username                    HTML: picture, name, bio, member since, what they wear, the items they own
//   GET /api/v1/profiles/:username     JSON, public and CORS-open (server/public-cors.js): profile@1 below
//
// Items come from OpenVibe.Inventory's public reads (GET /api/v1/kinds, /people/:subject/items and /equipped) with the
// Network's own service token (svc:network, audience openvibe.inventory), kept 60 s per person, so a busy profile costs
// Inventory one read a minute. Inventory down: the profile still answers, with its items marked unavailable.
// Badges come the same way from OpenVibe.Quest (GET /api/v1/profiles/:subject/badges, audience openvibe.quest), and
// achievements from OpenVibe.Play's public read (GET /api/v1/people/:subject/achievements): every game's unlocks, so a
// profile is the person's Steam-style page wherever they play.
//
// Who has one: a real account (not anonymous, banned, merged into another or deleted); anyone else is a 404. A
// reserved username temporarily redirects directly to the current one. A person can hide theirs (users.profile_public = 0, the account hub's Edit
// Profile card): the page then shows only their name and picture, is not indexed, and the JSON says private: true.
// ═══════════════════════════════════════════════════════════════
const express = require('express');
const seo = require('openvibe-shared/seo');
const usernames = require('../identity/usernames');
const aiTraining = require('../identity/ai-training');
const { nameAttr } = require('../identity/name-mark');
const glyphs = require('openvibe-shared/glyphs');
const brands = require('openvibe-shared/brands');
const codeLinks = require('../identity/code-links');
const { siteForHost, fullName } = require('../frame/sites');
const featuredItems = require('./featured');
const { refOf } = require('../views/counts');
const { laterFrame, storedLater } = require('../feed/stream-pictures');

const esc = seo.esc;
const { SUBJECT_RE, SITE, publicSubject, profileUrl, avatarUrl } = require('./links');
const SPACE_SITE = 'https://openvibe.space';
const COMMUNITY_SITE = 'https://openvibe.community';
const INVENTORY_SITE = 'https://openvibe.my/inventory';
const QUEST_SITE = 'https://openvibe.quest';
const GAMES_ACHIEVEMENTS = 'https://openvibe.games/achievements#game-';
const RECENT_ACHIEVEMENTS = 6;   // per game on the page; the rest is on the game's row on OpenVibe.Games
const AUDIENCE = 'openvibe.inventory';
const ITEMS_TTL_MS = 60_000;
const KINDS_TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 4000;
const PUBLIC_PLACE_TIMEOUT_MS = 2000;
// The profile picture: the resolution the page asks /avatar for (s=, which /avatar doubles for sharp screens) is not
// the size it is drawn at. The page draws it at `wide` px, and at `phone` px on a screen `phoneMax` px wide or less.
// The CSS and the <img> below use these numbers, and the admin brand readback (server/profile/brand-check.js) shows
// the picture at the same drawn sizes.
const PROFILE_AVATAR = Object.freeze({ request: 160, wide: 112, phone: 92, phoneMax: 560 });
const PUBLIC_PLACE_TTL_MS = 5 * 60_000;
// Whether the person is live now, the stream's title and its picture are read apart from the places above and kept
// only this long (Live's own channel page polls its live state every 15 s): a first frame, a new title, an end or a
// new stream shows on the next view, not five minutes later.
const LIVE_STATE_TTL_MS = 15_000;
const LIVE_PICTURE_RE = /^https:\/\/openvibe\.live\/api\/thumbnails\/stream-\d+-live\.jpg$/;
// Live's content labels (server/labels in OpenVibe.Live). A stream labelled (or suggested) 18+ or nudity, or one whose
// labels are missing, malformed or unknown here, shows no picture: a public profile is not age-gated.
const KNOWN_LABELS = new Set(['nudity', 'language', 'graphic', '18+', 'flashing', 'spoilers']);
const ADULT_LABELS = new Set(['18+', 'nudity']);
const FEATURED_TTL_MS = 60_000;   // the featured video's picture and title: as fresh as MediaHub's own minute
const MEDIA_PIC_RE = /^https:\/\/openvibe\.media\/[^\s"'<>?#]+$/;
// The cached public channel response has exact stream ids on VODs and its public offline banner.
function publicProfilePicture(value) {
    try {
        const raw = String(value || '');
        const u = raw.startsWith('/') && !raw.startsWith('//') ? new URL(raw, 'https://openvibe.live') : new URL(raw);
        if (u.protocol !== 'https:' || u.username || u.password || u.port || !['openvibe.live', 'openvibe.media'].includes(u.hostname)) return null;
        return u.href;
    } catch { return null; }
}
function recentLivePictures(channel, ch) {
    const recordings = {};
    for (const v of Array.isArray(channel.vods) ? channel.vods : []) {
        const id = String(v?.stream_id || '');
        if (!v || v.visibility !== 'public' || !/^\d{1,12}$/.test(id) || isOn(v.is_nsfw) || isOn(v.force_nsfw)) continue;
        const thumb = publicProfilePicture(v.thumbnail_url);
        if (thumb && !recordings[id]) recordings[id] = thumb;
    }
    const cover = isOff(ch.is_nsfw) && isOff(ch.force_nsfw) ? publicProfilePicture(ch.offline_banner_url) : null;
    return { recordings, cover };
}
const WATCHABLE_KINDS = ['upload', 'vod', 'clip'];   // what MediaHub's GET /api/v1/video/watchable answers as `kind`
const MAX_ITEMS = 400;   // two pages of Inventory's 200; the rest is one link away on OpenVibe.Inventory
const COLLECTION_MAX = 24;   // owned items a profile lends other sites for their inventory grids (12-20)
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const NAME_FX_RE = /^name-fx-[a-z]{2,24}$/;   // live.name_effect.css@1 tokens (openvibe-shared items.css)
const RARITY = ['common', 'uncommon', 'rare', 'epic', 'legendary'];
const RARITY_LABEL = { common: 'Common', uncommon: 'Uncommon', rare: 'Rare', epic: 'Epic', legendary: 'Legendary' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const itemUrl = (definitionId) => `${INVENTORY_SITE}/${encodeURIComponent(definitionId)}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const rarityRank = (r) => Math.max(0, RARITY.indexOf(r));

const LIVE_UNKNOWN = Symbol('Live could not say');
const isOff = (v) => v === 0 || v === false || v === '0';
const isOn = (v) => v === 1 || v === true || v === '1';
/** True only for labels Live stored as { labels: [...], suggested?: [...] } of known, non-adult labels. */
function labelsClear(raw) {
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { return false; } }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.labels)) return false;
    for (const part of [raw.labels, raw.suggested === undefined ? [] : raw.suggested]) {
        if (!Array.isArray(part)) return false;
        for (const l of part) if (typeof l !== 'string' || !KNOWN_LABELS.has(l) || ADULT_LABELS.has(l)) return false;
    }
    return true;
}
/**
 * May a public, not age-gated page show this live stream's frame? Every mark Live's own adult check reads
 * (home/routes.js _isAdultStream: the stream's is_nsfw and labels, its force_nsfw marks, the channel's force_nsfw) and
 * the channel's own is_nsfw must say so; a mark that is missing or odd is a no. The stream must be live in this read.
 */
function previewAllowed(stream, ch) {
    if (!stream || typeof stream !== 'object' || !ch || typeof ch !== 'object') return false;
    const absentOrOff = (v) => v === undefined || isOff(v);
    const nested = stream.channel;
    return isOn(stream.is_live) && isOff(stream.is_nsfw) && isOff(ch.is_nsfw) && isOff(ch.force_nsfw)
        && absentOrOff(stream.force_nsfw) && absentOrOff(stream.channel_force_nsfw)
        && (nested === undefined || (!!nested && typeof nested === 'object' && absentOrOff(nested.force_nsfw) && absentOrOff(nested.is_nsfw)))
        && labelsClear(stream.content_labels);
}

/**
 * The view-store ref for a public profile page (plan views analytics, network:profile). The immutable Network
 * subject is the stable item key — renames never split one person's counts and a reused handle is a different
 * person's item — and Media derives the creator from that key server-side. Rollout is gated on Media #764 being
 * deployed (stable-subject creator attribution), verified with one profile view reaching the right owner. A
 * hidden/private profile, a test (QA) account, an untracked DNT/GPC request (header or browser preference), or a
 * user without a valid subject has no ref (no private ID exposure and no ordinary public views from QA visits).
 */
function profileViewRef(u, { track = true } = {}) {
    if (!u || !track || Number(u.is_test)) return null;
    if (Number(u.profile_public) !== 1) return null;
    if (!String(u.username || '').trim()) return null;
    const subject = String(u.subject_id || '');
    if (!SUBJECT_RE.test(subject)) return null;
    return { service: 'network', kind: 'profile', id: subject, site: 'network' };
}

/** 'YYYY-MM-DD …' → 'October 2026' (null when the date is unusable). */
function monthOf(ts) {
    const m = /^(\d{4})-(\d{2})/.exec(String(ts || ''));
    return m && MONTHS[Number(m[2]) - 1] ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : null;
}

function createPublicProfiles({ db, pictures = null, selfToken = () => null, inventoryUrl = 'http://127.0.0.1:5030', questUrl = 'http://127.0.0.1:4980', playUrl = 'http://127.0.0.1:5040', liveUrl = 'http://127.0.0.1:3000', communityUrl = 'http://127.0.0.1:4200', spaceUrl = 'http://127.0.0.1:4940', videoUrl = '', fetchImpl = (...a) => fetch(...a), now = () => Date.now(), log = console } = {}) {
    const base = String(inventoryUrl).replace(/\/+$/, '');
    const itemsCache = new Map();   // subject → { at, value }
    const badgesCache = new Map();  // subject → { at, value }
    const achievementsCache = new Map();  // subject → { at, value }
    const placesCache = new Map();         // subject + identity version → { at, value }
    const placesPending = new Map();
    const liveStateCache = new Map();      // subject → { at, seq, value: { is_live, stream_title?, picture? } | null }
    const liveStatePending = new Map();
    let liveSeq = 0;                       // the order Live reads were started in: an older answer never replaces a newer one
    const liveBase = String(liveUrl).replace(/\/+$/, '');
    const communityBase = String(communityUrl).replace(/\/+$/, '');
    const spaceBase = String(spaceUrl).replace(/\/+$/, '');
    const videoBase = featuredItems.readBase({ profile: { featuredVideoUrl: videoUrl } });
    const featuredCache = new Map();   // subject + pinned address → { at, value }
    let kindsHit = null;
    let lastWarn = '';

    async function inventoryGet(path) {
        const token = selfToken(AUDIENCE, ['inventory.item.read']);
        const r = await fetchImpl(`${base}/api/v1${path}`, {
            headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!r.ok) throw new Error(`answered ${r.status}`);
        return await r.json();
    }

    async function kinds() {
        if (kindsHit && now() - kindsHit.at < KINDS_TTL_MS) return kindsHit.value;
        const out = await inventoryGet('/kinds');
        const value = new Map((out.kinds || []).map((k) => [k.id, k]));
        kindsHit = { at: now(), value };
        return value;
    }

    /** A person's Quest badges, newest first: [{ id, name, awarded_at }], or { unavailable: true } while Quest cannot answer. */
    async function badgesOf(subject) {
        if (!SUBJECT_RE.test(String(subject || ''))) return { badges: [] };
        const hit = badgesCache.get(subject);
        if (hit && now() - hit.at < ITEMS_TTL_MS) return hit.value;
        let value;
        try {
            const token = selfToken('openvibe.quest', ['quest.badge.read']);
            const r = await fetchImpl(`${String(questUrl).replace(/\/+$/, '')}/api/v1/profiles/${subject}/badges`, {
                headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
                signal: AbortSignal.timeout(TIMEOUT_MS),
            });
            if (!r.ok) throw new Error(`answered ${r.status}`);
            const body = await r.json();
            const badges = (Array.isArray(body.badges) ? body.badges : [])
                .filter((b) => b && typeof b.id === 'string' && typeof b.name === 'string')
                .map((b) => ({
                    id: b.id.slice(0, 64), name: b.name.slice(0, 60), awarded_at: typeof b.awarded_at === 'string' ? b.awarded_at : null,
                    // The site whose quest awards it (Quest #173): the badge shows that site's icon.
                    site: typeof b.site === 'string' && /^[a-z0-9][a-z0-9.-]{2,60}$/.test(b.site) ? b.site : null,
                    // Its picture (Quest #174): a glyph for what it was earned for, drawn only if Shared knows the name.
                    icon: typeof b.icon === 'string' && glyphs.NAMES.includes(b.icon) ? b.icon : null,
                }))
                .sort((a, b) => String(b.awarded_at || '').localeCompare(String(a.awarded_at || '')));
            value = { badges };
        } catch (err) {
            const m = `OpenVibe.Quest: ${err.message}`;
            if (m !== lastWarn) { lastWarn = m; log.warn(`[Profiles] ${m}`); }
            return { badges: [], unavailable: true };
        }
        badgesCache.set(subject, { at: now(), value });
        if (badgesCache.size > 2000) badgesCache.delete(badgesCache.keys().next().value);
        return value;
    }

    /** A person's achievements in every game (Play), newest game first: { total, games: [{ title, name, count, recent }] }. */
    async function achievementsOf(subject) {
        if (!SUBJECT_RE.test(String(subject || ''))) return { total: 0, games: [] };
        const hit = achievementsCache.get(subject);
        if (hit && now() - hit.at < ITEMS_TTL_MS) return hit.value;
        let value;
        try {
            const r = await fetchImpl(`${String(playUrl).replace(/\/+$/, '')}/api/v1/people/${subject}/achievements`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
            if (r.status === 404) value = { total: 0, games: [] };
            else {
                if (!r.ok) throw new Error(`answered ${r.status}`);
                const body = await r.json();
                const games = (Array.isArray(body.titles) ? body.titles : []).filter((t) => t && typeof t.title === 'string' && Array.isArray(t.achievements)).map((t) => ({
                    title: t.title.slice(0, 64), name: String(t.name || t.title).slice(0, 80), count: t.achievements.length,
                    url: `${GAMES_ACHIEVEMENTS}${encodeURIComponent(t.title.slice(0, 64))}`,
                    recent: t.achievements.slice(0, RECENT_ACHIEVEMENTS).filter((a) => a && typeof a.name === 'string').map((a) => ({ name: a.name.slice(0, 80), description: String(a.description || '').slice(0, 200), unlocked_at: typeof a.unlocked_at === 'string' ? a.unlocked_at : null })),
                }));
                value = { total: games.reduce((n, g) => n + g.count, 0), games };
            }
        } catch (err) {
            const m = `OpenVibe.Play: ${err.message}`;
            if (m !== lastWarn) { lastWarn = m; log.warn(`[Profiles] ${m}`); }
            return { total: 0, games: [], unavailable: true };
        }
        achievementsCache.set(subject, { at: now(), value });
        if (achievementsCache.size > 2000) achievementsCache.delete(achievementsCache.keys().next().value);
        return value;
    }

    /** What a public profile shows from other services: items (Inventory), badges (Quest), achievements (Play), together. */
    async function wearsOf(subject) {
        const [inv, quest, play] = await Promise.all([itemsOf(subject), badgesOf(subject), achievementsOf(subject)]);
        return { ...inv, badges: quest.badges, badgesUnavailable: !!quest.unavailable, achievements: play };
    }

    /** A person's items and what they wear, or { unavailable: true } while Inventory cannot answer. */
    async function itemsOf(subject) {
        if (!SUBJECT_RE.test(String(subject || ''))) return { items: [], showcase: [], total: 0, more: false };
        const hit = itemsCache.get(subject);
        if (hit && now() - hit.at < ITEMS_TTL_MS) return hit.value;
        let value;
        try {
            const [kindMap, worn] = await Promise.all([kinds(), inventoryGet(`/people/${subject}/equipped`)]);
            const instances = [];
            const definitions = {};
            let cursor = null;
            let more = false;
            do {
                const page = await inventoryGet(`/people/${subject}/items?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
                instances.push(...(page.instances || []));
                Object.assign(definitions, page.definitions || {});
                cursor = page.next_cursor || null;
                more = !!cursor && instances.length >= MAX_ITEMS;
            } while (cursor && instances.length < MAX_ITEMS);
            const kindOf = (id) => kindMap.get(id) || { id, name: id };
            const items = instances.filter((i) => definitions[i.definition_id]).map((i) => {
                const d = definitions[i.definition_id];
                return { instance_id: i.id, definition_id: d.id, name: d.name, rarity: RARITY_LABEL[d.rarity] ? d.rarity : 'common', kind: d.kind, kind_name: kindOf(d.kind).name, art: d.art || {}, acquired_at: i.acquired_at || null, url: itemUrl(d.id) };
            });
            const byInstance = new Map(items.map((i) => [i.instance_id, i]));
            const showcase = [];
            for (const [key, slot] of Object.entries((worn && worn.slots) || {})) {
                const item = byInstance.get(slot.instance_id);
                if (item) showcase.push({ slot: key.split(':')[1] || key, ...item });
            }
            const order = [...kindMap.keys()];
            showcase.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.name.localeCompare(b.name));
            value = { items, showcase, total: items.length, more };
            lastWarn = '';
        } catch (err) {
            const m = `OpenVibe.Inventory: ${err.message}`;
            if (m !== lastWarn) { lastWarn = m; log.warn(`[Profiles] ${m}`); }
            return { items: [], showcase: [], total: 0, more: false, unavailable: true };
        }
        itemsCache.set(subject, { at: now(), value });
        if (itemsCache.size > 2000) itemsCache.delete(itemsCache.keys().next().value);
        return value;
    }

    async function publicJson(url) {
        const r = await fetchImpl(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(PUBLIC_PLACE_TIMEOUT_MS) });
        if (!r.ok) throw Object.assign(new Error(`answered ${r.status}`), { status: r.status });
        return await r.json();
    }

    // Never infer ownership from the current spelling of a username. A cached page from another
    // service can outlive a reservation. The Live endpoint is keyed by the original account.
    const channelUrl = (subject, query) => `${liveBase}/api/streams/channel/by-subject/${subject}?${query}`;
    const ownChannel = (body, subject) => {
        const ch = body && body.channel;
        return ch && typeof ch === 'object' && (ch.subject_id || ch.subject) === subject ? ch : null;
    };

    // The channel card only; whether it is live now, and what, is read apart (liveStateOf).
    const channelCard = (user) => ({ title: user.display_name, username: user.username, url: `https://openvibe.live/u/${user.subject_id}` });

    async function livePlace(user) {
        const subject = user.subject_id;
        const seq = ++liveSeq;
        let channel;
        try {
            channel = await publicJson(channelUrl(subject, 'vodLimit=12&vodOrderBy=newest&clipLimit=1'));
        } catch (err) {
            // Live could not say: unknown, as of this read's start (a newer read that answered stays).
            rememberLiveState(subject, null, seq);
            // Live's 404 is its answer, "Channel not found": no channel, kept with the places for five minutes, not an
            // unknown that asks Live again every 15 s for every person without a channel.
            if (err && err.status === 404) return null;
            throw err;
        }
        const ch = ownChannel(channel, subject);
        if (!ch) { rememberLiveState(subject, null, seq); return null; }
        // This read is also a live state: the first view after a cold start reads Live once. It may land after a newer
        // live-state read; then it is the older answer and is not kept (rememberLiveState).
        rememberLiveState(subject, liveNow(channel, ch), seq);
        return {
            live: channelCard(user),
            recentPictures: recentLivePictures(channel, ch),
            videos: (Array.isArray(channel.vods) ? channel.vods : []).filter((v) => v && v.visibility === 'public' && (v.id || v.vod_id) && (v.title || v.name)).slice(0, 3).map((v) => ({
                // Video's watch page by its public id (Track U); /v/<number> 301s there for a recording without one yet.
                title: String(v.title || v.name).slice(0, 100), url: /^[A-Za-z0-9_-]{11}$/.test(String(v.watch_id || ''))
                    ? `https://openvibe.video/watch?v=${v.watch_id}` : `https://openvibe.video/v/${encodeURIComponent(v.id || v.vod_id)}`,
                // The date tells apart recordings that share a title ("JapaneseOldGuy's Stream" three times).
                date: Number.isFinite(Date.parse(v.created_at)) ? new Date(v.created_at).toISOString().slice(0, 10) : null,
                // Its picture (the network's own media host only) and its length, so a card shows the video, not its name alone.
                thumb: /^https:\/\/openvibe\.media\/[^\s"'<>]+$/.test(String(v.thumbnail_url || '')) ? String(v.thumbnail_url) : null,
                seconds: Number.isFinite(Number(v.duration_seconds)) && Number(v.duration_seconds) > 0 ? Math.round(Number(v.duration_seconds)) : null,
            })),
        };
    }

    // Plan 196: the stream on now, as a picture. Live's stream-<id>-live.jpg is always its newest frame (no-cache, taken
    // about every 30 s while watched). Only a stream Live has a frame for, and only when every adult mark says no
    // (previewAllowed): a public profile is not age-gated. Anything missing or odd means no picture.
    // Live now only for a stream this read itself says is live (is_live on, no end): a listed stream that is not, or
    // an answer without a stream list, is never "Live now". No list at all is unknown (null), not offline.
    function liveNow(channel, ch) {
        if (!Array.isArray(channel.streams)) return null;
        const stream = channel.streams.find((s) => s && typeof s === 'object' && isOn(s.is_live) && !s.ended_at);
        const out = { is_live: !!stream };
        if (!stream) return out;
        if (typeof stream.title === 'string' && stream.title.trim()) out.stream_title = stream.title.trim().slice(0, 100);
        const id = Number(stream.id);
        if (previewAllowed(stream, ch) && Number.isSafeInteger(id) && id > 0 && typeof stream.thumbnail_url === 'string' && stream.thumbnail_url) {
            out.picture = `https://openvibe.live/api/thumbnails/stream-${id}-live.jpg`;
        }
        return out;
    }

    /** Keep a read's live state unless a read started later already answered; → the newest kept state. */
    function rememberLiveState(subject, value, seq) {
        const kept = liveStateCache.get(subject);
        if (kept && kept.seq > seq) return kept.value;
        liveStateCache.delete(subject);
        liveStateCache.set(subject, { at: now(), seq, value });
        if (liveStateCache.size > 2000) liveStateCache.delete(liveStateCache.keys().next().value);
        return value;
    }

    /** Is the person live now, with what: Live's cheap live-state read (pollOnly), kept 15 s. null when Live cannot say. */
    async function liveStateOf(subject) {
        const hit = liveStateCache.get(subject);
        if (hit && now() - hit.at < LIVE_STATE_TTL_MS) return hit.value;
        if (!liveStatePending.has(subject)) {
            const seq = ++liveSeq;
            const task = publicJson(channelUrl(subject, 'pollOnly=1')).then((body) => {
                const ch = ownChannel(body, subject);
                if (!ch) throw new Error('not this person\'s channel');
                return rememberLiveState(subject, liveNow(body, ch), seq);
            }).catch(() => {
                // Unknown is not "still live": it replaces what was kept, so no stale title or picture outlives it, and
                // is itself kept 15 s, so Live down is not asked again on every view.
                return rememberLiveState(subject, null, seq);
            }).finally(() => liveStatePending.delete(subject));
            liveStatePending.set(subject, task);
        }
        return await liveStatePending.get(subject);
    }

    async function communityPlaces({ username, subject_id }) {
        const body = await publicJson(`${communityBase}/api/pastes/by-user/${encodeURIComponent(username)}?limit=10`);
        if (body.subject_id !== subject_id) return [];
        return (Array.isArray(body.pastes) ? body.pastes : []).filter((p) => p && p.subject_id === subject_id && p.visibility === 'public' && typeof p.slug === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(p.slug) && typeof p.title === 'string' && p.title
            // A screenshot an avatar upload left behind keeps its default title: not something the person shared.
            && !(p.type === 'screenshot' && p.title === 'Avatar upload')).slice(0, 3).map((p) => ({
            title: String(p.title).slice(0, 100), url: `${COMMUNITY_SITE}/p/${encodeURIComponent(p.slug)}`,
            // Community's own ref for the paste (community:paste:<slug>, as the front door's cards name it). An adults-only
            // or burn-after-reading paste is never counted for others, so it carries none.
            ...(isOn(p.is_nsfw) || isOn(p.burn_after_read) ? {} : { view: `community:paste:${p.slug}` }),
            // What it is, in a word: a picture, or the language it is written in.
            kind: p.type === 'screenshot' || p.language === 'image' ? 'Picture' : (typeof p.language === 'string' && /^[A-Za-z0-9+#. -]{1,24}$/.test(p.language) && p.language !== 'text' ? p.language : 'Paste'),
        }));
    }

    async function spacePlaces(subject) {
        const body = await publicJson(`${spaceBase}/api/v1/people/${subject}/spaces`);
        return (Array.isArray(body.spaces) ? body.spaces : []).filter(s => s && typeof s.name === 'string'
            && typeof s.slug === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(s.slug)).slice(0, 8)
            .map(s => {
                const card = { title: s.name.slice(0, 100), url: `${SPACE_SITE}/spaces/${s.slug}` };
                // The public Space feed already carries its immutable id. Keep the view ref for the renderer only.
                if (typeof s.id === 'string' && /^spc_[0-9A-HJKMNP-TV-Z]{26}$/.test(s.id)) {
                    Object.defineProperty(card, 'view', { value: `space:space:${s.id}` });
                }
                return card;
            });
    }

    // The person's hosted websites (<name>.openvibe.website), live now: Space's public read (plan §AD.10 step 6).
    async function hostedSites(subject) {
        if (!SUBJECT_RE.test(String(subject || ''))) return [];
        const body = await publicJson(`${spaceBase}/api/v1/people/${encodeURIComponent(subject)}/sites`);
        return (Array.isArray(body.sites) ? body.sites : []).filter((s) => s && typeof s.name === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(s.name)
            && typeof s.hostname === 'string' && /^[a-z0-9.-]{3,253}$/.test(s.hostname) && /^https:\/\/[a-z0-9.-]+\/$/.test(String(s.url || ''))).slice(0, 6)
            .map((s) => ({ name: s.name, hostname: s.hostname, url: s.url }));
    }

    async function placesOf(user, choices) {
        const subject = user.subject_id;
        if (!SUBJECT_RE.test(String(subject || ''))) return { spaces: [], sites: [], community: [], videos: [] };
        const key = JSON.stringify([subject, user.identity_version, user.username]);
        const hit = placesCache.get(key);
        let all = hit && now() - hit.at < PUBLIC_PLACE_TTL_MS ? hit.value : null;
        if (!all) {
            // Single-flight the public reads, but apply each request's privacy choices separately.
            if (!placesPending.has(key)) {
                const task = Promise.all([
                    livePlace(user).catch(() => LIVE_UNKNOWN), communityPlaces(user).catch(() => []), spacePlaces(subject).catch(() => []),
                    hostedSites(subject).catch(() => []),
                ]).then(([live, community, spaces, sites]) => {
                    const value = { live: live?.live || null, liveUnknown: live === LIVE_UNKNOWN, videos: live?.videos || [], recentPictures: live?.recentPictures || null, spaces, sites, community };
                    placesCache.set(key, { at: now(), value });
                    if (placesCache.size > 2000) placesCache.delete(placesCache.keys().next().value);
                    return value;
                }).finally(() => placesPending.delete(key));
                placesPending.set(key, task);
            }
            all = await placesPending.get(key);
        }
        let live = null;
        if (choices.live !== false && (all.live || all.liveUnknown)) {
            // The channel card from the five-minute read; what is on now from a read at most 15 s old. Live unable to
            // say: the channel card with its mark, never an older title or picture. Live down at the five-minute read:
            // the live-state read, not the places cache, decides when the card is back (it names this person's channel).
            // Unknown says nothing about being live: no is_live at all, never a false "not live" in the JSON and MCP reads.
            const state = await liveStateOf(subject);
            const card = all.live || (state ? channelCard(user) : null);
            if (card) live = { ...card, ...(state ? { is_live: !!state.is_live } : {}), ...(state && state.is_live && state.stream_title ? { stream_title: state.stream_title } : {}),
                ...(state && state.is_live && state.picture ? { picture: state.picture } : {}) };
        }
        const value = {
            ...(live ? { live } : {}),
            ...(choices.media === false ? {} : { videos: all.videos }),
            spaces: choices.space === false ? [] : all.spaces,
            sites: choices.space === false ? [] : (all.sites || []),
            community: choices.community === false ? [] : all.community,
        };
        // This is only the profile renderer's set of public picture candidates, not an API shape change.
        if (all.recentPictures) Object.defineProperty(value, 'recentPictures', { value: {
            recordings: choices.media === false ? {} : all.recentPictures.recordings,
            cover: choices.live === false ? null : all.recentPictures.cover,
        } });
        return value;
    }

    // The pinned video or clip (plan 196, featured.js), read fresh: still one of the person's own public feed items,
    // and still watchable by anyone on OpenVibe.Video (MediaHub drops a private, unready or labelled one). The picture
    // is its OpenVibe.Media one only. MediaHub down or the read off: no featured card, the rest of the page as before.
    async function featuredOf(user) {
        const url = featuredItems.cleanUrl(user.public_page_featured);
        if (!videoBase || !url || !Number(user.profile_public) || !SUBJECT_RE.test(String(user.subject_id || ''))) return null;
        const key = `${user.subject_id} ${url}`;
        const hit = featuredCache.get(key);
        if (hit && now() - hit.at < FEATURED_TTL_MS) return hit.value;
        let value = null;
        try {
            if (await featuredItems.owns(db, user.subject_id, url)) {
                const v = await publicJson(`${videoBase}/api/v1/video/watchable?url=${encodeURIComponent(url)}`);
                // Only a watchable item says "anyone may watch it": an object of one of the read's own kinds. A 200 with
                // anything else (a problem body, {}, a list, a string) is no answer, the same as its 404.
                if (!v || typeof v !== 'object' || Array.isArray(v) || !WATCHABLE_KINDS.includes(v.kind)) throw new Error('not a watchable item');
                const seconds = Number(v.duration_s);
                value = {
                    kind: v.kind === 'clip' ? 'clip' : 'video', title: String(v.title || '').slice(0, 100) || (v.kind === 'clip' ? 'Clip' : 'Video'),
                    url: /^https:\/\/openvibe\.video\/[^\s"'<>]*$/.test(String(v.page_url || '')) ? v.page_url : url,
                    thumb: MEDIA_PIC_RE.test(String(v.thumbnail_url || '')) ? v.thumbnail_url : null,
                    seconds: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null,
                };
            }
        } catch (err) { value = null; }
        featuredCache.set(key, { at: now(), value });
        if (featuredCache.size > 2000) featuredCache.delete(featuredCache.keys().next().value);
        return value;
    }

    /** → { moved: current } | { user } | null */
    async function find(name) {
        // One indexed snapshot: a rename between separate owner and profile reads cannot combine two identities.
        const rec = await usernames.lookup(db, name, { profile: true });
        if (!rec) return null;
        if (rec.renamed) return { moved: rec.current };
        return { user: rec };
    }

    // Only public page selectors and attribution parameters cross hosts or name changes. Never
    // carry an arbitrary return URL, token, code or nested query from an old address.
    function query(req) {
        const values = new URLSearchParams();
        const original = req.query;
        for (const key of ['tab', 'ref', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']) {
            const value = original?.[key];
            if (typeof value === 'string' && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value)) values.set(key, value);
        }
        return values.size ? '?' + values.toString() : '';
    }
    function move(req, res, canonical) {
        const origin = String(req.hostname || '').toLowerCase() === 'openvibe.my' ? SITE : '';
        return res.set('Cache-Control', 'no-store').redirect(302, `${origin}/@${encodeURIComponent(canonical)}${query(req)}`);
    }
    async function subjectHandler(req, res, next) {
        try {
            res.set('Cache-Control', 'no-store');
            const subject = String(req.params.subject_id || '');
            if (!SUBJECT_RE.test(subject)) return next();
            const row = await db.prepare(`SELECT r.canonical FROM users u JOIN username_registry r
                ON r.user_id = u.id AND r.state = 'active' AND r.canonical = lower(u.username)
                WHERE u.subject_id = ? AND u.deleted_at IS NULL AND u.merged_into IS NULL AND COALESCE(u.is_banned, 0) = 0
                AND COALESCE(u.is_anon, 0) = 0 AND u.profile_public = 1`).get(subject);
            if (!row) return next();
            return move(req, res, row.canonical);
        } catch (err) { next(err); }
    }

    async function pageOf(u) {
        let links = [], choices = { live: true, media: true, space: true, community: true };
        try { links = typeof u.public_page_links === 'string' ? JSON.parse(u.public_page_links) : (u.public_page_links || []); } catch {}
        try { choices = { ...choices, ...(typeof u.public_page_places === 'string' ? JSON.parse(u.public_page_places) : (u.public_page_places || {})) }; } catch {}
        // The pin is one of the person's videos: with Videos unticked under "Places to show" it is not shown (nor read).
        const [places, featured] = Number(u.profile_public) ? await Promise.all([placesOf(u, choices), choices.media === false ? null : featuredOf(u)]) : [{ spaces: [], sites: [], community: [], videos: [] }, null];
        if (featured) places.featured = featured;
        // Profiles linked by a code (server/identity/code-links.js shown): the badges /@name draws, so another site can
        // draw the same ones; only on a public page, none when they cannot be read.
        const code_links = Number(u.profile_public) ? await codeLinks.shown(db, u.id).catch(() => []) : [];
        return { ...(publicSubject(u) ? { subject: u.subject_id, identity_version: u.identity_version } : {}),
            username: u.username, display_name: u.display_name || u.username, avatar_url: avatarUrl(u), profile_url: profileUrl(u.username), bio: Number(u.profile_public) ? String(u.public_page_bio || '').slice(0, 280) : '', links: Number(u.profile_public) && Array.isArray(links) ? links.slice(0, 8) : [], code_links, places };
    }

    /** profile@1: what every site may show about a person. */
    async function profileOf(u) {
        const out = {
            username: u.username,
            display_name: u.display_name || u.username,
            avatar_url: avatarUrl(u),
            profile_url: profileUrl(u.username),
            private: !Number(u.profile_public),
            level: await require('../levels/store').total(db, u.id),
        };
        if (out.private) return out;
        const inv = await wearsOf(u.subject_id);
        const counts = new Map();
        for (const i of inv.items) counts.set(i.kind, { kind: i.kind, name: i.kind_name, count: ((counts.get(i.kind) || {}).count || 0) + 1 });
        return Object.assign(out, {
            bio: String(u.bio || '').slice(0, 500),
            color: COLOR_RE.test(String(u.profile_color || '')) ? u.profile_color : null,
            member_since: String(u.created_at || '').slice(0, 10) || null,
            showcase: inv.showcase.map((i) => ({ instance_id: i.instance_id, slot: i.slot, kind: i.kind, kind_name: i.kind_name, definition_id: i.definition_id, name: i.name, rarity: i.rarity, art: i.art, url: i.url })),
            // What they own, worn or not (12-20, the owner's Live About note: "show more, decor included"):
            // other sites merge this under the worn showcase in their inventory grids. Capped; the whole
            // inventory stays one link away at inventory_url.
            collection: inv.items.slice(0, COLLECTION_MAX).map((i) => ({ instance_id: i.instance_id, definition_id: i.definition_id, kind: i.kind, kind_name: i.kind_name, name: i.name, rarity: i.rarity, art: i.art, url: i.url })),
            items: { count: inv.total, more: inv.more, by_kind: [...counts.values()], unavailable: !!inv.unavailable },
            inventory_url: SUBJECT_RE.test(String(u.subject_id || '')) ? `${INVENTORY_SITE}/u/${u.subject_id}` : null,
            // §Z.3 (11-13): a public profile's subject (its inventory_url already carries it), so the name wears its effect.
            identity_version: u.identity_version,
            subject: SUBJECT_RE.test(String(u.subject_id || '')) ? u.subject_id : null,
            badges: inv.badges,
            ...(inv.badgesUnavailable ? { badges_unavailable: true } : {}),
            achievements: { total: inv.achievements.total, games: inv.achievements.games, ...(inv.achievements.unavailable ? { unavailable: true } : {}) },
        });
    }

    /** GET /@:username (server/index.js mounts it with its own rate limit). */
    /**
     * What they did lately on every site (12-12, the owner: "interconnect the websites … everything better"; a person's
     * page gathers their things from every site). Network's own feed already holds every site's items with the person
     * behind each: their newest public ones, any site, one per address; a new profile picture is not news here. Pictures
     * go through the feed's own picture address (a shop's picture never loads from the shop).
     */
    async function recentOf(subject) {
        if (!subject) return [];
        let rows = [];
        try {
            rows = await db.prepare(`SELECT source_service, source_type, source_id, kind, title, url, site_name, picture_url, later_picture_url, live_now, occurred_at FROM feed_items
                WHERE actor_subject = ? AND visibility = 'public' AND source_type <> 'avatar' ORDER BY occurred_at DESC LIMIT 30`).all(subject);
        } catch (err) { if (log && log.warn) log.warn('[profile] recent:', err.message); return []; }
        const seen = new Set();
        const out = [];
        for (const r of rows) {
            const url = String(r.url || '');
            if (!/^https:\/\//.test(url) || seen.has(url)) continue;
            seen.add(url);
            const stream = r.source_service === 'live' && ['stream', 'watched'].includes(r.source_type) && /^\d{1,12}$/.test(String(r.source_id));
            // A public stream's first-frame address often answers a valid, black JPEG. Skip it, not
            // just a broken request. Later captures go direct to Live's public thumbnail check.
            const later = stream ? (storedLater(r.later_picture_url, r.source_id) || (r.source_type === 'stream' ? laterFrame(r.picture_url, r.source_id, r.occurred_at, 'https://openvibe.live', now()) : null)) : null;
            const pic = !stream && r.picture_url && /^https:\/\//.test(r.picture_url) ? (pictures ? pictures.addressOf(r.picture_url) : r.picture_url) : null;
            // The feed's own view ref for the item (views/counts refOf: a picture or file is Media's object), so this card
            // and the feed's card add to one number.
            const ref = refOf(r);
            out.push({ kind: String(r.kind || ''), title: String(r.title || '').slice(0, 160), url, site: String(r.site_name || '').slice(0, 40), picture: pic, ...(stream ? { streamId: String(r.source_id), laterPicture: later, liveNow: r.live_now === true } : {}), at: r.occurred_at ? new Date(r.occurred_at).toISOString() : null,
                view: ref && ref.id.length <= 200 ? `${ref.service}:${ref.kind}:${ref.id}` : null });
            if (out.length >= 12) break;
        }
        return out;
    }

    async function pageHandler(req, res, next) {
        try {
            res.set('Cache-Control', 'no-store');
            const found = await find(req.params.username);
            if (!found) return next();
            const canonical = found.moved || found.user.username;
            if (found.moved || req.params.username !== canonical || String(req.hostname || '').toLowerCase() === 'openvibe.my') {
                return move(req, res, canonical);
            }
            const u = found.user;
            const [inv, page, recent, train] = await Promise.all([Number(u.profile_public) ? wearsOf(u.subject_id) : null, pageOf(u), Number(u.profile_public) ? recentOf(u.subject_id) : [], aiTraining.trainFor(db, u.id)]);
            res.set('Content-Type', 'text/html; charset=utf-8');
            // "Use my public posts for AI training": the page passes the person's answer to Shared as `train` (null when it
            // could not be read, which Shared reads as no). Off: its head and headers say so, and so does its Markdown copy,
            // which the agent layer makes from this page and its headers (server/identity/ai-training.js).
            if (!seo.mayTrain({ train })) aiTraining.noTrainingHeaders(res);
            // A person's public profile lives on openvibe.network (the owner, 11-08: "OpenVibe.My is for users' stuff,
            // the profiles should be on .Network"). openvibe.my is the person's own hub: /@name there moves here.
            const declined = String((req.headers && (req.headers.dnt || '')) || '') === '1' || String((req.headers && (req.headers['sec-gpc'] || '')) || '') === '1';
            // Profiles linked by a code: the page JSON's own list (pageOf), so /@name and other sites show the same badges.
            res.send(renderPage(u, inv, SITE, page.places, await require('../levels/store').total(db, u.id), recent, { track: !declined, train, now: now(), faces: await require('./faces').mode(db).catch(() => 'letters'), proofs: page.code_links }));
        } catch (err) { next(err); }
    }

    const api = express.Router();
    api.get('/:username', async (req, res, next) => {
        try {
            const found = await find(req.params.username);
            res.set('Cache-Control', 'no-store');
            if (!found) return res.status(404).json({ error: 'not_found' });
            // An API answer is never cached as a permanent move (11-14): 307, no-store.
            if (found.moved) return res.status(307).set('Location', `/api/v1/profiles/${encodeURIComponent(found.moved)}${query(req)}`).json({ moved_to: found.moved });
            res.json({ profile: await profileOf(found.user) });
        } catch (err) { next(err); }
    });

    // Stable public-page JSON read. It intentionally contains only fields already visible while signed out.
    const pageApi = async (req, res, next) => {
        try {
            const found = await find(req.params.handle);
            res.set('Cache-Control', 'no-store');
            if (!found) return res.status(404).json({ error: 'not_found' });
            if (found.moved) return res.status(307).set('Location', `/api/v1/people/@${encodeURIComponent(found.moved)}/page${query(req)}`).json({ moved_to: found.moved });
            if (req.params.handle !== found.user.username) return res.status(307).set('Location', `/api/v1/people/@${encodeURIComponent(found.user.username)}/page${query(req)}`).json({ moved_to: found.user.username });
            res.json({ person: await pageOf(found.user) });
        } catch (err) { next(err); }
    };

    return { pageHandler, subjectHandler, pageApi, api, find, pageOf, profileOf, itemsOf, badgesOf, achievementsOf };
}

// ── The page ───────────────────────────────────────────────────

/** The item's picture: a Media image, or its emoji, on a square tinted by rarity. */
function art(i, size = 'md') {
    const a = i.art || {};
    if (a.media_id && /^[A-Za-z0-9_-]{1,80}$/.test(String(a.media_id))) {
        // 12-15 (the owner: "Broken icons"): Media's 160 px WebP, never the drawing's own SVG. 120 of Live's item drawings
        // name xmlns twice on <svg>, which a browser refuses to draw; Media repairs that when it makes a copy.
        return `<span class="pf-art pf-art-${size} r-${i.rarity}"><img src="https://openvibe.media/o/${esc(a.media_id)}?w=160&amp;fmt=webp" alt="" loading="lazy" decoding="async" width="64" height="64"></span>`;
    }
    return `<span class="pf-art pf-art-${size} r-${i.rarity}" aria-hidden="true">${esc(String(a.emoji || '◆').slice(0, 8))}</span>`;
}
const rarityBadge = (r) => `<span class="pf-rarity r-${esc(r)}">${esc(RARITY_LABEL[r] || r)}</span>`;

/** "Nov 7, 2026" from an ISO day, in the page's own words (no locale surprises on the server); "Nov 7" when the page
 *  says it is that year now (nowMs), so a card's line keeps its time beside its views. */
function monthDay(day, nowMs = null) {
    const [y, m, d] = String(day).split('-').map(Number);
    const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    if (!names[m - 1]) return '';
    return Number.isFinite(nowMs) && new Date(nowMs).getUTCFullYear() === y ? `${names[m - 1]} ${d}` : `${names[m - 1]} ${d}, ${y}`;
}

// The mark of each kind of place (24 px line icons, the stroke in the text's colour).
const PLACE_ICON = {
    live: '<path d="M12 12v.01M8.5 15.5a5 5 0 0 1 0-7M15.5 8.5a5 5 0 0 1 0 7M5.6 18.4a9 9 0 0 1 0-12.8M18.4 5.6a9 9 0 0 1 0 12.8"/>',
    video: '<rect x="3" y="5.5" width="13" height="13" rx="2.5"/><path d="M16 10.5l5-3v9l-5-3"/>',
    site: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 2.6 14.6 0 17M12 3.5c-2.6 2.4-2.6 14.6 0 17"/>',
    paste: '<path d="M9 8l-4 4 4 4M15 8l4 4-4 4"/>',
    picture: '<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M5 17l4.5-4.5 3 3 2.5-2.5L20 17"/>',
};
const pictureSize = require('../../public/js/icon-sizes');
const placeIcon = (kind) => `<span class="pf-place-i pf-place-i--${kind}" aria-hidden="true"><svg viewBox="0 0 24 24" ${pictureSize.attrs(24)}>${PLACE_ICON[kind]}</svg></span>`;
const clock = (sec) => (sec >= 3600 ? `${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}` : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`);
/** One place as a card: what it is (its picture, or the mark of its kind), its name, and a line that says the kind. */
// A card that names its item (view: "service:kind:id", the one ref every site uses for it) counts its impression once a
// second on screen and shows the item's number in its meta line (openvibe-shared ov-views.js, 12-25, the owner: "add
// the views feature to everything else"). The line stays one line: what and where end in an ellipsis, never the time
// (when) or the number.
const placeCard = ({ url, media, title, line, when = '', cls = '', view = null }) => `<li class="pf-place${cls ? ` ${cls}` : ''}"><a href="${esc(url)}"${view ? ` data-ov-view="${esc(view)}" data-ov-view-site="network"` : ''}>${media}<span class="pf-place-t"><strong>${title}</strong>${view
    ? `<span class="pf-meta"><span class="pf-meta-t">${line}</span>${when ? `<span class="pf-meta-w">&#160;·&#160;${when}</span>` : ''}<span class="pf-views" data-ov-view-count></span></span>`
    : `<span>${[line, when].filter(Boolean).join(' · ')}</span>`}</span></a></li>`;

/** The pinned video or clip, first and large: its OpenVibe.Media picture, its title, and what it is. */
function featuredHtml(f) {
    if (!f) return '';
    const what = `${f.kind === 'clip' ? 'Clip' : 'Video'}${f.seconds ? ` · ${esc(clock(f.seconds))}` : ''}`;
    return `<section class="pf-section" aria-labelledby="pf-featured"><h2 id="pf-featured">Featured</h2><a class="pf-featured" href="${esc(f.url)}">`
        + (f.thumb ? `<span class="pf-featured-pic"><img src="${esc(f.thumb)}?w=960&amp;fmt=webp" alt="" decoding="async" width="640" height="360"></span>` : placeIcon('video'))
        + `<span class="pf-place-t"><strong>${esc(f.title)}</strong><span>${what}</span></span></a></section>`;
}

function publicPlacesHtml(places, counted = false) {
    const cards = [];
    const pinned = places.featured ? places.featured.url : null;
    if (places.live) {
        const live = places.live, on = live.is_live === true, handle = `@${esc(live.username || live.title)}`;
        // On now: the stream's newest frame and its title; otherwise the channel's mark and handle. The mark stays under
        // the frame, so a frame that is gone by the time it loads (the stream just ended) leaves the mark, not a hole.
        const media = on && LIVE_PICTURE_RE.test(String(live.picture || ''))
            ? `<span class="pf-place-pic pf-place-pic--live">${placeIcon('live')}<img src="${esc(live.picture)}" alt="" loading="lazy" decoding="async" width="96" height="54"></span>` : placeIcon('live');
        const named = on && live.stream_title;
        cards.push(placeCard({ url: live.url, media, cls: on ? 'is-live' : '', title: named ? esc(live.stream_title) : handle,
            line: on ? `<span class="pf-live">Live now</span>${named ? ` · ${handle}` : ''}` : 'Live channel' }));
    }
    for (const video of (places.videos || []).filter((v) => v.url !== pinned)) cards.push(placeCard({ url: video.url, cls: 'pf-place--video',
        media: video.thumb ? `<span class="pf-place-pic"><img src="${esc(video.thumb)}?w=320&amp;fmt=webp" alt="" loading="lazy" decoding="async" width="96" height="54">${video.seconds ? `<b>${esc(clock(video.seconds))}</b>` : ''}</span>` : placeIcon('video'),
        title: esc(video.title), line: `Video${video.date ? ` · ${esc(monthDay(video.date))}` : ''}${!video.thumb && video.seconds ? ` · ${esc(clock(video.seconds))}` : ''}` }));
    for (const space of places.spaces || []) cards.push(placeCard({ url: space.url, view: counted ? space.view : null, media: placeIcon('site'), title: esc(space.title), line: 'Published site' }));
    for (const site of places.sites || []) cards.push(placeCard({ url: site.url, media: placeIcon('site'), title: esc(site.name), line: `Website · ${esc(site.hostname)}` }));
    for (const paste of places.community || []) cards.push(placeCard({ url: paste.url, view: counted ? paste.view : null, media: placeIcon(paste.kind === 'Picture' ? 'picture' : 'paste'), title: esc(paste.title),
        line: paste.kind && paste.kind !== 'Paste' ? `${esc(paste.kind)} · Community paste` : 'Community paste' }));
    if (!cards.length) return featuredHtml(places.featured);
    return `${featuredHtml(places.featured)}<section class="pf-section" aria-labelledby="pf-places"><h2 id="pf-places">On OpenVibe</h2><ul class="pf-places">${cards.join('')}</ul></section>`;
}

function showcaseHtml(inv, name) {
    if (!inv.showcase.length) return '';
    return `<section class="pf-section" aria-labelledby="pf-wearing"><h2 id="pf-wearing">Wearing</h2>
<ul class="pf-showcase">${inv.showcase.map((i) => `<li class="pf-worn r-${esc(i.rarity)}"><a href="${esc(i.url)}">${art(i, 'lg')}<span class="pf-worn-body"><span class="pf-kind">${esc(i.kind_name)}</span><span class="pf-name">${esc(i.name)}</span>${rarityBadge(i.rarity)}</span></a></li>`).join('')}</ul>
<p class="pf-note">What ${esc(name)} shows in chat, on stream overlays and here.</p></section>`;
}

/** Quest badges: one chip each, newest first, linking to the quests that award them. */
function badgesHtml(inv) {
    if (!inv.badges || !inv.badges.length) return '';
    return `<section class="pf-section" aria-labelledby="pf-badges"><h2 id="pf-badges">Badges <span class="pf-count">${inv.badges.length}</span></h2>
<ul class="pf-badges">${inv.badges.map((b) => {
        // Each badge wears its own picture (what it was earned for); the medal only when it has none.
        const site = b.site ? siteForHost(b.site) : null;
        const when = b.awarded_at && monthOf(b.awarded_at) ? monthOf(b.awarded_at) : '';
        const title = `${when ? `Earned ${when}` : 'Earned'} on OpenVibe.Quest${site ? `: an ${fullName(site)} quest` : ''}`;
        const ic = b.icon ? `<span class="pf-badge-ic is-glyph" aria-hidden="true">${glyphs.svg(b.icon)}</span>` : '<span class="pf-badge-ic" aria-hidden="true">🏅</span>';
        return `<li><a class="pf-badge" href="${QUEST_SITE}/" title="${esc(title)}">${ic}<span>${esc(b.name)}</span>${when ? `<small>${esc(when)}</small>` : ''}</a></li>`;
    }).join('')}</ul></section>`;
}

/** Games: each game the person played with its achievements (newest first), Steam-style; links to the game's row on OpenVibe.Games. */
function gamesHtml(inv) {
    const a = inv.achievements;
    if (!a || !a.games.length) return '';
    return `<section class="pf-section" aria-labelledby="pf-games"><h2 id="pf-games">Games <span class="pf-count">${a.games.length}</span></h2>
<ul class="pf-games">${a.games.map((g) => `<li class="pf-game"><a class="pf-game-head" href="${esc(g.url)}"><span class="pf-game-name">${esc(g.name)}</span><span class="pf-game-n">${esc(plural(g.count, 'achievement', 'achievements'))}</span></a>
<ul class="pf-ach">${g.recent.map((x) => `<li title="${esc(x.description || x.name)}"><span aria-hidden="true">🏆</span> ${esc(x.name)}${x.unlocked_at && monthOf(x.unlocked_at) ? ` <small>${esc(monthOf(x.unlocked_at))}</small>` : ''}</li>`).join('')}</ul></li>`).join('')}</ul></section>`;
}

/** Break opportunities in a run-together name (CrackheadCarl → Crackhead<wbr>Carl): on escaped text, letters only. */
const softBreaks = (escaped) => escaped.replace(/([a-z])([A-Z])/g, '$1<wbr>$2');

function itemsHtml(inv, u) {
    const name = esc(u.display_name || u.username);
    if (inv.unavailable) return `<section class="pf-section" aria-labelledby="pf-items"><h2 id="pf-items">Items</h2><p class="pf-empty">The items could not be loaded just now. They are safe on <a href="${INVENTORY_SITE}/">OpenVibe.Inventory</a>; try again in a minute.</p></section>`;
    if (!inv.items.length) return `<section class="pf-section" aria-labelledby="pf-items"><h2 id="pf-items">Items</h2><p class="pf-empty">${name} has no items yet. Items come from streaming, chatting and playing on OpenVibe sites. <a href="${INVENTORY_SITE}/items">See what there is</a>.</p></section>`;
    const groups = new Map();
    for (const i of inv.items) {
        if (!groups.has(i.kind)) groups.set(i.kind, { name: i.kind_name, list: [] });
        groups.get(i.kind).list.push(i);
    }
    const worn = new Set(inv.showcase.map((i) => i.instance_id));
    const sorted = [...groups.values()].sort((a, b) => b.list.length - a.list.length || a.name.localeCompare(b.name));
    const all = SUBJECT_RE.test(String(u.subject_id || '')) ? `${INVENTORY_SITE}/u/${u.subject_id}` : `${INVENTORY_SITE}/`;
    return `<section class="pf-section" aria-labelledby="pf-items"><h2 id="pf-items">Items <span class="pf-count">${inv.more ? `${inv.total}+` : inv.total}</span></h2>
${sorted.map((g) => {
        g.list.sort((a, b) => rarityRank(b.rarity) - rarityRank(a.rarity) || a.name.localeCompare(b.name));
        return `<h3 class="pf-kind-head">${esc(g.name)} <span class="pf-count">${g.list.length}</span></h3>
<ul class="pf-grid">${g.list.map((i) => `<li class="pf-card r-${esc(i.rarity)}${worn.has(i.instance_id) ? ' is-worn' : ''}"><a href="${esc(i.url)}" title="${esc(`${i.name} · ${RARITY_LABEL[i.rarity]}`)}">${art(i)}<span class="pf-card-name">${softBreaks(esc(i.name))}</span>${rarityBadge(i.rarity)}${worn.has(i.instance_id) ? '<span class="pf-worn-tag">Worn</span>' : ''}</a></li>`).join('')}</ul>`;
    }).join('\n')}
<p class="pf-note"><a href="${esc(all)}">${inv.more ? 'Every item' : 'This inventory'} on OpenVibe.Inventory</a> · <a href="${INVENTORY_SITE}/items">Every item there is</a></p></section>`;
}

/** The kind of a feed item, in a word, and the mark it wears when it has no picture. */
const RECENT_KIND = {
    live: ['Stream', 'live'], stream: ['Stream', 'live'], video: ['Video', 'video'], clip: ['Clip', 'video'], recording: ['Recording', 'video'],
    pic: ['Picture', 'picture'], meme: ['Meme', 'picture'], post: ['Post', 'paste'], update: ['Update', 'paste'], news: ['News', 'paste'],
    deal: ['Deal', 'site'], game: ['Game', 'site'], quest: ['Quest', 'site'], work: ['Job', 'site'], wiki: ['Wiki', 'paste'], poll: ['Poll', 'paste'],
};
function recentCandidates(it, places, avatar) {
    const p = places.recentPictures || {};
    const candidates = [];
    const add = (url, kind = 'picture') => {
        if (url && !candidates.some((v) => v.url === url)) candidates.push({ url, kind });
    };
    if (it.streamId) {
        // Exact public recording, later frame of this stream, channel cover, then the person's own
        // public avatar. No first frame (no cheap blackness metadata yet) and no ended live URL.
        add(p.recordings && p.recordings[it.streamId]);
        add(it.laterPicture);
        if (it.liveNow && places.live?.picture === `https://openvibe.live/api/thumbnails/stream-${it.streamId}-live.jpg`) add(places.live.picture);
        add(p.cover);
        add(avatar, 'avatar');
    } else add(it.picture);
    return candidates;
}
function recentHtml(items, places = {}, counted = false, nowMs = null, avatar = null) {
    const shown = new Set([...(places.videos || []), ...(places.spaces || []), ...(places.community || [])].map((p) => p && p.url).filter(Boolean));
    const cards = (items || []).filter((it) => !shown.has(it.url)).map((it) => {
        const [word, mark] = RECENT_KIND[it.kind] || ['Shared', 'site'];
        const day = typeof it.at === 'string' && /^\d{4}-\d\d-\d\d/.test(it.at) ? monthDay(it.at.slice(0, 10), nowMs) : '';
        const candidates = recentCandidates(it, places, avatar);
        // The kind mark is always present, with or without JS. The fixed-size slot keeps the text
        // from jumping when one candidate fails or every candidate is gone.
        const media = `<span class="pf-recent-pic"${candidates.length ? ` data-pf-pictures="${esc(JSON.stringify(candidates))}"` : ''}>${placeIcon(mark)}${candidates.length ? `<img src="${esc(candidates[0].url)}" alt="" loading="lazy" decoding="async" width="96" height="54">` : ''}</span>`;
        return placeCard({ url: it.url, view: counted ? it.view : null, media, cls: candidates.length ? 'pf-place--video' : '', title: esc(it.title), line: [word, esc(it.site)].filter(Boolean).join(' · '), when: day ? esc(day) : '' });
    });
    if (!cards.length) return '';
    return `<section class="pf-section" aria-labelledby="pf-recent"><h2 id="pf-recent">Lately on OpenVibe</h2><ul class="pf-places">${cards.join('')}</ul></section>`;
}

/**
 * What the page shows of the stored public fields: the description, the links it draws (the first 8 stored, https
 * without a user or password) and whether search engines may list it (public, not a test account, and a page
 * description or any stored link). The admin brand readback (server/profile/brand-check.js) reads this same answer.
 */
function pageFacts(u, isPublic) {
    const isTest = !!Number(u.is_test);
    const bio = isPublic ? String(u.public_page_bio || u.bio || '').trim().slice(0, 280) : '';
    let publicLinks = [];
    try { publicLinks = typeof u.public_page_links === 'string' ? JSON.parse(u.public_page_links) : (u.public_page_links || []); } catch {}
    if (!Array.isArray(publicLinks)) publicLinks = [];
    const links = !isPublic ? [] : publicLinks.slice(0, 8).map((link) => {
        let href = '';
        try { const parsed = new URL(link.url); if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) href = parsed.href; } catch {}
        return href ? { href, label: String(link.label || '').slice(0, 40) } : null;
    }).filter(Boolean);
    const indexable = isPublic && !isTest && (!!String(u.public_page_bio || '').trim() || publicLinks.length > 0);
    return { isTest, bio, publicLinks, links, indexable };
}

/**
 * Profiles elsewhere linked by a code: a badge with the place's mark and the profile's link, "Checked" beside it. Never
 * a sign-in and never the person's own claim alone: the code was found on that profile. rel="me" lets the place (Mastodon)
 * see the link back.
 */
function proofsHtml(proofs, name) {
    if (!Array.isArray(proofs) || !proofs.length) return '';
    const mark = (m) => (m && m.brand && brands.get(m.brand) ? brands.svg(m.brand, { size: 18 }) : glyphs.svg((m && m.icon) || 'link'));
    return `<nav aria-label="${esc(name)} elsewhere"><ul class="pf-proofs">${proofs.slice(0, 12).map((p) => `<li><a rel="me noopener noreferrer" href="${esc(p.url)}" title="Linked with a code put on this profile"><span class="pf-proof-i" aria-hidden="true">${mark(p.mark)}</span><span class="pf-proof-t">${esc(p.label)}${p.handle ? ` <small>${esc(p.handle)}</small>` : ''}</span><span class="pf-proof-ok">Checked</span></a></li>`).join('')}</ul></nav>`;
}

function renderPage(u, inv, origin = SITE, places = { spaces: [], community: [], videos: [] }, level = null, recent = [], options = {}) {
    const canonicalUrl = `${origin}/@${encodeURIComponent(u.username)}`;
    const name = u.display_name || u.username;
    // A test account is marked wherever the person's own page is shown: it never reaches a public list or feed, so
    // the badge is the only honest way to say "this is a probe, not a member".
    const isTest = !!Number(u.is_test);
    const isPublic = !!inv;
    const mark = isPublic ? nameAttr(u) : '';
    // What they wear shows on the profile itself: the name effect on their name (items.css), the hat on the picture.
    const worn = (kind) => (isPublic ? inv.showcase.find((i) => i.kind === kind) : null);
    const fx = worn('live.name_effect');
    const fxClass = fx && NAME_FX_RE.test(String((fx.art || {}).token || '')) ? fx.art.token : null;
    const hat = worn('live.hat');
    const hatGlyph = hat && (hat.art || {}).emoji ? String(hat.art.emoji).slice(0, 8) : null;
    // A community badge they wear (the Workshop, network.badge): its reviewed image before their name.
    const badge = worn('network.badge');
    const badgeId = badge && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String((badge.art || {}).media_id || '')) ? badge.art.media_id : null;
    const color = COLOR_RE.test(String(u.profile_color || '')) ? u.profile_color : '#3b82f6';
    const since = monthOf(u.created_at);
    const viewRef = profileViewRef(u, { track: !(options && options.track === false) });
    const viewMeta = viewRef ? `<meta name="ov-open-view" content="${esc(JSON.stringify(viewRef))}">` : '';
    const { bio, publicLinks, links, indexable } = pageFacts(u, isPublic);
    // `train` (options: the person's use_for_training) by Shared's rule: anything but true adds noai, noimageai. A page open
    // to search whose person said yes says index, follow, so the agent layer makes its Markdown copy (/@name.md; the page
    // itself is no-store). Said no: no copy, as Shared's "For AI agents" text in a copy still welcomes training.
    const mayTrain = seo.mayTrain(options);
    const robots = !indexable ? (mayTrain ? 'noindex' : seo.noAi('noindex')) : mayTrain ? 'index, follow' : seo.noAi('');
    const title = `${name} (@${u.username}) · OpenVibe`;
    const description = !isPublic
        ? `${name} on OpenVibe. This profile is private.`
        : (bio ? bio.slice(0, 155) : `${name}'s profile on OpenVibe${inv.total ? `: ${plural(inv.total, 'item', 'items')}` : ''}${inv.showcase.length ? `, wearing ${inv.showcase.slice(0, 3).map((i) => i.name).join(', ')}` : ''}.`);
    const stats = isPublic ? [
        since ? `<li><span class="pf-stat-k">Member since</span><span class="pf-stat-v">${esc(since)}</span></li>` : '',
        inv.badges && inv.badges.length ? `<li><span class="pf-stat-k">Badges</span><span class="pf-stat-v">${inv.badges.length}</span></li>` : '',
        inv.achievements && inv.achievements.total ? `<li><span class="pf-stat-k">Achievements</span><span class="pf-stat-v">${inv.achievements.total}</span></li>` : '',
        inv.unavailable ? '' : `<li><span class="pf-stat-k">Items</span><span class="pf-stat-v">${inv.more ? `${inv.total}+` : inv.total}</span></li>`,
        inv.items.length ? `<li><span class="pf-stat-k">Rarest</span><span class="pf-stat-v">${esc(RARITY_LABEL[inv.items.reduce((best, i) => (rarityRank(i.rarity) > rarityRank(best) ? i.rarity : best), 'common')])}</span></li>` : '',
    ].join('') : '';
    const ld = isPublic ? seo.jsonLdTag({
        '@context': 'https://schema.org', '@type': 'ProfilePage', url: canonicalUrl, name: title,
        ...(String(u.created_at || '').length >= 10 ? { dateCreated: String(u.created_at).slice(0, 10) } : {}),
        mainEntity: { '@type': 'Person', name, alternateName: `@${u.username}`, image: avatarUrl(u, 256, options && options.faces), url: canonicalUrl, ...(bio ? { description: bio } : {}) },
    }) : '';
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(canonicalUrl)}">
<meta name="robots" content="${robots}">
<meta property="og:type" content="profile">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonicalUrl)}">
<meta property="og:image" content="${esc(avatarUrl(u, 256, options && options.faces))}">
<meta property="profile:username" content="${esc(u.username)}">
${viewMeta}
<link rel="alternate" type="application/json" href="/api/v1/profiles/${esc(encodeURIComponent(u.username))}">
${require('openvibe-shared/app-icon').headTags({ site: 'network', iconBase: '/assets' })}
<meta name="color-scheme" content="dark light">
<script src="/shared/theme-loader.js" defer></script>
${fxClass ? '<link rel="stylesheet" href="/shared/items.css">' : ''}
${ld}
<style>
*,*::before,*::after{box-sizing:border-box}
:root{--bg-primary:#0a0f1c;--bg-secondary:#101828;--bg-card:#0f172a;--border:#1f2d47;--accent:#3b82f6;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3;
--r-common:#94a3b8;--r-uncommon:#22c55e;--r-rare:#3b82f6;--r-epic:#a855f7;--r-legendary:#f59e0b}
html,body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
a{color:var(--accent)}
.pf{max-width:1040px;margin:0 auto;padding:20px 16px 48px}
.pf-hero{position:relative;border:1px solid var(--border);border-radius:18px;overflow:hidden;background:var(--bg-secondary)}
.pf-banner{height:96px;background:linear-gradient(120deg,color-mix(in srgb,var(--pf-color) 70%,transparent),color-mix(in srgb,var(--pf-color) 18%,transparent) 60%,transparent),var(--bg-card)}
.pf-head{display:flex;gap:20px;align-items:flex-end;padding:0 24px 20px;margin-top:-52px;flex-wrap:wrap}
.pf-pic{position:relative;flex:none}.pf-hat{position:absolute;top:-22px;left:50%;transform:translateX(-50%) rotate(-12deg);font-size:40px;line-height:1;filter:drop-shadow(0 3px 4px rgba(0,0,0,.45));pointer-events:none}
.pf-avatar{width:${PROFILE_AVATAR.wide}px;height:${PROFILE_AVATAR.wide}px;border-radius:50%;object-fit:cover;border:4px solid var(--bg-secondary);box-shadow:0 0 0 2px var(--pf-color);background:var(--bg-card);flex:none}
.pf-who{flex:1;min-width:200px;padding-top:56px}
.pf-who h1{margin:0;font-size:clamp(1.5rem,4vw,2.1rem);line-height:1.15;overflow-wrap:anywhere}
.pf-name-badge{width:.85em;height:.85em;margin-right:.25em;vertical-align:-.08em;border-radius:6px;object-fit:contain}
.pf-handle{margin:.2em 0 0;color:var(--text-secondary)}
.pf-test-tag{display:inline-block;margin-left:.5em;padding:.15em .5em;border-radius:999px;font-size:.7rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:rgba(139,92,246,.15);color:#a78bfa}.pf-places a .pf-live{display:inline-flex;align-items:center;gap:6px;color:var(--live-red,#e5484d);font-weight:700}.pf-live::before{content:'';width:8px;height:8px;border-radius:50%;background:currentColor}
.pf-bio{margin:0;padding:0 24px 18px;color:var(--text-primary);line-height:1.6;white-space:pre-line;overflow-wrap:anywhere;max-width:72ch}
.pf-stats{list-style:none;display:flex;flex-wrap:wrap;gap:8px;margin:0;padding:0 24px 22px}
.pf-stats li{display:flex;flex-direction:column;gap:2px;padding:8px 14px;border:1px solid var(--border);border-radius:12px;background:var(--bg-card);min-width:110px}
.pf-stat-k{font-size:.75rem;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted)}
.pf-stat-v{font-weight:700}
.pf-private{margin:0;padding:0 24px 24px;color:var(--text-secondary)}
.pf-section{margin-top:28px}
.pf-section h2{font-size:1.15rem;margin:0 0 12px;display:flex;align-items:center;gap:8px}
.pf-kind-head{font-size:.85rem;text-transform:uppercase;letter-spacing:.06em;color:var(--text-secondary);margin:20px 0 10px;display:flex;align-items:center;gap:8px}
.pf-count{font-size:.75rem;font-weight:700;padding:.1rem .5rem;border-radius:999px;background:color-mix(in srgb,var(--accent) 16%,transparent);color:var(--text-primary);letter-spacing:0;text-transform:none}
.pf-showcase{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}
.pf-worn a{display:flex;gap:14px;align-items:center;padding:14px;border-radius:14px;text-decoration:none;color:inherit;border:1px solid color-mix(in srgb,var(--rc) 45%,var(--border));background:linear-gradient(135deg,color-mix(in srgb,var(--rc) 14%,var(--bg-secondary)),var(--bg-secondary))}
.pf-worn a:hover,.pf-worn a:focus-visible{border-color:var(--rc)}
.pf-worn-body{display:flex;flex-direction:column;gap:3px;min-width:0}
.pf-kind{font-size:.75rem;text-transform:uppercase;letter-spacing:.06em;color:var(--text-muted)}
.pf-name{font-weight:700;overflow-wrap:anywhere}
.pf-grid{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:10px}
.pf-card a{position:relative;display:flex;flex-direction:column;align-items:center;gap:6px;padding:12px 10px;border-radius:12px;border:1px solid var(--border);border-bottom:3px solid var(--rc);background:var(--bg-secondary);text-decoration:none;color:inherit;text-align:center;height:100%}
.pf-card a:hover,.pf-card a:focus-visible{border-color:var(--rc);background:color-mix(in srgb,var(--rc) 8%,var(--bg-secondary))}
.pf-card-name{font-size:.85rem;font-weight:600;overflow-wrap:anywhere}
.pf-worn-tag{position:absolute;top:6px;right:6px;font-size:.75rem;font-weight:700;padding:.05rem .4rem;border-radius:999px;background:var(--accent-strong, var(--accent, #3472d8));color:var(--on-accent-strong, var(--on-accent,#fff))}
.pf-art{display:inline-flex;align-items:center;justify-content:center;border-radius:12px;background:radial-gradient(circle at 50% 35%,color-mix(in srgb,var(--rc) 30%,transparent),color-mix(in srgb,var(--rc) 8%,var(--bg-card)));flex:none;overflow:hidden}
.pf-art-md{width:56px;height:56px;font-size:28px}.pf-art-lg{width:68px;height:68px;font-size:34px}
.pf-art img{width:100%;height:100%;object-fit:cover}
.pf-rarity{font-size:.75rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:color-mix(in srgb,var(--rc) 70%,var(--text-primary))}
.r-common{--rc:var(--r-common)}.r-uncommon{--rc:var(--r-uncommon)}.r-rare{--rc:var(--r-rare)}.r-epic{--rc:var(--r-epic)}.r-legendary{--rc:var(--r-legendary)}
.pf-badges{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:8px}
.pf-badge{display:inline-flex;align-items:center;gap:8px;min-height:44px;box-sizing:border-box;padding:7px 14px 7px 10px;border-radius:999px;border:1px solid color-mix(in srgb,var(--r-legendary) 40%,var(--border));background:color-mix(in srgb,var(--r-legendary) 10%,var(--bg-secondary));color:var(--text-primary);text-decoration:none;font-weight:600;font-size:.88rem}
.pf-badge:hover,.pf-badge:focus-visible{border-color:var(--r-legendary)}
.pf-badge small{font-weight:500;color:var(--text-muted);font-size:.75rem}
.pf-badge-ic{font-size:1.05rem}.pf-badge-ic.is-glyph{display:inline-grid;place-items:center;width:20px;height:20px;flex:none;color:color-mix(in srgb,var(--r-legendary) 72%,var(--text-primary))}.pf-badge-ic.is-glyph svg{width:17px;height:17px}
.pf-games{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(300px,100%),1fr));gap:12px}
.pf-game{border:1px solid var(--border);border-radius:14px;background:var(--bg-secondary);padding:12px 14px;min-width:0}
.pf-game-head{display:flex;justify-content:space-between;gap:10px;align-items:baseline;text-decoration:none;color:inherit;margin-bottom:8px}
.pf-game-name{font-weight:700;overflow-wrap:anywhere}.pf-game-n{font-size:.8rem;color:var(--text-muted);flex:none}
.pf-ach{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:minmax(0,1fr);gap:4px;font-size:.88rem}
.pf-ach li{overflow-wrap:anywhere}.pf-ach small{color:var(--text-muted);font-size:.75rem}
.pf-empty{color:var(--text-secondary);padding:18px;border:1px dashed var(--border);border-radius:12px;margin:0}
.pf-note{color:var(--text-secondary);font-size:.85rem;margin:12px 0 0}
.pf-links{display:flex;flex-wrap:wrap;gap:10px;list-style:none;margin:0 0 18px;padding:0 24px}.pf-links a{display:inline-flex;min-height:44px;align-items:center;padding:8px 14px;border:1px solid var(--border);border-radius:999px;color:var(--text-primary);text-decoration:none}
.pf-proofs{display:flex;flex-wrap:wrap;gap:8px;list-style:none;margin:0 0 18px;padding:0 24px}.pf-proofs li{min-width:0;max-width:100%}.pf-proofs a{display:flex;align-items:center;gap:8px;min-height:44px;max-width:100%;padding:6px 12px 6px 8px;border:1px solid var(--border);border-radius:999px;color:var(--text-primary);text-decoration:none;overflow-wrap:anywhere}.pf-proofs a:hover,.pf-proofs a:focus-visible{border-color:var(--accent)}.pf-proof-i{display:grid;place-items:center;flex:none;width:28px;height:28px;border-radius:50%;background:color-mix(in srgb,var(--accent) 13%,transparent)}.pf-proof-i svg{width:18px;height:18px}.pf-proof-t{min-width:0;font-weight:600}.pf-proof-t small{font-weight:400;color:var(--text-secondary)}.pf-proof-ok{flex:none;font-size:.78rem;color:var(--success-text,var(--success,#34d399))}
@media(max-width:600px){.pf-links{display:grid;padding:0 24px}.pf-links a{justify-content:center;min-height:50px;border-radius:14px;font-weight:650}}
.pf-places{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(230px,100%),1fr));gap:12px;list-style:none;padding:0;margin:0}.pf-places li{min-width:0}.pf-places a{display:flex;align-items:center;gap:12px;min-height:72px;padding:10px 14px 10px 10px;transition:border-color .15s ease,transform .15s ease;border:1px solid var(--border);border-radius:14px;background:var(--bg-secondary);color:var(--text-primary);text-decoration:none;overflow-wrap:anywhere}.pf-places a:hover{border-color:color-mix(in srgb,var(--accent,#3b82f6) 55%,var(--border))}.pf-places a:active{transform:scale(.99)}.pf-place-t{display:grid;gap:3px;min-width:0}.pf-place-t strong{overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}.pf-place-t>span{font-size:.82rem;color:var(--text-secondary)}.pf-meta{display:flex;align-items:center;min-width:0}.pf-meta-t{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.pf-meta-w,.pf-views{flex:none;white-space:nowrap}.pf-views:not(:empty)::before{content:'\\00b7';margin-left:.35em}.pf-place-i{display:grid;place-items:center;flex:none;width:52px;height:52px;border-radius:14px;background:color-mix(in srgb,var(--accent,#3b82f6) 13%,transparent);color:var(--accent-text,var(--accent,#3b82f6))}.pf-place-i svg{width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}.pf-place-i--live{background:color-mix(in srgb,var(--live-red,#e5484d) 14%,transparent);color:var(--live-red,#e5484d)}.pf-place.is-live a{border-color:color-mix(in srgb,var(--live-red,#e5484d) 55%,var(--border))}.pf-place-i--site{background:color-mix(in srgb,var(--success,#34d399) 13%,transparent);color:var(--success-text,var(--success,#34d399))}.pf-place-i--paste,.pf-place-i--picture{background:color-mix(in srgb,#a78bfa 15%,transparent);color:#a78bfa}.pf-place-pic{position:relative;flex:none;width:96px;aspect-ratio:16/9;border-radius:10px;overflow:hidden;background:var(--bg-primary)}.pf-place-pic img{display:block;width:100%;height:100%;object-fit:cover}.pf-place-pic--live .pf-place-i{position:absolute;inset:0;width:auto;height:auto;border-radius:0}.pf-place-pic--live img{position:relative;color:transparent}.pf-featured{display:grid;gap:10px;max-width:640px;padding:10px;border:1px solid var(--border);border-radius:16px;background:var(--bg-secondary);color:var(--text-primary);text-decoration:none;overflow-wrap:anywhere}.pf-featured:hover{border-color:color-mix(in srgb,var(--accent,#3b82f6) 55%,var(--border))}.pf-featured-pic{display:block;aspect-ratio:16/9;border-radius:12px;overflow:hidden;background:var(--bg-primary)}.pf-featured-pic img{display:block;width:100%;height:100%;object-fit:cover}.pf-featured .pf-place-t{padding:0 4px 4px}.pf-place-pic b{position:absolute;right:4px;bottom:4px;padding:1px 5px;border-radius:6px;background:rgba(0,0,0,.72);color:#fff;font-size:.75rem;font-weight:700;font-variant-numeric:tabular-nums}
.pf-recent-pic{position:relative;flex:none;display:grid;place-items:center;width:96px;height:54px;border-radius:10px;overflow:hidden}
.pf-recent-pic img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;visibility:hidden}
.pf-recent-pic.is-ready img{visibility:visible}
.pf-recent-pic.is-ready .pf-place-i{visibility:hidden}
.pf-recent-pic.is-ready.is-avatar{background:color-mix(in srgb,var(--pf-color) 48%,var(--bg-secondary))}
.pf-recent-pic.is-ready.is-avatar img{width:44px;height:44px;inset:5px auto auto 26px;object-fit:cover;border-radius:50%}
@media (max-width:${PROFILE_AVATAR.phoneMax}px){.pf-head{padding:0 16px 16px;gap:14px}.pf-avatar{width:${PROFILE_AVATAR.phone}px;height:${PROFILE_AVATAR.phone}px}.pf-hat{font-size:32px;top:-18px}.pf-who{padding-top:0;min-width:100%}.pf-bio,.pf-stats,.pf-private{padding-left:16px;padding-right:16px}.pf-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}.pf-stats li{min-width:0}.pf-stats li:last-child:nth-child(odd){grid-column:1/-1}.pf-grid{grid-template-columns:repeat(auto-fill,minmax(112px,1fr))}.pf-badge small{display:none}.pf-badge{padding:6px 12px 6px 9px}}
</style>
</head>
<body>
<div id="navbar-mount"></div>
${require('openvibe-shared/frame').noscriptNav({ name: 'OpenVibe.Network', links: [{ label: 'Sign in', href: '/login' }, { label: 'Inventory', href: `${INVENTORY_SITE}/` }] })}
<main class="pf" id="main" style="--pf-color:${esc(color)}">
<section class="pf-hero" aria-label="Profile">
<div class="pf-banner" aria-hidden="true"></div>
<div class="pf-head">
<div class="pf-pic"><img class="pf-avatar" src="${esc(avatarUrl(u, PROFILE_AVATAR.request, options && options.faces))}" alt="" width="${PROFILE_AVATAR.wide}" height="${PROFILE_AVATAR.wide}">${hatGlyph ? `<span class="pf-hat" title="${esc(hat.name)}" aria-hidden="true">${esc(hatGlyph)}</span>` : ''}</div>
<div class="pf-who">${level ? `<p><a href="https://openvibe.quest/levels">Level ${level.level}</a> · ${level.xp} experience <progress aria-label="Experience to next level" value="${level.into}" max="${level.span}"></progress></p>` : ''}<h1>${badgeId ? `<img class="pf-name-badge" src="https://openvibe.media/o/${badgeId}?w=96&amp;fmt=webp" alt="" title="${esc(badge.name)}" width="32" height="32">` : ''}${fxClass ? `<span class="ov-fx ${fxClass}" title="${esc(fx.name)}"${mark}>${esc(name)}</span>` : mark ? `<span${mark}>${esc(name)}</span>` : esc(name)}</h1><p class="pf-handle">@${esc(u.username)}${isTest ? '<span class="pf-test-tag" title="A test account: it is hidden from public lists and never reaches a public feed">Test account</span>' : ''}${viewRef ? `<span class="pf-views" data-ov-view-count="network:profile:${esc(viewRef.id)}"></span>` : ''}</p></div>
</div>
${bio ? `<p class="pf-bio">${esc(bio)}</p>` : ''}
${isPublic && publicLinks.length ? `<nav aria-label="${esc(name)}'s links"><ul class="pf-links">${links.map((link) => `<li><a rel="me noopener noreferrer" href="${esc(link.href)}">${esc(link.label)}</a></li>`).join('')}</ul></nav>` : ''}
${isPublic ? proofsHtml(options && options.proofs, name) : ''}
${isPublic ? `<ul class="pf-stats">${stats}</ul>` : '<p class="pf-private">This profile is private.</p>'}
</section>
${isPublic ? publicPlacesHtml(places, !!viewRef) : ''}
${isPublic ? recentHtml(recent, places, !!viewRef, options && options.now, avatarUrl(u, 64, options && options.faces)) : ''}
${isPublic ? showcaseHtml(inv, name) + badgesHtml(inv) + gamesHtml(inv) + itemsHtml(inv, u) : ''}
</main>
${require('openvibe-shared/footer').ssr({ service: 'network', variant: 'compact' })}
${viewRef ? '<script src="/shared/ov-views.js" defer></script>' : ''}
<script src="/js/icon-sizes.js"></script>
<script src="/shared/navbar.js" defer></script>
<script src="/js/account-safety.js" defer></script>
${isPublic && recent.length ? '<script src="/js/profile-pictures.js" defer></script>' : ''}
<script>document.addEventListener('DOMContentLoaded',function(){try{if(window.OpenVibeNavbar)OpenVibeNavbar.init({service:'network',apiBase:location.origin,links:${JSON.stringify(pageLinks.NETWORK)}});}catch(e){}${viewRef ? "try{var m=document.querySelector('meta[name=\"ov-open-view\"]');var ref=m?JSON.parse(m.getAttribute('content')||'null'):null;if(ref&&window.OpenVibeViews&&typeof window.OpenVibeViews.open==='function'&&!(navigator.globalPrivacyControl===true||navigator.doNotTrack==='1'))window.OpenVibeViews.open(ref);}catch(e){}" : ''}});</script>
</body>
</html>`;
}

module.exports = { createPublicProfiles, renderPage, proofsHtml, pageFacts, PROFILE_AVATAR, publicPlacesHtml, recentHtml, recentCandidates, recentLivePictures, monthOf, profileViewRef, SUBJECT_RE, PUBLIC_PLACE_TIMEOUT_MS, PUBLIC_PLACE_TTL_MS, LIVE_STATE_TTL_MS };
