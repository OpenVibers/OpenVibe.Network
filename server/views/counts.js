'use strict';

/**
 * View and like counts for Feed cards.
 *
 * Views come from OpenVibe.Media's public GET /api/v1/views/counts.
 * Likes come from OpenVibe.Community's GET /api/v1/comments/reactions (the `item` section reaction of an item's
 * comment thread, 12-16: "every card with views, comment, like and share … a like / rating feature"): one call
 * per page, counts.likes is the source's own likes plus the reactions' `up`, liked: true when the person's own
 * `mine` is 1. The person's Bearer is forwarded as the Frame's comment proxy forwards it (never a cookie); a
 * signed-out answer is cached 30 s. Community not answering within 1.5 s, or being unreachable, or a card
 * without a ref leaves the card's counts as they were: a Feed still renders.
 *
 * A creator's own cards (Task 15, 12-16: "Only show real view counts to the creators and admins"): when the
 * request carries a person's Bearer and a card's creator (actor_subject or ref.creator) is that person's subject,
 * the card's Media counts are read again with real=1 using Network's own service token for audience
 * openvibe.media (createSelfTokens, the way Network calls Media elsewhere) and Media's `real` object is put under
 * counts.real (people, watched, engaged, watch_seconds, by_site, …). Every other card stays public-only, and a
 * Media that does not answer leaves the card's public counts as they were. Answers carrying real numbers are never
 * cached and the feed serves them private, no-store.
 *
 * A Feed row names its source in one of two shapes:
 *   { source: { service, type, id }, counts }        the new cross-site Feed (source_service/source_type/source_id)
 *   { ref: { service, kind, id }, counts }           a client that already has the ref
 */
const config = require('../config');

const MAX_REFS = 50;
const TTL_MS = 30_000;
const LIKES_TIMEOUT_MS = 1500;
const BEARER = /^Bearer [A-Za-z0-9._~+/=-]{10,4096}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MEDIA_AUDIENCE = 'openvibe.media';
const MEDIA_CAPABILITY = 'media.object.read';
const REAL_TIMEOUT_MS = 1500;
// A creator's own profile feed can be every card: read at most 12 own refs per answer, 4 Media calls at a time.
const REAL_REF_LIMIT = 12;
const REAL_CONCURRENCY = 4;
const MEDIA_OBJECT_SERVICES = new Set(['pics', 'media-hub', 'media', 'download', 'video']);
const MEDIA_OBJECT_KINDS = new Set(['picture', 'pic', 'image', 'photo', 'file']);
/** A card's view ref: recordings and clips use Media's playback store; pictures and files use its object store.
 * The same rule reads counts and records the feed impression (views-beacon). */
function viewRefOf(service, kind, id) {
    if (service === 'live' && (kind === 'recording' || kind === 'clip')) return { service: 'media', kind: kind === 'recording' ? 'vod' : 'clip', id };
    if (MEDIA_OBJECT_SERVICES.has(service) && MEDIA_OBJECT_KINDS.has(kind)) return { service: 'media', kind: 'object', id };
    return { service, kind, id };
}
const cache = new Map();
const likesCache = new Map();

function sourceRefOf(item) {
    if (!item || typeof item !== 'object') return null;
    const src = item.source && typeof item.source === 'object' ? item.source
        : (item.source_service ? { service: item.source_service, type: item.source_type, id: item.source_id } : null);
    const ref = item.ref && typeof item.ref === 'object' ? item.ref : src;
    if (!ref) return null;
    const service = String(ref.service || '');
    const kind = String(ref.kind || ref.type || '');
    const id = ref.id == null ? '' : String(ref.id);
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(service) || !/^[a-z][a-z0-9_]{1,39}$/.test(kind) || !id) return null;
    return { service, kind, id };
}

function refOf(item) {
    const source = sourceRefOf(item);
    return source ? viewRefOf(source.service, source.kind, source.id) : null;
}

function mediaUrl() {
    const s = config.services && config.services.media;
    return String((s && s.internalUrl) || 'http://127.0.0.1:4100').replace(/\/+$/, '');
}

function communityUrl() {
    const s = config.services && config.services.community;
    return String((s && s.internalUrl) || 'http://127.0.0.1:4200').replace(/\/+$/, '');
}

/** A Feed ref as a Community EntityRef { service, type, id }; feed:group runs have no comment thread. */
function likeRefOf(ref) {
    if (!ref || ref.service === 'feed') return null;
    const service = String(ref.service || '');
    const type = String(ref.kind || '');
    const id = String(ref.id || '');
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(service) || !/^[a-z][a-z0-9_]{1,39}$/.test(type) || !id || id.length > 128) return null;
    return { service, type, id };
}

