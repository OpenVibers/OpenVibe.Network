'use strict';
/**
 * RobotStreamer adapter for linked accounts (plan-restream-accounts-1220 B2).
 *
 *   POST /api/v1/connections/robotstreamer/sign-in   person { user_name, password } -> { connection }
 *                                                    signs in once, stores the RobotStreamer token as a sealed
 *                                                    `connections` row; the password is never stored or logged.
 *   GET  /api/v1/connections/robotstreamer/:id/targets[?refresh=1]
 *                                                    person, or a granted site (service token +
 *                                                    connections.use:robotstreamer); returns the account's robots.
 *                                                    The target list is cached per account for 5 minutes; `?refresh=1`
 *                                                    (or POST .../:id/refresh) bypasses the cache on demand.
 *
 * Outbound calls to RobotStreamer (sign-in and target reads) share one weighted sliding-window cap per Router
 * instance (60 calls/minute across everyone by default), and sign-ins/refreshes have per-person/per-account limits.
 * An unreadable/tampered/rejected token marks the connection `needs_sign_in` and returns 409
 * `connections.needs_sign_in`; responses, errors and audit rows never contain a password or token.
 */
const crypto = require('node:crypto');
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const { serviceAuth, capabilities } = require('openvibe-contracts');
const subjects = require('../identity/subjects');
const connections = require('./connections');

const {
    sealSecret, openSecret, keyring, connectionView, ConnectionError,
    MAX_PER_PLATFORM, SERVICE_CAPABILITY, _internals,
} = connections;
const { cleanText, cleanAccountId } = _internals;

const PLATFORM = 'robotstreamer';
const RS_API_ORIGIN = 'https://api.robotstreamer.com';
const RS_WEB_ORIGIN = 'https://robotstreamer.com';
const CACHE_TTL_MS = 5 * 60 * 1000;
const OUTBOUND_LIMIT = 60;
const OUTBOUND_WINDOW_MS = 60 * 1000;
const SIGNIN_LIMIT = 10;
const SIGNIN_WINDOW_MS = 60 * 1000;
const REFRESH_LIMIT = 10;
const REFRESH_WINDOW_MS = 60 * 1000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const FETCH_TIMEOUT_MS = 10 * 1000;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

const fail = (status, code, detail, retryAfter = null) => { throw new ConnectionError(status, code, detail, retryAfter); };

function createLimiter({ limit, windowMs, now }) {
    const hits = new Map();
    return function take(key) {
        const k = String(key);
        const t = now();
        const cutoff = t - windowMs;
        const list = (hits.get(k) || []).filter((at) => at > cutoff);
        if (list.length >= limit) {
            const retryAfter = Math.max(1, Math.ceil((list[0] + windowMs - t) / 1000));
            fail(429, 'connections.rate_limited', `too many RobotStreamer requests; try again in ${retryAfter} seconds`, retryAfter);
        }
        list.push(t);
        hits.set(k, list);
        if (hits.size > 50000) hits.delete(hits.keys().next().value);
    };
}

function cleanUserName(value) {
    if (typeof value !== 'string') fail(422, 'connections.invalid_user_name', 'RobotStreamer user_name must be a string');
    const v = value.trim();
    if (!v || v.length > 100 || /[\u0000-\u001f]/.test(v)) fail(422, 'connections.invalid_user_name', 'RobotStreamer user_name must be 1-100 printable characters');
    return v;
}
function cleanPassword(value) {
    if (typeof value !== 'string' || !value.length) fail(422, 'connections.invalid_password', 'RobotStreamer password is required');
    if (Buffer.byteLength(value, 'utf8') > 2048) fail(422, 'connections.invalid_password', 'RobotStreamer password is too long');
    if (/\u0000/.test(value)) fail(422, 'connections.invalid_password', 'RobotStreamer password must not contain NUL');
    return value;
}

