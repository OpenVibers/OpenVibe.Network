'use strict';
/**
 * Public, CORS-open discovery (roadmap Wave 20): any origin may read the platform descriptor, the
 * ecosystem registry and the contract schemas, so a plain browser page can discover services
 * without a server of its own.
 *
 *   GET /.well-known/openvibe
 *   GET /api/v1/registry and /api/v1/registry/<...>
 *   GET /contracts/<domain>/<name>.v<N>.json (and /contracts/events/payloads/<event_type>.v<N>.json)
 *   GET /api/v1/profiles/<username>   a person's public profile (server/profile/public.js)
 *   GET /api/v1/people/@<handle>/page the public person page (server/profile/public.js)
 *   GET /api/v1/feed/badges/quests/:id.svg the public square Quest emblem
 *
 * These answer every origin, preflight included, with `Access-Control-Allow-Origin: *` and no
 * credentials (cookies are never needed and never sent). Every other route keeps the first-party
 * allow-list: gate() sends everything else to the restricted cors() middleware unchanged.
 */

const ALLOW_HEADERS = 'traceparent, X-OpenVibe-Request-Id, Authorization, Content-Type';
const EXPOSE_HEADERS = 'X-OpenVibe-Request-Id, traceparent';
const MAX_AGE_S = 86400;
const { isExtensionOrigin } = require('./auth/extension-origin');

// A registry segment: URL-safe characters, never '.' or '..' and never an encoded dot or slash.
const SEGMENT_RE = /^[A-Za-z0-9_~:@!$&'()*+,;=.-]+$/;
// Event payload contracts sit one level deeper: /contracts/events/payloads/<event_type>.v<N>.json.
const CONTRACT_RE = /^\/contracts\/[a-z0-9-]+(?:\/[a-z0-9-]+)?\/[a-z0-9_.-]+\.v\d+\.json$/;

function isPublicDiscoveryPath(p) {
    const path = String(p || '');
    if (path === '/.well-known/openvibe') return true;
    if (path === '/.well-known/webauthn') return true;   // the browser's Related Origin Requests check
    if (/^\/api\/v1\/levels\/(?:batch|board|people\/[A-Za-z0-9_]{1,40})$/.test(path)) return true;
    if (/^\/api\/v1\/people\/[A-Za-z0-9_]{3,24}\/card$/.test(path)) return true;
    // Public catalogue Quest emblems: only the canonical image path, no other feed data.
    if (/^\/api\/v1\/feed\/badges\/quests\/[a-z0-9-]{1,80}\.svg$/.test(path)) return true;
    if (path === '/api/v1/changelog') return true;   // the network changelog every site's "shipped" widget reads
    // People's own controls (2026-11-11): the gallery and a shared layout are read-only and carry no
    // account data, so any site may draw them without a token.
    if (path === '/api/v1/layouts/gallery' || path === '/api/v1/layouts/gallery/') return true;
    if (/^\/api\/v1\/layouts\/shared\/[A-Za-z0-9_-]{24,64}$/.test(path)) return true;
    if (path === '/api/v1/frame/today' || path === '/api/v1/frame/today/') return true;
    if (/^\/api\/v1\/profiles\/[A-Za-z0-9_]{1,40}$/.test(path)) return true;   // public profiles, for every site
    if (/^\/api\/v1\/people\/@[A-Za-z0-9_]{1,40}\/page$/.test(path)) return true; // public person page JSON
    if (CONTRACT_RE.test(path)) return true;
    if (path === '/api/v1/registry' || path === '/api/v1/registry/') return true;
    if (!path.startsWith('/api/v1/registry/')) return false;
    const segments = path.slice('/api/v1/registry/'.length).replace(/\/$/, '').split('/');
    return segments.every(s => SEGMENT_RE.test(s) && s !== '.' && s !== '..' && !/%2e|%2f|%5c/i.test(s));
}

/** Headers for a public discovery response; a preflight is answered here with 204. */
function publicCors(req, res, next) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
    // Helmet's default same-origin resource policy would stop other sites from reading these.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', ALLOW_HEADERS);
        res.setHeader('Access-Control-Max-Age', String(MAX_AGE_S));
        res.statusCode = 204;
        res.setHeader('Content-Length', '0');
        return res.end();
    }
    return next();
}

