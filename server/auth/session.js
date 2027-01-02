/**
 * session.js — one place that decides "is this token a live session?", with SLIDING renewal.
 *
 * Access tokens are short-ish (config.jwt.accessTokenExpiry) but a session is not over when the
 * token's exp passes: any token that expired within GRACE_MS, for a user that still exists, is
 * not banned and has not revoked tokens since (token_valid_after), is accepted AND renewed —
 * the caller gets a fresh token to set as the cookie / hand back in the X-OV-Token header.
 * Sessions therefore only end after GRACE_MS of not showing up at all, on logout, on password
 * change, or on ban. This is what stops "session expired, sign in again" every day.
 */
'use strict';
const jwt = require('jsonwebtoken');
const { isExtensionOrigin } = require('./extension-origin');
const { verifyDockSession, hasScope } = require('./dock-tokens');

const GRACE_MS = 60 * 24 * 60 * 60 * 1000;      // renewable for 60 days after the token's exp

// A session is what Network's own sign-in made, and every one of those names Network among its audiences: the session
// of auth/routes.js signToken (sign-in, refresh, account switch, QR, MFA) and the OAuth session of oauth-routes.js
// issueTokenPair (a site's or the phone's), both since the start of this repository. The other person tokens the same
// key signs name only their reader: an app's OIDC id_token (aud = its client id), history's minute-long openvibe.ai
// token (history/routes.js) and a shared item's viewer token (aud = that service). Those are for their reader alone,
// never a Network session.
const NETWORK_AUDIENCE = 'openvibe.network';
function namesNetwork(aud) {
    if (aud === undefined) return true;   // nothing Network signs for a person lacks aud; hand-made test tokens do
    return (Array.isArray(aud) ? aud : [aud]).includes(NETWORK_AUDIENCE);
}

/** Claims of a user session token, as opposed to a FedCM assertion, a service/app token or a token for another reader. */
function isUserSessionClaims(decoded) {
    return !!decoded && typeof decoded === 'object' && decoded.typ === undefined && decoded.actor_type === undefined && namesNetwork(decoded.aud);
}

async function verifySession(token, { db, publicKey, config }) {
    if (!token) return { error: 'Authentication required', status: 401 };
    const algorithm = publicKey.includes('BEGIN') ? 'RS256' : 'HS256';
    let decoded, expired = false;
    try {
        decoded = jwt.verify(token, publicKey, { algorithms: [algorithm], issuer: config.jwt.issuer });
    } catch (err) {
        if (err && err.name === 'TokenExpiredError') {
            try { decoded = jwt.verify(token, publicKey, { algorithms: [algorithm], issuer: config.jwt.issuer, ignoreExpiration: true }); expired = true; }
            catch { return { error: 'Invalid token', status: 401 }; }
            if (Date.now() - decoded.exp * 1000 > GRACE_MS) return { error: 'Session expired', status: 401, beyondGrace: true };
        } else {
            return { error: 'Invalid or expired token', status: 401 };
        }
    }
    // Same signing key, different token kinds: a FedCM assertion (minted for one RP origin, to be
    // exchanged by that RP's server) and service/app tokens are never a person's session.
    if (!isUserSessionClaims(decoded)) return { error: 'Invalid token', status: 401 };
    const checked = await checkSessionUser(db, decoded);
    if (checked.error) return checked;
    const { user } = checked;
    // Renew when expired, or when more than half of its lifetime is gone (keeps busy users' cookies fresh).
    const life = (decoded.exp - decoded.iat) * 1000;
    const renew = expired || (Number.isFinite(life) && life > 0 && Date.now() > decoded.iat * 1000 + life / 2);
    return { user, decoded, renew };
}

/**
 * The account half of verifySession: the person still exists, is not banned, merged or deleted, and (unless
 * `revocation: false`, for a route that has just revoked the person's older tokens itself) has not revoked this token
 * since it was signed. → { user } or { error, status, … }.
 */
