'use strict';
/**
 * Linked accounts (connections) on OpenVibe.Network (plan-restream-accounts-1220 B1).
 *
 * A person keeps any number of outside accounts per platform (RobotStreamer, Twitch, Kick, YouTube, custom RTMP/SRT/
 * WHIP, …) here on their Network identity: account id, label, avatar, scopes, state and used timestamp, with the
 * credential stored only encrypted (AES-256-GCM under NETWORK_SECRETS_KEY, bound to subject/platform/account_id).
 * Secrets are write-only: no response, list or audit row ever returns one.
 *
 *   GET    /api/v1/connections[?platform=]           person: own; site (service token + X-OV-Subject): granted platforms
 *   POST   /api/v1/connections { platform, account_id, label?, avatar?, scopes?, state?, secret }
 *                                                    person or granted site; soft cap 50/platform, rate-limited adds
 *   DELETE /api/v1/connections/:id                   person's own or a granted site acting for the person
 *   GET    /api/v1/connections/grants                person: own active per-site grants
 *   POST   /api/v1/connections/grants { site, platform }  person: grant connections.use:<platform> to a site
 *   DELETE /api/v1/connections/grants/:site/:platform     person: revoke that grant
 *
 * Sites authenticate with their service token (svc:<site>, audience openvibe.network) and name the person in
 * X-OV-Subject (or ?subject=); a missing/revoked per-site grant is 403. Another person never sees a subject's rows:
 * person tokens always act as themselves, and a site can only read the subject whose grant it holds.
 * Every mutation is written to audit_log without the secret.
 */
const crypto = require('node:crypto');
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const { serviceAuth } = require('openvibe-contracts');
const subjects = require('../identity/subjects');

const PLATFORM_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SITE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const STATES = ['linked', 'needs_sign_in', 'error', 'disabled'];
const MAX_PER_PLATFORM = 50;
const MAX_SECRET_BYTES = 8192;
const MAX_SCOPES = 32;
const MAX_SCOPE_LENGTH = 64;
const ADD_LIMIT = 60;
const ADD_WINDOW_MS = 60 * 1000;
const KEY_ID = 'k1';

class ConnectionError extends Error {
    constructor(status, code, detail, retryAfter = null) {
        super(detail);
        this.status = status;
        this.code = code;
        this.retryAfter = retryAfter;
    }
}
const fail = (status, code, detail, retryAfter = null) => { throw new ConnectionError(status, code, detail, retryAfter); };

const keyCache = new Map();
function keyring(config) {
    const raw = String((config && config.secrets && config.secrets.key) || process.env.NETWORK_SECRETS_KEY || '').trim();
    if (!raw) return null;
    if (keyCache.has(raw)) return keyCache.get(raw);
    const bytes = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    const kr = bytes.length === 32 ? {
        id: KEY_ID,
        enc: Buffer.from(crypto.hkdfSync('sha256', bytes, Buffer.alloc(0), 'openvibe-network connection secret encryption', 32)),
    } : null;
    keyCache.set(raw, kr);
    return kr;
}
function requireKey(config) {
    const kr = keyring(config);
    if (!kr) fail(503, 'connections.unavailable', 'connections are not configured on this Network (NETWORK_SECRETS_KEY)');
    return kr;
}
const aadOf = (identity) => Buffer.from(`${identity.subject_id}\n${identity.platform}\n${identity.account_id}`, 'utf8');
function sealSecret(kr, identity, secret) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', kr.enc, iv);
    cipher.setAAD(aadOf(identity));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return `${kr.id}.${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${ciphertext.toString('base64')}`;
}
/** Decrypt a stored connection credential for an internal consumer (never exposed over the API). */
function openSecret(config, row) {
    const kr = keyring(config);
    if (!kr || !row || !row.secret_enc) return null;
    const parts = String(row.secret_enc).split('.');
    if (parts.length !== 4 || parts[0] !== kr.id) return null;
    try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', kr.enc, Buffer.from(parts[1], 'base64'));
        decipher.setAAD(aadOf(row));
        decipher.setAuthTag(Buffer.from(parts[2], 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]).toString('utf8');
    } catch { return null; }
}

