'use strict';
/**
 * Sign in with an app (plan 3.5, 12-11): OAuth for the apps whose definition has `oauth` (Notion first), beside
 * pasting a token. Nothing is pasted: the person says yes on the app's own page and Connect seals what comes back.
 *
 *   GET /apps/:key/oauth/start   signed in: a signed state (the person, the app, ten minutes, a nonce) and a cookie
 *                                with the same nonce that ties it to this browser, then the app's authorize page
 *   GET /apps/oauth/callback     the state checked (signature, time, the cookie's nonce, in constant time), the code
 *                                exchanged server-side with the client secret (HTTP Basic), and the tokens sealed in
 *                                the vault: the access token as the app's `default` credential (the gateway's Bearer,
 *                                as a pasted token would be), the refresh token as `oauth.refresh`
 *   refresh(…)                   a call the app refuses (401) trades the refresh token for new ones, once (Notion
 *                                rotates both on every refresh)
 *
 * Notion documents no PKCE (developers.notion.com/docs/authorization, read 12-11): the code is bound by the signed
 * state and the client secret, which never leaves this server. The client id and secret come from the environment
 * only (server/secrets.js: NOTION_OAUTH_CLIENT_ID, NOTION_OAUTH_CLIENT_SECRET). The one redirect URI to register with
 * the app is `${BASE_URL}/apps/oauth/callback`.
 */
const crypto = require('crypto');
const express = require('express');
const vault = require('./vault');
const registry = require('./apps');
const secrets = require('../secrets');

const STATE_TTL_MS = 10 * 60 * 1000;
const COOKIE = 'ov_connect_oauth';
const COOKIE_PATH = '/apps/oauth';
const REFRESH_LABEL = 'oauth.refresh';
const TOKEN_TIMEOUT_MS = 15000;

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/** The state's signing key, derived from the vault's secret (stable across restarts), or null without one. */
function stateKey(config) {
    const raw = String((config && config.secrets && config.secrets.key) || '').trim();
    if (!raw) return null;
    return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(raw, 'utf8'), Buffer.alloc(0), 'openvibe-network connect oauth state', 32));
}

function signState(key, payload) {
    const body = b64u(JSON.stringify(payload));
    return `${body}.${b64u(crypto.createHmac('sha256', key).update(body).digest())}`;
}

/** The state's payload when its signature is ours, else null. Time is checked by the caller. */
function readState(key, state) {
    const [body, mac, extra] = String(state || '').split('.');
    if (!key || !body || !mac || extra !== undefined) return null;
    const want = crypto.createHmac('sha256', key).update(body).digest();
    const got = Buffer.from(mac, 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
}

/** PKCE (RFC 7636, S256) for the apps that take it (Linear): the verifier comes from the nonce, so it is never stored. */
const verifierOf = (key, nonce) => b64u(crypto.createHmac('sha256', key).update(`pkce\n${nonce}`).digest());
const challengeOf = (verifier) => b64u(crypto.createHash('sha256').update(verifier).digest());

const sameText = (a, b) => {
    const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || ''));
    return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** The app's OAuth client from the environment: { id, secret }, or null when either is unset. */
function clientOf(def, env = process.env) {
    if (!def || !def.oauth) return null;
    const id = secrets.fromEnv(def.oauth.clientId, env);
    const secret = secrets.fromEnv(def.oauth.clientSecret, env);
    return id && secret ? { id, secret } : null;
}

/** Whether "Connect with <app>" can be offered on this Network. */
const available = (def, env = process.env) => Boolean(clientOf(def, env));

const baseOf = (config) => String((config && config.baseUrl) || 'https://openvibe.network').replace(/\/+$/, '');
const redirectUri = (config) => `${baseOf(config)}/apps/oauth/callback`;

/**
 * The token endpoint: an authorization code or a refresh token in, the app's tokens out. Two shapes: JSON with the
 * client in HTTP Basic (Notion), or a form with the client in the body (`tokenBody: 'form'`, Linear).
 */
/** The module's one outbound call: an app's own fixed endpoint (its token URL, or its workspace lookup). */
const send = (fetchImpl, url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS) });

