'use strict';
/**
 * OAuth platform adapters for linked accounts (plan-restream-accounts-1220 B3): Twitch, Kick and YouTube
 * sign-in on Network, ported from OpenVibe.Live's platform-oauth.js so the person's platform accounts become
 * `connections` rows (B1, server/connections/connections.js) instead of per-slot Live links. One module per
 * platform would be the long-term shape; these three share one OAuth-posture (authorize → code → tokens →
 * identity+ingest) so they live behind one adapter table with per-platform fetchers.
 *
 *   POST /api/v1/connections/oauth/:platform/start        person: { return_to? } → { url } (signed state rides
 *                                                         in the state param; 10-minute life)
 *   GET  /api/v1/connections/oauth/:platform/callback     platform redirect: code exchange, identity fetch,
 *                                                         connection upserted (secret = token bundle, sealed
 *                                                         with the B1 keyring), then redirect/JSON
 *   GET  /api/v1/connections/:id/targets                  person (owner) or granted site: refreshed ingest
 *                                                         target { channel_url, server_url, stream_key, ... }
 *
 * Client credentials come from env (TWITCH_CLIENT_ID/SECRET, KICK_CLIENT_ID/SECRET, GOOGLE_CLIENT_ID/SECRET);
 * an unconfigured platform answers 503, never a half-built authorize URL. Redirect URIs to register in each
 * platform app: {BASE_URL}/api/v1/connections/oauth/{platform}/callback.
 *
 * Deliberately not ported: Live's YouTube broadcast lifecycle (mint/bind/reuse broadcasts at go-live) — that
 * stays with the streaming site; the adapter only resolves identity + reusable ingest key. return_to is
 * restricted to root-relative paths or the Network origin for now; a per-site return allowlist is follow-up.
 */
const crypto = require('node:crypto');
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const connections = require('./connections');
const { personSubject, serviceSubject, requireGrant, audit, ConnectionError, _internals } = connections;
const { cleanScopes } = _internals;

const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;
const MAX_TARGETS_BYTES = 8192;

