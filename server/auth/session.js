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
// key signs name only their reader: an app's OIDC id_token (aud = its client id) and a shared item's viewer token (aud
// = that service). Those are for their reader alone, never a Network session.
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
    return { user };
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
// Set by the sign-in page (public/js/login.js) while the httpOnly ov_sso cookie may name an account the page cookie is
// not: from before each POST /sso/sync leaves until an answer shows ov_sso follows the page cookie. A late answer that
// wrote the account before a sign-out or a switch, with no connection left (or the tab closed) to correct it, leaves
// ov_sso naming that account; while this mark stands no request takes ov_sso for a session (requestToken,
// silentSignInToken). Readable by the page (it writes and clears it) and SameSite=None, so a hidden frame from another
// site carries it beside ov_sso. A response that sets both session cookies to one session settles it here.
const SSO_UNSETTLED_COOKIE = 'ov_sso_unsettled';
function ssoUnsettled(req) {
    return !!(req && req.cookies && req.cookies[SSO_UNSETTLED_COOKIE]);
}
function setSessionCookies(res, token) {
    res.cookie('ov_token', token, COOKIE);
    res.cookie('ov_sso', token, SSO_COOKIE);
    if (ssoUnsettled(res.req)) res.clearCookie(SSO_UNSETTLED_COOKIE, { path: '/', sameSite: 'None', secure: true });
    res.set('Set-Login', 'logged-in');          // FedCM login-status: the browser may offer this account to RPs
}
function clearSessionCookies(res) {
    res.set('Set-Login', 'logged-out');
    res.clearCookie('ov_token', { path: '/', sameSite: 'Lax', secure: true });
    res.clearCookie('ov_sso', { path: '/', sameSite: 'None', secure: true, httpOnly: true });
}
/**
 * The session token a request carries: Bearer header, then the page cookie, then the cross-site
 * one (never while the ov_sso_unsettled mark stands). Only for endpoints that change nothing (/sso/check) — see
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
 * never a session, and the caller clears it. So is ov_sso without the page cookie while the page's ov_sso_unsettled mark
 * stands (SSO_UNSETTLED_COOKIE), whatever the request: a hidden frame from another site and a browser that sends no
 * Sec-Fetch-Dest carry that mark too. Otherwise a frame (or an older browser) keeps the ov_sso fallback.
 */
function silentSignInToken(req) {
    if (isExtensionOrigin(req.headers?.origin)) return { token: null, stale: false };
    const page = req.cookies?.ov_token || null;
    if (page) return { token: page, stale: false };
    const sso = req.cookies?.ov_sso || null;
    if (sso && (ssoUnsettled(req) || String(req.headers?.['sec-fetch-dest'] || '').toLowerCase() === 'document')) return { token: null, stale: true };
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

module.exports = { verifySession, checkSessionUser, readyToRenew, isUserSessionClaims, makeRequireAuth, sessionToken, GRACE_MS, COOKIE, SSO_COOKIE, setSessionCookies, clearSessionCookies, requestToken, silentSignInToken, ssoUnsettled, SSO_UNSETTLED_COOKIE };
