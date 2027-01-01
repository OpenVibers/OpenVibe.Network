'use strict';
// ═══════════════════════════════════════════════════════════════
// The avatar — one picture per account, for every OpenVibe site.
//
// Source of truth: users.avatar_url on the Network. A picture is always the person's own avatar object on
// openvibe.media: whatever is chosen (an upload, a paste screenshot, an openvibe.media address, a picture
// elsewhere on the web) is copied into a native avatar object owned by them, and the source is left untouched.
// A profile therefore never points at another product's object, so a Community cleanup or a deleted paste can
// no longer break someone's picture (incident 2026-11-06). Media records the reference, and refuses to delete
// an avatar that is still in use.
//
//   PUT    /api/profile/avatar   { source }   a paste link, a paste slug, or any https picture address
//   DELETE /api/profile/avatar                back to the generated initial
//   POST   /api/profile/avatar/tune  { image }  a new photo (a data:image URL, under 1 MB) looked at once by
//                                             OpenVibe.AI's network.avatar_tune: gentle corrections and a square crop
//                                             the profile page applies itself and shows beside the original (12-12)
//   GET    /avatar/:username[?s=96]           active handles only: 302 to the picture, or an SVG initial.
//                                             Works in any <img> on any site with no API call. With ?s, a media
//                                             object picture is asked of openvibe.media at about that width as WebP
//   GET    /avatar/u/:subject_id              public profiles by immutable ID.
//                                             (Media's /o/:id?w=&fmt=, Fabric F4): a 32 px avatar is under 1 KB.
//   With the setting faces = 'names' (server/profile/faces.js), somebody without a picture gets the drawing their name
//   makes in place of the letter: SVG, or PNG for .png and for a size asked by a caller that does not take SVG.
//   A hidden profile, a ban, an anon or a name that is not active answers the letter, exactly as an unknown name.
// Sync: every change is pushed to the sites that keep their own user row (Live), and Live pushes changes
// made there to POST /internal/user-avatar — so the last change wins everywhere.
// ═══════════════════════════════════════════════════════════════
const express = require('express');
const { canonical } = require('../identity/username-policy');
const { SUBJECT_RE, publicSubject } = require('./links');
const path = require('path');

const MEDIA_HOST = 'openvibe.media';
const PASTE_HOSTS = new Set(['openvibe.community', 'openvibe.live', 'openvibe.media', 'pastes.openvibe.tools']);
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,80}$/;

/**
 * '' → clear · a paste link or slug → its screenshot on openvibe.media · any https picture → itself.
 * Every non-empty answer is a *source*: Media copies it into the person's own avatar object before it is stored
 * (see media/ingest), so the address kept here is never the source's.
 */
function normalizeAvatar(input) {
    const raw = String(input == null ? '' : input).trim();
    if (!raw) return { url: null };
    if (raw.length > 500) return { error: 'That link is too long' };
    if (SLUG_RE.test(raw)) return { url: `https://${MEDIA_HOST}/p/${raw}/screenshot`, paste: raw };
    let u; try { u = new URL(raw); } catch { return { error: 'Use a paste link or an https picture address' }; }
    if (u.protocol !== 'https:' || u.username || u.password) return { error: 'Avatars must be https addresses' };
    const host = u.hostname.toLowerCase();
    const m = /^\/p\/([A-Za-z0-9][A-Za-z0-9_-]{1,80})(?:\/(?:screenshot|raw)?)?\/?$/.exec(u.pathname);
    if (m && PASTE_HOSTS.has(host)) return { url: `https://${MEDIA_HOST}/p/${m[1]}/screenshot`, paste: m[1] };
    if (host === MEDIA_HOST) { u.hash = ''; }
    return { url: u.toString() };
}

/**
 * The picture's address for a requested size: an openvibe.media object (/o/med_…, no query of its own) gets
 * ?w=<2 × s>&fmt=webp (s is the size it is shown at; twice that stays sharp on a 2x screen), and Media answers a WebP
 * of about that width (it snaps to its ladder and never enlarges). Any other address, or a size outside 16–1024, is
 * the picture as stored.
 */