function cleanPlatform(value) {
    const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!PLATFORM_RE.test(v)) fail(422, 'connections.invalid_platform', 'platform must be a lowercase platform id');
    return v;
}
function cleanSite(value) {
    const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!SITE_RE.test(v)) fail(422, 'connections.invalid_site', 'site must be a site id');
    return v;
}
function cleanAccountId(value) {
    if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) fail(422, 'connections.invalid_account', 'account_id is required');
    const v = String(value).trim();
    if (!v || v.length > 200 || /[\u0000-\u001f]/.test(v)) fail(422, 'connections.invalid_account', 'account_id must be 1-200 printable characters');
    return v;
}
function cleanText(value, field, max = 200) {
    if (value == null) return null;
    if (typeof value !== 'string') fail(422, `connections.invalid_${field}`, `${field} must be a string`);
    const v = value.replace(/\s+/g, ' ').trim();
    if (!v) return null;
    if (v.length > max || /[\u0000-\u001f]/.test(v)) fail(422, `connections.invalid_${field}`, `${field} is at most ${max} characters`);
    return v;
}
function cleanScopes(value) {
    if (value == null) return [];
    let list;
    if (typeof value === 'string') list = value.split(/[\s,]+/);
    else if (Array.isArray(value)) list = value;
    else fail(422, 'connections.invalid_scopes', 'scopes must be an array of strings');
    const out = [];
    for (const item of list) {
        if (typeof item !== 'string') fail(422, 'connections.invalid_scopes', 'scopes must be an array of strings');
        const scope = item.trim();
        if (!scope) continue;
        if (scope.length > MAX_SCOPE_LENGTH || !/^[a-zA-Z0-9_.:-]+$/.test(scope)) fail(422, 'connections.invalid_scopes', 'scope is malformed');
        if (!out.includes(scope)) out.push(scope);
        if (out.length > MAX_SCOPES) fail(422, 'connections.invalid_scopes', `at most ${MAX_SCOPES} scopes`);
    }
    return out;
}
function cleanState(value) {
    if (value == null || value === '') return 'linked';
    if (typeof value !== 'string') fail(422, 'connections.invalid_state', 'state is malformed');
    const v = value.trim().toLowerCase();
    if (!STATES.includes(v)) fail(422, 'connections.invalid_state', `state must be one of ${STATES.join(', ')}`);
    return v;
}
function cleanSecret(value) {
    if (typeof value !== 'string' || !value.length) fail(422, 'connections.secret_required', 'secret must be a non-empty string');
    if (Buffer.byteLength(value, 'utf8') > MAX_SECRET_BYTES) fail(422, 'connections.secret_too_large', `secret is at most ${MAX_SECRET_BYTES} bytes`);
    if (/\u0000/.test(value)) fail(422, 'connections.invalid_secret', 'secret must not contain NUL');
    return value;
}
function parseScopes(raw) {
    try {
        const parsed = JSON.parse(raw || '[]');
        return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
    } catch { return []; }
}
function connectionView(row) {
    return {
        id: Number(row.id),
        platform: row.platform,
        account_id: row.account_id,
        label: row.label || null,
        avatar: row.avatar || null,
        scopes: parseScopes(row.scopes),
        state: row.state || 'linked',
        has_secret: Boolean(row.secret_enc),
        created_at: row.created_at,
        updated_at: row.updated_at,
        used_at: row.used_at || null,
    };
}
function grantView(row) {
    return {
        site: row.site,
        platform: row.platform,
        capability: `${row.capability || 'connections.use'}:${row.platform}`,
        created_at: row.created_at,
        revoked_at: row.revoked_at || null,
    };
}

async function audit(db, req, subject, action, details) {
    try {
        let userId = req.user && req.user.id != null ? Number(req.user.id) : null;
        if (userId == null) {
            const row = await db.prepare('SELECT id FROM users WHERE subject_id = ?').get(subject);
            userId = row ? Number(row.id) : null;
        }
        await db.prepare('INSERT INTO audit_log (user_id, action, details, ip) VALUES (?, ?, ?, ?)')
            .run(userId, `connection.${action}`, JSON.stringify({ subject_id: subject, ...(req.connectionSite ? { via: req.connectionSite } : {}), ...details }), req.ip || null);
    } catch { /* audit is best effort; the write already happened */ }
}

