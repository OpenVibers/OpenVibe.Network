'use strict';
/**
 * Linked Services by a one-time code (2027-01-01, the owner: "account links for everything"). Sign-in links
 * (server/auth/providers) need an app registered at each place; this is the second way, for places whose makers
 * document a public interface for programs. The person names their profile, gets a short code
 * ("openvibe-7Q4K-M2XR"), puts it in their bio (or on their site), presses Check, and the profile is linked.
 * Instead of the code, a Mastodon field or the person's own site may carry a rel="me" link to their openvibe.network
 * profile (/@name or /u/<subject id>); the code's 30-minute start still binds the check to one person and profile.
 * Nostr: NIP-05 gives the public key, and the code is in that key's own signed profile event (server/identity/nostr.js).
 *
 *   GET    /api/v1/me/code-links                  { places, links }: the places, and the person's own links
 *   POST   /api/v1/me/code-links/:place/code      { profile } → { code, expires_at }: a fresh code (replaces the last)
 *   POST   /api/v1/me/code-links/:place/check     { profile } → { linked } | 4xx { error, reason }
 *   DELETE /api/v1/me/code-links/:place           unlink
 *
 * Rules: a code belongs to one person, one place and one profile, lives 30 minutes, is kept only as a hash, is
 * compared in full and works once. The link is a linked_accounts row 'code:<place>' keyed by the place's permanent
 * id (UNIQUE(service, service_user_id): one profile, one account, until it is unlinked), proof 'code'. It is a badge
 * and a link, never a way in (no sign-in provider has a 'code:' id) and never merges accounts. About once a month
 * recheck() looks the profile up again (it, not the code): gone, or its name now another profile's, and it is
 * shown to the person as lapsed and hidden from everybody else. Every request leaves through the connect egress
 * guard (public addresses only, same-host redirects, 256 KB, a timeout), with limits per person and per place.
 */
const crypto = require('crypto');
const express = require('express');
const { createActorLimiter } = require('openvibe-sdk/limits');
const egress = require('../connect/egress');
const nostr = require('./nostr');

const CODE_MS = 30 * 60 * 1000;
const RECHECK_MS = 30 * 24 * 3600 * 1000;
const ABC = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';   // no 0/O, 1/I/L
const CODE = /openvibe-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}/g;
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const UA = 'OpenVibe.Network profile check (+https://openvibe.network)';

class Fail extends Error { constructor(status, reason) { super(reason); this.status = status; this.reason = reason; } }

/** "name", "@name", "host/name", "@name@host" or "https://host/…/name" → { host|null, name }, or null. */
function split(input) {
    let s = String(input || '').trim().slice(0, 300), host = null;
    if (/^https:\/\//i.test(s)) {
        try { const u = new URL(s); host = u.hostname.toLowerCase(); s = u.pathname.replace(/^\/+|\/+$/g, ''); } catch { return null; }
    }
    s = s.replace(/^@/, '');
    const at = s.indexOf('@');
    if (at > 0 && !host) { host = s.slice(at + 1).toLowerCase(); s = s.slice(0, at); }
    const slash = s.lastIndexOf('/');
    if (slash >= 0) { if (!host) host = s.slice(0, slash).toLowerCase(); s = s.slice(slash + 1); }
    s = s.replace(/^@/, '');
    return host !== null && !HOST.test(host) ? null : { host, name: s };
}
const join = (...parts) => parts.map((v) => String(v || '')).join('\n');