async function checkSessionUser(db, decoded, { revocation = true } = {}) {
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(decoded.sub || decoded.id);
    if (!user) return { error: 'User not found', status: 401 };
    if (user.is_banned) return { error: 'Account banned', status: 403, ban_reason: user.ban_reason };
    if (user.merged_into) return { error: 'Invalid session', status: 401 };
    // A deleted account (ADR-033) is a tombstone: none of its tokens is accepted.
    if (user.deleted_at) return { error: 'Account deleted', status: 401, deleted: true };
    if (revocation && user.token_valid_after) {
        const validAfter = new Date(user.token_valid_after + (user.token_valid_after.includes('Z') ? '' : 'Z')).getTime();
        if (decoded.iat * 1000 < validAfter) return { error: 'Token revoked', status: 401 };
    }
    // A session signed out of (POST /api/auth/logout): every copy of it, renewed or not. A failed lookup throws.
    if (await db.prepare('SELECT 1 AS ended FROM ended_sessions WHERE session_key = ?').get(sessionKey(decoded))) {
        return { error: 'Session ended', status: 401 };
    }
    return { user };
}

/**
 * The jti of the session a token belongs to. A token with one keeps it through every sliding renewal (auth/routes.js
 * signToken). One without (signed before jti, 2026-11-05, or an OAuth access token of oauth-routes.js issueTokenPair)
 * is named by the SHA-256 of its own claims, and signToken gives its renewal that same jti: a sign-out with the
 * jti-less token ends the renewals made of it too, not only itself. A renewal signed before this rule got a random jti
 * that nothing in the old token names; that one is ended by signing out with it (the page hands over what it holds).
 */
function sessionJti(decoded) {
    if (decoded && typeof decoded.jti === 'string' && decoded.jti) return decoded.jti;
    return require('crypto').createHash('sha256').update(JSON.stringify(decoded || {})).digest('hex').slice(0, 32);
}
/** The ended_sessions key of the session a token belongs to (sessionJti). */
function sessionKey(decoded) {
    return `jti:${sessionJti(decoded)}`;
}

/**
 * Sign out: end the sessions of these tokens for good, so a copy left behind (another tab, a saved account, a shared
 * browser) can no longer be used, renewed or confirmed to an app. Only a person's Network session signed with this key
 * counts, expired or not; anything else is skipped. Kept until no token of the session could still be renewed: every
 * one of them was signed by now, with at most this token's lifetime, and renews for GRACE_MS after its exp. A failed
 * write throws, so the caller never reports a sign-out that did not happen. → the number of sessions ended.
 */
async function endSessions(db, tokens, { publicKey, config }) {
    const algorithm = publicKey.includes('BEGIN') ? 'RS256' : 'HS256';
    const until = new Map();
    for (const token of tokens) {
        let decoded;
        try { decoded = jwt.verify(String(token), publicKey, { algorithms: [algorithm], issuer: config.jwt.issuer, ignoreExpiration: true }); } catch { continue; }
        if (!isUserSessionClaims(decoded) || !Number.isFinite(decoded.exp)) continue;
        const life = Number.isFinite(decoded.iat) && decoded.exp > decoded.iat ? decoded.exp - decoded.iat : 0;
        const ms = Math.max(decoded.exp * 1000, Date.now() + life * 1000) + GRACE_MS;
        const key = sessionKey(decoded);
        until.set(key, Math.max(until.get(key) || 0, ms));
    }
    if (!until.size) return 0;
    await db.tx(async () => {
        for (const [key, ms] of until) {
            const secs = Math.max(1, Math.ceil((ms - Date.now()) / 1000));
            await db.prepare(`INSERT INTO ended_sessions (session_key, expires_at) VALUES (?, now() + CAST(? AS interval))
                ON CONFLICT (session_key) DO UPDATE SET expires_at = GREATEST(ended_sessions.expires_at, EXCLUDED.expires_at)`).run(key, `${secs} seconds`);
        }
        await db.prepare('DELETE FROM ended_sessions WHERE expires_at < now()').run();
    });
    return until.size;
}

/**
 * Before a session token is signed again (every renewal, prompt=none, a new multi-account session, sign out
 * everywhere): the standing look the new token carries (server/identity/standing.js readyForToken), then the account
 * checked again, since that look waits on the database. A ban, a sign-out everywhere or a deletion that landed while
 * it waited must get no fresh token: one signed after it carries an iat the revocation does not refuse (#1591).
 * → { user } (the row read now, to sign) or { error, status, … }.
 */
async function readyToRenew(db, user, decoded, { revocation = true } = {}) {
    await require('../identity/standing').readyForToken(user, decoded);
    return checkSessionUser(db, decoded || {}, { revocation });
}