async function personSubject(db, req) {
    if (!req.user || req.user.is_anon) fail(403, 'connections.sign_in', 'sign in with an account to manage connections');
    let subject = req.user.subject_id;
    if (!SUBJECT_RE.test(String(subject || ''))) subject = await subjects.ensureUserSubject(db, req.user);
    if (!SUBJECT_RE.test(String(subject || ''))) fail(403, 'connections.sign_in', 'sign in with an account to manage connections');
    return String(subject);
}
function serviceSubject(req, body = null) {
    const raw = req.headers['x-ov-subject'] != null ? req.headers['x-ov-subject']
        : (req.query.subject != null ? req.query.subject : (body && body.subject != null ? body.subject : ''));
    const subject = String(raw || '').trim();
    if (!SUBJECT_RE.test(subject)) fail(400, 'connections.bad_subject', 'a site request must name the person in X-OV-Subject (usr_ subject id)');
    return subject;
}

async function activeGrants(db, subject, site = null) {
    const rows = site
        ? await db.prepare('SELECT * FROM connection_grants WHERE subject_id = ? AND site = ? AND revoked_at IS NULL ORDER BY platform').all(subject, site)
        : await db.prepare('SELECT * FROM connection_grants WHERE subject_id = ? AND revoked_at IS NULL ORDER BY site, platform').all(subject);
    return rows;
}
async function requireGrant(db, subject, site, platform) {
    const row = await db.prepare('SELECT 1 AS ok FROM connection_grants WHERE subject_id = ? AND site = ? AND platform = ? AND revoked_at IS NULL').get(subject, site, platform);
    if (!row) fail(403, 'connections.grant_required', `this site has no connections.use:${platform} grant from the person`);
}
async function createConnection(db, req, kr, subject, body, { maxPerPlatform, actorVia = null } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(422, 'connections.invalid_body', 'body must be a JSON object');
    const platform = cleanPlatform(body.platform);
    const accountId = cleanAccountId(body.account_id);
    const label = cleanText(body.label, 'label', 200);
    const avatar = cleanText(body.avatar, 'avatar', 500);
    const scopes = cleanScopes(body.scopes);
    const state = cleanState(body.state);
    const secret = cleanSecret(body.secret);
    const identity = { subject_id: subject, platform, account_id: accountId };
    const sealed = sealSecret(kr, identity, secret);
    const created = await db.tx(async () => {
        const existing = await db.prepare('SELECT id FROM connections WHERE subject_id = ? AND platform = ? AND account_id = ?').get(subject, platform, accountId);
        if (existing) fail(409, 'connections.exists', 'this account is already linked for that platform');
        const count = Number((await db.prepare('SELECT COUNT(*) AS n FROM connections WHERE subject_id = ? AND platform = ?').get(subject, platform)).n || 0);
        if (count >= maxPerPlatform) fail(409, 'connections.limit', `at most ${maxPerPlatform} connections per platform`);
        let id;
        try {
            const row = await db.prepare(`INSERT INTO connections (subject_id, platform, account_id, label, avatar, secret_enc, scopes, state, created_at, updated_at, used_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ov_now(), ov_now(), NULL) RETURNING id`)
                .get(subject, platform, accountId, label, avatar, sealed, JSON.stringify(scopes), state);
            id = Number(row.id);
        } catch (err) {
            if (err && (err.code === '23505' || /duplicate/i.test(String(err.message || '')))) fail(409, 'connections.exists', 'this account is already linked for that platform');
            throw err;
        }
        return await db.prepare('SELECT id, subject_id, platform, account_id, label, avatar, secret_enc, scopes, state, created_at, updated_at, used_at FROM connections WHERE id = ?').get(id);
    });
    await audit(db, req, subject, 'create', { connection_id: Number(created.id), platform, account_id: accountId, ...(actorVia ? { via_site: actorVia } : {}) });
    return connectionView(created);
}

function createAddLimiter({ addLimit, windowMs, now }) {
    const hits = new Map();
    return function check(subject) {
        const t = now();
        const cutoff = t - windowMs;
        let list = (hits.get(subject) || []).filter((at) => at > cutoff);
        if (list.length >= addLimit) {
            const retryAfter = Math.max(1, Math.ceil((list[0] + windowMs - t) / 1000));
            fail(429, 'connections.rate_limited', `too many new connections; ask again in ${retryAfter} seconds`, retryAfter);
        }
        list.push(t);
        hits.set(subject, list);
        if (hits.size > 50000) hits.delete(hits.keys().next().value);
    };
}