async function fetchLikes(refs, { fetchImpl = globalThis.fetch, auth = '', timeoutMs = LIKES_TIMEOUT_MS } = {}) {
    const useAuth = BEARER.test(String(auth || '')) ? String(auth) : '';
    const key = refs.map((r) => `${r.service}:${r.type}:${r.id}`).join('|');
    if (!useAuth) {
        const kept = likesCache.get(key);
        if (kept && Date.now() - kept.at < TTL_MS) return kept.counts;
    }
    const ctrl = new AbortController();
    let timer = 0;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(() => { try { ctrl.abort(); } catch { /* */ } resolve(null); }, timeoutMs);
    });
    try {
        const url = `${communityUrl()}/api/v1/comments/reactions?refs=${encodeURIComponent(JSON.stringify(refs))}&section=item`;
        const res = await Promise.race([fetchImpl(url, {
            headers: { Accept: 'application/json', ...(useAuth ? { Authorization: useAuth } : {}) },
            redirect: 'error', signal: ctrl.signal,
        }), timeout]);
        if (!res || !res.ok) return null;
        const body = await Promise.race([res.json(), timeout]);
        const counts = body && body.counts && typeof body.counts === 'object' ? body.counts : null;
        if (counts && !useAuth) {
            if (likesCache.size >= 500) likesCache.clear();
            likesCache.set(key, { at: Date.now(), counts });
        }
        return counts;
    } catch { return null; } finally { clearTimeout(timer); }
}

/** Attach likes and liked to each Feed item that names a source, in one batched call per 50 cards. */
async function attachLikes(items, opts = {}) {
    if (!Array.isArray(items) || !items.length) return items;
    const unique = [...new Map(items.map((item) => {
        const ref = sourceRefOf(item);
        const like = ref ? likeRefOf(ref) : null;
        return like ? [`${like.service}:${like.type}:${like.id}`, like] : null;
    }).filter(Boolean)).values()];
    if (!unique.length) return items;
    const counts = {};
    for (let i = 0; i < unique.length; i += MAX_REFS) {
        const found = await fetchLikes(unique.slice(i, i + MAX_REFS), { fetchImpl: opts.fetchImpl, auth: opts.auth });
        if (found) Object.assign(counts, found);
    }
    for (const item of items) {
        const ref = sourceRefOf(item);
        const like = ref ? likeRefOf(ref) : null;
        if (!like) continue;
        const found = counts[`${like.service}:${like.type}:${like.id}`];
        if (!found) continue;
        const base = item.counts && typeof item.counts === 'object' ? item.counts : {};
        const own = Math.max(0, Number(base.likes) || 0);
        const up = Math.max(0, Number(found.up) || 0);
        item.counts = { ...base, likes: own + up };
        if (Number(found.mine) === 1) item.liked = true;
    }
    return items;
}

/** The person a card belongs to: actor_subject, or the ref's creator. Only a valid canonical subject. */
function creatorOf(item) {
    if (!item || typeof item !== 'object') return null;
    const ref = item.ref && typeof item.ref === 'object' ? item.ref : null;
    const src = item.source && typeof item.source === 'object' ? item.source : null;
    const candidates = [item.actor_subject, item.actor && item.actor.subject, ref && ref.creator, src && src.creator, item.creator];
    for (const c of candidates) if (typeof c === 'string' && SUBJECT_RE.test(c)) return c;
    return null;
}

/**
 * The real numbers of a person's own cards, read one by one from Media's single-item counts endpoint with real=1
 * and Network's service token for audience openvibe.media (the single-item read carries by_site; refs= batches do
 * not). Never cached, never saved anywhere; an outage or no token leaves no real numbers.
 */
async function fetchRealCounts(refs, { fetchImpl = globalThis.fetch, token = '', timeoutMs = REAL_TIMEOUT_MS } = {}) {
    if (!token || !refs.length) return null;
    const list = refs.slice(0, REAL_REF_LIMIT);
    const out = {};
    let next = 0;
    const one = async (ref) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const u = new URL(`${mediaUrl()}/api/v1/views/counts`);
            u.searchParams.set('service', ref.service);
            u.searchParams.set('kind', ref.kind);
            u.searchParams.set('id', ref.id);
            u.searchParams.set('real', '1');
            const res = await fetchImpl(u.href, {
                headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
                redirect: 'error', signal: ctrl.signal,
            });
            if (!res || !res.ok) return;
            const body = await res.json().catch(() => null);
            const real = body && body.counts && body.counts.real && typeof body.counts.real === 'object' ? body.counts.real : null;
            if (real) out[`${ref.service}:${ref.kind}:${ref.id}`] = real;
        } catch { /* this card keeps its public counts */ } finally { clearTimeout(timer); }
    };
    const worker = async () => {
        while (next < list.length) {
            const ref = list[next++];
            await one(ref);
        }
    };
    await Promise.all(Array.from({ length: Math.min(REAL_CONCURRENCY, list.length) }, () => worker()));
    return Object.keys(out).length ? out : null;
}

