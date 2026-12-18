'use strict';
// ═══════════════════════════════════════════════════════════════
// openvibe.my — the account hub's own front door (plan OpenVibe_Seven_Domains_Plan §4).
//
// Network stays the authority: the API is https://openvibe.network/api/v1/me/*, and every call from
// openvibe.my is a Bearer call (no cookie is ever sent to openvibe.network). openvibe.my has its own
// first-party OAuth client (`my`, PKCE S256, confidential) and a host-only ov_token/ov_refresh on its
// own origin; the shared navbar's silent flow (prompt=none) signs a person already signed in to
// Network in with no click. Signing in here calls OpenVibe.Network's own /oauth/authorize and
// /oauth/token, exactly as every product site does.
//
// The Host header decides:
//   openvibe.my          the account hub at /, and /<section> (the old /my/<section> paths)
//   www.openvibe.my      301 to the apex
//   openvibe.network/my  302 to https://openvibe.my/… (query kept); the account hub's other old paths
//                        (/themes, /security, /machines, …) 302 there too. 302 while openvibe.my is new
//                        (2026-11-07): a browser never caches it, so the hub can move back without a stuck hop.
//                        Make it 301 once openvibe.my has run a few weeks.
//   /my, /my.html, /my/* on openvibe.my are 301 to the canonical /<section>
// ═══════════════════════════════════════════════════════════════

const path = require('path');
const { createHash, randomBytes, timingSafeEqual } = require('crypto');
const express = require('express');
const { createSsoClient, COOKIES } = require('openvibe-sdk/sso');
const { issueTicketForUser } = require('../auth/handoff');

const MY_HOST = 'openvibe.my';
const WWW_HOST = 'www.openvibe.my';
const NETWORK_HOSTS = new Set(['openvibe.network', 'www.openvibe.network']);
const HUB_PATHS = new Set(require('../not-found').ACCOUNT_HUB_PATHS.filter((p) => !p.startsWith('/my')));
// Crawlers and AI agents (the same list as openvibe-shared seo.isCrawler, 4.333.0): ChatGPT-User, Google-Extended and
// meta-externalagent carry no "bot" and were sent to silent sign-in (the network SEO pass, 11-21).
const BOT_RE = /bot|crawl|spider|slurp|archiver|headless|preview|facebookexternalhit|embedly|gptbot|chatgpt-user|oai-searchbot|claude|anthropic|perplexity|ccbot|google-extended|applebot|amazonbot|meta-external|bytespider|youbot|cohere-ai|diffbot|yandex|baiduspider|petalbot|ahrefs|semrush/i;
const PAGE = path.join(__dirname, '..', '..', 'public', 'my.html');
const MEMORY_PAGE = 'https://openvibe.codes/memory';
// The hub's public, indexable pages (index, follow), the only ones in openvibe.my/sitemap.xml.
const PUBLIC_PAGES = ['/inventory'];
// The same robots.txt every OpenVibe site writes (openvibe-shared seo: its content signals and the crawlers it names,
// all allowed), naming openvibe.my's own sitemap.
const MY_ROBOTS = require('openvibe-shared/seo').robotsTxt({ sitemaps: [`https://${MY_HOST}/sitemap.xml`] });

/** The request's host, lowercased, without the port. */
function hostOf(req) {
    return String((req.headers && req.headers.host) || '').split(':')[0].toLowerCase();
}

/** The request's query, exactly as it came (empty when there is none). */
function queryOf(req) {
    const url = String(req.originalUrl || '');
    const i = url.indexOf('?');
    return i >= 0 ? url.slice(i) : '';
}

function isMyPath(p) {
    return p === '/my' || p === '/my.html' || p === '/my/' || p.startsWith('/my/');
}

function isHubPath(p) {
    return isMyPath(p) || HUB_PATHS.has(p);
}

/** The canonical openvibe.my path for an old Network path: /my/security → /security, /my → /. */
function pathFromNetwork(p) {
    if (p === '/my' || p === '/my.html' || p === '/my/') return '/';
    if (p.startsWith('/my/')) return p.slice(3) || '/';
    return p;
}