function router({ requireAuth, now = () => Date.now(), maxPerPlatform = MAX_PER_PLATFORM, addLimit = ADD_LIMIT, windowMs = ADD_WINDOW_MS } = {}) {
    if (typeof requireAuth !== 'function') throw new TypeError('connections router: requireAuth is required');
    const r = express.Router();
    const addLimiter = createAddLimiter({ addLimit, windowMs, now });
    r.use(express.json({ limit: '32kb' }));
    r.use((req, res, next) => { res.set('Cache-Control', cache.htmlHeaders({ private: true })); next(); });
    // A valid Network service token (svc:<site>) authenticates a site; every other bearer goes through the person's
    // normal session guard. Service tokens are only accepted for the connections.use grants checked per route.
    r.use((req, res, next) => {
        const header = String(req.headers.authorization || '');
        const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
        if (token) {
            try {
                const { publicKey, config } = req.app.locals;
                const v = serviceAuth.verifyServiceToken(token, {
                    publicKey, issuer: config && config.jwt && config.jwt.issuer, audience: 'openvibe.network',
                });
                if (v && v.ok === true) {
                    const sub = String((v.claims && v.claims.sub) || '');
                    if (!sub.startsWith('svc:')) return next(new ConnectionError(403, 'connections.bad_service', 'service token must name a svc site'));
                    const site = sub.slice(4).toLowerCase();
                    if (!SITE_RE.test(site)) return next(new ConnectionError(403, 'connections.bad_service', 'service token site is malformed'));
                    req.connectionSite = site;
                    return next();
                }
            } catch { /* fall through to the session guard for a person token */ }
        }
        return requireAuth(req, res, next);
    });

    const handle = (fn) => async (req, res, next) => {
        try { await fn(req, res); } catch (err) { next(err); }
    };

    r.get('/grants', handle(async (req, res) => {
        if (req.connectionSite) fail(403, 'connections.grants_person_only', 'only the person can manage site grants');
        const db = req.app.locals.db;
        const subject = await personSubject(db, req);
        const grants = await activeGrants(db, subject);
        res.json({ grants: grants.map(grantView) });
    }));

    r.post('/grants', handle(async (req, res) => {
        if (req.connectionSite) fail(403, 'connections.grants_person_only', 'only the person can manage site grants');
        const db = req.app.locals.db;
        const subject = await personSubject(db, req);
        const body = req.body || {};
        if (typeof body !== 'object' || Array.isArray(body)) fail(422, 'connections.invalid_body', 'body must be a JSON object');
        const site = cleanSite(body.site);
        const platform = cleanPlatform(body.platform);
        const existing = await db.prepare('SELECT * FROM connection_grants WHERE subject_id = ? AND site = ? AND platform = ?').get(subject, site, platform);
        if (existing && !existing.revoked_at) return res.status(200).json({ grant: grantView(existing) });
        if (existing) {
            await db.prepare("UPDATE connection_grants SET revoked_at = NULL, capability = 'connections.use', created_at = ov_now() WHERE subject_id = ? AND site = ? AND platform = ?").run(subject, site, platform);
        } else {
            await db.prepare("INSERT INTO connection_grants (subject_id, site, platform, capability, created_at, revoked_at) VALUES (?, ?, ?, 'connections.use', ov_now(), NULL)").run(subject, site, platform);
        }
        const row = await db.prepare('SELECT * FROM connection_grants WHERE subject_id = ? AND site = ? AND platform = ?').get(subject, site, platform);
        await audit(db, req, subject, 'grant', { site, platform, capability: `connections.use:${platform}` });
        res.status(201).json({ grant: grantView(row) });
    }));

    r.delete('/grants/:site/:platform', handle(async (req, res) => {
        if (req.connectionSite) fail(403, 'connections.grants_person_only', 'only the person can manage site grants');
        const db = req.app.locals.db;
        const subject = await personSubject(db, req);
        const site = cleanSite(req.params.site);
        const platform = cleanPlatform(req.params.platform);
        const row = await db.prepare('SELECT * FROM connection_grants WHERE subject_id = ? AND site = ? AND platform = ? AND revoked_at IS NULL').get(subject, site, platform);
        if (!row) fail(404, 'connections.grant_not_found', 'no active grant for that site and platform');
        await db.prepare('UPDATE connection_grants SET revoked_at = ov_now() WHERE subject_id = ? AND site = ? AND platform = ?').run(subject, site, platform);
        await audit(db, req, subject, 'revoke', { site, platform, capability: `connections.use:${platform}` });
        res.json({ revoked: true, site, platform, capability: `connections.use:${platform}` });
    }));

    r.get('/', handle(async (req, res) => {
        const db = req.app.locals.db;
        const platform = req.query.platform != null && String(req.query.platform).trim() !== '' ? cleanPlatform(req.query.platform) : null;
        if (req.connectionSite) {
            const site = req.connectionSite;
            const subject = serviceSubject(req);
            const grants = (await activeGrants(db, subject, site)).map((g) => g.platform);
            if (!grants.length) fail(403, 'connections.grant_required', 'this site has no connections grant from the person');
            if (platform && !grants.includes(platform)) fail(403, 'connections.grant_required', `this site has no connections.use:${platform} grant from the person`);
            const allowed = platform ? [platform] : grants;
            const rows = await db.prepare(`SELECT id, subject_id, platform, account_id, label, avatar, secret_enc, scopes, state, created_at, updated_at, used_at
                FROM connections WHERE subject_id = ? AND platform IN (${allowed.map(() => '?').join(',')}) ORDER BY platform, id`).all(subject, ...allowed);
            return res.json({ connections: rows.map(connectionView) });
        }
        const subject = await personSubject(db, req);
        const rows = platform
            ? await db.prepare('SELECT id, subject_id, platform, account_id, label, avatar, secret_enc, scopes, state, created_at, updated_at, used_at FROM connections WHERE subject_id = ? AND platform = ? ORDER BY id').all(subject, platform)
            : await db.prepare('SELECT id, subject_id, platform, account_id, label, avatar, secret_enc, scopes, state, created_at, updated_at, used_at FROM connections WHERE subject_id = ? ORDER BY platform, id').all(subject);
        res.json({ connections: rows.map(connectionView) });
    }));

    r.post('/', handle(async (req, res) => {
        const db = req.app.locals.db;
        const body = req.body || {};
        let subject;
        let via = null;
        if (req.connectionSite) {
            subject = serviceSubject(req, body);
            const platform = cleanPlatform(body.platform);
            await requireGrant(db, subject, req.connectionSite, platform);
            via = req.connectionSite;
        } else {
            subject = await personSubject(db, req);
        }
        addLimiter(subject);
        const kr = requireKey(req.app.locals.config);
        const connection = await createConnection(db, req, kr, subject, body, { maxPerPlatform, actorVia: via });
        res.status(201).json({ connection });
    }));

    r.delete('/:id', handle(async (req, res) => {
        const db = req.app.locals.db;
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) fail(400, 'connections.invalid_id', 'connection id must be a positive integer');
        let subject;
        if (req.connectionSite) {
            subject = serviceSubject(req);
        } else {
            subject = await personSubject(db, req);
        }
        const row = await db.prepare('SELECT id, subject_id, platform, account_id FROM connections WHERE id = ? AND subject_id = ?').get(id, subject);
        if (!row) fail(404, 'connections.not_found', 'no such connection');
        if (req.connectionSite) await requireGrant(db, subject, req.connectionSite, row.platform);
        await db.prepare('DELETE FROM connections WHERE id = ? AND subject_id = ?').run(id, subject);
        await audit(db, req, subject, 'delete', { connection_id: id, platform: row.platform, account_id: row.account_id, ...(req.connectionSite ? { via_site: req.connectionSite } : {}) });
        res.json({ deleted: true, id });
    }));

    r.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
        if (err instanceof ConnectionError) {
            if (err.retryAfter != null) res.set('Retry-After', String(err.retryAfter));
            return res.status(err.status).json({ error: err.message, code: err.code });
        }
        if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
            return res.status(400).json({ error: 'Malformed JSON body', code: 'connections.invalid_json' });
        }
        console.error('[Connections]', err && err.message ? err.message : err);
        return res.status(500).json({ error: 'The connections request failed', code: 'connections.failed' });
    });
    return r;
}

module.exports = {
    router, createConnection, connectionView, grantView, openSecret, sealSecret, keyring,
    MAX_PER_PLATFORM, MAX_SECRET_BYTES, MAX_SCOPES, ADD_LIMIT, ADD_WINDOW_MS, STATES,
    ConnectionError, _internals: { cleanPlatform, cleanSite, cleanAccountId, cleanText, cleanScopes, cleanState, cleanSecret },
};