const COOKIE = { httpOnly: false, maxAge: 90 * 24 * 60 * 60 * 1000, sameSite: 'Lax', secure: true, path: '/' };
// The same session for cross-site use: httpOnly and SameSite=None so a hidden <iframe> from
// another OpenVibe site (GET /sso/check) can see whether this browser is signed in here without
// any redirect. JS never reads it; prompt=none and /sso/check fall back to it when ov_token is
// not sent (third-party context). Browsers that partition third-party cookies simply answer
// "not signed in" and the site falls back to its own hint.
const SSO_COOKIE = { httpOnly: true, maxAge: 90 * 24 * 60 * 60 * 1000, sameSite: 'None', secure: true, path: '/' };
// Set while the httpOnly ov_sso cookie may name an account the page cookie is not; while it stands no request takes that
// ov_sso for a session (requestToken, silentSignInToken). Readable by the page and SameSite=None, so a hidden frame from
// another site carries it beside ov_sso. Two kinds:
// - 'p…', the sign-in page's (public/js/login.js setSsoMarkCookie, a new value each write): from before each POST
//   /sso/sync leaves until that request's answer replaces it (with its bound mark) or clears it with ov_sso. It stands for
//   whatever ov_sso is; only the request that wrote it counts its own answer as settling, so an earlier request never
//   settles over a retry's mark (written over the server's mark for a late answer's ov_sso).
// - bound to one ov_sso and to the one answer that wrote it (ssoMarkFor: a random value of that answer's own, a dot, and
//   the SHA-256 of that value and the token), the server's; it stands for that ov_sso alone. Two answers for the same
//   session leave two different marks: a page that settles its answer's mark settles none written after it (a late
//   answer for the same session landing after a sign-out, between the page's last cookie check and its settling). The
//   answer of POST /sso/sync that writes ov_sso sets it beside it, so an answer that lands after a sign-in as another
//   account (which set both cookies and took the mark away) or after a sign-out, and writes the account before back,
//   leaves that ov_sso signing no one in until the page that asked sees it follows the page cookie and settles the mark.
// - 'stale' (SSO_STALE_MARK), the server's: set by a page load that finds ov_sso without the page cookie
//   (silentSignInToken's stale) instead of clearing it, since landing late a clear would erase the ov_sso of a sign-in
//   made meanwhile. Unbound, it stands for whatever ov_sso is: that answer may also land after a late /sso/sync answer
//   wrote another account's ov_sso with the mark bound to it, and a mark bound to the earlier token would replace that
//   one and leave that ov_sso signing in again. There is one mark, so every answer that writes it without writing
//   ov_sso beside it only ever makes it stricter; a sign-in made meanwhile is kept from other sites (never erased) until
//   its next answer that sets both cookies, or the sign-in page, settles it.
// A response that sets both session cookies to one session takes any mark away, and one that clears ov_sso does too.
// The page never takes a mark away (a cookie has no compare-and-delete: between its read of the mark and a delete, another
// answer can land and write its ov_sso and its own mark, which the delete would then erase). It settles a bound mark by
// writing ov_sso_settled (SSO_SETTLED_COOKIE) to that mark's value: a bound mark with the same value beside it stands
// for nothing. Every answer that writes a bound mark clears ov_sso_settled in the same response, so the page's settling
// counts for the one ov_sso it saw follow its page cookie and never for one a later answer writes.
const SSO_UNSETTLED_COOKIE = 'ov_sso_unsettled';
const SSO_SETTLED_COOKIE = 'ov_sso_settled';
const SSO_MARK_COOKIE = { httpOnly: false, maxAge: 90 * 24 * 60 * 60 * 1000, sameSite: 'None', secure: true, path: '/' };
// '<22-character nonce>.<43-character SHA-256>'. The earlier form (the SHA-256 of the token alone, the same for every
// answer for one session) is no bound mark any more: it stands for whatever ov_sso is until an answer replaces it.
const BOUND_MARK = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
const SSO_STALE_MARK = 'stale';
/** A mark bound to this ov_sso token and to one answer: `nonce` is that answer's own (random unless given, for tests). */
function ssoMarkFor(token, nonce) {
    const crypto = require('crypto');
    const own = nonce || crypto.randomBytes(16).toString('base64url');
    return `${own}.${crypto.createHash('sha256').update(`${own}.${String(token)}`).digest('base64url')}`;
}
/** Whether `mark` is a bound mark for this ov_sso token (written by any answer that wrote that token). */
function ssoMarkNames(mark, token) {
    const m = BOUND_MARK.exec(String(mark || ''));
    if (!m || !token) return false;
    const want = ssoMarkFor(token, m[1]);
    const a = Buffer.from(want), b = Buffer.from(String(mark));
    return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}