async function fetchCounts(refs, { fetchImpl = globalThis.fetch, timeoutMs = 3000 } = {}) {
    const keys = refs.map((r) => `${r.service}:${r.kind}:${r.id}`);
    const key = keys.join('|');
    const kept = cache.get(key);
    if (kept && Date.now() - kept.at < TTL_MS) return kept.counts;
    const ctrl = new AbortController();
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => { ctrl.abort(); resolve(null); }, timeoutMs); });
    try {
        const url = `${mediaUrl()}/api/v1/views/counts?refs=${encodeURIComponent(JSON.stringify(refs))}`;
        const res = await Promise.race([fetchImpl(url, { headers: { Accept: 'application/json' }, signal: ctrl.signal }), timeout]);
        if (!res || !res.ok) return null;
        const body = await Promise.race([res.json(), timeout]);
        const counts = body && body.counts && typeof body.counts === 'object' ? body.counts : null;
        if (counts) {
            if (cache.size >= 500) cache.clear();
            cache.set(key, { at: Date.now(), counts });
        }
        return counts;
    } catch { return null; } finally { clearTimeout(timer); }
}

/** Attach views/engaged and the item reactions' likes to each Feed item that names a source. → the same items. */
async function attachCounts(items, opts = {}) {
    if (!Array.isArray(items) || !items.length) return items;
    const unique = [...new Map(items.map((item) => refOf(item)).filter(Boolean).map((r) => [`${r.service}:${r.kind}:${r.id}`, r])).values()];
    // A creator's own cards: only when the request has a person's Bearer and a valid viewer subject.
    const viewerSubject = SUBJECT_RE.test(String(opts.viewerSubject || '')) ? String(opts.viewerSubject) : null;
    const canReal = !!viewerSubject && BEARER.test(String(opts.auth || ''));
    const ownedKeys = new Set();
    if (canReal) {
        for (const item of items) {
            const ref = refOf(item);
            if (ref && creatorOf(item) === viewerSubject) ownedKeys.add(`${ref.service}:${ref.kind}:${ref.id}`);
        }
    }
    const ownedRefs = unique.filter((r) => ownedKeys.has(`${r.service}:${r.kind}:${r.id}`)).slice(0, REAL_REF_LIMIT);
    let realPromise = Promise.resolve(null);
    if (ownedRefs.length) {
        let token = null;
        try {
            token = typeof opts.selfToken === 'function' ? opts.selfToken(MEDIA_AUDIENCE, [MEDIA_CAPABILITY]) : (opts.mediaToken || null);
        } catch { token = null; }
        if (token) realPromise = fetchRealCounts(ownedRefs, { fetchImpl: opts.fetchImpl, token }).catch(() => null);
    }
    const likesDone = attachLikes(items, opts).catch(() => items);
    const counts = {};
    for (let i = 0; i < unique.length; i += MAX_REFS) {
        const found = await fetchCounts(unique.slice(i, i + MAX_REFS), opts);
        if (found) Object.assign(counts, found);
    }
    await likesDone;
    const reals = (await realPromise) || {};
    for (const item of items) {
        const ref = refOf(item);
        if (!ref) continue;
        const key = `${ref.service}:${ref.kind}:${ref.id}`;
        // A public card never carries a real side, whatever the source (or an earlier pass) put on it.
        if (item.counts && typeof item.counts === 'object' && 'real' in item.counts) {
            const { real: _drop, ...publicOnly } = item.counts;
            item.counts = publicOnly;
        }
        const found = counts[key];
        if (found) {
            const base = item.counts && typeof item.counts === 'object' ? item.counts : {};
            item.counts = { ...base, views: found.views, engaged: found.engaged };
        }
        if (ownedKeys.has(key) && reals[key]) {
            const base = item.counts && typeof item.counts === 'object' ? item.counts : {};
            item.counts = { ...base, real: reals[key] };
        }
    }
    return items;
}

module.exports = { attachCounts, attachLikes, refOf, viewRefOf, likeRefOf, fetchCounts, fetchLikes, fetchRealCounts, creatorOf, REAL_REF_LIMIT, REAL_CONCURRENCY, _cache: cache, _likesCache: likesCache };