/** The addresses of the rel="me" links in a piece of HTML (<a> and <link>), as written: at most 50. */
function relMe(html) {
    const out = [];
    for (const [tag] of String(html || '').matchAll(/<(?:a|link)\b[^>]*>/gi)) {
        const attr = (n) => { const m = tag.match(new RegExp(`\\s${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i')); return m ? (m[1] ?? m[2] ?? m[3]) : null; };
        const rel = attr('rel'), href = attr('href');
        if (rel && href && rel.toLowerCase().split(/\s+/).includes('me')) out.push(href.replace(/&amp;/g, '&'));
        if (out.length >= 50) break;
    }
    return out;
}
// The relays asked for a Nostr profile when the person's nostr.json names none (NIP-05 "relays" is optional).
const NOSTR_RELAYS = ['relay.damus.io', 'nos.lol', 'relay.primal.net'].map((host) => ({ host, path: '/' }));

// Each place: only the interface its makers document for programs, read on the date beside it. `hosts`: the one
// server (any of these spellings); `anyHost`: the person names their own server (the default if they name none).
const PLACES = [
    { id: 'gitlab', name: 'GitLab', mark: { brand: 'gitlab' }, hosts: ['gitlab.com'], url: (p) => `https://gitlab.com/${p.name}`,
        // https://docs.gitlab.com/api/users/ (read 2027-01-01): GET /users?username= and GET /users/:id (bio), no token.
        async lookup(get, p) {
            const [hit] = (await get('gitlab.com', '/api/v4/users', { username: p.name })) || [];
            const u = hit && await get('gitlab.com', `/api/v4/users/${encodeURIComponent(hit.id)}`);
            return u && { id: String(u.id), name: u.username, text: join(u.bio, u.website_url) };
        } },
    { id: 'forgejo', name: 'Codeberg, Forgejo or Gitea', mark: { icon: 'branch' }, anyHost: 'codeberg.org', url: (p) => `https://${p.host}/${p.name}`,
        // https://forgejo.org/docs/latest/user/api-usage/ and https://codeberg.org/api/swagger (read 2027-01-01):
        // GET /api/v1/users/{username} (description, website); Gitea's is the same (https://docs.gitea.com/api/).
        async lookup(get, p) {
            const u = await get(p.host, `/api/v1/users/${encodeURIComponent(p.name)}`);
            return u && { id: `${p.host}:${u.id}`, name: u.login, text: join(u.description, u.website) };
        } },
    { id: 'mastodon', name: 'Mastodon', mark: { brand: 'mastodon' }, anyHost: null, url: (p) => `https://${p.host}/@${p.name}`,
        // https://docs.joinmastodon.org/methods/accounts/#lookup (read 2027-01-01): GET /api/v1/accounts/lookup?acct=
        // (note, fields), public unless the server chose otherwise.
        async lookup(get, p) {
            const a = await get(p.host, '/api/v1/accounts/lookup', { acct: p.name });
            // https://docs.joinmastodon.org/user/profile/#verification (read 2027-01-01): a link in a profile
            // field is written rel="me", so a field linking the person's openvibe.network profile also proves it.
            const values = (a && Array.isArray(a.fields) ? a.fields : []).map((f) => f && f.value);
            return a && { id: `${p.host}:${a.id}`, name: a.username, text: join(a.note, ...values), links: relMe(values.join('\n')) };
        } },
    { id: 'bluesky', name: 'Bluesky', mark: { brand: 'bluesky' }, hosts: ['bsky.app'], url: (p) => `https://bsky.app/profile/${p.name}`,
        name_re: /^(?:did:(?:plc|web):[a-z0-9.:_-]{1,200}|(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63})$/i,
        // https://docs.bsky.app/docs/api/app-bsky-actor-get-profile (read 2027-01-01): the public AppView, no
        // token; the DID is the permanent id, the handle can move.
        async lookup(get, p) {
            const a = await get('public.api.bsky.app', '/xrpc/app.bsky.actor.getProfile', { actor: p.name }, { missing: [400, 404] });
            return a && a.did && { id: a.did, name: a.handle, text: join(a.description) };
        } },
    { id: 'lichess', name: 'Lichess', mark: { icon: 'game' }, hosts: ['lichess.org'], url: (p) => `https://lichess.org/@/${p.name}`,
        // https://lichess.org/api#tag/Users/operation/apiUser (read 2027-01-01): GET /api/user/{username} (profile.bio).
        async lookup(get, p) {
            const u = await get('lichess.org', `/api/user/${encodeURIComponent(p.name)}`);
            return u && !u.disabled && !u.closed && { id: String(u.id), name: u.username, text: join(u.profile && u.profile.bio) };
        } },
    { id: 'website', name: 'Your own website', mark: { icon: 'globe' }, site: true, url: (p) => `https://${p.name}/`,
        // Keyoxide-style, our own convention: the code in https://<site>/.well-known/openvibe.txt; a recheck asks
        // only that the site still answers.
        // Or, as Keyoxide and IndieWeb do, a rel="me" link on the home page to the person's openvibe.network profile.
        async lookup(get, p) {
            const t = await get(p.name, '/.well-known/openvibe.txt', {}, { text: true });
            const home = await get(p.name, '/', {}, { text: true }).catch((e) => { if (t == null) throw e; return null; });
            return (t != null || home != null) && { id: p.name, name: p.name, text: t || '', links: relMe(home) };
        },
        exists: async (get, p) => (await get(p.name, '/', {}, { text: true })) != null },
    { id: 'lemmy', name: 'Lemmy', mark: { icon: 'community' }, anyHost: null, url: (p) => `https://${p.host}/u/${p.name}`,
        // https://github.com/LemmyNet/lemmy-js-client/blob/0.19.9/src/http.ts (getPersonDetails, read 2027-01-01),
        // the client Lemmy documents at https://join-lemmy.org/api/: GET /api/v3/user?username= → person_view.person
        // (id, bio, deleted, banned), public. The id is the server's own, so the server is part of it.
        async lookup(get, p) {
            const d = await get(p.host, '/api/v3/user', { username: p.name }, { missing: [400, 404] });
            const u = d && d.person_view && d.person_view.person;
            return u && !u.deleted && !u.banned && u.local !== false && { id: `${p.host}:${u.id}`, name: u.name, text: join(u.bio) };
        } },
    { id: 'peertube', name: 'PeerTube', mark: { brand: 'peertube' }, anyHost: null, url: (p) => `https://${p.host}/a/${p.name}`,
        // https://docs.joinpeertube.org/api-rest-reference.html#tag/Accounts/operation/getAccount (read 2027-01-01):
        // GET /api/v1/accounts/{name} → Account (id, name, host, description), public. Only an account resident on
        // the server asked: one it merely knows of belongs to another server.
        async lookup(get, p) {
            const a = await get(p.host, `/api/v1/accounts/${encodeURIComponent(p.name)}`);
            return a && (!a.host || String(a.host).toLowerCase() === p.host) && { id: `${p.host}:${a.id}`, name: a.name, text: join(a.description) };
        } },
    { id: 'huggingface', name: 'Hugging Face', mark: { icon: 'ai' }, hosts: ['huggingface.co', 'hf.co'], url: (p) => `https://huggingface.co/${p.name}`,
        // https://huggingface.co/docs/hub/api and its https://huggingface.co/.well-known/openapi.json (read
        // 2027-01-01): GET /api/users/{username}/overview ("User overview": _id, user, details = the bio), no token.
        async lookup(get, p) {
            const u = await get('huggingface.co', `/api/users/${encodeURIComponent(p.name)}/overview`);
            return u && u._id && (u.type == null || u.type === 'user') && { id: String(u._id), name: u.user, text: join(u.details) };
        } },
    { id: 'nostr', name: 'Nostr', mark: { icon: 'key' }, url: (p) => `https://${p.host}/.well-known/nostr.json?name=${p.name}`,
        // https://github.com/nostr-protocol/nips/blob/master/05.md (read 2027-01-01): name@domain →
        // https://<domain>/.well-known/nostr.json?name=<name> → names[name] = the public key (the permanent id;
        // "clients must always follow public keys"), redirects ignored, relays[key] optional. The code is in the
        // about (or website) of the key's own signed profile event, from those relays (server/identity/nostr.js).
        parse(input) {
            let s = String(input || '').trim().toLowerCase().replace(/^nostr:/, '');
            const u = /^https:\/\/([^/]+)\/\.well-known\/nostr\.json\?name=([^&#]+)$/.exec(s);
            if (u) s = `${u[2]}@${u[1]}`;
            const m = /^(?:([a-z0-9._-]{1,64})@)?([^@\s/]+)$/.exec(s);
            return m && HOST.test(m[2]) ? { host: m[2], name: m[1] || '_', key: `${m[1] || '_'}@${m[2]}` } : null;
        },
        display: (p) => (p.name === '_' ? p.host : `${p.name}@${p.host}`),
        async identify(get, p) {
            const doc = await get(p.host, '/.well-known/nostr.json', { name: p.name }, { redirects: 0 });
            const names = doc && doc.names && typeof doc.names === 'object' ? doc.names : {};
            const key = Object.hasOwn(names, p.name) ? String(names[p.name]) : '';
            if (!nostr.HEX64.test(key)) return null;
            const listed = doc.relays && typeof doc.relays === 'object' && Object.hasOwn(doc.relays, key) && Array.isArray(doc.relays[key]) ? doc.relays[key] : [];
            return { id: key, name: p.name, relays: listed.map((r) => nostr.relayOf(r, HOST)).filter(Boolean) };
        },
        async lookup(get, p, relay) {
            const found = await this.identify(get, p);
            if (!found) return null;
            const meta = await relay(found.relays.length ? found.relays : NOSTR_RELAYS, found.id);
            return { id: found.id, name: p.name, text: meta ? join(meta.about, meta.website) : '' };
        } },
];
const BY_ID = new Map(PLACES.map((p) => [p.id, p]));

/** The profile a person typed, for this place → { host, name, key }, or null. */
function profileOf(place, input) {
    if (place.parse) return place.parse(input);
    if (place.site) {
        const s = split(input), name = s && (s.host || s.name).toLowerCase();
        return name && HOST.test(name) ? { host: null, name, key: name } : null;
    }
    const s = split(input);
    if (!s || !(place.name_re || NAME).test(s.name)) return null;
    let host = s.host;
    if (place.hosts) { if (host && !place.hosts.includes(host)) return null; host = null; } else if (!(host = host || place.anyHost)) return null;
    return { host, name: s.name, key: `${host || ''}/${s.name}`.toLowerCase() };
}

/** The guarded GET: parsed JSON (or text), null when the place says there is no such profile. */
async function guardedGet(host, path, query = {}, { text = false, missing = [404, 410], redirects } = {}) {
    const res = await egress.request({ apiHost: host }, { path, query, timeoutMs: 8000, maxRedirects: redirects, headers: { accept: text ? 'text/plain, text/html' : 'application/json', 'user-agent': UA } });
    if (missing.includes(res.status)) return null;
    if (res.status === 401 || res.status === 403) throw new Fail(502, 'refused');
    if (res.status < 200 || res.status >= 300) throw new Fail(502, 'unreachable');
    if (text) return res.body;
    try { return JSON.parse(res.body); } catch { throw new Fail(502, 'unreachable'); }
}
async function ask(fn) {
    try { return await fn(); } catch (e) {
        if (e instanceof Fail) throw e;
        throw new Fail(502, e && e.code === 'connect.egress_denied' ? 'not_allowed' : 'unreachable');
    }
}

const hashOf = (userId, place, key, code) => crypto.createHash('sha256').update(`openvibe-link:${userId}:${place}:${key}:${code}`).digest();
function newCode() {
    const c = Array.from({ length: 8 }, () => ABC[crypto.randomInt(ABC.length)]).join('');
    return `openvibe-${c.slice(0, 4)}-${c.slice(4)}`;
}

// The name as the place writes it when it is the one typed (its case), else the checked name typed: never free text.
const shownName = (found, pr) => (String(found.name || '').toLowerCase() === pr.name.toLowerCase() ? String(found.name) : pr.name);

// An account merged into another (users.merged_into, directly or through another merged account) is the same person:
// its code links are the surviving account's, as account-data.js foldedAccountIds reads that tree for export and
// erasure. A merge moves no row; every read, Check and Unlink below goes through the tree.
const TREE = 'WITH RECURSIVE tree(id) AS (SELECT id FROM users WHERE id = ? UNION SELECT u.id FROM users u JOIN tree t ON u.merged_into = t.id) SELECT id FROM tree';
const FOLD = `user_id IN (${TREE})`;

/**
 * The code links of a person and every account merged into them, one per place: the surviving account's own row
 * first, else the newest. Lapsed ones too (the caller chooses who sees those). Raw rows, for mine, shown and the card.
 */
async function held(db, userId) {
    const rows = await db.prepare(`SELECT user_id, service, service_username, profile_url, linked_at, checked_at, lapsed FROM linked_accounts
        WHERE ${FOLD} AND proof = 'code' ORDER BY service, CASE WHEN user_id = ? THEN 0 ELSE 1 END, linked_at DESC NULLS LAST`).all(userId, userId);
    const seen = new Set();
    return rows.filter((r) => !seen.has(r.service) && seen.add(r.service));
}

/** The person's own code links, lapsed ones too (they are the only one who sees those). */
async function mine(db, userId) {
    return (await held(db, userId)).map((r) => ({ place: r.service.slice(5), name: r.service_username, url: r.profile_url, linked_at: r.linked_at, checked_at: r.checked_at, lapsed: r.lapsed || null, proof: 'code' }));
}

/**
 * What everybody else sees: the code links still there (a lapsed one is the person's own business), each with the
 * place's mark (openvibe-shared), a short label and the profile's https address. The page shows them only where the
 * profile card would show them.
 */
async function shown(db, userId) {
    const rows = (await held(db, userId)).filter((r) => !r.lapsed);
    const out = [];
    for (const r of rows) {
        const p = BY_ID.get(String(r.service).slice(5));
        let url;
        try { url = new URL(String(r.profile_url || '')); } catch { continue; }
        if (!p || url.protocol !== 'https:') continue;
        // A place on many servers is named by its server (codeberg.org); where people write the whole handle (Mastodon,
        // Lemmy, PeerTube), by that. Nostr's name is the whole name@domain already.
        const label = p.site || p.id === 'forgejo' ? url.hostname : p.name;
        const handle = p.site ? '' : ['mastodon', 'lemmy', 'peertube'].includes(p.id) ? `@${r.service_username}@${url.hostname}`
            : p.id === 'nostr' ? r.service_username : `@${r.service_username}`;
        out.push({ place: p.id, label, handle, url: url.href, mark: p.mark, proof: 'code' });
    }
    return out;
}

/**
 * A rel="me" address that is this person's own openvibe.network profile: /@<name> (their name now) or
 * /u/<subject id> (which a rename does not change), https, on this site.
 */
async function linksToMe(db, site, userId, links) {
    const u = await db.prepare('SELECT username, subject_id FROM users WHERE id = ?').get(userId);
    const origin = new URL(site || 'https://openvibe.network');
    const mine = new Set([`/@${String(u && u.username || '').toLowerCase()}`, ...(u && u.subject_id ? [`/u/${String(u.subject_id).toLowerCase()}`] : [])]);
    return (links || []).some((href) => {
        let url;
        try { url = new URL(href); } catch { return false; }
        return url.protocol === 'https:' && url.hostname === origin.hostname && !url.search
            && mine.has(decodeURIComponent(url.pathname).replace(/\/+$/, '').toLowerCase());
    });
}

function router({ requireAuth, get = guardedGet, relay = nostr.profileOf, now = () => Date.now() } = {}) {
    const r = express.Router();
    r.use(express.json({ limit: '4kb' }), requireAuth, (req, res, next) => {
        if (req.user.is_anon) return res.status(403).json({ error: 'Linking a profile needs a full account', reason: 'anon' });
        res.set('Cache-Control', 'no-store');
        return next();
    });
    const fail = (res, e) => res.status(e.status || 503).json({ error: e.reason || 'unavailable', reason: e.reason || 'unavailable' });
    const place = (req, res, next) => {
        req.place = BY_ID.get(String(req.params.place || ''));
        if (!req.place) return res.status(404).json({ error: 'No such place', reason: 'unknown_place' });
        if (req.method !== 'DELETE' && !(req.profile = profileOf(req.place, (req.body || {}).profile))) return fail(res, new Fail(400, 'bad_profile'));
        return next();
    };
    const opts = { now, standing: false, onLimited: (e) => console.warn(`[Code links] ${e.name}: over ${e.limit} per ${e.window}`) };
    const perPerson = createActorLimiter({ ...opts, limits: { minute: 6, hour: 40 }, actor: (req) => `user:${req.user.id}` })('network.code_link.person');
    const perPlace = createActorLimiter({ ...opts, limits: { minute: 30, hour: 600 }, actor: (req) => `place:${req.place.id}:${req.profile.host || req.profile.name}` })('network.code_link.place');

    r.get('/', async (req, res) => {
        try { res.json({ places: PLACES.map((p) => ({ id: p.id, name: p.name, host: p.anyHost || (p.hosts || [])[0] || null, site: !!p.site, mark: p.mark })), links: await mine(req.app.locals.db, req.user.id) }); } catch (e) { fail(res, e); }
    });
    r.post('/:place/code', place, async (req, res) => {
        const code = newCode(), expires = new Date(now() + CODE_MS).toISOString();
        try {
            await req.app.locals.db.prepare(`INSERT INTO link_codes (user_id, place, profile, code_hash, expires_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (user_id, place) DO UPDATE SET profile = excluded.profile, code_hash = excluded.code_hash, expires_at = excluded.expires_at`)
            .run(req.user.id, req.place.id, req.profile.key, hashOf(req.user.id, req.place.id, req.profile.key, code).toString('hex'), expires);
        } catch (e) { return fail(res, e); }
        return res.json({ code, expires_at: expires, profile: req.place.url(req.profile) });
    });
    r.post('/:place/check', place, perPerson, perPlace, async (req, res) => {
        const db = req.app.locals.db, p = req.place, pr = req.profile, uid = req.user.id;
        try {
            const pending = await db.prepare('SELECT profile, code_hash, expires_at FROM link_codes WHERE user_id = ? AND place = ?').get(uid, p.id);
            if (!pending || pending.profile !== pr.key || Date.parse(pending.expires_at) <= now()) throw new Fail(409, 'no_code');
            const found = await ask(() => p.lookup(get, pr, relay));
            if (!found) throw new Fail(404, 'not_found');
            const want = Buffer.from(pending.code_hash, 'hex');
            const shown = String(found.text || '').match(CODE) || [];
            // The code, or (Mastodon, an own website) a rel="me" link to the person's own openvibe.network profile.
            if (!shown.some((c) => crypto.timingSafeEqual(hashOf(uid, p.id, pr.key, c), want))
                && !(found.links && await linksToMe(db, (req.app.locals.config || {}).baseUrl, uid, found.links))) throw new Fail(409, 'code_missing');
            const other = await db.prepare('SELECT user_id FROM linked_accounts WHERE service = ? AND service_user_id = ?').get(`code:${p.id}`, found.id);
            // Held by an account merged into this one is this person's: the fresh link replaces it below.
            if (other && Number(other.user_id) !== Number(uid)
                && !await db.prepare(`SELECT 1 AS ok FROM (${TREE}) f WHERE f.id = ?`).get(uid, other.user_id)) throw new Fail(409, 'linked_elsewhere');
            await db.tx(async (t) => {
                // Works once: the code is taken in the same transaction that writes the link.
                const took = await t.prepare('DELETE FROM link_codes WHERE user_id = ? AND place = ? AND code_hash = ? RETURNING user_id').get(uid, p.id, pending.code_hash);
                if (!took) throw new Fail(409, 'no_code');
                // One link per place for the person: a merged account's row for this place gives way to the new one.
                await t.prepare(`DELETE FROM linked_accounts WHERE ${FOLD} AND user_id <> ? AND service = ? AND proof = 'code'`).run(uid, uid, `code:${p.id}`);
                await t.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, profile_url, proof, checked_at, lapsed, linked_at)
                    VALUES (?, ?, ?, ?, ?, 'code', ?, NULL, ov_now())
                    ON CONFLICT (user_id, service) DO UPDATE SET service_user_id = excluded.service_user_id, service_username = excluded.service_username,
                        profile_url = excluded.profile_url, proof = 'code', checked_at = excluded.checked_at, lapsed = NULL, linked_at = ov_now(), in_chats_at = NULL`)
                    .run(uid, `code:${p.id}`, found.id, p.display ? p.display(pr) : shownName(found, pr), p.url(pr), new Date(now()).toISOString());
            }).catch((e) => { throw e && e.code === '23505' ? new Fail(409, 'linked_elsewhere') : e; });
            res.json({ linked: (await mine(db, uid)).find((l) => l.place === p.id) });
        } catch (e) { fail(res, e); }
    });
    r.delete('/:place', place, async (req, res) => {
        try {
            const out = await req.app.locals.db.prepare(`DELETE FROM linked_accounts WHERE ${FOLD} AND service = ? AND proof = 'code'`).run(req.user.id, `code:${req.place.id}`);
            res.json({ unlinked: out.changes > 0 });
        } catch (e) { fail(res, e); }
    });
    return r;
}

/** About once a month per link: is the profile still there, under the same permanent id? A few at a time. */
async function recheck(db, { get = guardedGet, relay = nostr.profileOf, now = Date.now(), limit = 20 } = {}) {
    const due = await db.prepare(`SELECT id, service, service_user_id, profile_url FROM linked_accounts
        WHERE proof = 'code' AND (checked_at IS NULL OR checked_at < ?) ORDER BY checked_at LIMIT ?`).all(new Date(now - RECHECK_MS).toISOString(), limit);
    const out = { ok: 0, lapsed: 0, unknown: 0 };
    for (const row of due) {
        const p = BY_ID.get(row.service.slice(5)), pr = p && profileOf(p, row.profile_url);
        let lapsed = null, when = new Date(now).toISOString();
        try {
            if (!pr) lapsed = 'gone';
            else if (p.exists) lapsed = (await p.exists(get, pr)) ? null : 'gone';
            else { const f = await (p.identify || p.lookup).call(p, get, pr, relay); lapsed = !f ? 'gone' : f.id !== row.service_user_id ? 'changed' : null; }
        } catch {
            // Not answering is not gone: asked again in a day.
            out.unknown++;
            await db.prepare('UPDATE linked_accounts SET checked_at = ? WHERE id = ? AND service_user_id = ?').run(new Date(now - RECHECK_MS + 24 * 3600 * 1000).toISOString(), row.id, row.service_user_id);
            continue;
        }
        // Only the profile that was looked up: one linked in its stead meanwhile keeps its own fresh check.
        await db.prepare('UPDATE linked_accounts SET checked_at = ?, lapsed = ? WHERE id = ? AND service_user_id = ?').run(when, lapsed, row.id, row.service_user_id);
        out[lapsed ? 'lapsed' : 'ok']++;
    }
    return out;
}

module.exports = { router, recheck, held, mine, shown, relMe, linksToMe, profileOf, newCode, guardedGet, PLACES, BY_ID, CODE_MS, RECHECK_MS };