function sizedAvatar(url, s) {
    const n = Number(s);
    if (!Number.isInteger(n) || n < 16 || n > 1024) return url;
    let u; try { u = new URL(url); } catch { return url; }
    if (u.hostname !== MEDIA_HOST || !/^\/o\/med_[0-9A-Za-z]{10,40}$/.test(u.pathname) || u.search) return url;
    u.search = `?w=${n * 2}&fmt=webp`;
    return u.toString();
}

/** The address must answer with an image (redirects to object storage are followed). */
async function verifyImage(url, fetchImpl = fetch) {
    try {
        const r = await fetchImpl(url, { method: 'GET', redirect: 'follow', headers: { Range: 'bytes=0-0', Accept: 'image/*' }, signal: AbortSignal.timeout(6000) });
        const type = String(r.headers.get('content-type') || '');
        try { if (r.body && r.body.cancel) await r.body.cancel(); } catch { /* */ }
        if (!(r.ok || r.status === 206)) return { ok: false, error: 'That picture could not be loaded' };
        if (!/^image\/(png|jpe?g|webp|gif|avif)/i.test(type)) return { ok: false, error: 'That paste has no picture to use (it needs an image or a screenshot)' };
        return { ok: true };
    } catch { return { ok: false, error: 'openvibe.media did not answer in time; try again' }; }
}

/** Only our own picture host is ever served, whatever an old row holds (a legacy off-network address is never redirected to). */
function isMediaUrl(url) {
    try { return new URL(String(url)).hostname.toLowerCase() === MEDIA_HOST; } catch { return false; }
}

/** Whether /avatar shows the stored picture (true) or the generated letter (false). The admin brand readback
 *  (server/profile/brand-check.js) asks the same question, so it never calls a picture shown that the public never sees. */
function shownAvatar(url) {
    return !!url && isMediaUrl(url) && !!normalizeAvatar(url).url;
}

const initialSvg = (name, size) => {
    const s = Math.max(16, Math.min(512, parseInt(size, 10) || 96));
    const ch = (String(name || '?').match(/[A-Za-z0-9]/) || ['?'])[0].toUpperCase();
    let h = 0; for (const c of String(name || '')) h = (h * 31 + c.charCodeAt(0)) % 360;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 96 96"><rect width="96" height="96" fill="hsl(${h} 45% 42%)"/><text x="48" y="50" font-family="system-ui,sans-serif" font-size="46" font-weight="700" fill="#fff" text-anchor="middle" dominant-baseline="middle">${ch}</text></svg>`;
};