/**
 * The workspace's name when the token answer has none (12-11, UI note #485: Linear's row said only "Signed in with
 * Linear"; Notion's answer names its workspace): the app's own lookup, once, with the new token. A failure keeps the
 * tokens and leaves the name out.
 */
async function withWorkspace(def, data, fetchImpl) {
    const w = def.oauth.workspace;
    if (!w || data.workspace_name) return data;
    try {
        const r = await send(fetchImpl, w.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${data.access_token}` }, body: JSON.stringify(w.body) });
        const name = w.pick(await r.json().catch(() => null));
        return typeof name === 'string' && name.trim() ? { ...data, workspace_name: name.trim() } : data;
    } catch { return data; }
}

async function tokenCall(def, client, body, fetchImpl) {
    const form = def.oauth.tokenBody === 'form';
    const r = await send(fetchImpl, def.oauth.tokenUrl, {
        method: 'POST',
        headers: form
            ? { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }
            : { 'content-type': 'application/json', accept: 'application/json', authorization: `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString('base64')}`, ...(def.headers || {}) },
        body: form ? new URLSearchParams({ ...body, client_id: client.id, client_secret: client.secret }).toString() : JSON.stringify(body),
    });
    let data = null;
    try { data = await r.json(); } catch { data = null; }
    if (!r.ok || !data || typeof data.access_token !== 'string' || !data.access_token) {
        const err = new Error(`${def.name} refused the token request (${r.status}${data && data.error ? `: ${String(data.error).slice(0, 60)}` : ''})`);
        err.status = r.status; err.code = 'connect.oauth_failed';
        throw err;
    }
    return data;
}

/**
 * The tokens, sealed: the access token where a pasted token goes (with the app's prefix when its pasted keys go bare:
 * Linear's OAuth tokens are sent as "Bearer …", its API keys as they are), the refresh token beside it, and when the
 * access token runs out (Linear: a day) on the refresh row, so a call refreshes before it is refused.
 */
async function storeTokens(db, subject, def, data, config, now = Date.now()) {
    const scopes = [`Signed in with ${def.name}`];
    if (data.workspace_name) scopes.push(`Workspace: ${String(data.workspace_name).slice(0, 80)}`);
    await vault.store(db, subject, def.key, 'default', `${def.oauth.valuePrefix || ''}${data.access_token}`, { scopes, config });
    const seconds = Number(data.expires_in);
    const expires = Number.isFinite(seconds) && seconds > 0 ? [`expires:${new Date(now + seconds * 1000).toISOString()}`] : [];
    if (typeof data.refresh_token === 'string' && data.refresh_token) await vault.store(db, subject, def.key, REFRESH_LABEL, data.refresh_token, { scopes: ['refresh', ...expires], config });
    else await revokeRefresh(db, subject, def.key);
}

/** When the sealed access token runs out (from the refresh row), or null when the app did not say. */
async function expiresAt(db, subject, def) {
    const row = (await vault.list(db, subject)).find((c) => c.app === def.key && c.label === REFRESH_LABEL);
    const mark = row && (row.scopes || []).find((s) => String(s).startsWith('expires:'));
    const at = mark ? Date.parse(String(mark).slice(8)) : NaN;
    return Number.isFinite(at) ? at : null;
}

/** Before a call: refresh when the access token runs out within a minute. → true when new tokens were sealed. */
async function refreshIfDue(db, subject, def, opts = {}) {
    if (!def || !def.oauth) return false;
    const at = await expiresAt(db, subject, def);
    if (at == null || at - Date.now() > 60_000) return false;
    return refresh(db, subject, def, opts);
}

/** The refresh token gone, if there was one (vault.revoke answers 404 for a credential that is not there). */
async function revokeRefresh(db, subject, app) {
    try { await vault.revoke(db, subject, app, REFRESH_LABEL); } catch (err) { if (err.status !== 404) throw err; }
}

// One refresh at a time per person and app: Notion and Linear rotate the refresh token, so a second refresh racing the first
// would spend a token that is already gone.
const inFlight = new Map();

/**
 * After the app refused the access token: trade the refresh token for new ones. → true when new tokens were sealed,
 * false when there is no refresh token, no client, or the app said no (the person signs in again).
 */
async function refresh(db, subject, def, { config, env = process.env, fetchImpl = globalThis.fetch } = {}) {
    if (!def || !def.oauth) return false;
    const client = clientOf(def, env);
    if (!client) return false;
    const k = `${subject}\n${def.key}`;
    if (inFlight.has(k)) return inFlight.get(k);
    const job = (async () => {
        const token = await vault.open(db, subject, def.key, REFRESH_LABEL, { config });
        if (!token) return false;
        try {
            const data = await tokenCall(def, client, { grant_type: 'refresh_token', refresh_token: token }, fetchImpl);
            await storeTokens(db, subject, def, await withWorkspace(def, data, fetchImpl), config);
            return true;
        } catch (err) {
            console.warn(`[Connect] ${def.name} refresh refused: ${err.message}`);
            return false;
        }
    })();
    inFlight.set(k, job);
    try { return await job; } finally { inFlight.delete(k); }
}

/** The labels a person never handles by hand: hidden from lists, revoked with the credential they belong to. */
const isHiddenLabel = (label) => label === REFRESH_LABEL;

const cookieOf = (req, name) => {
    for (const part of String(req.headers.cookie || '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return null;
};

/** The sign-in routes, mounted on the site root (the Apps page lives at /apps). */
function createOAuthRoutes({ db, config, authCtx, env = process.env, fetchImpl = globalThis.fetch, userOf = null } = {}) {
    const router = express.Router();
    const session = require('../auth/session');
    // The person is the page cookie's session (or a Bearer), as on the Apps page these start from, never ov_sso: both
    // routes are page loads, which always carry the Lax page cookie, so ov_sso without it is a sign-out whose ov_sso was
    // left behind, and an app connected for it would be stored in the account signed out of.
    const personOf = userOf || (async (req) => {
        const token = session.sessionToken(req);
        if (!token) return null;
        const out = await session.verifySession(token, authCtx);
        return out.error ? null : out.user;
    });
    // Everyone the callback's request is signed in as: the person above and, apart from it, the cross-site ov_sso
    // cookie's session (marked or not). The start may go as the page cookie alone, but a callback that stores tokens
    // must not when any session the browser carries is another account's: a browser left with only someone else's
    // ov_sso (they signed in elsewhere, or finished the provider's consent here) would otherwise store their tokens for
    // the account the link started as. A session that fails to verify for a reason other than being invalid throws.
    const peopleOf = userOf ? async (req) => [await userOf(req)].filter(Boolean) : async (req) => {
        const seen = new Set();
        const out = [];
        for (const token of [session.sessionToken(req), (req.cookies && req.cookies.ov_sso) || cookieOf(req, 'ov_sso')]) {
            if (!token || seen.has(token)) continue;
            seen.add(token);
            const r = await session.verifySession(token, authCtx);
            if (!r.error && r.user) out.push(r.user);
        }
        return out;
    };
    const subjectOfUser = (u) => u.subject_id || u.subject || String(u.id);
    const secure = /^https:/i.test(baseOf(config));
    const cookie = (value, maxAgeS) => `${COOKIE}=${value}; Path=${COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure ? '; Secure' : ''}`;
    // Back to the Apps page with one plain word about what happened; the page says it in a sentence.
    const back = (res, app, outcome) => {
        res.set('Cache-Control', 'no-store');
        const q = outcome === 'connected' ? `tab=connected&connected=${encodeURIComponent(app)}` : `oauth=${encodeURIComponent(outcome)}${app ? `&app=${encodeURIComponent(app)}` : ''}`;
        res.redirect(302, `/apps?${q}${app && outcome !== 'connected' ? `#app-${encodeURIComponent(app)}` : ''}`);
    };

    router.get('/apps/:key/oauth/start', async (req, res) => {
        const def = registry.get(req.params.key);
        if (!def || !def.oauth) return res.status(404).type('text').send('No sign-in for this app.');
        // The cookie must come back to the callback's host: start there.
        const canonical = new URL(baseOf(config));
        if (req.hostname && req.hostname !== canonical.hostname) {
            res.set('Cache-Control', 'no-store');
            return res.redirect(302, `${canonical.origin}/apps/${encodeURIComponent(def.key)}/oauth/start`);
        }
        const client = clientOf(def, env);
        const key = stateKey(config);
        if (!client || !key) return back(res, def.key, 'off');
        const user = await personOf(req);
        if (!user) {
            res.set('Cache-Control', 'no-store');
            return res.redirect(302, `/login?next=${encodeURIComponent(`/apps/${def.key}/oauth/start`)}`);
        }
        const nonce = b64u(crypto.randomBytes(18));
        const state = signState(key, { s: subjectOfUser(user), a: def.key, n: nonce, e: Date.now() + STATE_TTL_MS });
        const u = new URL(def.oauth.authorizeUrl);
        u.searchParams.set('client_id', client.id);
        u.searchParams.set('response_type', 'code');
        for (const [k, v] of Object.entries(def.oauth.params || {})) u.searchParams.set(k, String(v));
        u.searchParams.set('redirect_uri', redirectUri(config));
        u.searchParams.set('state', state);
        if (def.oauth.pkce) {
            u.searchParams.set('code_challenge', challengeOf(verifierOf(key, nonce)));
            u.searchParams.set('code_challenge_method', 'S256');
        }
        res.append('Set-Cookie', cookie(nonce, Math.floor(STATE_TTL_MS / 1000)));
        res.set('Cache-Control', 'no-store');
        res.set('Referrer-Policy', 'no-referrer');
        return res.redirect(302, u.toString());
    });

    router.get('/apps/oauth/callback', async (req, res) => {
        const key = stateKey(config);
        const st = readState(key, req.query.state);
        const nonce = cookieOf(req, COOKIE);
        res.append('Set-Cookie', cookie('', 0));
        res.set('Referrer-Policy', 'no-referrer');
        if (!st || typeof st.e !== 'number' || st.e < Date.now()) return back(res, st && st.a, 'expired');
        // Started in this browser: the cookie carries the state's nonce.
        if (!sameText(nonce, st.n)) return back(res, st.a, 'browser');
        const def = registry.get(st.a);
        if (!def || !def.oauth) return back(res, null, 'expired');
        // Signed in as someone else since it started, on the page cookie or on ov_sso: nothing is stored for either. A
        // session that could not be checked is not read as nobody: nothing is stored then either.
        let present;
        try { present = await peopleOf(req); } catch (err) {
            console.warn(`[Connect] ${def.name} sign-in: the session could not be checked: ${err.message}`);
            return back(res, def.key, 'failed');
        }
        if (present.some((u) => subjectOfUser(u) !== st.s)) return back(res, def.key, 'browser');
        if (req.query.error) return back(res, def.key, 'declined');
        const code = typeof req.query.code === 'string' ? req.query.code : '';
        if (!code || code.length > 2048) return back(res, def.key, 'declined');
        const client = clientOf(def, env);
        if (!client) return back(res, def.key, 'off');
        try {
            const data = await tokenCall(def, client, { grant_type: 'authorization_code', code, redirect_uri: redirectUri(config), ...(def.oauth.pkce ? { code_verifier: verifierOf(key, st.n) } : {}) }, fetchImpl);
            await storeTokens(db, st.s, def, await withWorkspace(def, data, fetchImpl), config);
        } catch (err) {
            console.warn(`[Connect] ${def.name} sign-in failed: ${err.message}`);
            return back(res, def.key, 'failed');
        }
        return back(res, def.key, 'connected');
    });

    return router;
}

/** What the Apps page says after a sign-in came back. */
const OUTCOME_WORDS = {
    off: 'Sign in with this app is not set up on this Network yet. Paste a token instead.',
    expired: 'That sign-in took too long or was already used. Try again.',
    browser: 'That sign-in started in another browser or account. Try again here.',
    declined: 'Nothing was connected: the sign-in was cancelled.',
    failed: 'The app did not accept the sign-in. Try again in a minute.',
};

module.exports = {
    createOAuthRoutes, refresh, refreshIfDue, available, clientOf, redirectUri, isHiddenLabel, revokeRefresh, signState, readState, stateKey,
    REFRESH_LABEL, COOKIE, OUTCOME_WORDS,
};