function hasSsoMark(req) {
    return !!(req && req.cookies && req.cookies[SSO_UNSETTLED_COOKIE]);
}
/**
 * Whether the request's ov_sso is unsettled: the page's mark ('p…', or any value but a bound one), or one bound to it
 * that the page has not settled (ov_sso_settled is not that mark).
 */
function ssoUnsettled(req) {
    if (!hasSsoMark(req)) return false;
    const mark = String(req.cookies[SSO_UNSETTLED_COOKIE]);
    if (!BOUND_MARK.test(mark)) return true;
    return ssoMarkNames(mark, req.cookies.ov_sso) && String(req.cookies[SSO_SETTLED_COOKIE] || '') !== mark;
}
/**
 * The server's mark for this ov_sso token (see SSO_UNSETTLED_COOKIE); only beside a write of that ov_sso. The page's
 * settling goes with it, whether or not the request carried one: it may have been written while this request was out,
 * for an ov_sso this answer now replaces (or writes again after a sign-out).
 */
function markSsoUnsettled(res, token) {
    const mark = ssoMarkFor(token);
    res.cookie(SSO_UNSETTLED_COOKIE, mark, SSO_MARK_COOKIE);
    res.clearCookie(SSO_SETTLED_COOKIE, { path: '/', sameSite: 'None', secure: true });
    return mark;
}
/** The server's mark for whatever ov_sso is (SSO_STALE_MARK), for an answer that writes no ov_sso. */
function markSsoStale(res) {
    res.cookie(SSO_UNSETTLED_COOKIE, SSO_STALE_MARK, SSO_MARK_COOKIE);
}
/** Take the mark the request carried away (nothing when it carried none); only beside a write that sets or clears ov_sso. */
function clearSsoMark(res) {
    if (hasSsoMark(res.req)) res.clearCookie(SSO_UNSETTLED_COOKIE, { path: '/', sameSite: 'None', secure: true });
}
function setSessionCookies(res, token) {
    res.cookie('ov_token', token, COOKIE);
    res.cookie('ov_sso', token, SSO_COOKIE);
    clearSsoMark(res);
    res.set('Set-Login', 'logged-in');          // FedCM login-status: the browser may offer this account to RPs
}
function clearSessionCookies(res) {
    res.set('Set-Login', 'logged-out');
    res.clearCookie('ov_token', { path: '/', sameSite: 'Lax', secure: true });
    res.clearCookie('ov_sso', { path: '/', sameSite: 'None', secure: true, httpOnly: true });
}
/**
 * The session token a request carries: Bearer header, then the page cookie, then the cross-site
 * one (never while a mark for it stands, ssoUnsettled). Only for endpoints that change nothing (/sso/check) — see
 * makeRequireAuth for why.
 * From an extension origin only the Bearer counts: a cookie the browser happens to hold must never
 * act for an extension page.
 */
function requestToken(req) {
    const h = req.headers?.authorization;
    if (h && h.startsWith('Bearer ')) return h.slice(7);
    if (isExtensionOrigin(req.headers?.origin)) return null;
    return req.cookies?.ov_token || (ssoUnsettled(req) ? null : req.cookies?.ov_sso) || null;
}

/**
 * The session a silent sign-in (GET /oauth/authorize?prompt=none) may continue as: the page cookie, else the cross-site
 * ov_sso one, which a hidden frame from another site sends without the page cookie (SameSite=Lax). → { token, stale }.
 *
 * A page load in the browser's own window (Sec-Fetch-Dest: document) always carries the Lax page cookie with it, same
 * site or not. One that carries ov_sso without it is a sign-out (or a switch) whose httpOnly ov_sso could not be cleared:
 * the sign-in page clears the page cookie itself, but only the server moves ov_sso, and a late answer that named the
 * account before, with no connection left to correct it, leaves ov_sso behind. That cookie is stale (`stale: true`):
 * never a session, and the caller marks it (markSsoStale, standing for whatever ov_sso is when it lands) rather than
 * clearing it, since the answer may land after a sign-in as someone else wrote their own ov_sso. ov_sso without the
 * page cookie while a mark for it stands (ssoUnsettled) is no session either, whatever the request (a hidden frame
 * from another site and a browser that sends no Sec-Fetch-Dest carry the mark too), and nothing is written: the mark
 * already keeps it from anyone. Otherwise a frame (or an older browser) keeps the ov_sso fallback.
 */