function decodeToken(token) {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    try {
        const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized + '='.repeat((4 - (normalized.length % 4 || 4)) % 4);
        const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch { return null; }
}

async function readResponseBody(res) {
    if (res && typeof res.text === 'function') return await res.text();
    if (res && typeof res.json === 'function') return JSON.stringify(await res.json());
    return '';
}

function parseJson(text) {
    try { return text ? JSON.parse(text) : {}; } catch { return null; }
}

function extractRobots(payload) {
    const out = [];
    const seen = new Set();
    const add = (raw) => {
        let robot = raw;
        if (typeof robot === 'string') { try { robot = JSON.parse(robot); } catch { return; } }
        if (!robot || typeof robot !== 'object' || robot.robot_id === undefined || robot.robot_id === null) return;
        const robotId = String(robot.robot_id).trim();
        if (!robotId || seen.has(robotId)) return;
        seen.add(robotId);
        const status = String(robot.status || (robot.online === true ? 'online' : 'offline')).trim().toLowerCase();
        out.push({
            robot_id: robotId,
            robot_name: String(robot.robot_name || `Robot ${robotId}`),
            name: String(robot.robot_name || `Robot ${robotId}`),
            status,
            online: status === 'online',
            viewers: Math.max(0, Math.floor(Number(robot.viewers) || 0)),
        });
    };
    const groups = payload && Array.isArray(payload.robots) ? payload.robots : [];
    for (const group of groups) {
        if (group && typeof group === 'object' && Array.isArray(group.robots)) {
            for (const robot of group.robots) add(robot);
        } else {
            add(group);
        }
    }
    return out;
}

function authFailure(result) {
    if (result.status === 401 || result.status === 403) return true;
    if (!result.json || typeof result.json !== 'object') return false;
    if (result.json.status === 'error' || result.json.status === 'unauthorized') return true;
    const detail = `${result.json.error || ''} ${result.json.message || ''}`;
    return /invalid\s+token|token\s+expired|not\s+logged\s+in|unauthori[sz]ed/i.test(detail);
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
async function requireRobotstreamerGrant(db, subject, site) {
    const row = await db.prepare("SELECT 1 AS ok FROM connection_grants WHERE subject_id = ? AND site = ? AND platform = 'robotstreamer' AND capability = 'connections.use' AND revoked_at IS NULL").get(subject, site);
    if (!row) fail(403, 'connections.grant_required', 'this site has no connections.use:robotstreamer grant from the person');
}

async function audit(db, req, subject, action, details) {
    let userId = req.user && req.user.id != null ? Number(req.user.id) : null;
    if (userId == null) {
        const row = await db.prepare('SELECT id FROM users WHERE subject_id = ?').get(subject);
        userId = row ? Number(row.id) : null;
    }
    await db.prepare('INSERT INTO audit_log (user_id, action, details, ip) VALUES (?, ?, ?, ?)')
        .run(userId, `connection.${action}`, JSON.stringify({ subject_id: subject, ...(req.connectionSite ? { via: req.connectionSite } : {}), ...details }), req.ip || null);
}

function router({
    requireAuth = null,
    now = () => Date.now(),
    maxPerPlatform = MAX_PER_PLATFORM,
    fetchImpl = null,
    cacheTtlMs = CACHE_TTL_MS,
    outboundLimit = OUTBOUND_LIMIT,
    outboundWindowMs = OUTBOUND_WINDOW_MS,
    signInLimit = SIGNIN_LIMIT,
    signInWindowMs = SIGNIN_WINDOW_MS,
    refreshLimit = REFRESH_LIMIT,
    refreshWindowMs = REFRESH_WINDOW_MS,
    timeoutMs = FETCH_TIMEOUT_MS,
} = {}) {
    const r = express.Router();
    const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    const outbound = createLimiter({ limit: outboundLimit, windowMs: outboundWindowMs, now });
    const signInLimiter = createLimiter({ limit: signInLimit, windowMs: signInWindowMs, now });
    const refreshLimiter = createLimiter({ limit: refreshLimit, windowMs: refreshWindowMs, now });
    const targetsCache = new Map();

    r.use(express.json({ limit: '32kb' }));
    r.use((req, res, next) => { res.set('Cache-Control', cache.htmlHeaders({ private: true })); next(); });

    // Parent connections router already authenticated people/services. When this router is mounted directly
    // (tests, another entry point), accept the same service-token/person-session split.
    if (typeof requireAuth === 'function') {
        r.use((req, res, next) => {
            const header = String(req.headers.authorization || '');
            const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
            if (token) {
                try {
                    const { publicKey, config } = req.app.locals;
                    const v = serviceAuth.verifyServiceToken(token, { publicKey, issuer: config && config.jwt && config.jwt.issuer, audience: 'openvibe.network' });
                    if (v && v.ok === true) {
                        const claims = v.claims || {};
                        if (claims.actor_type !== 'service') return next(new ConnectionError(403, 'connections.bad_service', 'connections service tokens must be service principals'));
                        const granted = capabilities.grants(claims.cap, SERVICE_CAPABILITY) || capabilities.grants(claims.cap, 'connections.use');
                        if (!granted) return next(new ConnectionError(403, 'connections.service_capability', `a connections service token needs the ${SERVICE_CAPABILITY} capability`));
                        const sub = String(claims.sub || '');
                        if (!sub.startsWith('svc:')) return next(new ConnectionError(403, 'connections.bad_service', 'service token must name a svc site'));
                        const site = sub.slice(4).toLowerCase();
                        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(site)) return next(new ConnectionError(403, 'connections.bad_service', 'service token site is malformed'));
                        req.connectionSite = site;
                        return next();
                    }
                } catch { /* fall through to the person session guard */ }
            }
            return requireAuth(req, res, next);
        });
    }

    const handle = (fn) => async (req, res, next) => {
        try { await fn(req, res); } catch (err) { next(err); }
    };

    async function rsPost(path, payload) {
        outbound('robotstreamer');
        let res;
        try {
            res = await doFetch(`${RS_API_ORIGIN}${path}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json', Accept: 'application/json',
                    Origin: RS_WEB_ORIGIN, Referer: `${RS_WEB_ORIGIN}/`,
                },
                body: JSON.stringify(payload),
                signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
            });
        } catch {
            fail(502, 'connections.rs_unavailable', 'RobotStreamer could not be reached; try again');
        }
        let text = '';
        try { text = await readResponseBody(res); } catch { text = ''; }
        if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) fail(502, 'connections.rs_unavailable', 'RobotStreamer answered with too much data');
        return { status: Number(res && res.status) || 0, ok: Boolean(res && res.ok), json: parseJson(text) };
    }

    async function signIn(req, res) {
        if (req.connectionSite) fail(403, 'connections.sign_in_person_only', 'only the person can sign in to a linked account');
        const db = req.app.locals.db;
        const subject = await personSubject(db, req);
        signInLimiter(subject);
        const body = req.body || {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) fail(422, 'connections.invalid_body', 'body must be a JSON object');
        const userName = cleanUserName(body.user_name != null ? body.user_name : body.username);
        const password = cleanPassword(body.password);
        const config = req.app.locals.config;
        const kr = keyring(config);
        if (!kr) fail(503, 'connections.unavailable', 'connections are not configured on this Network (NETWORK_SECRETS_KEY)');
        const loginRes = await rsPost('/v1/login', { user_name: userName, password });
        if (authFailure(loginRes) || loginRes.status >= 400 || !loginRes.json || (loginRes.json.status !== 'ok' && loginRes.json.status !== true) || !loginRes.json.token) {
            fail(401, 'connections.sign_in_failed', 'RobotStreamer username or password is incorrect');
        }
        const token = String(loginRes.json.token);
        const tokenPayload = decodeToken(token) || {};
        const resolvedName = String(loginRes.json.user_name || tokenPayload.user_name || userName).trim();
        const rawAccount = loginRes.json.user_id != null ? loginRes.json.user_id : (tokenPayload.user_id != null ? tokenPayload.user_id : resolvedName);
        const accountId = cleanAccountId(String(rawAccount));
        const label = cleanText(resolvedName || userName, 'label', 200);
        const avatar = cleanText(loginRes.json.avatar || null, 'avatar', 500);
        const identity = { subject_id: subject, platform: PLATFORM, account_id: accountId };
        const sealed = sealSecret(kr, identity, token);
        const saved = await db.tx(async () => {
            const existing = await db.prepare('SELECT id FROM connections WHERE subject_id = ? AND platform = ? AND account_id = ?').get(subject, PLATFORM, accountId);
            let id;
            if (existing) {
                id = Number(existing.id);
                await db.prepare("UPDATE connections SET label = ?, avatar = ?, secret_enc = ?, state = 'linked', updated_at = ov_now() WHERE id = ?")
                    .run(label, avatar, sealed, id);
            } else {
                const count = Number((await db.prepare('SELECT COUNT(*) AS n FROM connections WHERE subject_id = ? AND platform = ?').get(subject, PLATFORM)).n || 0);
                if (count >= maxPerPlatform) fail(409, 'connections.limit', `at most ${maxPerPlatform} connections per platform`);
                const inserted = await db.prepare(`INSERT INTO connections (subject_id, platform, account_id, label, avatar, secret_enc, scopes, state, created_at, updated_at, used_at)
                    VALUES (?, ?, ?, ?, ?, ?, '[]', 'linked', ov_now(), ov_now(), NULL) RETURNING id`)
                    .get(subject, PLATFORM, accountId, label, avatar, sealed);
                id = Number(inserted.id);
            }
            const row = await db.prepare('SELECT id, subject_id, platform, account_id, label, avatar, secret_enc, scopes, state, created_at, updated_at, used_at FROM connections WHERE id = ?').get(id);
            await audit(db, req, subject, 'rs_sign_in', { connection_id: Number(row.id), platform: PLATFORM, account_id: accountId, signed_in: true });
            return row;
        });
        for (const key of targetsCache.keys()) if (key.startsWith(`${subject}:${saved.id}:`)) targetsCache.delete(key);
        res.json({ connection: connectionView(saved, config) });
    }

    async function targets(req, res, { forceRefresh = false } = {}) {
        const db = req.app.locals.db;
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) fail(400, 'connections.invalid_id', 'connection id must be a positive integer');
        let subject;
        const viaSite = Boolean(req.connectionSite);
        if (viaSite) {
            subject = serviceSubject(req, req.body);
            await requireRobotstreamerGrant(db, subject, req.connectionSite);
        } else {
            subject = await personSubject(db, req);
        }
        const row = await db.prepare("SELECT id, subject_id, platform, account_id, label, avatar, secret_enc, scopes, state, created_at, updated_at, used_at FROM connections WHERE id = ? AND subject_id = ? AND platform = 'robotstreamer'").get(id, subject);
        if (!row) fail(404, 'connections.not_found', 'no such RobotStreamer connection');
        const config = req.app.locals.config;
        const token = openSecret(config, row);
        if (!token) {
            await db.tx(async () => {
                await db.prepare("UPDATE connections SET state = 'needs_sign_in', updated_at = ov_now() WHERE id = ?").run(id);
                await audit(db, req, subject, 'rs_target_failed', { connection_id: id, platform: PLATFORM, account_id: row.account_id, reason: 'unreadable_credential' });
            });
            fail(409, 'connections.needs_sign_in', 'this RobotStreamer sign-in is missing or unreadable; sign in again');
        }
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const cacheKey = `${subject}:${id}:${tokenHash}`;
        const refresh = forceRefresh || req.query.refresh === '1' || req.query.refresh === 'true';
        const hit = targetsCache.get(cacheKey);
        const t = now();
        if (!refresh && hit && t - hit.at < cacheTtlMs) {
            return res.json({
                connection_id: id, platform: PLATFORM, account_id: row.account_id, label: row.label || null,
                state: row.state === 'needs_sign_in' ? 'needs_sign_in' : (row.state || 'linked'),
                targets: hit.robots, cached: true, fetched_at: new Date(hit.at).toISOString(),
            });
        }
        if (refresh) refreshLimiter(`${subject}:${row.account_id}`);
        const payload = decodeToken(token);
        const userName = (payload && payload.user_name) || row.label || row.account_id;
        let settingsRes;
        try {
            settingsRes = await rsPost('/v1/get_user_settings', { user_name: userName, token });
        } catch (err) {
            if (err instanceof ConnectionError) throw err;
            fail(502, 'connections.rs_unavailable', 'RobotStreamer could not be reached; try again');
        }
        if (authFailure(settingsRes)) {
            targetsCache.delete(cacheKey);
            await db.tx(async () => {
                await db.prepare("UPDATE connections SET state = 'needs_sign_in', updated_at = ov_now() WHERE id = ?").run(id);
                await audit(db, req, subject, 'rs_target_failed', { connection_id: id, platform: PLATFORM, account_id: row.account_id, reason: 'token_rejected' });
            });
            fail(409, 'connections.needs_sign_in', 'the RobotStreamer sign-in has expired; sign in again');
        }
        if (settingsRes.status >= 400 || !settingsRes.json || typeof settingsRes.json !== 'object') {
            fail(502, 'connections.rs_unavailable', 'RobotStreamer did not answer with robot settings; try again');
        }
        if (settingsRes.json.status && settingsRes.json.status !== 'ok' && settingsRes.json.status !== true) {
            fail(502, 'connections.rs_unavailable', 'RobotStreamer did not return the account settings; try again');
        }
        const robots = extractRobots(settingsRes.json);
        const at = now();
        targetsCache.set(cacheKey, { at, robots });
        if (targetsCache.size > 10000) targetsCache.delete(targetsCache.keys().next().value);
        await db.prepare("UPDATE connections SET used_at = ov_now(), state = CASE WHEN state = 'needs_sign_in' THEN 'linked' ELSE state END WHERE id = ?").run(id);
        const fresh = await db.prepare('SELECT id, subject_id, platform, account_id, label, avatar, secret_enc, scopes, state, created_at, updated_at, used_at FROM connections WHERE id = ?').get(id);
        res.json({
            connection_id: id, platform: PLATFORM, account_id: row.account_id, label: row.label || null,
            state: fresh.state || 'linked', targets: robots, cached: false, fetched_at: new Date(at).toISOString(),
        });
    }

    r.post('/robotstreamer/sign-in', handle(async (req, res) => { await signIn(req, res); }));
    r.post('/robotstreamer/login', handle(async (req, res) => { await signIn(req, res); }));
    r.post('/sign-in', handle(async (req, res) => { await signIn(req, res); }));
    r.post('/login', handle(async (req, res) => { await signIn(req, res); }));
    // The platform path and the shared connection path both list robotstreamer targets; other platforms pass through
    // to the OAuth adapter when it is mounted alongside.
    const target = handle(async (req, res) => { await targets(req, res); });
    const refresh = handle(async (req, res) => { await targets(req, res, { forceRefresh: true }); });
    r.get('/robotstreamer/:id/targets', target);
    r.post('/robotstreamer/:id/refresh', refresh);
    r.get('/:id/targets', target);
    r.post('/:id/refresh', refresh);

    r.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
        if (err instanceof ConnectionError) {
            if (err.retryAfter != null) res.set('Retry-After', String(err.retryAfter));
            return res.status(err.status).json({ error: err.message, code: err.code });
        }
        if (err && err.type === 'entity.too.large') {
            return res.status(413).json({ error: 'Request body is too large (32 KiB maximum)', code: 'connections.payload_too_large' });
        }
        if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
            return res.status(400).json({ error: 'Malformed JSON body', code: 'connections.invalid_json' });
        }
        console.error('[ConnectionsRobotStreamer] request failed:', err && typeof err.code === 'string' ? err.code : (err && err.name) || 'error');
        return res.status(500).json({ error: 'The RobotStreamer request failed', code: 'connections.robotstreamer_failed' });
    });
    return r;
}

module.exports = {
    router, extractRobots, decodeToken, PLATFORM,
    CACHE_TTL_MS, OUTBOUND_LIMIT, OUTBOUND_WINDOW_MS, SIGNIN_LIMIT, SIGNIN_WINDOW_MS, REFRESH_LIMIT, REFRESH_WINDOW_MS,
};