const PLATFORMS = {
    twitch: {
        name: 'Twitch',
        authorizeUrl: 'https://id.twitch.tv/oauth2/authorize',
        tokenUrl: 'https://id.twitch.tv/oauth2/token',
        scopes: ['channel:read:stream_key'],
        pkce: false,
    },
    youtube: {
        name: 'YouTube',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scopes: ['https://www.googleapis.com/auth/youtube'],
        extraAuthParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
        pkce: false,
    },
    kick: {
        name: 'Kick',
        authorizeUrl: 'https://id.kick.com/oauth/authorize',
        tokenUrl: 'https://id.kick.com/oauth/token',
        scopes: ['user:read', 'channel:read', 'streamkey:read'],
        pkce: true, // Kick OAuth 2.1 requires PKCE
    },
};
const PLATFORM_KEYS = { twitch: ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET'], kick: ['KICK_CLIENT_ID', 'KICK_CLIENT_SECRET'], youtube: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] };

function envClients(env = process.env) {
    const out = {};
    for (const [platform, [idKey, secretKey]] of Object.entries(PLATFORM_KEYS)) {
        out[platform] = { clientId: String(env[idKey] || '').trim(), clientSecret: String(env[secretKey] || '').trim() };
    }
    return out;
}

const fail = (status, code, detail, retryAfter = null) => { throw new ConnectionError(status, code, detail, retryAfter); };
const isPlatform = (p) => Object.prototype.hasOwnProperty.call(PLATFORMS, p);

function generatePkce() {
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

function createAdapters({ fetchImpl, clients, now = () => Date.now() } = {}) {
    const doFetch = fetchImpl || ((...a) => fetch(...a));
    const clientFor = (platform) => {
        const c = (clients && clients[platform]) || {};
        const clientId = String(c.clientId || '').trim();
        const clientSecret = String(c.clientSecret || '').trim();
        return { clientId, clientSecret, configured: Boolean(clientId && clientSecret) };
    };

    async function postForm(url, formObj) {
        const res = await doFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: new URLSearchParams(formObj).toString(),
        });
        const text = await res.text();
        let json = null;
        try { json = text ? JSON.parse(text) : {}; } catch { /* non-json */ }
        if (!res.ok) {
            const msg = (json && (json.message || json.error_description || json.error)) || text || res.statusText;
            throw new Error(`${url} -> ${res.status}: ${msg}`);
        }
        return json || {};
    }

    async function getJson(url, headers) {
        const res = await doFetch(url, { headers: { Accept: 'application/json', ...headers } });
        const text = await res.text();
        let json = null;
        try { json = text ? JSON.parse(text) : {}; } catch { /* */ }
        if (!res.ok) {
            const msg = (json && (json.message || json.error?.message || json.error)) || text || res.statusText;
            throw new Error(`${url} -> ${res.status}: ${msg}`);
        }
        return json || {};
    }

    function normalizeToken(tok) {
        const expiresIn = parseInt(tok.expires_in, 10);
        return {
            accessToken: tok.access_token || null,
            refreshToken: tok.refresh_token || null,
            scope: Array.isArray(tok.scope) ? tok.scope.join(' ') : String(tok.scope || ''),
            expiresAt: Number.isFinite(expiresIn) ? now() + expiresIn * 1000 : null,
        };
    }

    async function exchangeCode(platform, code, codeVerifier, redirectUri) {
        const p = PLATFORMS[platform];
        const cfg = clientFor(platform);
        const form = { grant_type: 'authorization_code', code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: redirectUri };
        if (p.pkce && codeVerifier) form.code_verifier = codeVerifier;
        return normalizeToken(await postForm(p.tokenUrl, form));
    }

    async function refreshAccessToken(platform, refreshToken) {
        const p = PLATFORMS[platform];
        const cfg = clientFor(platform);
        return normalizeToken(await postForm(p.tokenUrl, {
            grant_type: 'refresh_token', refresh_token: refreshToken, client_id: cfg.clientId, client_secret: cfg.clientSecret,
        }));
    }

    async function fetchTwitch(accessToken) {
        const cfg = clientFor('twitch');
        const headers = { Authorization: `Bearer ${accessToken}`, 'Client-Id': cfg.clientId };
        const users = await getJson('https://api.twitch.tv/helix/users', headers);
        const u = users.data && users.data[0];
        if (!u) throw new Error('Twitch: could not read user profile');
        let streamKey = null;
        try {
            const keyRes = await getJson(`https://api.twitch.tv/helix/streams/key?broadcaster_id=${u.id}`, headers);
            streamKey = keyRes.data && keyRes.data[0] && keyRes.data[0].stream_key;
        } catch { /* scope missing or key endpoint failed — manual key */ }
        return {
            accountId: String(u.id),
            username: u.display_name || u.login,
            avatar: u.profile_image_url || null,
            channelUrl: `https://twitch.tv/${u.login}`,
            serverUrl: 'rtmps://live.twitch.tv/app',
            streamKey: streamKey || null,
            needsManualKey: !streamKey,
        };
    }

    async function createYouTubeStream(headers) {
        const res = await doFetch('https://www.googleapis.com/youtube/v3/liveStreams?part=snippet,cdn', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({ snippet: { title: 'OpenVibe' }, cdn: { frameRate: 'variable', ingestionType: 'rtmp', resolution: 'variable' } }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`YouTube liveStreams.insert -> ${res.status}: ${json.error?.message || res.statusText}`);
        return json;
    }

    async function fetchYouTube(accessToken) {
        const headers = { Authorization: `Bearer ${accessToken}` };
        const ch = await getJson('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', headers);
        const channel = ch.items && ch.items[0];
        const channelId = channel && channel.id;
        const snippet = (channel && channel.snippet) || {};
        const channelUrl = snippet.customUrl
            ? `https://youtube.com/${snippet.customUrl.startsWith('@') ? snippet.customUrl : '@' + snippet.customUrl}`
            : (channelId ? `https://youtube.com/channel/${channelId}` : 'https://youtube.com');
        let stream = null;
        const list = await getJson('https://www.googleapis.com/youtube/v3/liveStreams?part=cdn,snippet&mine=true', headers);
        if (list.items && list.items.length) stream = list.items.find((s) => s.cdn && s.cdn.ingestionType === 'rtmp') || list.items[0];
        if (!stream) stream = await createYouTubeStream(headers);
        const ingest = stream && stream.cdn && stream.cdn.ingestionInfo;
        return {
            accountId: channelId ? String(channelId) : null,
            username: snippet.title || 'YouTube',
            avatar: snippet.thumbnails && snippet.thumbnails.default && snippet.thumbnails.default.url || null,
            channelUrl,
            serverUrl: (ingest && ingest.ingestionAddress) || 'rtmp://a.rtmp.youtube.com/live2',
            streamKey: (ingest && ingest.streamName) || null,
            needsManualKey: !(ingest && ingest.streamName),
        };
    }

    async function fetchKick(accessToken) {
        const headers = { Authorization: `Bearer ${accessToken}` };
        let slug = null, name = null, userId = null, serverUrl = null, streamKey = null;
        try {
            const ch = await getJson('https://api.kick.com/public/v1/channels', headers);
            const c = ch.data && ch.data[0];
            if (c) {
                slug = c.slug;
                userId = c.broadcaster_user_id != null ? String(c.broadcaster_user_id) : null;
                if (c.stream) { serverUrl = c.stream.url || null; streamKey = c.stream.key || null; }
            }
        } catch { /* fall back to the user profile */ }
        if (!slug) {
            try {
                const us = await getJson('https://api.kick.com/public/v1/users', headers);
                const u = us.data && us.data[0];
                if (u) { name = u.name; userId = userId || (u.user_id != null ? String(u.user_id) : null); }
            } catch { /* identity may still come from the slug */ }
        }
        return {
            accountId: userId || slug || name,
            username: name || slug || 'Kick',
            avatar: null,
            channelUrl: slug ? `https://kick.com/${slug}` : null,
            serverUrl,
            streamKey,
            needsManualKey: !streamKey,
        };
    }

    function fetchConnection(platform, accessToken) {
        if (platform === 'twitch') return fetchTwitch(accessToken);
        if (platform === 'youtube') return fetchYouTube(accessToken);
        if (platform === 'kick') return fetchKick(accessToken);
        return Promise.reject(new Error(`Unknown platform ${platform}`));
    }

    /** The ingest target for a stored token bundle, refreshing first when it is expired or nearly so. */
    async function resolveTarget(platform, bundle) {
        let token = bundle.accessToken;
        let refreshed = null;
        const expired = !token || (bundle.expiresAt != null && bundle.expiresAt - now() <= REFRESH_SKEW_MS);
        if (expired && bundle.refreshToken) {
            refreshed = await refreshAccessToken(platform, bundle.refreshToken);
            token = refreshed.accessToken;
        }
        if (!token) throw new Error('no usable access token');
        // Fresh identity+ingest read with the (possibly refreshed) token; YouTube broadcast lifecycle stays
        // with the streaming site, so this resolves the reusable key only.
        const target = await fetchConnection(platform, token);
        return { target, refreshed: refreshed ? { ...bundle, ...refreshed, refreshToken: refreshed.refreshToken || bundle.refreshToken } : null };
    }

    return { clientFor, exchangeCode, refreshAccessToken, normalizeToken, fetchConnection, fetchTwitch, fetchYouTube, fetchKick, resolveTarget };
}

// ---- signed state (rides in the platform's state param; binds subject+platform+verifier+return) ----
function signState(key, payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', key).update(body).digest('base64url');
    return `${body}.${sig}`;
}

function verifyState(key, token, now = () => Date.now()) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [body, sig] = token.split('.');
    const expected = crypto.createHmac('sha256', key).update(body).digest('base64url');
    const a = Buffer.from(sig || ''), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    let payload;
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
    if (!payload || typeof payload.exp !== 'number' || payload.exp <= now()) return null;
    return payload;
}