/** The canonical openvibe.my path for a /my… path requested on openvibe.my itself. */
function pathFromMy(p) {
    if (p === '/my' || p === '/my.html' || p === '/my/') return '/';
    return p.slice(3) || '/';
}

/** A same-site post-sign-in target: /my… becomes the canonical path, and anything not ours goes home. */
function canonicalNext(raw) {
    const s = String(raw == null ? '' : raw);
    if (!s || /[\\\u0000-\u001f\u007f]/.test(s)) return '/';
    if (s.startsWith('/')) {
        if (s.startsWith('//')) return '/';
        if (s === '/my' || s === '/my.html' || s === '/my/') return '/';
        if (s.startsWith('/my/')) return s.slice(3) || '/';
        if (s.startsWith('/my?') || s.startsWith('/my#')) return `/${s.slice(3)}`;
        if (s.startsWith('/my.html?') || s.startsWith('/my.html#')) return `/${s.slice(8)}`;
        return s;
    }
    try {
        const u = new URL(s);
        if (u.username || u.password) return '/';
        if (u.origin === `https://${MY_HOST}`) return canonicalNext(`${u.pathname}${u.search}${u.hash}`);
        if (NETWORK_HOSTS.has(u.hostname) && u.protocol === 'https:') {
            const p = pathFromNetwork(u.pathname);
            return `${p}${u.search}${u.hash}`;
        }
    } catch { /* not a URL */ }
    return '/';
}