function createAvatarService({ db, config, requireAuth, selfToken = () => null, log = console, aiUrl = process.env.OV_AI_INTERNAL_URL || 'http://127.0.0.1:4700', fetchImpl = globalThis.fetch, now = () => Date.now(), faces = null }) {
    // Network's own service token for the call (live.avatar.write / media.avatar.ingest).
    function authHeaders(audience, cap) {
        const t = selfToken(audience, [cap]);
        return t ? { Authorization: `Bearer ${t}` } : {};
    }
    const getUrl = db.prepare('SELECT avatar_url FROM users WHERE id = ?');
    // The drawing: the avatar cache sits beside the (served) avatars folder, never inside it.
    const drawings = faces || require('./faces').createFaces({ log,
        cacheDir: path.join(path.dirname(path.resolve((config.avatars && config.avatars.path) || 'data/avatars')), 'avatar-faces') });
    const publicRead = `SELECT r.canonical AS username, u.username AS handle, u.profile_public, u.avatar_url FROM username_registry r
        JOIN users u ON r.user_id = u.id AND r.canonical = lower(u.username)
        WHERE r.state = 'active' AND u.deleted_at IS NULL AND u.merged_into IS NULL
            AND COALESCE(u.is_banned, 0) = 0 AND COALESCE(u.is_anon, 0) = 0`;
    const byName = db.prepare(publicRead + ' AND r.canonical = ?');
    const bySubject = db.prepare(publicRead + ' AND u.subject_id = ? AND u.profile_public = 1');
    const setUrl = db.prepare(`UPDATE users SET avatar_url = ? WHERE id = ? AND deleted_at IS NULL
        AND merged_into IS NULL AND COALESCE(is_banned, 0) = 0 AND COALESCE(is_anon, 0) = 0
        RETURNING id, subject_id, username, display_name, profile_public, profile_pics_share`);

    /** Tell the sites that keep their own copy. Fire and forget: they also pick it up at the next sign-in. */
    function pushToSites(userId, subject, url) {
        const live = config.services && config.services.live && config.services.live.internalUrl || 'http://127.0.0.1:3000';
        const auth = authHeaders('openvibe.live', 'live.avatar.write');
        if (!Object.keys(auth).length) return;
        fetch(`${live.replace(/\/$/, '')}/internal/user-avatar`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth },
            body: JSON.stringify({ openvibenetwork_id: userId, subject_id: subject || undefined, avatar_url: url }), signal: AbortSignal.timeout(5000) }).catch(() => {});
    }

    const mediaUrl = () => ((config.services && config.services.media && config.services.media.internalUrl) || 'http://127.0.0.1:4100').replace(/\/$/, '');

    /**
     * Any picture becomes this person's own avatar object: Media reads an openvibe.media source from local storage
     * (reusing the person's own avatar as it is) and fetches anything else safely, re-encoding it. `product`/`ref`
     * record the profile reference, which is what stops a cleanup deleting the picture that is in use.
     */
    async function ingest(url, user) {
        const auth = authHeaders('openvibe.media', 'media.avatar.ingest');
        if (!Object.keys(auth).length) return { ok: false, status: 503, error: 'Picture import is not configured on this server' };
        try {
            const r = await fetch(`${mediaUrl()}/internal/avatar-ingest`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth },
                // subject: the picture's owner on Media's object, in the network-wide id space (user_id is Network's own).
                body: JSON.stringify({ url, user_id: user.id, username: user.username, subject: user.subject_id || null, product: 'network', ref: String(user.id) }), signal: AbortSignal.timeout(20000) });
            const j = await r.json().catch(() => ({}));
            if (!r.ok || !j.ok) return { ok: false, status: r.status === 404 ? 503 : 422, error: j.error || 'That picture could not be imported' };
            const back = normalizeAvatar(j.url);            // trust nothing: the answer must itself be an openvibe.media address
            if (!back.url || !/^\/o\/med_/.test(new URL(back.url).pathname)) return { ok: false, status: 502, error: 'Picture import returned an unexpected address' };
            return { ok: true, url: back.url, slug: j.slug, reused: !!j.reused };
        } catch { return { ok: false, status: 504, error: 'openvibe.media did not answer in time; try again' }; }
    }

    /** The profile no longer points at its picture: Media drops the reference so the object can be deleted normally. */
    async function release(userId) {
        const auth = authHeaders('openvibe.media', 'media.avatar.release');
        if (!Object.keys(auth).length) return;
        try {
            await fetch(`${mediaUrl()}/internal/avatar-release`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth },
                body: JSON.stringify({ product: 'network', ref: String(userId) }), signal: AbortSignal.timeout(5000) });
        } catch { /* best effort: the object stays protected rather than lost */ }
    }

    /**
     * The one place an avatar changes. `origin` names who asked ('network', 'live'), so we never echo a push back
     * — unless the stored address changed (a site sent a paste screenshot that is now its own avatar object, and
     * the site must learn the new address, or it would keep pointing at the source).
     */
    async function apply(userId, _legacyUsername, url, origin, { pushBack = false } = {}) {
        const before = (await getUrl.get(userId) || {}).avatar_url || null;
        if (before === url) return false;
        // Do not use username from an older session or site: read the current owner inside the write.
        const account = await setUrl.get(url, userId);
        if (!account) return false;
        try { await db.prepare('INSERT INTO audit_log (user_id, action, details, ip) VALUES (?, ?, ?, ?)').run(userId, 'avatar_change', JSON.stringify({ from: before, to: url, origin }), null); } catch { /* audit is best effort */ }
        if (origin !== 'live' || pushBack) pushToSites(userId, account.subject_id, url);
        if (url) await feedNote(account, url, before);
        return true;
    }

    /**
     * One current public picture, with a per-object discussion; existing keys survive migration.
     * `u` is the account as the avatar write returned it, so its profile_pics_share is the choice in force when this
     * picture became current. The account is read again under its row lock before the row is written (review of
     * 8d94a093, point 3): an opt-out, a private profile, a ban, a test flag or a newer picture that committed after the
     * avatar write is seen here, and one that commits while this runs waits for the lock and its withdrawal trigger
     * (migrations/0166) then sees this row. An opt-out after the picture became current withdraws it from both places,
     * as the trigger does for a row that already existed, so the feed never keeps a card that links to Pics.
     */
    async function feedNote(u, url, before) {
        try {
            if (!publicSubject(u) || !/^https:\/\//.test(String(url))) return;
            const object = require('./pictures').objectId(url);
            await db.tx(async (t) => {
                const now = await t.prepare(`SELECT id, subject_id, username, display_name, profile_public, profile_pics_share FROM users
                    WHERE id = ? AND avatar_url = ? AND profile_public = 1 AND deleted_at IS NULL AND merged_into IS NULL
                    AND COALESCE(is_banned, 0) = 0 AND COALESCE(is_anon, 0) = 0 AND COALESCE(is_test, 0) = 0 FOR UPDATE`).get(u.id, url);
                const subject = now && publicSubject(now);
                if (!subject) return;
                if (object && await t.prepare("SELECT 1 FROM feed_items WHERE source_service = 'network' AND source_type = 'avatar' AND picture_url = ? AND visibility = 'withdrawn'").get(url)) return;
                const optedOut = !!u.profile_pics_share && !now.profile_pics_share;
                const onPics = object && u.profile_pics_share && now.profile_pics_share;
                const name = canonical(now.display_name) === canonical(now.username) && canonical(now.username) ? now.display_name : now.username;
                const key = object || String(u.id);
                await require('../feed/store').upsertItem(t, {
                    source_service: 'network', source_type: 'avatar', source_id: key, kind: 'pic',
                    title: before ? `${name} has a new profile picture` : `${name} added a profile picture`, text: '',
                    url: onPics ? `https://openvibe.pics/faces/${object}` : `https://openvibe.network/u/${subject}`, site: 'network', site_name: 'Network',
                    picture_url: url, media_ratio: 1, actor_subject: now.subject_id, actor_name: name, origin: 'user',
                    visibility: 'public', counts: {}, occurred_at: new Date().toISOString(), touch: true,
                });
                if (optedOut) await t.prepare("UPDATE feed_items SET visibility = 'withdrawn' WHERE source_service = 'network' AND source_type = 'avatar' AND source_id = ?").run(key);
            });
        } catch (err) { if (log && log.warn) log.warn('[avatar] feed card not written:', err.message); }
    }

    const api = express.Router();
    api.get('/sharing', requireAuth, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const row = await db.prepare('SELECT profile_pics_share FROM users WHERE id = ?').get(req.user.id);
        res.json({ share: !!row?.profile_pics_share });
    });
    api.put('/sharing', requireAuth, async (req, res) => {
        if (typeof req.body?.share !== 'boolean') return res.status(400).json({ code: 'avatar.sharing_invalid', error: 'Choose whether to share new pictures' });
        await db.prepare('UPDATE users SET profile_pics_share = ? WHERE id = ?').run(req.body.share, req.user.id);
        res.set('Cache-Control', 'no-store').json({ share: req.body.share });
    });
    api.put('/', requireAuth, async (req, res) => {
        const n = normalizeAvatar(req.body && (req.body.source ?? req.body.avatar_url ?? req.body.url));
        if (n.error) return res.status(400).json({ error: n.error });
        let url = n.url;
        if (url) {
            // Always a copy in the person's own avatar object, whatever the source (a paste screenshot, another
            // product's object, a picture elsewhere). Media reuses the picture when it is already theirs.
            const got = await ingest(url, req.user);
            if (!got.ok) return res.status(got.status || 422).json({ error: got.error });
            url = got.url; n.paste = got.slug || n.paste;
        }
        await apply(req.user.id, req.user.username, url, 'network');
        res.json({ ok: true, avatar_url: url, paste: n.paste || null });
    });
    // 12-12 (the owner on a feed card of a new profile picture: "ask auto AI enhance avatar with preview on upload new
    // image"). One vision look (OpenVibe.AI network.avatar_tune, Network's own namespace and token, the person named in
    // the attribution): corrections and a crop the page applies, never a generated face. 30 looks a person a day.
    const TUNE_PER_DAY = 30;
    const tunes = new Map();
    const IMAGE_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
    api.post('/tune', requireAuth, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const image = String((req.body && req.body.image) || '');
        if (!IMAGE_RE.test(image) || image.length > 1_000_000) return res.status(422).json({ error: 'Send the photo as a JPEG, PNG or WebP under 1 MB.', code: 'avatar.tune_invalid' });
        const day = new Date(now()).toISOString().slice(0, 10);
        const key = String(req.user.id);
        const seen = tunes.get(key);
        const n = seen && seen.day === day ? seen.n : 0;
        if (n >= TUNE_PER_DAY) return res.status(429).json({ error: 'That is enough looks for today: keep the photo as it is, or try tomorrow.', code: 'avatar.tune_limit' });
        tunes.set(key, { day, n: n + 1 });
        if (tunes.size > 5000) for (const [k, v] of tunes) if (v.day !== day) tunes.delete(k);
        const token = selfToken('openvibe.ai', ['ai.run.create', 'ai.run.read'], { ns: ['network.avatar_tune'] });
        if (!token) return res.status(503).json({ error: 'The AI is not set up here.', code: 'avatar.tune_unavailable' });
        let r = null, j = null;
        try {
            r = await fetchImpl(`${String(aiUrl).replace(/\/+$/, '')}/api/v1/runs?wait=30000`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({ workflow: 'network.avatar_tune', input: { image: { data_url: image } },
                    attribution: { service: 'network', type: 'user', id: String(req.user.subject_id || req.user.id) } }),
                signal: AbortSignal.timeout(35_000),
            });
            j = await r.json().catch(() => null);
        } catch (err) { if (log && log.warn) log.warn('[avatar] tune: AI did not answer:', err.message); }
        const run = j && j.run;
        const out = run && (run.status === 'succeeded' || run.status === 'cached') && run.output && typeof run.output === 'object' ? run.output : null;
        if (!r || !r.ok || !out) return res.status(502).json({ error: 'The AI could not look at it right now: your photo is fine as it is.', code: 'avatar.tune_failed' });
        res.json(tuneOut(out));
    });
    api.delete('/', requireAuth, async (req, res) => {
        await apply(req.user.id, req.user.username, null, 'network');
        await release(req.user.id);
        res.json({ ok: true, avatar_url: null });
    });

    const pub = express.Router();
    const EXT = /\.(png|jpg|svg)$/i;
    // Does the caller name SVG with a quality above zero (RFC 9110 §12.4.2)? Only an explicit image/svg+xml range
    // counts, as before; "image/svg+xml;q=0" declines it, and a range with a malformed q is not read as taking it.
    function acceptsSvg(accept) {
        let best = 0;
        for (const range of String(accept || '').split(',')) {
            const [type, ...params] = range.split(';');
            if (type.trim().toLowerCase() !== 'image/svg+xml') continue;
            let q = 1;
            for (const param of params) {
                const [k, v = ''] = param.split('=');
                if (k.trim().toLowerCase() !== 'q') continue;
                const t = v.trim();
                q = /^(0(\.\d{0,3})?|1(\.0{0,3})?)$/.test(t) ? Number(t) : 0;
                break;
            }
            if (q > best) best = q;
        }
        return best > 0;
    }
    async function sendAvatar(req, res, row, fallback = '?', ext = '') {
        // Do not cache redirects or missing-name initials; both can change owners immediately.
        res.set({ 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' });
        const ok = row && shownAvatar(row.avatar_url);
        if (ok) return res.redirect(302, sizedAvatar(row.avatar_url, req.query.s));
        // The name's drawing: a public, active account only (a hidden one answers as an unknown name does).
        if (row && Number(row.profile_public) && await drawings.mode(db).catch(() => 'letters') === 'names') {
            const person = { username: row.handle, avatar_url: null };
            const drawn = drawings.svg(person, req.query.s);
            if (drawn) {
                res.vary('Accept');
                const takesSvg = acceptsSvg(req.get('accept'));
                const png = ext === 'png' || (ext !== 'svg' && req.query.s != null && !takesSvg) ? await drawings.png(person, req.query.s) : null;
                if (png) return res.type('image/png').send(png);
                return res.type('image/svg+xml').send(drawn);
            }
        }
        res.type('image/svg+xml').send(initialSvg(row ? row.username : fallback, req.query.s));
    }
    const extOf = (v) => ((EXT.exec(String(v || '')) || [])[1] || '').toLowerCase();
    pub.get('/u/:subject_id', async (req, res) => {
        const subject = String(req.params.subject_id || '').replace(EXT, '');
        return sendAvatar(req, res, SUBJECT_RE.test(subject) ? await bySubject.get(subject) : null, '?', extOf(req.params.subject_id));
    });
    pub.get('/:username', async (req, res) => {
        const name = String(req.params.username || '').replace(EXT, '');
        const key = canonical(name);
        return sendAvatar(req, res, key ? await byName.get(key) : null, key, extOf(req.params.username));
    });

    /** Live changed someone's picture: adopt it into an avatar object, and tell that site the new address if it changed. */
    async function fromSite(body) {
        const id = Number(body?.user_id);
        if (!Number.isSafeInteger(id) || id < 1 || String(id) !== String(body.user_id)) return { status: 400, error: 'user_id required' };
        const n = normalizeAvatar(body.avatar_url); if (n.error) return { status: 422, error: n.error };
        if (n.url && new URL(n.url).hostname !== MEDIA_HOST) return { status: 422, error: 'Sites report openvibe.media pictures only' };
        const u = await db.prepare(`SELECT username, subject_id FROM users WHERE id = ? AND deleted_at IS NULL
            AND merged_into IS NULL AND COALESCE(is_banned, 0) = 0 AND COALESCE(is_anon, 0) = 0`).get(id);
        if (!u || (body.subject_id != null && body.subject_id !== u.subject_id)) return { status: 404, error: 'user not found' };
        let url = n.url; let pushBack = false;
        if (url) {
            const got = await ingest(url, { id, username: u.username, subject_id: u.subject_id });
            if (!got.ok) return { status: got.status || 422, error: got.error };
            pushBack = got.url !== n.url;
            url = got.url;
        }
        return { status: 200, changed: await apply(id, u.username, url, String(body.origin || 'live'), { pushBack }), avatar_url: url };
    }

    return { api, pub, fromSite, apply, ingest, release, log };
}

/** AI's answer, kept inside the ranges the page applies (it is checked there too). */
function tuneOut(o) {
    const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0; };
    const c = o.crop && typeof o.crop === 'object' ? o.crop : {};
    const size = Number(c.size) > 0 ? num(c.size, 0.2, 1) : 1;
    return {
        worth: o.worth === true, exposure: num(o.exposure, -0.4, 0.4), contrast: num(o.contrast, -0.4, 0.4), saturation: num(o.saturation, -0.4, 0.4),
        warmth: num(o.warmth, 0, 0.3), crop: { x: num(c.x, 0, 1), y: num(c.y, 0, 1), size },
        note: typeof o.note === 'string' ? o.note.replace(/\s+/g, ' ').trim().slice(0, 120) : '',
    };
}

module.exports = { createAvatarService, normalizeAvatar, verifyImage, initialSvg, tuneOut, shownAvatar, sizedAvatar };
