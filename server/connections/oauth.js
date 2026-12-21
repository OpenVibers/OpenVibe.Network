'use strict';
/**
 * OAuth platform adapters for linked accounts (plan-restream-accounts-1220 B3): Twitch, Kick and YouTube
 * sign-in on Network, ported from OpenVibe.Live's platform-oauth.js so the person's platform accounts become
 * `connections` rows (B1, server/connections/connections.js) instead of per-slot Live links. One module per
 * platform would be the long-term shape; these three share one OAuth-posture (authorize → code → tokens →
 * identity+ingest) so they live behind one adapter table with per-platform fetchers.
 *
 *   POST /api/v1/connections/oauth/:platform/start        person: { return_to? } → { url } (random state rides
 *                                                         in the state param; 10-minute life)
 *   GET  /api/v1/connections/oauth/:platform/callback     platform redirect: code exchange, identity fetch,
 *                                                         connection upserted (secret = token bundle, sealed
 *                                                         with the B1 keyring), then redirect/JSON
 *   GET  /api/v1/connections/:id/targets                  person (owner) or granted site: refreshed ingest
 *                                                         target { channel_url, server_url, stream_key, ... }
 *   POST /api/v1/connections/:id/targets                 person: explicitly ensure a YouTube ingest target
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
const cookieParser = require('cookie-parser');
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const connections = require('./connections');
const { personSubject, serviceSubject, requireGrant, audit, connectionAuth, lockConnectionOwner, ConnectionError, _internals } = connections;
const { cleanScopes } = _internals;

const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;
const MAX_TARGETS_BYTES = 8192;
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const UPSTREAM_TIMEOUT_MS = 8000;
const stateCookie = (state) => 'ov_connection_' + state;
const stateNonce = () => crypto.randomBytes(32).toString('base64url');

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

function createAdapters({ fetchImpl, clients = envClients(), now = () => Date.now() } = {}) {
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
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: new URLSearchParams(formObj).toString(),
        });
        const text = await res.text();
        let json = null;
        try { json = text ? JSON.parse(text) : {}; } catch { /* non-json */ }
        if (!res.ok) {
            throw Object.assign(new Error('provider token request failed'), {
                status: res.status, invalidGrant: res.status === 400 && json?.error === 'invalid_grant',
            });
        }
        return json || {};
    }

    async function getJson(url, headers) {
        const res = await doFetch(url, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), headers: { Accept: 'application/json', ...headers } });
        const text = await res.text();
        let json = null;
        try { json = text ? JSON.parse(text) : {}; } catch { /* */ }
        if (!res.ok || !json) {
            throw Object.assign(new Error('provider read failed'), { status: res.status });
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
        } catch (err) {
            if (err.status !== 403) throw err;
        }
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

    async function createYouTubeStream(accessToken) {
        const res = await doFetch('https://www.googleapis.com/youtube/v3/liveStreams?part=snippet,cdn', {
            method: 'POST',
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
            body: JSON.stringify({ snippet: { title: 'OpenVibe' }, cdn: { frameRate: 'variable', ingestionType: 'rtmp', resolution: 'variable' } }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error('YouTube stream creation failed'), { status: res.status });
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
        const ingest = youtubeIngest(stream);
        return {
            accountId: channelId ? String(channelId) : null,
            username: snippet.title || 'YouTube',
            avatar: snippet.thumbnails && snippet.thumbnails.default && snippet.thumbnails.default.url || null,
            channelUrl,
            ...ingest,
            hasStream: Boolean(stream),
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
        } catch (err) {
            if (err.status !== 404) throw err;
        }
        if (!slug) {
            try {
                const us = await getJson('https://api.kick.com/public/v1/users', headers);
                const u = us.data && us.data[0];
                if (u) { name = u.name; userId = userId || (u.user_id != null ? String(u.user_id) : null); }
            } catch (err) {
                if (err.status !== 404) throw err;
            }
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

    return { clientFor, exchangeCode, refreshAccessToken, normalizeToken, fetchConnection, fetchTwitch, fetchYouTube, fetchKick, createYouTubeStream };
}

function youtubeIngest(stream) {
    const ingest = stream?.cdn?.ingestionInfo;
    return {
        serverUrl: ingest?.ingestionAddress || 'rtmp://a.rtmp.youtube.com/live2',
        streamKey: ingest?.streamName || null,
        needsManualKey: !ingest?.streamName,
    };
}

function cleanReturnTo(value, baseUrl) {
    if (typeof value !== 'string') return null;
    const raw = value.trim();
    if (!raw) return null;
    try {
        const base = new URL(baseUrl);
        const target = raw.startsWith('/') ? new URL(raw, base) : new URL(raw);
        if (target.origin === base.origin && !target.username && !target.password) return target;
    } catch { /* invalid URL */ }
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
    const ad = adapters || createAdapters({ now });
    const r = express.Router();
    const parseJson = express.json({ limit: '32kb' });
    const parseCookies = cookieParser();
    const auth = connectionAuth(requireAuth);
    const privateResponse = (req, res, next) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        next();
    };

    const handle = (fn) => async (req, res, next) => { try { await fn(req, res); } catch (err) { next(err); } };
    const baseUrlOf = (req) => String((req.app.locals.config && req.app.locals.config.baseUrl) || 'https://openvibe.network').replace(/\/+$/, '');
    const redirectUriOf = (req, platform) => `${baseUrlOf(req)}/api/v1/connections/oauth/${platform}/callback`;
    const requireKeyring = (req) => {
        const kr = connections.keyring(req.app.locals.config);
        if (!kr) fail(503, 'connections.oauth_unavailable', 'OAuth sign-in is not configured on this Network (NETWORK_SECRETS_KEY)');
        return kr;
    };

    const cookieOptions = (req, platform) => ({
        path: `/api/v1/connections/oauth/${platform}/callback`,
        httpOnly: true,
        secure: new URL(baseUrlOf(req)).protocol === 'https:',
        sameSite: 'lax',
    });

    async function upsertConnection(req, { subject, platform, identity, token }) {
        const db = req.app.locals.db;
        const kr = requireKeyring(req);
        const accountId = String(identity.accountId || '');
        if (!accountId) fail(502, 'connections.oauth_identity', `${PLATFORMS[platform].name}: could not read the account identity`);
        const sealed = connections.sealSecret(kr, { subject_id: subject, platform, account_id: accountId }, bundleOf(token));
        if (Buffer.byteLength(sealed, 'utf8') > MAX_TARGETS_BYTES * 4) fail(502, 'connections.oauth_identity', 'stored credential too large');
        const label = identity.username || null;
        const avatar = identity.avatar || null;
        const scopes = JSON.stringify(scopesOf(token));
        return db.tx(async () => {
            await lockConnectionOwner(db, subject);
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
        });
    }

    // Platform redirects use the pending state's browser cookie, without requiring a bearer header.
    r.get('/oauth/:platform/callback', privateResponse, parseCookies, handle(async (req, res) => {
        const platform = String(req.params.platform || '');
        if (!isPlatform(platform)) fail(404, 'connections.oauth_platform', 'unknown platform');
        const cfg = ad.clientFor(platform);
        if (!cfg.configured) fail(503, 'connections.oauth_unconfigured', `${PLATFORMS[platform].name} OAuth is not configured on this Network`);
        requireKeyring(req);
        const state = typeof req.query.state === 'string' ? req.query.state : '';
        const nonce = STATE_PATTERN.test(state) ? req.cookies[stateCookie(state)] : '';
        const db = req.app.locals.db;
        const pending = STATE_PATTERN.test(nonce || '') && await db.prepare(`DELETE FROM connection_oauth_states
            WHERE state = ? AND browser_nonce = ? AND platform = ? AND expires_at > ?
            RETURNING subject_id, return_to, verifier_enc`).get(state, nonce, platform, now());
        if (!pending) fail(400, 'connections.oauth_state', 'sign-in state is missing, invalid or expired; start again from the studio');
        res.clearCookie(stateCookie(state), cookieOptions(req, platform));
        const returnTo = cleanReturnTo(pending.return_to, baseUrlOf(req));
        if (pending.return_to && !returnTo) fail(400, 'connections.oauth_return', 'sign-in return path is no longer available');
        const verifier = pending.verifier_enc && connections.openSecret(req.app.locals.config, {
            subject_id: pending.subject_id, platform, account_id: state, secret_enc: pending.verifier_enc,
        });
        if (PLATFORMS[platform].pkce && !verifier) fail(400, 'connections.oauth_state', 'sign-in has expired; start again from the studio');
        const code = String(req.query.code || '');
        if (!code) fail(400, 'connections.oauth_code', 'the platform did not return an authorization code');
        let token, identity;
        try {
            token = await ad.exchangeCode(platform, code, verifier || null, redirectUriOf(req, platform));
            if (!token.accessToken) fail(502, 'connections.oauth_exchange', `${PLATFORMS[platform].name} did not return an access token`);
            identity = await ad.fetchConnection(platform, token.accessToken);
        } catch (err) {
            if (err instanceof ConnectionError) throw err;
            fail(502, 'connections.oauth_exchange', `${PLATFORMS[platform].name} sign-in failed; try again`);
        }
        const linked = await upsertConnection(req, { subject: pending.subject_id, platform, identity, token });
        const target = { connection_id: linked.id, platform, created: linked.created };
        if (returnTo) {
            returnTo.searchParams.set('connection', String(linked.id));
            returnTo.searchParams.set('platform', platform);
            return res.redirect(302, returnTo.href);
        }
        return res.json({ linked: true, ...target });
    }));

    r.post('/oauth/:platform/start', privateResponse, parseJson, auth, handle(async (req, res) => {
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
        const kr = requireKeyring(req);
        const state = stateNonce();
        const nonce = stateNonce();
        const expiresAt = now() + STATE_TTL_MS;
        let verifierEnc = null;
        const params = new URLSearchParams({
            client_id: cfg.clientId, redirect_uri: redirectUriOf(req, platform), response_type: 'code', scope: p.scopes.join(' '),
        });
        if (p.pkce) {
            const pkce = generatePkce();
            verifierEnc = connections.sealSecret(kr, { subject_id: subject, platform, account_id: state }, pkce.verifier);
            params.set('code_challenge', pkce.challenge);
            params.set('code_challenge_method', 'S256');
        }
        if (p.extraAuthParams) for (const [k, v] of Object.entries(p.extraAuthParams)) params.set(k, v);
        await db.prepare('DELETE FROM connection_oauth_states WHERE expires_at <= ?').run(now());
        await db.tx(async () => {
            await lockConnectionOwner(db, subject);
            await db.prepare(`INSERT INTO connection_oauth_states
                (state, browser_nonce, subject_id, platform, expires_at, return_to, verifier_enc)
                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(state, nonce, subject, platform, expiresAt, returnTo?.href || null, verifierEnc);
        });
        res.cookie(stateCookie(state), nonce, { ...cookieOptions(req, platform), maxAge: STATE_TTL_MS });
        params.set('state', state);
        res.json({ url: `${p.authorizeUrl}?${params.toString()}`, platform, expires_at: expiresAt });
    }));

    async function currentTargetRow(db, req, id, subject, expected) {
        const row = await db.prepare(`SELECT c.* FROM connections c JOIN users u ON u.subject_id = c.subject_id
            WHERE c.id = ? AND c.subject_id = ? AND u.deleted_at IS NULL AND u.merged_into IS NULL
            AND COALESCE(u.is_anon, 0) = 0 FOR UPDATE OF c`).get(id, subject);
        if (!row) fail(404, 'connections.not_found', 'no such connection');
        if (req.connectionSite) await requireGrant(db, subject, req.connectionSite, row.platform);
        if (expected && (row.secret_enc !== expected.secret_enc || row.state !== expected.state ||
            row.platform !== expected.platform || row.account_id !== expected.account_id)) {
            fail(409, 'connections.oauth_changed', 'this connection changed; retry the target request');
        }
        return row;
    }

    async function tokenForTarget(db, req, id, subject, create) {
        return db.tx(async () => {
            const row = await currentTargetRow(db, req, id, subject);
            if (!isPlatform(row.platform)) fail(400, 'connections.oauth_platform', 'this connection has no OAuth adapter');
            if (create && row.platform !== 'youtube') fail(400, 'connections.oauth_platform', 'only YouTube supports creating an ingest target');
            if (!ad.clientFor(row.platform).configured) fail(503, 'connections.oauth_unconfigured', 'the platform OAuth client is not configured');
            const config = req.app.locals.config;
            const bundle = parseBundle(connections.openSecret(config, row));
            if (!bundle || row.state !== 'linked') return { row, accessToken: null };
            const expired = !bundle.accessToken || (bundle.expiresAt != null && bundle.expiresAt - now() <= REFRESH_SKEW_MS);
            if (!expired) return { row, accessToken: bundle.accessToken };
            let refreshed;
            if (bundle.refreshToken) {
                try {
                    refreshed = await ad.refreshAccessToken(row.platform, bundle.refreshToken);
                    if (!refreshed.accessToken) fail(502, 'connections.oauth_target_unavailable', 'the platform did not return an access token');
                } catch (err) {
                    if (!err.invalidGrant) fail(502, 'connections.oauth_target_unavailable', 'the platform token service is temporarily unavailable; retry');
                }
            }
            if (!refreshed) {
                await db.prepare("UPDATE connections SET state = 'needs_sign_in', updated_at = ov_now() WHERE id = ?").run(id);
                await audit(db, req, subject, 'oauth_target_failed', { connection_id: id, platform: row.platform });
                return { row, accessToken: null };
            }
            const secret = bundleOf({ ...bundle, ...refreshed, refreshToken: refreshed.refreshToken || bundle.refreshToken, scope: refreshed.scope || bundle.scope });
            const sealed = connections.sealSecret(requireKeyring(req), row, secret);
            await db.prepare('UPDATE connections SET secret_enc = ?, updated_at = ov_now() WHERE id = ?').run(sealed, id);
            return { row: { ...row, secret_enc: sealed }, accessToken: refreshed.accessToken };
        });
    }

    async function createYouTubeTarget(db, req, id, subject, row, accessToken, target) {
        // Record creation before the request. A lost response can be reconciled by a later list
        // without spending quota on a second insert while the provider's outcome is unknown.
        const reserved = await db.tx(async () => {
            const current = await currentTargetRow(db, req, id, subject, row);
            if (current.youtube_stream_requested) return false;
            await db.prepare('UPDATE connections SET youtube_stream_requested = true WHERE id = ?').run(id);
            return true;
        });
        if (!reserved) fail(409, 'connections.youtube_stream_pending', 'stream creation is pending; check your YouTube targets again');
        let stream;
        try {
            stream = await ad.createYouTubeStream(accessToken);
        } catch (err) {
            if ([400, 401, 403, 404, 429].includes(err.status)) {
                await db.tx(async () => {
                    await db.prepare('UPDATE connections SET youtube_stream_requested = false WHERE id = ? AND subject_id = ?')
                        .run(id, subject);
                });
            }
            fail(502, 'connections.oauth_target_unavailable', 'YouTube did not confirm stream creation; check your targets again');
        }
        return { ...target, ...youtubeIngest(stream) };
    }

    const targetHandler = (create) => handle(async (req, res) => {
        const db = req.app.locals.db;
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) fail(400, 'connections.invalid_id', 'connection id must be a positive integer');
        if (create && req.connectionSite) fail(403, 'connections.oauth_person_only', 'only the person can create an ingest target');
        const subject = req.connectionSite ? serviceSubject(req) : await personSubject(db, req);
        const { row, accessToken } = await tokenForTarget(db, req, id, subject, create);
        if (!accessToken) fail(409, 'connections.needs_sign_in', 'this connection has no usable OAuth credential; sign in again');
        let target;
        try {
            target = await ad.fetchConnection(row.platform, accessToken);
        } catch {
            fail(502, 'connections.oauth_target_unavailable', 'the platform target is temporarily unavailable; retry');
        }
        if (String(target.accountId || '') !== row.account_id) {
            fail(409, 'connections.oauth_changed', 'the platform returned a different account; sign in again');
        }
        if (create && !target.hasStream) target = await createYouTubeTarget(db, req, id, subject, row, accessToken, target);
        await db.tx(async () => {
            await currentTargetRow(db, req, id, subject, row);
            await db.prepare('UPDATE connections SET used_at = ov_now() WHERE id = ?').run(id);
        });
        res.json({
            connection_id: id,
            platform: row.platform,
            account_id: row.account_id,
            label: target.username || row.label || null,
            channel_url: target.channelUrl || null,
            server_url: target.serverUrl || null,
            stream_key: target.streamKey || null,
            needs_manual_key: !!target.needsManualKey,
            state: 'linked',
        });
    });

    r.get('/:id/targets', privateResponse, auth, targetHandler(false));
    r.post('/:id/targets', privateResponse, auth, targetHandler(true));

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
        console.error('[ConnectionsOAuth] request failed:', err?.code || err?.name || 'error');
        return res.status(500).json({ error: 'The OAuth request failed', code: 'connections.oauth_failed' });
    });
    return r;
}

module.exports = { router, createAdapters, envClients, PLATFORMS, cleanReturnTo, bundleOf, parseBundle };
