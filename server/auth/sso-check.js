'use strict';
const cache = require('openvibe-shared/cache-policy');
// ═══════════════════════════════════════════════════════════════
// GET /sso/check?origin=https://openvibe.tools — the silent, invisible session check.
//
// A site that has no session of its own loads this page in a hidden <iframe>. It answers with one
// postMessage to the embedding site: { type: 'ov-sso', signedIn, username } — nothing more. If
// the browser is signed in here, the site then does its normal prompt=none sign-in (one quick
// redirect that comes straight back); if not, nothing visible happens at all. This replaces the
// "hop through every site after login" chain: sites pick the session up when they are opened.
//
// Safety: the target origin must be an OpenVibe origin (the message is addressed to it, so no
// other page can read it), the response may only be framed by that origin (frame-ancestors),
// it is never cached, and it carries no token — the site still has to complete OAuth itself.
// Browsers that partition third-party cookies see no ov_sso cookie and get signedIn: false.
// ═══════════════════════════════════════════════════════════════

// Only the zones OpenVibe owns — not openvibe.<anything>, which anyone could register.
const { isTrustedOrigin } = require('./sso-owned');
const LOCAL_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;

function allowedOrigin(raw, env = process.env) {
    const o = String(raw || '').trim().replace(/\/$/, '');
    if (!o) return null;
    if (isTrustedOrigin(o)) return o;
    if (env.NODE_ENV !== 'production' && LOCAL_RE.test(o)) return o;
    return null;
}

function renderCheck(origin, state) {
    const payload = JSON.stringify({ type: 'ov-sso', signedIn: !!state.signedIn, username: state.username || null, at: Date.now() });
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>OpenVibe session</title></head><body><script>
(function(){try{window.parent.postMessage(${payload}, ${JSON.stringify(origin)});}catch(e){}})();
</script></body></html>`;
}

function createSsoCheckRoute(getCtx) {
    return async function ssoCheck(req, res) {
        const origin = allowedOrigin(req.query.origin);
        if (!origin) return res.status(400).type('text').send('origin must be an OpenVibe origin');
        const { verifySession, requestToken } = require('./session');
        let signedIn = false, username = null;
        try {
            const out = await verifySession(requestToken(req), getCtx(req));
            if (!out.error && out.user && !out.user.is_anon) { signedIn = true; username = out.user.username || null; }
        } catch { /* not signed in */ }
        res.removeHeader('X-Frame-Options');
        res.setHeader('Content-Security-Policy', `frame-ancestors ${origin}; default-src 'none'; script-src 'unsafe-inline'`);
        res.setHeader('Cache-Control', cache.htmlHeaders({ private: true }));
        res.setHeader('Vary', 'Cookie');
        res.setHeader('X-Robots-Tag', 'noindex');
        res.type('html').send(renderCheck(origin, { signedIn, username }));
    };
}

// ═══════════════════════════════════════════════════════════════
// POST /sso/sync — the httpOnly ov_sso cookie follows the page cookie, nothing else.
//
// The sign-in page's account chooser switches the browser's session by writing the ov_token page cookie itself; ov_sso,
// which /sso/check reads for every other OpenVibe site, is httpOnly and only the server can move it. This answer sets
// ov_sso to the ov_token cookie the request carried, when that is a person's session, and clears it otherwise. It never
// writes ov_token and carries no token in its body: a late answer can make ov_sso name only what the page cookie was
// when the request left, which the page compares with its cookie when the answer arrives (and asks again if they
// differ), so a sign-out or another switch that landed meanwhile is never undone. Same-origin JSON requests only: a
// write another site started is refused before anything is read.
// ═══════════════════════════════════════════════════════════════
function sameOriginWrite(req) {
    const site = req.get('sec-fetch-site');
    if (site && site !== 'same-origin') return false;
    const origin = req.get('origin');
    if (origin) {
        try {
            const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim().toLowerCase();
            if (new URL(origin).host.toLowerCase() !== host) return false;
        } catch { return false; }
    }
    return !!req.is('application/json');
}

function createSsoSyncRoute(getCtx) {
    return async function ssoSync(req, res) {
        res.setHeader('Cache-Control', 'no-store');
        if (!sameOriginWrite(req)) return res.status(403).json({ error: 'Same-origin request required' });
        const { verifySession, SSO_COOKIE, markSsoUnsettled, clearSsoMark } = require('./session');
        const token = (req.cookies && req.cookies.ov_token) || null;
        let user = null;
        let mark = null;
        if (token) {
            let out;
            try { out = await verifySession(token, getCtx(req)); } catch { return res.status(503).json({ error: 'Try again' }); }
            if (out && !out.error && out.user && !out.user.is_anon) user = out.user;
        }
        if (user) {
            res.cookie('ov_sso', token, SSO_COOKIE);
            // Its own mark beside it (server/auth/session.js SSO_UNSETTLED_COOKIE): this answer may land after a sign-in
            // as another account (whose answer took the page's mark away) or a sign-out, and then writes the account
            // before back with no page left to correct it. Marked, that ov_sso signs no one in until the page that asked
            // sees it follows the page cookie and settles the mark (public/js/login.js mirrorSsoCookie). It clears that
            // page's settling (ov_sso_settled) too: written for the ov_sso before, it never counts for this one.
            // The mark is this answer's own, not only this session's: a page that settles it settles no other answer's,
            // such as a late one for the same session that lands after a sign-out.
            mark = markSsoUnsettled(res, token);
            res.set('Set-Login', 'logged-in');
        } else {
            res.clearCookie('ov_sso', { path: '/', sameSite: 'None', secure: true, httpOnly: true });
            // With no ov_sso left, no mark is needed beside it: the server's unbound one (a page load's refusal) goes
            // too, so the page can settle. Written with the clear, it never leaves another ov_sso unmarked.
            clearSsoMark(res);
            res.set('Set-Login', 'logged-out');
        }
        // `mark`: the mark this answer left beside the ov_sso it wrote (null when it cleared ov_sso). The page settles the
        // mark (ov_sso_settled set to it, never a delete) only while the cookie is still this one: another /sso/sync answer that landed after this one (an
        // earlier request, late) wrote its own ov_sso and its own mark, and that ov_sso must stay marked.
        res.json({ ok: true, signed_in: !!user, mark });
    };
}

module.exports = { createSsoCheckRoute, createSsoSyncRoute, allowedOrigin, renderCheck, sameOriginWrite };
