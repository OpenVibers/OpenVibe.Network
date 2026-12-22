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

/** Claims of a user session token, as opposed to a FedCM assertion or a service/app token. */
function isUserSessionClaims(decoded) {
    return !!decoded && typeof decoded === 'object' && decoded.typ === undefined && decoded.actor_type === undefined;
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
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(decoded.sub || decoded.id);
    if (!user) return { error: 'User not found', status: 401 };
    if (user.is_banned) return { error: 'Account banned', status: 403, ban_reason: user.ban_reason };
    if (user.merged_into) return { error: 'Invalid session', status: 401 };
    // A deleted account (ADR-033) is a tombstone: none of its tokens is accepted.
    if (user.deleted_at) return { error: 'Account deleted', status: 401, deleted: true };
    if (user.token_valid_after) {
        const validAfter = new Date(user.token_valid_after + (user.token_valid_after.includes('Z') ? '' : 'Z')).getTime();
        if (decoded.iat * 1000 < validAfter) return { error: 'Token revoked', status: 401 };
    }
    // Renew when expired, or when more than half of its lifetime is gone (keeps busy users' cookies fresh).
    const life = (decoded.exp - decoded.iat) * 1000;
    const renew = expired || (Number.isFinite(life) && life > 0 && Date.now() > decoded.iat * 1000 + life / 2);
    return { user, decoded, renew };
}

const COOKIE = { httpOnly: false, maxAge: 90 * 24 * 60 * 60 * 1000, sameSite: 'Lax', secure: true, path: '/' };
// The same session for cross-site use: httpOnly and SameSite=None so a hidden <iframe> from
// another OpenVibe site (GET /sso/check) can see whether this browser is signed in here without
// any redirect. JS never reads it; prompt=none and /sso/check fall back to it when ov_token is
// not sent (third-party context). Browsers that partition third-party cookies simply answer
// "not signed in" and the site falls back to its own hint.
const SSO_COOKIE = { httpOnly: true, maxAge: 90 * 24 * 60 * 60 * 1000, sameSite: 'None', secure: true, path: '/' };
function setSessionCookies(res, token) {
    res.cookie('ov_token', token, COOKIE);
    res.cookie('ov_sso', token, SSO_COOKIE);
    res.set('Set-Login', 'logged-in');          // FedCM login-status: the browser may offer this account to RPs
}
function clearSessionCookies(res) {
    res.set('Set-Login', 'logged-out');
    res.clearCookie('ov_token', { path: '/', sameSite: 'Lax', secure: true });
    res.clearCookie('ov_sso', { path: '/', sameSite: 'None', secure: true, httpOnly: true });
}
/**
 * The session token a request carries: Bearer header, then the page cookie, then the cross-site
 * one. Only for endpoints that change nothing (/sso/check) — see makeRequireAuth for why.
 * From an extension origin only the Bearer counts: a cookie the browser happens to hold must never
 * act for an extension page.
 */
function requestToken(req) {
    const h = req.headers?.authorization;
    if (h && h.startsWith('Bearer ')) return h.slice(7);
    if (isExtensionOrigin(req.headers?.origin)) return null;
    return req.cookies?.ov_token || req.cookies?.ov_sso || null;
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
        if (out.error) return res.status(out.status).json(out.status === 403 ? { error: out.error, ban_reason: out.ban_reason } : { error: out.error });
        req.user = out.user;
        req.token = token;
        req.tokenClaims = out.decoded;   // auth_time: sensitive account settings need a recent real sign-in
        req.dockScope = dock ? (out.scopes || []) : null;
        if (out.renew && !dock && typeof signToken === 'function') {
            // The renewed token carries the standing read now (a sanction included), with this verified session's own
            // level as evidence for what cannot be read here: never the account's own fields alone after a restart.
            await require('../identity/standing').readyForToken(out.user, out.decoded);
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

module.exports = { verifySession, isUserSessionClaims, makeRequireAuth, sessionToken, GRACE_MS, COOKIE, SSO_COOKIE, setSessionCookies, clearSessionCookies, requestToken };