function readCookie(req, name) {
    if (req.cookies && Object.prototype.hasOwnProperty.call(req.cookies, name)) return req.cookies[name];
    const m = String((req.headers && req.headers.cookie) || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return m ? decodeURIComponent(m[1]) : null;
}

/** Build the sign-in client: the `my` row's secret, or the host's OV_MY_OAUTH_CLIENT_SECRET. */
async function buildSso({ db, config = require('../config'), log = console } = {}) {
    const opts = config.my || {};
    const clientId = String(opts.clientId || 'my');
    let secret = String(opts.clientSecret || '');
    if (!secret && db && typeof db.prepare === 'function') {
        try {
            const row = await db.prepare('SELECT client_secret FROM oauth_clients WHERE client_id = ?').get(clientId);
            secret = row && row.client_secret ? String(row.client_secret) : '';
        } catch (err) {
            log.warn(`[my] could not read the OAuth client secret: ${err.message}`);
        }
    }
    if (!secret) log.warn(`[my] OAuth client '${clientId}' has no secret yet; sign-in on ${opts.baseUrl || MY_HOST} will fail until the client is provisioned`);
    const baseUrl = String(opts.baseUrl || `https://${MY_HOST}`).replace(/\/+$/, '');
    return createSsoClient({
        site: 'my',
        siteName: 'OpenVibe.My',
        baseUrl,
        clientId,
        clientSecret: secret,
        redirectUri: `${baseUrl}/auth/callback`,
        scope: 'profile theme',
        networkUrl: config.networkUrl,
        networkInternalUrl: config.internalUrl,
        issuer: config.jwt.issuer,
        audience: ['openvibe.network', 'openvibe.my'],
        secureCookies: config.nodeEnv === 'production',
        log,
    });
}

/** The /login, /register… URLs the hub already uses, translated to the SDK's /auth/login (+prompt). */
function loginRedirect(req, res) {
    const q = new URLSearchParams();
    const next = canonicalNext(req.query.return || req.query.next || '/');
    if (next !== '/') q.set('next', next);
    const add = req.query.add_account === '1' || req.query.add_account === '' || req.query.prompt === 'select_account';
    const reauth = req.query.reauth === '1' || req.query.prompt === 'login';
    if (add) q.set('prompt', 'select_account');
    else if (reauth) q.set('prompt', 'login');
    const hint = String(req.query.login_hint || '').trim();
    if (hint.length <= 64 && /^@?[A-Za-z0-9_.-]+$/.test(hint)) q.set('login_hint', hint);
    return res.redirect(302, `/auth/login${q.toString() ? `?${q.toString()}` : ''}`);
}

/** The hub's "sign in/out everywhere" links: clear this origin first, then run Network's fanout, then come back. */
function fanoutRedirect(req, res) {
    const action = req.query.action === 'logout' ? 'logout' : 'login';
    let back = String(req.query.next || '/');
    if (back.startsWith('/') && !back.startsWith('//')) back = `https://${MY_HOST}${back}`;
    try {
        const u = new URL(back);
        if (u.protocol !== 'https:' || !['openvibe.my', 'www.openvibe.my', 'openvibe.network', 'www.openvibe.network'].includes(u.hostname)) back = `https://${MY_HOST}/`;
    } catch { back = `https://${MY_HOST}/`; }
    // After signing out everywhere, land quietly on the hub instead of starting a silent sign-in with the
    // Network session that the fanout is about to clear.
    if (action === 'logout') {
        try { const u = new URL(back); u.searchParams.set('sso', 'none'); back = u.toString(); } catch { /* keep back */ }
    }
    const fanout = new URL('https://openvibe.network/sso/fanout');
    fanout.searchParams.set('action', action);
    fanout.searchParams.set('next', back);
    for (const k of ['step', 'done', 'skipped']) {
        if (req.query[k] != null) fanout.searchParams.set(k, String(req.query[k]));
    }
    // My is visited here first, including when a prior origin was already skipped.
    const skips = new Set(String(req.query.skip || '').split(',').filter((s) => /^[a-z0-9_-]{1,40}$/.test(s)));
    skips.add('my');
    fanout.searchParams.set('skip', [...skips].join(','));
    return res.redirect(302, `/sso/fanout-hop?action=${action}&next=${encodeURIComponent(fanout.toString())}`);
}

const COMPLETE = '/sso/fanout-hop/complete';
const FLOW_COOKIE = 'ov_my_fanout';
const flowCookieOptions = { path: COMPLETE, httpOnly: true, secure: true, sameSite: 'lax' };
const hashFlow = (action, next, state) => createHash('sha256').update(JSON.stringify([action, next, state])).digest('hex');

function networkContinuation(action, raw) {
    if (!['login', 'logout'].includes(action) || typeof raw !== 'string' || raw.length > 3000
        || /[\\\u0000-\u001f\u007f]/.test(raw)) return null;
    try {
        const next = new URL(raw);
        if (!['https://openvibe.network', 'https://www.openvibe.network'].includes(next.origin) || next.username || next.password
            || next.pathname !== '/sso/fanout' || next.hash || next.searchParams.get('action') !== action) return null;
        return next;
    } catch { return null; }
}

function ack(next, status) {
    next.searchParams.set('my_status', status);
    return next.toString();
}

function escapeAttr(value) {
    const chars = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return value.replace(/[&<>"']/g, (c) => chars[c]);
}

async function myFanoutHop(req, res, client, complete = false) {
    res.set('Cache-Control', 'private, no-store');
    if (req.method !== 'GET') return res.status(405).type('text').send('This is a browser navigation.');
    const action = req.query.action;
    const next = networkContinuation(action, req.query.next);
    if (!next) return res.status(400).type('text').send('This sign-in or sign-out continuation is unavailable.');
    const stored = complete ? readCookie(req, FLOW_COOKIE) : null;
    const state = complete && typeof req.query.state === 'string' ? req.query.state : '';
    if (complete) {
        // Correlate the return to this browser's own SDK hop. This is not an auth credential.
        if (!/^[a-f0-9]{32}$/.test(state) || !/^[a-f0-9]{64}$/.test(stored || '')
            || !timingSafeEqual(Buffer.from(stored), Buffer.from(hashFlow(action, next.toString(), state)))) {
            return res.redirect(302, ack(next, 'unconfirmed'));
        }
        res.clearCookie(FLOW_COOKIE, flowCookieOptions);
        if (req.query.sso === 'none') return res.redirect(302, ack(next, 'unconfirmed'));
    }
    let claims;
    if (complete || action === 'login') {
        try { claims = await client.verify(readCookie(req, COOKIES.access)); }
        catch { return res.redirect(302, ack(next, 'unconfirmed')); }
    }
    if (complete) {
        if (Boolean(claims) !== (action === 'login')) return res.redirect(302, ack(next, 'unconfirmed'));
        // The server observed the expected cookie state; My's browser must still clear its cached auth
        // before confirming the hop. No token or account identifier is put in HTML or a continuation.
        const dest = escapeAttr(ack(next, 'unconfirmed'));
        return res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Finishing OpenVibe.My</title><script src="/js/my/fanout-complete.js" defer></script></head><body data-action="${action}"><p>Finishing on OpenVibe.My. <a id="my-fanout-next" href="${dest}">Continue</a></p></body></html>`);
    }
    // The ordinary silent SDK contract deliberately preserves a different valid local account.
    // Never force it to switch from a public GET or pretend that it matched the Network account.
    if (action === 'login' && claims) return res.redirect(302, ack(next, 'existing'));
    const fresh = randomBytes(16).toString('hex');
    res.cookie(FLOW_COOKIE, hashFlow(action, next.toString(), fresh), { ...flowCookieOptions, maxAge: 120000 });
    const done = `${COMPLETE}?${new URLSearchParams({ action, next: next.toString(), state: fresh })}`;
    // The refresh cookie is scoped to /auth. Let the browser send it to the normal SDK
    // logout so it can revoke as well as clear the session, then return to this bound completion.
    if (action === 'logout') return res.redirect(302, `/auth/logout?${new URLSearchParams({ next: done })}`);
    const routed = Object.create(req);
    Object.defineProperty(routed, 'query', { value: { silent: '1', next: done } });
    return client.handlers.login(routed, res);
}

/**
 * The routes. Calls next() for a request that is not for one of these hosts, so every other host falls
 * through to Network's own pages.
 */
async function createMyRoutes({ db, config = require('../config'), sso, pagePath = PAGE, log = console } = {}) {
    const client = sso || await buildSso({ db, config, log });
    const auth = client.router(express);
    const page = path.resolve(pagePath);

    /**
     * The hub's old paths here and on the apex 302 to the Link hub. When the browser carries
     * this host's session, mint a one-time handoff ticket for link-web so openvibe.link signs them in
     * with no round trip; without a session the plain hop lands on the hub's silent sign-in instead.
     */
    async function machinesRedirect(req, res, host) {
        const plain = `https://openvibe.link/machines${queryOf(req)}`;
        try {
            const token = readCookie(req, COOKIES.access);
            const claims = token ? await client.verify(token).catch(() => null) : null;
            if (!claims || !Number.isInteger(claims.id) || claims.is_anon) return res.redirect(302, plain);
            const { ticket } = await issueTicketForUser(db, {
                userId: claims.id, clientId: 'link-web', redirectUri: 'https://openvibe.link/auth/callback', source: host,
            });
            return res.redirect(302, `${plain}${plain.includes('?') ? '&' : '?'}ov_handoff=${encodeURIComponent(ticket)}`);
        } catch {
            return res.redirect(302, plain);
        }
    }

    function serveApp(req, res) {
        const quiet = String(req.query.sso || '') === 'none' || readCookie(req, COOKIES.hint) === 'guest';
        if (!readCookie(req, COOKIES.access) && !quiet && ['GET', 'HEAD'].includes(req.method) && !BOT_RE.test(String(req.headers['user-agent'] || ''))) {
            return res.redirect(302, `/auth/login?silent=1&next=${encodeURIComponent(req.originalUrl || '/')}`);
        }
        return sendHub(res);
    }

    function sendHub(res) {
        res.set('Cache-Control', 'no-store');
        // With look-boot in it, as openvibe.network sends it (12-09, UI note #437: on openvibe.my the marker went out
        // unfilled, so the first paint was the stylesheet's own dark palette until theme-loader.js caught up).
        const html = page === path.resolve(PAGE) ? require('../look-boot').page('my.html') : null;
        if (html) { res.type('html'); return res.send(html); }
        return res.sendFile(page);
    }

    function onMyHost(req, res, next) {
        const p = req.path;
        // The API stays on its canonical host: the page calls it with a Bearer token from openvibe.my,
        // and a cookie from this host must never be what authenticates a call there.
        if (/^\/(api|internal|oauth)(\/|$)/.test(p)) return res.redirect(308, `https://openvibe.network${req.originalUrl}`);
        if (!['GET', 'HEAD'].includes(req.method)) return next();
        if (isMyPath(p)) return res.redirect(301, `${pathFromMy(p)}${queryOf(req)}`);
        if (p === '/index.html') return res.redirect(301, `/${queryOf(req)}`);
        if (['/login', '/register', '/signup', '/sign-up', '/forgot-password', '/reset-password'].includes(p)) return loginRedirect(req, res);
        if (p === '/sso/fanout' || p === '/sso/fanout.html') return fanoutRedirect(req, res);
        if (p === '/sso/fanout-hop' || p === COMPLETE) return myFanoutHop(req, res, client, p === COMPLETE).catch(next);
        if (p === '/sso/check') return res.redirect(302, `https://openvibe.network${req.originalUrl}`);
        // openvibe.my/memory (plan §V.1, "one memory on openvibe.my"): what your assistants remember about you. The store
        // is OpenVibe.AI's and its page is on openvibe.codes/memory today (Memory M2b); this address goes there, query kept.
        if (p === '/memory' || p.startsWith('/memory/')) return res.redirect(302, `${MEMORY_PAGE}${p.slice('/memory'.length)}${queryOf(req)}`);
        // Pages that live on Network, not in the account hub: keep their old relative links working.
        if (['/wallet', '/sites', '/apps', '/admin'].includes(p) || p.startsWith('/admin/')) {
            return res.redirect(302, `https://openvibe.network${req.originalUrl}`);
        }
        if (p === '/' || HUB_PATHS.has(p)) return serveApp(req, res);
        // openvibe.my's own robots.txt and sitemap (12-09, Search Console: it answered Network's, so My had none). Every
        // bot may crawl; the sitemap lists only the hub's public, indexable pages, never a person's own (noindex) ones.
        if (p === '/robots.txt') {
            return res.type('text/plain').set('Cache-Control', 'public, max-age=3600').send(MY_ROBOTS);
        }
        if (p === '/sitemap.xml') {
            const urls = PUBLIC_PAGES.map((u) => `  <url><loc>https://${MY_HOST}${u}</loc></url>`).join('\n');
            return res.type('application/xml').set('Cache-Control', 'public, max-age=3600')
                .send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
        }
        return next();
    }

    const router = express.Router();
    // Host routing first: the hub's SSO and pages answer only on openvibe.my.
    router.use((req, res, next) => {
        const host = hostOf(req);
        if (host === WWW_HOST) return res.redirect(301, `https://${MY_HOST}${req.originalUrl}`);
        // The signed-in account hub serves its own Machines section; Network routes keep the Link pairing handoff.
        if (req.path === '/machines' && ['GET', 'HEAD'].includes(req.method) && (host === MY_HOST || NETWORK_HOSTS.has(host))) {
            if (host === MY_HOST) { req.ovMyHost = true; return next(); }
            return machinesRedirect(req, res, host).catch(() => res.redirect(302, `https://openvibe.link/machines${queryOf(req)}`));
        }
        if (NETWORK_HOSTS.has(host)) {
            // Re-authentication issues a fresh Network session, not a new openvibe.my token.
            // Return to the same editor on the issuer's origin. No JWT rides in a URL.
            if (req.path === '/account/username' && ['GET', 'HEAD'].includes(req.method)) return sendHub(res);
            if (!isHubPath(req.path) || !['GET', 'HEAD'].includes(req.method)) return next();
            return res.redirect(302, `https://${MY_HOST}${pathFromNetwork(req.path)}${queryOf(req)}`);
        }
        if (host === MY_HOST) req.ovMyHost = true;
        next();
    });
    // Mounted at /auth, as the SDK expects; the host guard keeps it off openvibe.network.
    router.use('/auth', (req, res, next) => (req.ovMyHost ? auth(req, res, next) : next()));
    router.use((req, res, next) => (req.ovMyHost ? onMyHost(req, res, next) : next()));
    return router;
}

module.exports = {
    MY_HOST, WWW_HOST, HUB_PATHS, isMyPath, isHubPath, createMyRoutes, buildSso, pathFromNetwork, pathFromMy, canonicalNext, loginRedirect, fanoutRedirect,
};