function silentSignInToken(req) {
    if (isExtensionOrigin(req.headers?.origin)) return { token: null, stale: false };
    const page = req.cookies?.ov_token || null;
    if (page) return { token: page, stale: false };
    const sso = req.cookies?.ov_sso || null;
    if (sso && ssoUnsettled(req)) return { token: null, stale: false };
    if (sso && String(req.headers?.['sec-fetch-dest'] || '').toLowerCase() === 'document') return { token: null, stale: true, sso };
    return { token: sso, stale: false };
}

/** The token `requireAuth` reads: Bearer, else the page cookie (never ov_sso); none from an extension origin without Bearer. */
function sessionToken(req) {
    const h = req.headers?.authorization;
    if (h && h.startsWith('Bearer ')) return h.slice(7);
    if (isExtensionOrigin(req.headers?.origin)) return null;
    return req.cookies?.ov_token || null;
}

/**
 * Express guard factory: attaches req.user / req.token; slides the session when due.
 *
 * `dockScope` opens the guard to the extension's private-issuer Dock token as well, for that one
 * scope only. Routes that do not pass it (every account/password/money route) keep refusing the Dock
 * token because its issuer is not the Network's.
 */
function makeRequireAuth(getCtx, signToken, { dockScope = null } = {}) {
    return async function requireAuth(req, res, next) {
        const token = sessionToken(req);
        const ctx = await getCtx(req);
        let out = await verifySession(token, ctx);
        let dock = false;
        if (out.error && dockScope) {
            const dockOut = await verifyDockSession(token, ctx);
            if (!dockOut.error) {
                if (!hasScope(dockOut.decoded, dockScope)) {
                    return res.status(403).json({ error: 'insufficient_scope', error_description: `This sign-in can read ${String(dockOut.decoded.scope || '').split(/\s+/).filter(Boolean).join(', ')}, not ${dockScope}.` });
                }
                out = dockOut;
                dock = true;
            } else if (dockOut.status && dockOut.status !== 401) {
                out = dockOut;
            }
        }
        // The renewed token carries the standing read now (a sanction included), with this verified session's own
        // level as evidence for what cannot be read here; the account is checked again after that look waited.
        const renewing = out.renew && !dock && typeof signToken === 'function';
        if (!out.error && renewing) {
            const again = await readyToRenew(ctx.db, out.user, out.decoded);
            out = again.error ? again : { ...out, user: again.user };
        }
        if (out.error) return res.status(out.status).json(out.status === 403 ? { error: out.error, ban_reason: out.ban_reason } : { error: out.error });
        req.user = out.user;
        req.token = token;
        req.tokenClaims = out.decoded;   // auth_time: sensitive account settings need a recent real sign-in
        req.dockScope = dock ? (out.scopes || []) : null;
        if (renewing) {
            try {
                const fresh = signToken(out.user, req.app.locals.privateKey, ctx.config, { renew: out.decoded });
                req.token = fresh;
                if (isExtensionOrigin(req.headers.origin)) {
                    res.set('X-OV-Token', fresh);                 // an extension swaps its Bearer; never a cookie
                } else {
                    setSessionCookies(res, fresh);
                    res.set('X-OV-Token', fresh);                 // JS clients swap their stored token
                    res.set('Access-Control-Expose-Headers', 'X-OV-Token, Retry-After');
                }
            } catch { /* renewal is best-effort */ }
        }
        next();
    };
}

module.exports = { verifySession, checkSessionUser, readyToRenew, endSessions, sessionKey, sessionJti, isUserSessionClaims, makeRequireAuth, sessionToken, GRACE_MS, COOKIE, SSO_COOKIE, setSessionCookies, clearSessionCookies, requestToken, silentSignInToken, ssoUnsettled, markSsoUnsettled, markSsoStale, clearSsoMark, ssoMarkFor, ssoMarkNames, SSO_UNSETTLED_COOKIE, SSO_SETTLED_COOKIE, SSO_STALE_MARK };