/**
 * Extension pages carry a chrome-extension:// or moz-extension:// Origin whose UUID changes per
 * install. They are never refused for the origin alone, but they get no CORS grant: no echoed
 * Origin and no Access-Control-Allow-Credentials. An extension page with its host permissions does
 * not need CORS; and a cookie session is refused separately (auth/session.js) because only a Bearer
 * token may act from such an origin.
 */
function extensionCors(req, res, next) {
    if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.setHeader('Content-Length', '0');
        return res.end();
    }
    return next();
}

/** One CORS middleware for the app: extension origins get no grant, discovery is open, the rest restricted. */
function gate(restricted, bearer = restricted) {
    return function corsGate(req, res, next) {
        if (isExtensionOrigin(req.headers.origin)) return extensionCors(req, res, next);
        if (isPublicDiscoveryPath(req.path)) return publicCors(req, res, next);
        if (req.path === '/api/v1/me/home-screen' || req.path === '/api/v1/me/home-screen/') return bearer(req, res, next);
        return restricted(req, res, next);
    };
}

/**
 * The allow-list's `origin` option for cors(), plus the handler for what it refuses. A foreign
 * origin is still refused server-side (so a cross-site form post never runs the route), but as a
 * 403 JSON answer instead of Express's default 500 with a stack trace per request, and each
 * refused origin is logged at most once an hour (a local renderer on a random port asked
 * hundreds of times an hour).
 */
function originGuard(isAllowed, { log = console, everyMs = 60 * 60 * 1000 } = {}) {
    const seen = new Map();
    function origin(o, callback) {
        if (!o || isAllowed(o)) return callback(null, true);   // no Origin: non-browser / server-to-server
        const now = Date.now();
        if (!(seen.get(o) > now - everyMs)) {
            if (seen.size > 1000) seen.clear();
            seen.set(o, now);
            log.warn(`[CORS] Refused origin "${o}" (logged once an hour per origin)`);
        }
        const err = new Error('Origin not allowed by CORS');
        err.code = 'cors.origin_denied';
        return callback(err);
    }
    function denied(err, req, res, next) {
        if (!err || err.code !== 'cors.origin_denied') return next(err);
        res.status(403).json({ error: 'origin not allowed', code: 'cors.origin_denied' });
    }
    return { origin, denied };
}

// The allow-list's cors() middleware: credentials, and a first-party preflight good for 10 minutes. Every site polls
// /api/notifications/unread-count and /newest with credentials, and with no Access-Control-Max-Age Chrome asked again
// after 5 s: 2,508 of ~11,400 requests in three hours were preflights (2026-10-17). Ten minutes keeps a change to the
// allow-list quick to take effect.
const RESTRICTED_MAX_AGE_S = 600;
// Retry-After is not a header a page on another origin may read unless it is exposed: the account hub on openvibe.my
// waits for it before its one retry of a 429 or 5xx read (public/js/my/core.js, plan new 32).
const RESTRICTED_EXPOSE_HEADERS = ['Retry-After'];
function restrictedCors(origin) {
    return require('cors')({ origin, credentials: true, maxAge: RESTRICTED_MAX_AGE_S, exposedHeaders: RESTRICTED_EXPOSE_HEADERS });
}
function bearerCors(origin) {
    return require('cors')({ origin, credentials: false, maxAge: RESTRICTED_MAX_AGE_S, exposedHeaders: RESTRICTED_EXPOSE_HEADERS });
}

module.exports = { gate, publicCors, extensionCors, restrictedCors, bearerCors, isPublicDiscoveryPath, originGuard, ALLOW_HEADERS, EXPOSE_HEADERS, RESTRICTED_MAX_AGE_S };