function cleanReturnTo(value, baseUrl) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
    try {
        const u = new URL(raw);
        const base = new URL(baseUrl || 'https://openvibe.network');
        if (u.protocol === 'https:' && u.origin === base.origin) return u.pathname + u.search;
    } catch { /* not a URL */ }
    return null;
}

function bundleOf(token) {
    return JSON.stringify({
        access_token: token.accessToken || null,
        refresh_token: token.refreshToken || null,
        expires_at: token.expiresAt || null,
        scope: token.scope || '',
    });
}

function parseBundle(secret) {
    try {
        const b = JSON.parse(String(secret || ''));
        if (!b || typeof b !== 'object') return null;
        return { accessToken: b.access_token || null, refreshToken: b.refresh_token || null, expiresAt: b.expires_at || null, scope: b.scope || '' };
    } catch { return null; }
}

function scopesOf(token) {
    const raw = Array.isArray(token.scope) ? token.scope : String(token.scope || '').split(/\s+/).filter(Boolean);
    return cleanScopes(raw);
}

function router({ requireAuth, adapters = null, now = () => Date.now(), maxPerPlatform = connections.MAX_PER_PLATFORM } = {}) {
    if (typeof requireAuth !== 'function') throw new TypeError('oauth router: requireAuth is required');
    const ad = adapters || createAdapters({});
    const r = express.Router();
    r.use(express.json({ limit: '32kb' }));
    r.use((req, res, next) => { res.set('Cache-Control', cache.htmlHeaders({ private: true })); next(); });

    const handle = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (err) { next(err); } };
    const baseUrlOf = (req) => String((req.app.locals.config && req.app.locals.config.baseUrl) || 'https://openvibe.network').replace(/\/+$/, '');
    const redirectUriOf = (req, platform) => `${baseUrlOf(req)}/api/v1/connections/oauth/${platform}/callback`;
    const stateKey = (req) => {
        const kr = connections.keyring(req.app.locals.config);
        if (!kr) fail(503, 'connections.oauth_unavailable', 'OAuth sign-in is not configured on this Network (NETWORK_SECRETS_KEY)');
        return kr.enc;
    };

    async function upsertConnection(req, { subject, platform, identity, token }) {
        const db = req.app.locals.db;
        const kr = connections.keyring(req.app.locals.config);
        const accountId = String(identity.accountId || '');
        if (!accountId) fail(502, 'connections.oauth_identity', `${PLATFORMS[platform].name}: could not read the account identity`);
        const sealed = connections.sealSecret(kr, { subject_id: subject, platform, account_id: accountId }, bundleOf(token));
        if (Buffer.byteLength(sealed, 'utf8') > MAX_TARGETS_BYTES * 4) fail(502, 'connections.oauth_identity', 'stored credential too large');
        const label = identity.username || null;
        const avatar = identity.avatar || null;
        const scopes = JSON.stringify(scopesOf(token));
        const existing = await db.prepare('SELECT id FROM connections WHERE subject_id = ? AND platform = ? AND account_id = ?').get(subject, platform, accountId);
        if (existing) {
            await db.prepare(`UPDATE connections SET label = ?, avatar = ?, secret_enc = ?, scopes = ?, state = 'linked', updated_at = ov_now() WHERE id = ?`)
                .run(label, avatar, sealed, scopes, Number(existing.id));
            await audit(db, req, subject, 'oauth_link', { connection_id: Number(existing.id), platform, account_id: accountId, updated: true });
            return { id: Number(existing.id), created: false };
        }
        const count = Number((await db.prepare('SELECT COUNT(*) AS n FROM connections WHERE subject_id = ? AND platform = ?').get(subject, platform)).n || 0);
        if (count >= maxPerPlatform) fail(409, 'connections.limit', `at most ${maxPerPlatform} connections per platform`);
        const row = await db.prepare(`INSERT INTO connections (subject_id, platform, account_id, label, avatar, secret_enc, scopes, state, created_at, updated_at, used_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'linked', ov_now(), ov_now(), NULL) RETURNING id`)
            .get(subject, platform, accountId, label, avatar, sealed, scopes);
        await audit(db, req, subject, 'oauth_link', { connection_id: Number(row.id), platform, account_id: accountId, updated: false });
        return { id: Number(row.id), created: true };
    }

    // Platform redirect lands here first (no session): the signed state is the credential binding.
    r.get('/oauth/:platform/callback', handle(async (req, res) => {
        const platform = String(req.params.platform || '');
        if (!isPlatform(platform)) fail(404, 'connections.oauth_platform', 'unknown platform');
        const cfg = ad.clientFor(platform);
        if (!cfg.configured) fail(503, 'connections.oauth_unconfigured', `${PLATFORMS[platform].name} OAuth is not configured on this Network`);
        const payload = verifyState(stateKey(req), String(req.query.state || ''), now);
        if (!payload || payload.platform !== platform) fail(400, 'connections.oauth_state', 'sign-in state is missing, invalid or expired; start again from the studio');
        const code = String(req.query.code || '');
        if (!code) fail(400, 'connections.oauth_code', 'the platform did not return an authorization code');
        let token, identity;
        try {
            token = await ad.exchangeCode(platform, code, payload.codeVerifier || null, redirectUriOf(req, platform));
            if (!token.accessToken) fail(502, 'connections.oauth_exchange', `${PLATFORMS[platform].name} did not return an access token`);
            identity = await ad.fetchConnection(platform, token.accessToken);
        } catch (err) {
            if (err instanceof ConnectionError) throw err;
            console.error('[ConnectionsOAuth]', platform, err.message);
            fail(502, 'connections.oauth_exchange', `${PLATFORMS[platform].name} sign-in failed; try again`);
        }
        const linked = await upsertConnection(req, { subject: payload.subject, platform, identity, token });
        const target = { connection_id: linked.id, platform, created: linked.created };
        if (payload.returnTo) {
            const u = new URL(payload.returnTo, baseUrlOf(req));
            u.searchParams.set('connection', String(linked.id));
            u.searchParams.set('platform', platform);
            return res.redirect(302, u.pathname + u.search);
        }
        return res.json({ linked: true, ...target });
    }));

    // Everything below needs the person (start) or person/granted-site (targets).
    r.use((req, res, next) => {
        const header = String(req.headers.authorization || '');
        const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
        if (token) {
            try {
                const { publicKey, config } = req.app.locals;
                const { serviceAuth } = require('openvibe-contracts');
                const v = serviceAuth.verifyServiceToken(token, { publicKey, issuer: config && config.jwt && config.jwt.issuer, audience: 'openvibe.network' });
                if (v && v.ok === true) {
                    const sub = String((v.claims && v.claims.sub) || '');
                    if (!sub.startsWith('svc:')) return next(new ConnectionError(403, 'connections.bad_service', 'service token must name a svc site'));
                    req.connectionSite = sub.slice(4).toLowerCase();
                    return next();
                }
            } catch { /* fall through to the session guard */ }
        }
        return requireAuth(req, res, next);
    });

    r.post('/oauth/:platform/start', handle(async (req, res) => {
        const platform = String(req.params.platform || '');
        if (!isPlatform(platform)) fail(404, 'connections.oauth_platform', 'unknown platform');
        if (req.connectionSite) fail(403, 'connections.oauth_person_only', 'only the person can start an OAuth sign-in');
        const p = PLATFORMS[platform];
        const cfg = ad.clientFor(platform);
        if (!cfg.configured) fail(503, 'connections.oauth_unconfigured', `${p.name} OAuth is not configured on this Network`);
        const db = req.app.locals.db;
        const subject = await personSubject(db, req);
        const returnTo = cleanReturnTo(req.body && req.body.return_to, baseUrlOf(req));
        if (req.body && req.body.return_to != null && !returnTo) fail(422, 'connections.oauth_return', 'return_to must be a path on this site');
        const payload = { subject, platform, nonce: crypto.randomBytes(16).toString('base64url'), exp: now() + STATE_TTL_MS, returnTo, codeVerifier: null };
        const params = new URLSearchParams({
            client_id: cfg.clientId, redirect_uri: redirectUriOf(req, platform), response_type: 'code', scope: p.scopes.join(' '),
        });
        if (p.pkce) {
            const pkce = generatePkce();
            payload.codeVerifier = pkce.verifier;
            params.set('code_challenge', pkce.challenge);
            params.set('code_challenge_method', 'S256');
        }
        if (p.extraAuthParams) for (const [k, v] of Object.entries(p.extraAuthParams)) params.set(k, v);
        params.set('state', signState(stateKey(req), payload));
        res.json({ url: `${p.authorizeUrl}?${params.toString()}`, platform, expires_at: payload.exp });
    }));

    r.get('/:id/targets', handle(async (req, res) => {
        const db = req.app.locals.db;
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) fail(400, 'connections.invalid_id', 'connection id must be a positive integer');
        let subject;
        if (req.connectionSite) subject = serviceSubject(req);
        else subject = await personSubject(db, req);
        const row = await db.prepare('SELECT * FROM connections WHERE id = ? AND subject_id = ?').get(id, subject);
        if (!row) fail(404, 'connections.not_found', 'no such connection');
        if (req.connectionSite) await requireGrant(db, subject, req.connectionSite, row.platform);
        if (!isPlatform(row.platform)) fail(400, 'connections.oauth_platform', 'this connection has no OAuth adapter');
        const bundle = parseBundle(connections.openSecret(req.app.locals.config, row));
        if (!bundle) fail(409, 'connections.needs_sign_in', 'this connection has no readable credential; sign in again');
        let resolved;
        try {
            resolved = await ad.resolveTarget(row.platform, bundle);
        } catch (err) {
            console.error('[ConnectionsOAuth] target', row.platform, err.message);
            await db.prepare(`UPDATE connections SET state = 'needs_sign_in', updated_at = ov_now() WHERE id = ?`).run(id);
            await audit(db, req, subject, 'oauth_target_failed', { connection_id: id, platform: row.platform });
            return res.status(409).json({ error: 'the platform sign-in has expired; link the account again', code: 'connections.needs_sign_in' });
        }
        if (resolved.refreshed) {
            const kr = connections.keyring(req.app.locals.config);
            const sealed = connections.sealSecret(kr, { subject_id: subject, platform: row.platform, account_id: row.account_id }, bundleOf(resolved.refreshed));
            await db.prepare('UPDATE connections SET secret_enc = ?, updated_at = ov_now() WHERE id = ?').run(sealed, id);
        }
        await db.prepare('UPDATE connections SET used_at = ov_now() WHERE id = ?').run(id);
        const t = resolved.target;
        res.json({
            connection_id: id,
            platform: row.platform,
            account_id: row.account_id,
            label: t.username || row.label || null,
            channel_url: t.channelUrl || null,
            server_url: t.serverUrl || null,
            stream_key: t.streamKey || null,
            needs_manual_key: !!t.needsManualKey,
            state: 'linked',
        });
    }));

    r.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
        if (err instanceof ConnectionError) {
            if (err.retryAfter != null) res.set('Retry-After', String(err.retryAfter));
            return res.status(err.status).json({ error: err.message, code: err.code });
        }
        if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400))) {
            return res.status(400).json({ error: 'Malformed JSON body', code: 'connections.invalid_json' });
        }
        console.error('[ConnectionsOAuth]', err && err.message ? err.message : err);
        return res.status(500).json({ error: 'The OAuth request failed', code: 'connections.oauth_failed' });
    });
    return r;
}

module.exports = { router, createAdapters, envClients, PLATFORMS, signState, verifyState, cleanReturnTo, bundleOf, parseBundle };
