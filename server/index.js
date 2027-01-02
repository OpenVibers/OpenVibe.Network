'use strict';

const cache = require('openvibe-shared/cache-policy');

// ═══════════════════════════════════════════════════════════════
// openvibe.network — Main Server Entry Point
// Pure identity/account service for the OpenVibe network:
// SSO provider (OAuth2/OIDC), accounts, themes, notifications,
// admin, url-registry, OpenCoins wallet, and /shared assets.
// ═══════════════════════════════════════════════════════════════

const express = require('express');
// Async route handlers: a rejection reaches Express's error handling, as a throw did (server/async-routes.js, plan T2).
require('./async-routes');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const { ensureAdminUser } = require('./setup/admin-account');

const config = require('./config');
// The look before first paint (openvibe-shared look-boot, plan L42): the public pages carry a marker and this
// puts openvibe-shared's script there, so a page paints the kept or carried look before its first frame.
const lookBoot = require('./look-boot');
const { initDb } = require('./db/database');
const urlRegistry = require('./url-registry');
const { BRAND } = require('openvibe-shared/brand');
const { NotificationService } = require('./notifications/notification-service');
const { EmailService } = require('./notifications/email-service');
const { runDigests } = require('./notifications/digest');
const createNotificationRoutes = require('./notifications/routes');
const createAdminRoutes = require('./admin/routes');
const createSetupRoutes = require('./setup/routes');
const networkAnalytics = require('./analytics/network'); // ADR-021: no IP/user id, route templates, 30-day raw retention
const { createAnalyticsCollector, createNetworkTokenSource, collectorReadinessCheck } = require('./analytics/collector');
const { DiscordService } = require('./discord/discord-service');
const createDiscordRoutes = require('./discord/routes');
const createCoinsRoutes = require('./coins/routes');
const createWalletRoutes = require('./wallet/routes');
const { signToken } = require('./auth/routes');

// The boot runs asynchronously: opening PostgreSQL (migrations, seeds) is async (plan T2, ADR-035).
const ready = (async () => {

const app = express();
// SDK request analytics collector (plan-analytics-1219 P1, turning it on): mounted before every route (including
// /openapi.json and the mounted API routers below) so a finished request is seen wherever it is served. It is off
// unless ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY are set; only the approved site hosts are
// collected (see server/analytics/collector.js), and the SDK skips the ingest path itself. Network signs its own
// svc:network token lazily (the keypair and database load below) only while the documented principal grant is active.
let analyticsCollector = null;
analyticsCollector = createAnalyticsCollector({
    config,
    getServiceToken: createNetworkTokenSource({
        getDb: () => app.locals.db,
        getSelfToken: (audience, capabilities) => app.locals.selfToken && app.locals.selfToken(audience, capabilities),
    }),
    fetchImpl: globalThis.fetch,
    log: console,
});
if (analyticsCollector) app.use(analyticsCollector);
// Every HTML page Network sends links openvibe-shared files at their content hash (server/shared-rev.js): bare links
// were asked again every five minutes, and boost.js swaps pages only when their script sets match, so all pages are
// stamped the same way, here, whoever rendered them.
app.use(require('./shared-rev').middleware());
// Times leave with their zone (openvibe.design rule 148): the SQLite-era text columns are UTC.
app.use(require('./iso-times').isoJsonTimes);
// GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
// (openvibe-contracts); the operations they mark internal-only are left out.
app.get('/openapi.json', (_req, res) => {
    const doc = require('openvibe-contracts').openapi.document('network');
    if (!doc) return res.status(404).type('text/plain').send('No API document.');
    const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
    const paths = {};
    for (const [p, item] of Object.entries(doc.paths || {})) {
        const kept = {};
        for (const [k, op] of Object.entries(item || {})) {
            if (!METHODS.has(k)) { kept[k] = op; continue; }
            const vis = [].concat((op && op['x-openvibe-visibility']) || []);
            if (vis.length && vis.every((v) => v === 'internal')) continue;
            kept[k] = op;
        }
        if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
    }
    res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
});
app.get(['/docs/frame', '/docs/frame.md'], (_req, res) => res.type('text/markdown').set('Cache-Control', 'public, max-age=300')
    .send(fs.readFileSync(path.join(__dirname, '..', 'docs', 'frame.md'), 'utf8')));
app.get(['/docs/trust-signals', '/docs/trust-signals.md'], (_req, res) => {
    res.type('text/markdown').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }))
        .send(fs.readFileSync(path.join(__dirname, '..', 'docs', 'trust-signals.md'), 'utf8'));
});

// What this server is running (ADR-016, registry.release-manifest@1); open tabs poll it through
// /shared/release-watch.js and are prompted, or reloaded when safe, after a deploy.
const release = require('openvibe-shared/release').createRelease({ service: 'network', root: path.join(__dirname, '..') });

// Metrics first, so every request is measured: HTTP golden signals by route template, process
// metrics, release_info, and GET /metrics for direct loopback callers only (server/observability.js).
const observability = require('./observability');
require('openvibe-shared/metrics').instrument(app, {
    service: 'network', release: release.release, registry: observability.registry,
    normalize: (req) => (req.route ? null : /^\/shared\//.test(req.originalUrl) ? '/shared/*' : /^\/data\/avatars\//.test(req.originalUrl) ? '/data/avatars/*' : null),
});

function getRequestHost(req) {
    return String(req.headers.host || '').split(':')[0].toLowerCase();
}

function redirectWithoutHtml(req, res, targetPath) {
    const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    return res.redirect(302, `${targetPath}${query}`);
}

function sendMyAccountApp(res) {
    return lookBoot.send(res, 'my.html');
}

function sendLandingPage(res) {
    return lookBoot.send(res, 'index.html');
}

// ── Security ─────────────────────────────────────────────────
app.set('trust proxy', 2); // Cloudflare → Nginx → Node

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            // Cloudflare Web Analytics: Cloudflare injects its beacon at the edge and the privacy text says it may
            // measure performance; script-src loads the beacon, connect-src is where it reports.
            scriptSrc: ["'self'", "'unsafe-inline'", "https://openvibe.network", "https://openvibe.live", "cdn.jsdelivr.net", "fonts.googleapis.com", "https://static.cloudflareinsights.com",
                // The Link hub's live screen (/machines): mediasoup-client's pinned ESM build, the same one the Bot page loads.
                "https://esm.sh"],
            styleSrc: ["'self'", "'unsafe-inline'", "fonts.googleapis.com", "fonts.gstatic.com"],
            fontSrc: ["'self'", "fonts.gstatic.com"],
            // Avatars and media live on openvibe.media; the home page's live-stream thumbnails come from openvibe.live and
            // its "Right now" screenshot pastes from openvibe.community (blocked until 2026-11-06: the card showed nothing).
            // openvibe.network itself too: the account hub on openvibe.my draws avatars from Network's /avatar (2026-11-07).
            imgSrc: ["'self'", "data:", "blob:", "https://openvibe.network", "https://openvibe.media", "https://openvibe.live", "https://openvibe.community"],
            // The feed's preview videos (a recording's six seconds, a clip; ov-home.js watchPreview) and the Link hub's live
            // screen: media-src was unset, so default-src 'self' refused every one (2026-11-20, the GUI audit's console
            // error). Any https source, as Chat and Blog allow: a video cannot run code, and Media may redirect to storage.
            mediaSrc: ["'self'", "blob:", "https:"],
            connectSrc: [
                "'self'",
                "https://openvibe.network",
                "https://openvibe.live",
                "https://openvibe.tools", "https://*.openvibe.tools",
                "https://openvibe.games", "https://play.openvibe.games",
                "https://openvibe.media",
                "https://openvibe.community",
                "https://openvibe.space",
                "https://openvibe.my",     // the sign-in/out chain (/sso/fanout) checks each site answers before it hops there
                "https://openvibe.blog",
                "https://openvibe.chat",   // the admin AI tab's staff room queue (OpenVibe.Chat's /api/chat/rooms/staff/tasks)
                "https://cloudflareinsights.com", // Cloudflare Web Analytics reports here (see script-src)
                // Release notifications: release-watch's EventSource on the Events realtime stream (openvibe-shared 1.17)
                "https://openvibe.events",
                "https://openvibe.link",   // Link's page on its own origin
                // openvibe.my's spare usage box (plan §AD.37): OpenVibe.Codes' /api/v1/me/spare with the person's token.
                "https://openvibe.codes",
                // The machine's live screen on the Link hub: OpenRestream's viewer signaling socket.
                "wss://ingest.openre.stream",
            ],
            // Link and My share this app on separate origins; their navbar checks Network's session.
            frameSrc: ["https://openvibe.network", "https://openvibe.chat"],
            scriptSrcAttr: ["'unsafe-inline'"],
        },
    },
    crossOriginEmbedderPolicy: false,
}));
app.use(cookieParser());
app.use('/frame/live', require('./frame/live-player').router);
// Provider webhooks (Resend bounces/complaints) — mounted BEFORE the JSON body parser so
// the route sees the raw bytes it must verify the Svix signature over.
app.use('/api/webhooks', require('./notifications/resend-webhook')());
// OpenVibe.Events deliveries → notifications (server/notifications/events-consumer.js), also before the
// JSON parser (the v2 signature covers the raw body). Built once the database and the notification
// service exist (below); inert (503) until NETWORK_EVENTS_SECRET is set.
let eventsConsumer = null;
app.use('/internal/events', (req, res, next) => (eventsConsumer ? eventsConsumer.router(req, res, next) : res.status(503).json({ error: 'starting' })));
// P1 uses its own bounded JSON parser only after the service grant and configured source mapping.
const analyticsP1Routes = require('./analytics/p1-routes');
let analyticsP1Maintenance = null;
const analyticsP1 = analyticsP1Routes.configure(process.env, config, {
    makeGuard: require('./identity/principals').guard, ready: () => analyticsP1Maintenance?.ready() === true,
});
if (analyticsP1) app.use(analyticsP1Routes.MOUNT, analyticsP1);
// Export parts (ADR-033) carry up to 20 MB and are parsed by their own route.
const jsonBody = express.json({ limit: '1mb' });
const linkSendJson = express.json({ limit: '40mb' });
const formBody = express.urlencoded({ extended: true });
const isConnectionsRequest = (req) => /^\/api\/v1\/connections(?:\/|$)/i.test(req.path);
// The hosted agent generator owns its 64 KiB JSON parser and error shape too. It marks its own requests through its
// real mount and route (claimBody), so the exclusion covers every path Express routes to it (any casing, a trailing
// slash), not a pattern that could drift from that.
const agentGenerate = require('./agent-generate');
app.use(agentGenerate.MOUNT, agentGenerate.claimBody());
app.use((req, res, next) => {
    // QUERY bodies belong to the search facade, which reads plain text or JSON itself as raw UTF-8. Leaving them
    // to the generic parsers replaces a text/plain body with {} before the facade can read it.
    if (req.method === 'QUERY') return next();
    // Connections mounts its own 32 KiB JSON parser and error shape; the global parser would bypass both.
    // Express routes case-insensitively, so the parser exclusion must too (an uppercase path is the same route).
    if (isConnectionsRequest(req)) return next();
    if (agentGenerate.ownsBody(req)) return next();
    if (req.method === 'POST' && /^\/api\/v1\/(?:node\/self\/send|me\/nodes\/send)$/.test(req.path)) return linkSendJson(req, res, next);
    return req.method === 'POST' && /^\/internal\/account-exports\/[^/]+\/parts$/.test(req.path) ? next() : jsonBody(req, res, next);
});
app.use((req, res, next) => (req.method === 'QUERY' || isConnectionsRequest(req) || agentGenerate.ownsBody(req) ? next() : formBody(req, res, next)));

// ── CORS ─────────────────────────────────────────────────────
// Origins are derived dynamically from the URL registry at request time.
// OpenVibe defaults are seeded values — white-label installs override via admin.
//
// A request origin is allowed when ANY of the following is true:
//  1. It exactly matches a configured first-party URL (network, live, tools, games, media)
//  2. It matches a wildcard subdomain of TOOLS_SUBDOMAIN_BASE (e.g. *.openvibe.tools)
//  3. It is listed in ALLOWED_EXTRA_ORIGINS (admin-configurable JSON array)
//  4. It is a localhost/127.0.0.1 origin in non-production environments

function normalizeOriginForCors(origin) {
    if (!origin || typeof origin !== 'string') return null;
    try {
        const url = new URL(origin.trim());
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return `${url.protocol}//${url.hostname}${url.port ? ':' + url.port : ''}`;
    } catch {
        return null;
    }
}

function buildAllowedOriginsSet() {
    const registry = app.locals.urlRegistry || {};
    const origins = new Set();

    // All configured public first-party URLs are always allowed
    const publicUrlKeys = [
        'OV_NETWORK_URL', 'OV_NETWORK_LOGIN_URL',
        'OV_LIVE_URL', 'OV_TOOLS_URL', 'OV_GAMES_URL', 'OV_MEDIA_URL',
        'WEBRTC_PUBLIC_URL', 'JSMPEG_PUBLIC_URL', 'WHIP_PUBLIC_URL',
    ];
    for (const key of publicUrlKeys) {
        const v = registry[key]?.value;
        if (!v) continue;
        const norm = normalizeOriginForCors(v);
        if (!norm) continue;
        origins.add(norm);
        // Auto-add www/non-www variant
        try {
            const u = new URL(norm);
            if (u.hostname.startsWith('www.')) {
                origins.add(`${u.protocol}//${u.hostname.slice(4)}${u.port ? ':' + u.port : ''}`);
            } else {
                origins.add(`${u.protocol}//www.${u.hostname}${u.port ? ':' + u.port : ''}`);
            }
        } catch { /* ignore */ }
    }

    // Extra origins from admin-configurable list
    const extra = registry.ALLOWED_EXTRA_ORIGINS?.value;
    if (Array.isArray(extra)) {
        for (const o of extra) {
            const norm = normalizeOriginForCors(o);
            if (norm) origins.add(norm);
        }
    }

    // Every first-party domain the service manifests declare (openvibe.blog, openvibe.wiki, …)
    for (const o of require('./first-party-origins').manifestOrigins()) origins.add(o);

    // Hard-coded OpenVibe defaults as baseline (survive registry reset/failure)
    for (const o of [
        'https://openvibe.network',
        // Link's own front door (the owner, 2026-11-07): openvibe.link is served by Network, and its page asks the
        // network's own API (the account's look, the navbar's frame, the shared font) from that origin. The old
        // name openvibe.link stays here too: it 301s to openvibe.link, but a cached page may still ask.
        'https://openvibe.link',
        'https://openvibe.link',
        // The account hub's own origin (openvibe.my) asks /api/v1/me/* with the person's Bearer token and no
        // credentials: the session cookie is host-only on openvibe.my, never sent to openvibe.network.
        'https://openvibe.my', 'https://www.openvibe.my',
        'https://openvibe.live', 'https://www.openvibe.live',
        'https://openvibe.tools',
        'https://openvibe.games', 'https://www.openvibe.games', 'https://play.openvibe.games',
        'https://openvibe.media',
        'https://openvibe.community',
        'https://openvibe.space',
    ]) {
        origins.add(o);
    }

    if (process.env.NODE_ENV !== 'production') {
        for (const o of [
            'http://localhost:3000',            // live
            'http://localhost:4000', 'http://127.0.0.1:4000', // network
            'http://localhost:4001',            // tools gateway
            'http://localhost:4100',            // media
            'http://localhost:4200',            // community
            'http://localhost:4940',            // space
            'http://localhost:8000',            // games
            'http://localhost:5173',            // games vite dev
        ]) {
            origins.add(o);
        }
    }

    return origins;
}

function getToolsSubdomainBase() {
    const registry = app.locals.urlRegistry || {};
    // Use registry value if explicitly set by admin; fall back to OpenVibe default
    return registry.TOOLS_SUBDOMAIN_BASE?.value || 'openvibe.tools';
}

function isAllowedOrigin(origin) {
    if (!origin) return true; // non-browser requests (curl, server-to-server)
    const norm = normalizeOriginForCors(origin);
    if (!norm) return false;
    if (buildAllowedOriginsSet().has(norm)) return true;

    // Wildcard subdomain match for TOOLS_SUBDOMAIN_BASE (e.g. *.openvibe.tools)
    const subdomainBase = getToolsSubdomainBase();
    if (subdomainBase) {
        try {
            const u = new URL(norm);
            // Only trust https:// subdomains in production
            if (u.protocol === 'https:' && u.hostname.endsWith('.' + subdomainBase)) return true;
            // In dev, allow http as well
            if (process.env.NODE_ENV !== 'production' && u.hostname.endsWith('.' + subdomainBase)) return true;
        } catch { /* ignore */ }
    }

    return false;
}

// Public discovery (/.well-known/openvibe, /api/v1/registry/*, /contracts/*.json) answers any
// origin, preflight included; every other route keeps this allow-list (server/public-cors.js).
const corsGuard = require('./public-cors').originGuard(isAllowedOrigin);
app.use(require('./public-cors').gate(require('./public-cors').restrictedCors(corsGuard.origin), require('./public-cors').bearerCors(corsGuard.origin)));
app.use(corsGuard.denied);

// ── Rate Limiting ────────────────────────────────────────────
// 600 a minute per address, nginx's own rate for /api/ (openvibenetwork_api, 10 r/s). One account page asks ~20 things at
// once, and every open OpenVibe tab's navbar (frame, session, unread count) and everyone behind the same home connection
// spend this budget: at 120 the fifth account page within 20 s got 429s and "Couldn't load your account" (2026-10-17).
// Sign-in, account actions, pairing and the other sensitive routes keep their own, stricter limits below.
app.use('/api/', rateLimit({ windowMs: 60_000, max: 1200 }));
// Anonymous, read-only AI-at-work aggregates. No producer or rollup reader is installed yet.
require('./ai-activity').mount(app);
// Failed sign-in attempts, 30 per 15 minutes. Asking who you are (GET /api/auth/me) or renewing a token is not a
// sign-in attempt: every open tab whose token ran out answers 401 there, and counting those locked the owner's phone
// out of loading their own account (2026-12-05).
app.use('/api/auth/', rateLimit({ windowMs: 15 * 60_000, max: 30, skipSuccessfulRequests: true,
    skip: (req) => req.method === 'GET' || req.method === 'OPTIONS' || req.path === '/refresh' }));

// ── Database ─────────────────────────────────────────────────
const db = await initDb();
await require('./identity/username-policy').initializeActivation(db);
// D11: load the configuration journal, reseal old plaintext under the KEK, then blank the legacy secret
// copies it holds (provider secrets stay environment-only). Without a KEK nothing is blanked.
await require('./admin/site-config').init(db);
await urlRegistry.initializeUrlRegistry(db);
await urlRegistry.seedBootstrapRegistry(db, process.env, config.bootstrapProfile);
await ensureAdminUser(db, config);
// An ownership transfer (OWNER_SUBJECT now names somebody else) is another role for both people: record it before anybody asks.
await require('./admin/staff-api').recordOwner(db);
const resolvedRegistry = await urlRegistry.getResolvedRegistry(db, process.env);

// Apply resolved network registry values to runtime config
if (resolvedRegistry.OV_NETWORK_URL?.value) {
    config.networkUrl = resolvedRegistry.OV_NETWORK_URL.value;
    config.jwt.issuer = resolvedRegistry.OV_NETWORK_URL.value;
    if (!process.env.BASE_URL) config.baseUrl = resolvedRegistry.OV_NETWORK_URL.value;
}
if (resolvedRegistry.OV_NETWORK_LOGIN_URL?.value) {
    config.loginUrl = resolvedRegistry.OV_NETWORK_LOGIN_URL.value;
} else {
    config.loginUrl = config.loginUrl || config.networkUrl;
}
if (resolvedRegistry.OV_NETWORK_INTERNAL_URL?.value) config.internalUrl = resolvedRegistry.OV_NETWORK_INTERNAL_URL.value;
if (resolvedRegistry.OV_LIVE_INTERNAL_URL?.value) config.services.live.internalUrl = resolvedRegistry.OV_LIVE_INTERNAL_URL.value;
if (resolvedRegistry.OV_TOOLS_INTERNAL_URL?.value) config.services.tools.internalUrl = resolvedRegistry.OV_TOOLS_INTERNAL_URL.value;
if (resolvedRegistry.OV_GAMES_INTERNAL_URL?.value) config.services.games.internalUrl = resolvedRegistry.OV_GAMES_INTERNAL_URL.value;
if (resolvedRegistry.OV_MEDIA_INTERNAL_URL?.value) config.services.media.internalUrl = resolvedRegistry.OV_MEDIA_INTERNAL_URL.value;

// Expose a canonical registry payload for admin/internal consumers
app.locals.urlRegistry = resolvedRegistry;
// Make registry accessible to signToken via config._registry
config._registry = resolvedRegistry;

// openvibe.my: the account hub's own home (plan OpenVibe_Seven_Domains_Plan §4). The Host header decides:
// openvibe.my serves the hub at / and its sections at /<section>; openvibe.network/my and the hub's old
// paths 301 there; www.openvibe.my 301s to the apex. The route also mounts the hub's own OAuth client
// (PKCE, host-only cookies) at /auth, before Network's sign-in pages, so /my never renders off-origin.
app.use(await require('./my/routes').createMyRoutes({ db, config }));
app.use(await require('./link/auth').createLinkAuthRoutes({ db, config }));

// ── Analytics Tracking (ADR-021) ──────────────────────────────
// openvibe-shared/analytics on PostgreSQL (server/analytics/network.js; migrations/0002_analytics.sql).
// Raw rows: route template, rotating session id, user-agent class, referer origin; never an IP or a
// user id. A Sec-GPC: 1 / DNT: 1 request is not recorded. Pruned after 30 days by the tracker itself;
// rollups are kept.
const analytics = networkAnalytics.openAnalytics(db);
app.locals.analytics = analytics;
// Its hourly/daily rollups are checked against the raw requests every hour; a missing or half-counted closed hour or
// day of the last six is counted again (Ask 19). The admin overview shows the last result.
const analyticsRollups = require('./analytics/rollup-check').createRollupCheck(analytics);
analyticsP1Maintenance = analyticsP1Routes.maintenance({
    db, directUrl: config.db.directUrl, createDb: require('openvibe-sdk/db').createDb, active: () => !!analyticsP1,
});
if (analyticsP1) await analyticsP1Maintenance.run();
else if (analyticsP1Maintenance) setImmediate(() => void analyticsP1Maintenance.run());
app.use(analytics.middleware());
// Universal telemetry (plan T1, openvibe-sdk/service): requests aggregated into
// platform.telemetry-sample@1 plus the HTTP autoscaling signals, written into the same analytics store by
// server/telemetry-sink.js. Wired before any route runs; flushed once by gracefulStop's stop array below.
const svc = require('openvibe-sdk/service');
const { analyticsSink } = require('./telemetry-sink');
svc.telemetry.init({
    service: 'network',
    sink: analyticsSink(analytics),
    skipPrefixes: ['/shared', '/api/chrome'],
    // svc.telemetryMiddleware (sdk 0.44.0) reads only `skipped`, not skipPrefixes: pass the same rule explicitly.
    skipped: (req) => svc.telemetrySkipped(req, { prefixes: ['/shared', '/api/chrome'] }),
    routeLabel: require('openvibe-shared/metrics').routeLabel,   // the route template, as /metrics labels it
});
app.use(svc.telemetryMiddleware);

// ── Extract bearer token (available as req.token for optional-auth proxies) ─
app.use((req, _res, next) => {
    req.token = require('./auth/session').sessionToken(req);
    next();
});

// ── Load RSA Keys ────────────────────────────────────────────
let privateKey, publicKey;
try {
    privateKey = fs.readFileSync(path.resolve(config.jwt.privateKeyPath), 'utf8');
    publicKey = fs.readFileSync(path.resolve(config.jwt.publicKeyPath), 'utf8');
    console.log('[Auth] RS256 keypair loaded');
} catch (err) {
    console.warn('[Auth] RSA keypair not found — generating ephemeral keys for development');
    console.warn('[Auth] Run: openssl genrsa -out data/keys/private.pem 2048');
    console.warn('[Auth]      openssl rsa -in data/keys/private.pem -pubout -out data/keys/public.pem');
    // Fall back to HS256 with a random secret for development
    const crypto = require('crypto');
    privateKey = crypto.randomBytes(64).toString('hex');
    publicKey = privateKey;
    console.warn('[Auth] Using ephemeral HS256 key — DO NOT use in production');
}

// The EC key that signs the subject assertions (ADR-003, the 2026-11-06 amendment; plan H1). It is
// published in the JWKS beside the RS256 key, so Billing and Tips verify an assertion offline.
const assertionKeys = require('./identity/subject-assertions').loadAssertionKeys({
    privateKeyPath: config.jwt.assertionPrivateKeyPath,
    publicKeyPath: config.jwt.assertionPublicKeyPath,
});
console.log('[Auth] ES256 assertion keypair loaded (kid ' + assertionKeys.kid + ')');

// Make keys available to route modules
app.locals.db = db;
app.locals.assertionKeys = assertionKeys;
app.locals.privateKey = privateKey;
// Network's own service tokens for its calls to Live, Media and Tools (identity/self-token.js).
const selfToken = require('./identity/self-token').createSelfTokens({ privateKey, issuer: config.jwt.issuer });
app.locals.selfToken = selfToken;
app.locals.publicKey = publicKey;
app.locals.config = config;
const publicProfiles = require('./profile/public').createPublicProfiles({
    db, selfToken,
    // A recent item's picture on the feed's own address (the same signature the feed's picture route checks).
    pictures: require('./feed/pictures').createPictures({ privateKey, baseUrl: config.baseUrl || config.jwt.issuer || 'https://openvibe.network' }),
    inventoryUrl: process.env.OV_INVENTORY_INTERNAL_URL || 'http://127.0.0.1:5030',
    questUrl: process.env.OV_QUEST_INTERNAL_URL || 'http://127.0.0.1:4980',
    playUrl: process.env.OV_PLAY_INTERNAL_URL || 'http://127.0.0.1:5040',
    liveUrl: config.services.live.internalUrl,
    communityUrl: process.env.OV_COMMUNITY_INTERNAL_URL || 'http://127.0.0.1:4200',
    spaceUrl: process.env.OV_SPACE_INTERNAL_URL || 'http://127.0.0.1:4940',
    // MediaHub's OpenVibe.Video read for a person's featured video (plan 196); unset = off.
    videoUrl: config.profile.featuredVideoUrl,
});

// Shared counters on Valkey when VALKEY_URL is set (ADR-035, plan T2): every process and host counts one
// actor together. Unset — or unreachable — the limits fall back to this process's own counters (never 500).
const valkey = config.valkey.url ? require('openvibe-sdk/valkey').createValkey({ url: config.valkey.url, prefix: config.valkey.prefix }) : null;
app.locals.valkey = valkey;

// Per-actor limits on API writes, by the person whose session makes them (server/auth/actor-limits.js; WS-R task 4).
app.use('/api/', require('./auth/actor-limits').createNetworkActorLimits({
    publicKey, issuer: config.jwt.issuer, registry: observability.registry,
    store: valkey ? require('openvibe-sdk/limits').createValkeyLimitStore(valkey) : null,
}));

// Provider secrets: environment first, database fallback (server/secrets.js). Names and sources only.
console.log(`[Secrets] ${await require('./secrets').summary(db)}`);

// ── Initialize Services ──────────────────────────────────────
const notificationService = new NotificationService(db);
const emailService = new EmailService(db);
await emailService.ready;   // its settings are read from the database before the first request
app.locals.notificationService = notificationService;
app.locals.emailService = emailService;
// The moderation audit log (ADR-022): staff actions every service reports, readable by staff.
const moderationAudit = require('./admin/moderation-audit').createModerationAudit(db);
// Developer projects' usage (WS-N task 4): the services' hourly rollups, per project and day.
const projectUsage = require('./developer/usage').createProjectUsage(db);
// Sharing (design 2026-11-06, SHARING-DESIGN-2026-11-06.md): Network's index of what is shared with
// whom, built from the share events, and the notifications that go with them (server/sharing/).
const sharing = {
    db, notifications: notificationService, config, privateKey, issuer: config.jwt.issuer,
};
eventsConsumer = await require('./notifications/events-consumer').createEventsConsumer({
    db, notifications: notificationService, secrets: config.eventsWebhookSecrets,
    discord: () => app.locals.discordService || null, moderationAudit, projectUsage,
    sharing: { apply: (event) => require('./sharing/events').applyShareEvent(sharing, event) },
    aiActivityEnabled: config.aiActivity.enabled,
});
console.log(`[Events consumer] ${eventsConsumer.enabled ? 'on' : 'off (NETWORK_EVENTS_SECRET unset)'}: POST /internal/events`);

// Discord bot service
const discordService = new DiscordService(db);
app.locals.discordService = discordService;
discordService.init().catch(err => console.error('[Discord] Init error:', err.message));

// requireAuth helper (needed by route factories)
const authRoutes = require('./auth/routes');
const jwt = require('jsonwebtoken');
// Sliding session guard (server/auth/session.js): renewable tokens are accepted and renewed.
const authCtx = () => ({ db, publicKey, config });
const requireAuth = require('./auth/session').makeRequireAuth(authCtx, authRoutes.signToken);
// Linked accounts (plan-restream-accounts-1220 B1): a person's streaming/outside connections, encrypted at rest,
// with per-site connections.use:<platform> grants. A valid Network service token authenticates the site half and a
// normal person session manages the owner half inside the router.
app.use('/api/v1/connections', rateLimit({ windowMs: 60_000, max: 120 }), require('./connections/connections').router({ requireAuth }));
// The extension's private-issuer Dock token, accepted only on the mounts that name a scope. Every
// other route keeps `requireAuth`, which refuses the different issuer.
const requireDock = (scope) => require('./auth/session').makeRequireAuth(authCtx, authRoutes.signToken, { dockScope: scope });
// Sign in on your phone (owner, 2026-11-04): off unless NETWORK_QR_SIGNIN says on. Mounted at
// /auth/qr (not /api/auth) because the phone's httpOnly ov_qr cookie has path /auth/qr.
const qrSignin = require('./auth/qr-signin').createQrSignin({
    db, config, privateKey, signToken: authRoutes.signToken, requireAuth, notifications: notificationService,
});
app.locals.qrSignin = qrSignin;
const qrPageSignin = require('./auth/qr-page-signin').createQrPageSignin({
    db, config, privateKey, signToken: authRoutes.signToken, requireAuth, notifications: notificationService,
});
// The moderation audit log for staff (staff.moderation.logs): server/admin/moderation-audit.js.
app.use('/api/v1/staff/moderation-audit', requireAuth, moderationAudit.router());
// The OpenVibe exit's abuse log, for staff who handle abuse only (server/link/exit.js staffRouter).
app.use('/api/v1/staff/exit-log', requireAuth, require('./link/exit').staffRouter());
// The shared composer (composer.prefs@1, composer.mention@1): a person's settings on every site, revision-checked,
// and the @ menu (people they follow first, then public people; OpenVibe Git repositories; first-party sites).
// Its 240-a-minute limit is the composer's own (/me/composer, /mentions): mounted on all of /api/v1 it counted every
// account read too, and an account page on a phone with many OpenVibe tabs open ran out (the owner, 2026-12-05).
const composerLimit = rateLimit({ windowMs: 60_000, max: 240 });
app.use(['/api/v1/me/composer', '/api/v1/mentions'], composerLimit);
app.use('/api/v1', require('./composer/routes').createRouter({ db, requireAuth, selfToken, config }));
// Sharing (design 2026-11-06): what is shared with this person, the share picker's suggestions and
// the @name check it uses (server/sharing/routes.js).
app.use('/api/v1', require('./sharing/routes').createSharingApi({ ...sharing, requireAuth }));
// OpenVibe Connect (Compute plan E7): the vault of a person's own app credentials, the catalogue and
// the gateway that acts in their apps with them. The Apps page and the MCP server are Network's own;
// the host connect.openvibe.network is the nginx vhost's business, not this file's.
const connectLimiter = require('./connect/limits').createLimiter({
    perMinute: Number(process.env.CONNECT_CALLS_PER_MINUTE) || undefined,
    dailyCap: Number(process.env.CONNECT_DAILY_CAP) || undefined,
});
// A resumed request with the same input digest gets its earlier, still fresh decision back (./connect/approvals.js).
// Off unless CONNECT_APPROVAL_RESUME=1.
const connectApprovalResume = process.env.CONNECT_APPROVAL_RESUME === '1';
const connectGateway = require('./connect/gateway').createGateway({ db, config, limiter: connectLimiter, approvalResume: connectApprovalResume });
app.locals.connectGateway = connectGateway;
app.use('/api/v1/connect', require('./connect/routes').createConnectRoutes({ db, config, requireAuth, gateway: connectGateway }));
// The public person-page tool of /mcp and /mcp/all, with that person's AI training switch (./connect/mcp.js).
const mcpPublicPage = (handle) => require('./connect/mcp').createPersonPage({ db, profiles: publicProfiles })(handle);
// The MCP server: https://connect.openvibe.network/mcp (streamable HTTP). One JSON-RPC call per request.
app.post('/mcp', rateLimit({ windowMs: 60_000, max: 600 }), require('./connect/mcp').createMcpHandler({
    db, config, gateway: connectGateway, publicKey, issuer: config.jwt.issuer,
    publicPage: mcpPublicPage,
    myTrust: async (subject) => {
        const signals = await require('./identity/trust').trustSignals(db, String(subject || ''));
        if (!signals) throw Object.assign(new Error('No trust signals are available for this account.'), { status: 404 });
        return signals;
    },
}));
// All of OpenVibe in two tools (plan §AD.26): https://connect.openvibe.network/mcp/all, search and execute over the
// person's own apps and OpenVibe's public MCP servers (CONNECT_MCP_ALL_SERVERS: prefix=url,…).
app.post('/mcp/all', rateLimit({ windowMs: 60_000, max: 300 }), require('./connect/mcp').createMcpHandler({
    codeMode: require('./connect/mcp-all').createCodeMode({
        servers: String(process.env.CONNECT_MCP_ALL_SERVERS || 'tools=https://openvibe.tools/mcp,design=https://openvibe.design/mcp,vision=https://openvibe.vision/mcp,media=https://openvibe.media/mcp/broadcasts,finance=https://openvibe.finance/mcp,bot=https://openvibe.bot/mcp,blog=https://openvibe.blog/mcp')
            .split(',').map((x) => { const [prefix, url] = x.split('='); return { prefix: String(prefix || '').trim(), url: String(url || '').trim() }; }),
        log: console,
        // OpenVibe Design and Vision as the person, for a caller with a grant in them (./connect/first-party.js).
        firstParty: require('./connect/first-party').createFirstParty({
            db, privateKey, issuer: config.jwt.issuer, approvals: require('./connect/approvals'), writeLog: connectGateway.writeLog, log: console,
            approvalResume: connectApprovalResume,
        }),
    }),
    db, config, gateway: connectGateway, publicKey, issuer: config.jwt.issuer,
    publicPage: mcpPublicPage,
    myTrust: async (subject) => {
        const signals = await require('./identity/trust').trustSignals(db, String(subject || ''));
        if (!signals) throw Object.assign(new Error('No trust signals are available for this account.'), { status: 404 });
        return signals;
    },
}));
// Staff capabilities and the staff list (WS-D task 4; services need network.staff.read).
app.use('/api/v1/staff', require('./admin/staff-api').createStaffApi({ db, requireAuth, guard: require('./identity/principals').guard }));
// Username history (WS-B task 6): who holds a name now, so sites redirect /@old → /@new and pick up a
// new name before they have seen it. Banned accounts and unknown names are 404.
app.get('/api/v1/users/names/:name', rateLimit({ windowMs: 60_000, max: 240 }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const rec = await require('./identity/usernames').lookup(db, req.params.name);
    if (!rec) return res.status(404).json({ error: 'not_found' });
    res.json(rec);
});
// The GitHub token (admin → Settings → GitHub, or GITHUB_TOKEN): owner-only admin, and Blog's changelog reads it.
app.use('/api/admin/integrations/github', requireAuth, require('./integrations/github').adminRouter(db));
app.get('/internal/integrations/github-token', require('./identity/principals').guard('network.integration.github.read'), require('./integrations/github').internalHandler(db));
// Platform blocks (WS-E task 5): a person's own list, and who blocked whom for Chat and Community
// (network.blocks.read, service token only). Every change is network.block.changed (server/identity/blocks.js).
app.use('/api/v1/me/blocks', rateLimit({ windowMs: 60_000, max: 60 }), require('./identity/blocks').userRouter(requireAuth));
// "Use my public posts for AI training" (Contracts 0.494.0): the person's own switch, on until they turn it off; every
// change queues network.ai_training.changed. Services holding network.ai_training.read ask POST /internal/ai-training/check.
app.use('/api/v1/me/ai-training', rateLimit({ windowMs: 60_000, max: 60 }), require('./identity/ai-training').userRouter(requireAuth));
app.use('/api/v1/me/emails', rateLimit({ windowMs: 60_000, max: 30 }), require('./identity/emails').meRouter({ requireAuth }));
app.use('/api/v1/identity/emails/verified-check', rateLimit({ windowMs: 60_000, max: 120 }), require('./identity/emails').verifiedCheckRouter(require('./identity/principals')));
// Privacy-limited age and abuse signals: the /me route accepts its own account or guest token, while service reads need
// identity.trust.read. Both responses are private and no-store.
app.use('/api/v1/me/trust', rateLimit({ windowMs: 60_000, max: 30 }), require('./identity/trust-routes').meRouter());
app.use('/api/v1/trust', rateLimit({ windowMs: 60_000, max: 60 }), require('./identity/trust-routes').serviceRouter(require('./identity/principals')));
// The Exchange remake's uncensored tier: the account's own 18+ confirmation (server/identity/adult.js). AI reads it
// through /internal/identity/adult; this is the person's side, on the account hub (/my, Content).
app.use('/api/v1/me/adult', rateLimit({ windowMs: 60_000, max: 20 }), require('./identity/adult').userRouter({ requireAuth }));
// One-time confirmations (12-12, openvibe-shared ov-gate.js): 18+ (the flag above) and every other kind a site asks once
// (flashing lights, graphic, a site's own), read and kept with the navbar's token from every OpenVibe site.
app.use('/api/v1/me/confirmations', rateLimit({ windowMs: 60_000, max: 60 }), require('./identity/confirmations').router({ requireAuth }));
// Mod principals (roadmap WS-M task 3, ADR-013): the runtime that installs a mod registers mod:<mod_id> and changes
// its grants (mods.grant.manage, service token only); staff (staff.games.manage) from /api/admin/mods.
{
    const modRouters = require('./identity/mod-principals').routers({
        guard: require('./identity/principals').guard('mods.grant.manage'), requireAuth, staffClaims: require('./auth/staff-claims').staffClaims,
    });
    require('./identity/mod-principals').ensureSchema(db);
    app.use('/internal/mods', modRouters.internal);
    app.use('/api/admin/mods', modRouters.admin);
}
// Account export and deletion (roadmap WS-B task 7, ADR-033): the person's export job and scheduled deletion;
// services push export parts and confirm deletions with service tokens; staff (staff.users.manage) see what is
// outstanding. Archives live under the data directory for 7 days.
const ACCOUNT_EXPORT_DIR = path.join(path.resolve(config.dataDir), 'account-exports');
const notifyAccountData = async (userId, n) => await notificationService.create({ user_id: userId, type: 'GENERIC', category: 'system', service: 'network', url: 'https://openvibe.network/my#accounts', ...n });
{
    const accountData = require('./identity/account-data');
    await accountData.ensureSchema(db);
    const guard = require('./identity/principals').guard;
    const dataRouters = accountData.routers({
        requireAuth, staffClaims: require('./auth/staff-claims').staffClaims, dir: ACCOUNT_EXPORT_DIR, notify: notifyAccountData,
        emailService, baseUrl: config.baseUrl,
        contributeGuard: guard('network.account.export.contribute'), confirmGuard: guard('network.account.deletion.confirm'),
    });
    // The deletion banner on every Network page reads GET /deletion once per page; it is a read-only, signed-in
    // question and must not use up the 20-a-minute budget that the export/deletion writes need (a person who
    // navigates 20 pages would otherwise be unable to schedule or keep the account).
    app.use('/api/v1/account', rateLimit({
        windowMs: 60_000, max: 20,
        skip: (req) => req.method === 'GET' && req.path === '/deletion',
    }), dataRouters.me);
    app.use('/internal', dataRouters.internal);
    app.use('/api/admin/account-deletions', dataRouters.admin);
}
// The node registry (WS-X1, ADR-034 §12): public list for the geo API; Host reports its inventory's machines; services
// holding network.registry.read read the same list uncached at GET /internal/links.
{
    const { guard } = require('./identity/principals');
    const nodeRouters = require('./registry/nodes').routers({ guard: guard('network.link.report'), readGuard: guard('network.registry.read') });
    app.use('/api/v1/links', nodeRouters.pub);
    app.use('/internal/links', nodeRouters.internal);
}
// The resource registry (plan T2, docs/t2-resource-registry.md): node and provider offers. The public list leaves
// capacity out; the report and the full internal read take network.resource.report. The amended ADR-048 moved the
// public routes off /api/v1/resources (now Network's resource index, below) to /api/v1/offers.
{
    const { guard: capGuard, guardAny } = require('./identity/principals');
    const offerRouters = require('./registry/offers').routers({
        guard: capGuard('network.resource.report'),
        readGuard: guardAny(['network.resource.report', 'network.registry.read']),
    });
    app.use('/api/v1/offers', offerRouters.pub);
    app.use('/internal/resources', offerRouters.internal);
}
// Community AI offers (the design's "Offer to the network"; plan E4): Bot reports each machine's models, hours,
// concurrency, credit price and audience; AI reads them whole to place only opted-in requests after verification.
// Private by construction: no public route, owner required, network.registry.read to read, network.resource.report to write.
{
    const { guard } = require('./identity/principals');
    app.use('/internal/ai/offers', require('./registry/ai-offers').routers({
        guard: guard('network.resource.report'),
        readGuard: guard('network.registry.read'),
    }).internal);
}
// Network's authority resource index (ADR-048 section 3, capability network.resource.read): common.resource-summary@1
// pages of the resources Network owns (projects, apps, node principals) for OpenVibe.Services' fan-out.
{
    app.use('/api/v1/resources', require('./registry/resource-index').router({ guard: require('./identity/principals').guard('network.resource.read') }));
}
// Service instances (plan T2, docs/t2-cells-and-node-principal.md section 4.1): Host reports what runs on its machines
// with network.link.report. Mounted before /internal/registry so the cells read does not swallow the report path.
{
    const instanceRouters = require('./registry/instances').routers({ guard: require('./identity/principals').guard('network.link.report') });
    app.use('/internal/registry/instances', instanceRouters.internal);
}
// Cells and node principals (plan T2, docs/t2-resource-registry.md section 9): the public cell list; a cell's nodes,
// instances and offers for services holding network.registry.read.
{
    const cellRouters = require('./registry/cells').routers({ readGuard: require('./identity/principals').guard('network.registry.read') });
    app.use('/api/v1/cells', cellRouters.pub);
    app.use('/internal/registry', cellRouters.internal);
}
// Pairing a person's machine (plan T2, docs/t2-cells-and-node-principal.md section 4.2): a service holding
// network.link.manage mints one-time codes and reads or revokes the principals it paired; the machine redeems its code
// with no other credential, so the redeem route has its own tight rate limit.
{
    const pairingRouters = require('./registry/link-principals').routers({ guard: require('./identity/principals').guard('network.link.manage') });
    app.use('/api/v1/link-pairing', rateLimit({ windowMs: 60_000, max: 10 }), pairingRouters.pairing);
    app.use('/internal', pairingRouters.internal);
    // The person's own machines (slice N5): list and revoke, session only, same limit as /api/v1/me/blocks.
    app.use('/api/v1/me/nodes', rateLimit({ windowMs: 60_000, max: 60 }), require('./registry/link-principals').userRouter(requireAuth));
    // The machine itself (slice N4c): its own capabilities and credential, resolved from its node token alone.
    app.use('/api/v1/link/self', require('./identity/principals').guard('network.link.self.manage'), require('./registry/link-principals').selfRouter());
    const sendRelay = require('./link/send-relay').router({
        nodeGuard: require('./identity/principals').guard('network.link.self.manage'), requireAuth, db,
    });
    app.use('/api/v1/link/self/send', rateLimit({ windowMs: 60_000, max: 300 }), sendRelay.self);
    app.use('/api/v1/me/nodes/send-keys', rateLimit({ windowMs: 60_000, max: 60 }), sendRelay.keys);
    app.use('/api/v1/me/nodes/send', rateLimit({ windowMs: 60_000, max: 300 }), sendRelay.web);
    const access = require('./link/access').routers({ requireAuth,
        nodeGuard: require('./identity/principals').guard('network.link.access.request'),
        relayGuard: require('./identity/principals').guard('network.agents.relay') });
    app.use('/api/v1/link/self', rateLimit({ windowMs: 60_000, max: 60 }), access.self);
    app.use('/api/v1/me/nodes', rateLimit({ windowMs: 60_000, max: 60 }), access.user);
    app.use('/internal/link-access', access.internal);
    const agents = require('./link/agents').routers({ requireAuth,
        registerGuard: require('./identity/principals').guardAny(['network.agents.register', 'network.link.self.manage']),
        resultGuard: require('./identity/principals').guardAny(['network.agents.relay', 'network.agents.register']),
        bot: require('./registry/machines').createBotClient({ baseUrl: config.services.bot.internalUrl, privateKey, issuer: config.jwt.issuer }),
        config, privateKey, issuer: config.jwt.issuer });
    app.use('/api/v1/agents', rateLimit({ windowMs: 60_000, max: 600 }), agents.results);
    app.use('/api/v1/agents', rateLimit({ windowMs: 60_000, max: 600 }), agents.relay);
    app.use('/api/v1/me', rateLimit({ windowMs: 60_000, max: 120 }), agents.me);
}
// The machines hub (plan L34, step M2): a person's machines on openvibe.link/machines. Bot stays the registry
// underneath; Network fronts it and calls it as the person, so Bot checks the machine is that person's own.
// The internal route is Bot's report of a machine's state (network.link.manage, the capability it already holds).
{
    const machines = require('./registry/machines');
    const bot = machines.createBotClient({ baseUrl: config.services.bot.internalUrl, privateKey, issuer: config.jwt.issuer });
    // Same-owner machine pools (bot.machine-pool@1): the owner proposes and stops them; each machine announces, approves,
    // renews and leaves with its own node token. /api/v1/link/self's guard above checks that token for the machine routes.
    const poolRouters = require('./registry/machine-pools').routers({ bot, requireAuth });
    app.use('/api/v1/machine-pools', rateLimit({ windowMs: 60_000, max: 60 }), poolRouters.user);
    app.use('/api/v1/link/self/pools', poolRouters.self);
    const machineRouters = machines.routers({ bot, requireAuth, publicKey, issuer: config.jwt.issuer });
    app.use('/api/v1/machines', rateLimit({ windowMs: 60_000, max: 60 }), machineRouters.hub);
// Whose machines run a person's work (12-13): official only until they choose community machines too; kept by Run.
app.use('/api/v1/me/placement', rateLimit({ windowMs: 60_000, max: 30 }), requireAuth, require('./registry/placement').placementRouter({ config }));
    app.use('/api/v1/link/compute', rateLimit({ windowMs: 60_000, max: 60 }), machineRouters.compute);
    const machineInternal = machines.internalRouters({ guard: require('./identity/principals').guard('network.link.manage') });
    app.use('/internal', machineInternal.internal);
}
app.get('/internal/blocks', require('./identity/principals').guard('network.blocks.read'), require('./identity/blocks').internalHandler(db));
app.post('/internal/ai-training/check', require('./identity/principals').guard('network.ai_training.read'), require('./identity/ai-training').internalHandler(db));
// The person's mutual friends as subjects only (network.friend-subjects@1, Contracts 0.431.0): a service
// holding network.friends.read (Chat's contacts) asks for the person it is acting for.
app.get('/internal/friends', require('./identity/principals').guard('network.friends.read'), require('./identity/friends').internalHandler(db));
// Setup done by your agent (plan §AB.44): OpenVibe.Actor saves the key(s) of the one Setup row a live grant names, once.
app.post('/internal/setup/grants/:id/save', require('./identity/principals').guard('network.setup.grant.save'),
    ...createAdminRoutes.setupGrantsOf(db, notificationService).internalHandler());
// Platform mutes and friendships (ask 287): a person's own lists and the changes the card's
// actions make. Services read them through the internal routes once Contracts names their
// capabilities; until then the person's own routes are the complete surface.
app.use('/api/v1/me/mutes', rateLimit({ windowMs: 60_000, max: 60 }), require('./identity/mutes').userRouter(requireAuth));
app.use('/api/v1/me/friends', rateLimit({ windowMs: 60_000, max: 60 }), require('./identity/friends').userRouter(requireAuth));
// User reports (ask 287): a signed-in person files about another person; staff holding
// staff.moderation.logs read the queue. The capability check lives in the staff router.
app.use('/api/v1/me/reports', rateLimit({ windowMs: 60_000, max: 30 }), require('./identity/user-reports').userRouter(requireAuth));
app.use('/api/v1/staff/user-reports', rateLimit({ windowMs: 60_000, max: 60 }), requireAuth, require('./identity/user-reports').staffRouter());
// Their public transparency counts (plan 110): per finished month, small counts hidden, no case details.
// Off unless NETWORK_REPORT_TRANSPARENCY is on; off means the route is not mounted.
if (require('./identity/report-transparency').isEnabled()) {
    app.use('/api/v1/transparency/reports', rateLimit({ windowMs: 60_000, max: 60 }), require('./identity/report-transparency').router());
}
// Proof that a person holds a domain, for a private network on it (plan 167): a one-time value, a TXT record at
// _openvibe.<domain>, the verified domain kept. Nothing uses it yet. Off unless NETWORK_MESH_DOMAINS is on.
if (require('./link/mesh-domains').isEnabled()) {
    app.use('/api/v1/mesh/domains', rateLimit({ windowMs: 60_000, max: 30 }), require('./link/mesh-domains').router(requireAuth));
    // A name for a paired machine under a verified domain (<machine>.<domain>), stored as a proposal only: nothing
    // is published. Bot, asked as the person, says the machine is theirs.
    app.use('/api/v1/mesh/names', rateLimit({ windowMs: 60_000, max: 30 }), require('./link/mesh-names').router(requireAuth,
        { bot: require('./registry/machines').createBotClient({ baseUrl: config.services.bot.internalUrl, privateKey, issuer: config.jwt.issuer }) }));
}
// Routes (plan routes 12-22, R2): where OpenVibe's outgoing connections leave from, one admin setting for every site
// (server/link/routing.js). Off unless NETWORK_ROUTES is on; off means nothing is mounted.
if (require('./link/routing').isEnabled()) {
    const routeRouters = require('./link/routing').routers({ requireAuth });
    app.use('/api/v1/routes', rateLimit({ windowMs: 60_000, max: 600 }), routeRouters.api);
    app.use(['/api/v1/admin/routes', '/api/v1/admin/route-locations'], rateLimit({ windowMs: 60_000, max: 60 }));
    app.use('/api/v1/admin', routeRouters.admin);
    // A person's switch for their own machines (plan routes R5, server/link/routing-admin.js).
    app.use('/api/v1/me/route-sharing', rateLimit({ windowMs: 60_000, max: 60 }), routeRouters.me);
}
// The follow graph (WS-E task 4, ADR-030): public counts, a person's own follows, and who follows a target
// (its owner, or network.follows.read, service token only). Every change is network.follow.* (server/identity/follows.js).
{
    const followRouters = require('./identity/follows').routers({ requireAuth, followsGuard: require('./identity/principals').guard('network.follows.read') });
    app.use('/api/v1/me/follows', rateLimit({ windowMs: 60_000, max: 120 }), followRouters.me);
    app.use('/api/v1/follows', rateLimit({ windowMs: 60_000, max: 300 }), followRouters.pub);
    // Your account home's "Now" (L43): the people you follow who are live, from Live's public list (held 10 s).
    app.use('/api/v1/me/live-follows', rateLimit({ windowMs: 60_000, max: 60 }), require('./today/live-follows').router({ requireAuth, liveUrl: config.services.live.internalUrl }));
    // Saved, across the network (plan 10.1): every site's Save button, through /api/frame/saved/… from other sites.
    app.use('/api/v1/me/saved', rateLimit({ windowMs: 60_000, max: 120 }), require('./saved/routes').router({ requireAuth }));
    // Your account home's Receipts card (Seven Domains R2 item 13): Mail's receipt summaries, read with the person's
    // own token. Mail is the authority on the mailbox and on the Inbox AI opt-in.
    app.use('/api/v1/me/receipts', rateLimit({ windowMs: 60_000, max: 60 }), require('./today/receipts').router({ requireAuth, mailUrl: config.services.mail.internalUrl }));
    // ADR-030 step 4: products record follows on a person's behalf (network.follows.write, service token only).
    app.use('/internal/follows', require('./identity/principals').guard('network.follows.write'), followRouters.internal);
    // A follow that starts notifies the followed person (FOLLOW), in the follow's transaction.
    require('./identity/follows').setNotifier(require('./notifications/follow-notify').followNotifier(notificationService));
}
// Presence (plan 2026-10-22 track X item 9; Contracts 0.318.0): the person's chosen online status, the
// heartbeat from any open tab and the public view read by the people they follow or are friends with. Chat and the
// navbar read /api/v1/presence; Chat may read /internal/presence with network.presence.read.
{
    const presence = require('./presence').createPresence({
        db, requireAuth, guard: require('./identity/principals').guard, config,
    });
    app.use('/api/v1/me/presence', rateLimit({ windowMs: 60_000, max: 240 }), requireAuth, presence.me);
    app.use('/api/v1/presence', rateLimit({ windowMs: 60_000, max: 600 }), requireAuth, presence.pub);
    app.use('/internal/presence', require('./identity/principals').guard('network.presence.read'), presence.internal);
    presence.start();
}
// Realtime tickets (WS-E task 3, WS-F task 1; ADR-005 amendment 2): the notification badge on any site opens
// OpenVibe.Events' /realtime/stream as the signed-in person with a two-minute, single-use ticket
// (server/auth/realtime-ticket.js). REALTIME_TICKETS=off answers 503 and every badge stays on polling.
app.use('/api/v1/realtime', rateLimit({ windowMs: 60_000, max: 60 }), require('./auth/realtime-ticket').router({
    db, requireAuth: requireDock('activity'), privateKey, issuer: config.jwt.issuer, streamUrl: process.env.OV_EVENTS_PUBLIC_URL,
}));
// One-time cross-site sign-in handoff tickets (server/auth/handoff.js): a source site mints a
// 60 s ticket for one destination client, the destination redeems it for an authorization code.
// Plain user sessions only (never a dock-scoped grant): a ticket signs a browser in.
app.use('/api/v1/handoff', rateLimit({ windowMs: 60_000, max: 60 }), require('./auth/handoff').router({
    db, requireAuth,
}));

// ── Routes ───────────────────────────────────────────────────
// Public key endpoint (services fetch this to verify JWTs).
// Serves BOTH the standard JWKS `keys` array (RFC 7517 — Media and other
// spec-compliant consumers) and the legacy `public_key` PEM shape that the
// inherited service clients read.
// Ecosystem registry: services, capabilities, namespaces and contracts from openvibe-contracts, with polled health.
// Loopback addresses: the built-in ports, overridden by OV_<ID>_INTERNAL_URL (loopback URLs only).
const ecosystemInternal = require('./registry/ecosystem').internalFromEnv(process.env);
if (ecosystemInternal.ignored.length) console.warn(`[Registry] ignored (not a loopback URL): ${ecosystemInternal.ignored.join(', ')}`);
require('./dnsaid').mountDnsAidRegistry(app, process.env.NETWORK_DNSAID_REGISTRY_JSON);
const ecosystem = require('./registry/ecosystem').createEcosystemRegistry({ issuer: config.jwt.issuer, internalOverrides: ecosystemInternal.overrides });
// Production drift: each running service's deployed commit against its repository's main (WS-S task 7).
const deployDrift = require('./registry/deploy-drift').createDeployDrift({
    services: () => ecosystem.releases().services.filter((r) => r.release).map((r) => ({ id: r.id, release: r.release, repository: ((require('openvibe-contracts').services.manifests.find((m) => m.id === r.id)) || {}).repository })),
    token: async () => process.env.GITHUB_TOKEN || await require('./integrations/github').tokenOf(db) || '',
});
deployDrift.start();
app.use(ecosystem.router());
ecosystem.start();
// The released libraries' latest published tags (not the versions Network installs) for the registry.
const libraryTags = require('./registry/library-tags').createLibraryTags({ onUpdate: require('./registry/exposure').setLibraryReleases, token: async () => await require('./integrations/github').tokenOf(db) });
libraryTags.start();
// Operator status: GET /status (server-rendered, noindex), /api/v1/status, /api/v1/status/slo.
// Creator analytics (WS-E task 6): from live.stream.ended, counts only; the full figures for the creator or
// network.analytics.creator.read (Live's dashboards).
app.use('/api/v1/creators', rateLimit({ windowMs: 60_000, max: 300 }), require('./analytics/creators').router({ fullGuard: require('./identity/principals').guard('network.analytics.creator.read') }));
// Incidents and maintenance (WS-N task 12): public list; staff admins or network.status.incident (ovhost) write.
app.use('/api/v1/status/incidents', rateLimit({ windowMs: 60_000, max: 120 }), require('./status/incidents').router({ requireAuth, incidentGuard: require('./identity/principals').guard('network.status.incident') }));
app.use(require('./status/routes').createStatusRoutes({ ecosystem, release }));
// Open stats (owner, 2026-10-27): every OpenVibe site's numbers, public — /stats, /api/v1/stats, /api/v1/stats/pageviews.csv.
const openStats = require('./stats/open').createOpenStats({
    db, selfToken, release, statusRows: () => require('./status/routes').rows(ecosystem),
    prometheusUrl: config.prometheusUrl || process.env.PROMETHEUS_URL, liveUrl: process.env.OV_LIVE_INTERNAL_URL,
});
// The front door's five things people do now (plan L43): Report's public popularity answer, held five minutes, and
// the person's own "Try next" from Report's aggregate co-usage. The fixed starter list is the floor only when Report
// does not answer, and every answer says which it is.
const homePopularity = require('./home/popular').createHomePopularity({
    reportUrl: process.env.OV_REPORT_INTERNAL_URL || (config.nodeEnv === 'test' ? '' : (config.services.report && config.services.report.internalUrl) || 'http://127.0.0.1:5080'),
    limit: 5,
});
require('./home/popular').configure(homePopularity);
homePopularity.refresh().catch(() => {});   // floating-ok: the first reader gets the floor, the next the numbers
const tryNext = require('./home/try-next').createTryNext({ db, popularity: homePopularity });
// The Node's own front door on its own subdomain (openvibe.link): the Host header decides. It mounts
// before the agent layer, so the Node's page is not answered by Network's home renderer.
app.use(require('./link/routes').createLinkRoutes({ release: release.release, db, config, publicKey }));
// The retired Node host must leave before the agent layer answers '/' with Network's public home.
app.get('/', (req, res, next) => {
    if (getRequestHost(req) === 'node.openvibe.network') return res.redirect(302, 'https://openvibe.link/machines');
    return next();
});
// The MCP notes as Markdown for agents that do not parse JSON-RPC descriptions (UI note #2446).
app.get('/.well-known/mcp.md', (_req, res) => res.type('text/markdown').set('Cache-Control', 'public, max-age=3600').send([
    '# OpenVibe MCP',
    '',
    'OpenVibe Connect exposes MCP over streamable HTTP at https://connect.openvibe.network/mcp.',
    'Create a key at https://connect.openvibe.network/ and point an MCP client (Claude Code, Codex, Cursor) at that URL.',
    '',
    'All of OpenVibe is also available in two tools at https://connect.openvibe.network/mcp/all: search and execute.',
].join('\n')));
// /auth.md is its own document, not a page twin: registered before the agent layer, whose
// Markdown middleware would otherwise intercept it and 404 (review round on #1556).
require('./auth/oidc').mountAuthMd(app);
// Search for agents (plan-agent-web item 04): Network's cross-site GET|QUERY /.well-known/search, answering
// Markdown passages from OpenVibe.Search's fabric (network,web by default; site= narrows; public only anonymously).
app.use(require('./search-facade').searchFacade({ config, log: console }));
// The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json, and the public pages as Markdown twins. It
// answers their HTML as well, with the discovery tags in the head, so it mounts before the routes for those pages.
// A person whose AI training switch is off gets noai, noimageai and ai-train=no on /@name, any Markdown copy of it and its
// JSON reads; before the agent layer, which sets its own Content-Signal on a copy.
app.use(require('./identity/ai-training').profileSignals(db));
// One daily snapshot for /ai, its automatic Markdown twin and the feed highlight.
const aiDay = require('./ai-activity-page').createDay({ aiUrl: config.services.ai.internalUrl });
require('openvibe-shared/agent-layer').mount(app, {
    descriptor: require('./agent-descriptor'),
    render: require('./agent-pages').createAgentPages({ openStats, release }).renderPublicPage,
});
// Hosted agent generators (plan-agent-web item 17): POST a descriptor to /api/v1/agent/generate and get the
// well-known files for that site back — rate-limited like the other public API surfaces.
app.use(agentGenerate.MOUNT, rateLimit({ windowMs: 60_000, max: 120 }), agentGenerate.router());
app.use(openStats.router);
// The signed-out front door's list (public, aggregate, five-minute cache) and the signed-in person's own Try next
// (private, no-store, computed from their own history plus Report's aggregate pairs). Neither names another person.
app.get('/api/v1/home/popular', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300').set('Access-Control-Allow-Origin', '*').json(homePopularity.view());
});
// A person's standing (12-11; the owner: "detect if someone's a more active user … give them higher limits … and also
// other abuse prevention"): their level, why, and what raises it. Their session token carries the level (stn) for every
// site; this says it in words.
const standing = require('./identity/standing').createStanding({ db });
require('./identity/standing').setShared(standing);
// in_force is the level the session's signed token carries (what sites enforce); the fresh level reaches it on renewal.
app.get('/api/v1/me/standing', rateLimit({ windowMs: 60_000, max: 30 }), requireAuth, require('./identity/standing').meStandingRoute({ db, standing }));
app.get('/api/v1/me/try-next', rateLimit({ windowMs: 60_000, max: 60 }), requireAuth, async (req, res) => {
    if (!req.user || req.user.is_anon) return res.status(403).json({ error: 'Sign in to get Try next' });
    const limit = Math.min(10, Math.max(1, parseInt(req.query.limit, 10) || 3));
    try {
        res.set('Cache-Control', 'private, no-store').json(await tryNext.forPerson({ userId: req.user.id, limit }));
    } catch (err) {
        res.status(503).json({ error: 'Try next is unavailable right now' });
    }
});
// OpenVibeBot (Sources' crawler, ADR 0007): the page its user agent links to, and the same facts as /bot.json.
app.use(require('./bot/page').createBotPage({ release }));
// What shipped network-wide: the changelog proxy every site's widget reads, and /updates.
// Our own links to OpenVibe's places elsewhere, each with its own preview picture: /go/twitch, /go/discord …
app.use(require('./go/links').createGoLinks().router);
app.use(require('./updates/routes').createUpdatesRoutes({ blogUrl: process.env.OV_BLOG_INTERNAL_URL || 'http://127.0.0.1:4810', release }).router);

app.get('/api/.well-known/jwks', (_req, res) => {
    // Without key files the ephemeral HS256 "key pair" is one shared secret: publishing it would let
    // anyone sign sessions. Only a real public key is ever served.
    if (privateKey === publicKey || !String(publicKey).includes('BEGIN')) return res.json({ algorithm: 'HS256', keys: [] });
    const out = { public_key: publicKey, algorithm: 'RS256' };
    const keys = [];
    if (publicKey.includes('BEGIN')) {
        try {
            const jwk = require('crypto').createPublicKey(publicKey).export({ format: 'jwk' });
            keys.push({ ...jwk, use: 'sig', alg: 'RS256', kid: 'ov-network-1' });
        } catch { /* legacy shape still served */ }
    }
    // The subject-assertion key (ES256): Billing and Tips verify a subject assertion with it.
    // It is a public key, like the RS256 one, and it never signs anything else.
    try {
        keys.push(require('./identity/subject-assertions').assertionJwk(app.locals.assertionKeys.publicKey));
    } catch { /* the assertion key is not loaded */ }
    if (keys.length) out.keys = keys;
    res.json(out);
});

// Health check
app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'openvibe-network', version: '1.0.0' });
});

// Readiness: named checks with status, latency and checked_at; 503 only when a required one fails.
{
    const ready = observability.createNetworkReadiness({
        db, release: release.release, ecosystem, discordService,
        analyticsCheck: collectorReadinessCheck({ collector: analyticsCollector, config }),
        getKeys: () => ({ privateKey: app.locals.privateKey, publicKey: app.locals.publicKey }),
    });
    app.get('/api/ready', ready.handler);
}

// Brand info (used by all frontends for consistent URLs/names)
app.get('/api/brand', (_req, res) => res.json(BRAND));

// Auth routes (SSO provider)
app.use('/api/auth', authRoutes);
// The shared person card's address (openvibe-shared user-card.js asks /api/users/:id/card on every site).
app.get('/api/users/:id/card', rateLimit({ windowMs: 60_000, max: 240 }), authRoutes.cardAlias);
// Plan §Z.2: who is looking, for apps (the same model as the shared navbar's OV.viewer()).
app.get('/api/v1/viewer', rateLimit({ windowMs: 60_000, max: 240 }), authRoutes.viewerHandler);

// Sign in on your phone (server/auth/qr-signin.js): mounted only when NETWORK_QR_SIGNIN is on. Its
// per-address limit is the auth limiter's shape (30 failures / 15 min); successful polls do not spend it.
if (qrSignin.enabled) {
    app.use('/auth/qr/', rateLimit({ windowMs: 15 * 60_000, max: 30, skipSuccessfulRequests: true }));
    // The sign-in page's code (server/auth/qr-page-signin.js), its own switch on top of this one.
    if (qrPageSignin.enabled) app.use('/auth/qr/page', qrPageSignin.router);
    app.use('/auth/qr', qrSignin.router);
    app.get(['/q', '/q/'], qrSignin.page);
}

// Email verification (status / resend / consume)
app.use('/api/auth', require('./auth/email-verify').routes(requireAuth));

// Sign in with anything (plan §AB.20): one provider layer for Google, Discord, Steam, Twitch, GitHub, Apple,
// Microsoft, Kick, X, Roblox and Facebook. GET /api/auth/connect lists what is switched on; /connect/:id starts a
// sign-in (no session) or a link (mode=link, session); /connect/:id/callback is the provider's answer. The old
// /api/auth/discord/link and /api/auth/discord/callback keep working as aliases of the Discord flow, and
// /api/auth/discord/status is kept for the account page's existing calls.
{
    const signIn = require('./auth/providers/routes').createRouter({
        requireAuth, signToken: authRoutes.signToken, config,
    });
    app.locals.signIn = signIn;
    app.use('/api/auth/connect', signIn.router);
    // The old Discord paths (an app registration and the account page already point at them): the same two flows under
    // their old names, /link needing the session it always needed. Their callback path is the one the old app lists.
    app.use('/api/auth/discord', signIn.discordAlias);
}
app.use('/chat-apps', require('./chat-apps/links').pageRouter(requireAuth));
// The account page's chat-app list and removal (the person's own links; no token is returned).
app.use('/api/v1/me/chat-apps', rateLimit({ windowMs: 60_000, max: 60 }), require('./chat-apps/links').userRouter(requireAuth));
// Linked Services by a one-time code: a profile elsewhere, proved by a code on it; never a way in (server/identity/code-links.js).
app.use('/api/v1/me/code-links', rateLimit({ windowMs: 60_000, max: 60 }), require('./identity/code-links').router({ requireAuth }));

// OAuth2 authorization endpoints (token issuance counted by grant type: server/observability.js).
// The app limit is per address AND client (server/auth/oauth-limit.js); nginx keeps its own per-address zone.
app.use(['/oauth/authorize', '/oauth/token', '/oauth/revoke'], require('./auth/oauth-limit').createOAuthLimiter());
app.use('/oauth/token', observability.tokenEndpointMetrics);
app.use('/oauth', require('./auth/oauth-routes'));

// Theme API
app.use('/api/themes', require('./themes/routes'));

// OpenCoins wallet API (user-facing, Bearer JWT)
app.use('/api/coins', createCoinsRoutes(db, requireAuth));
// The menu's AI plans: the person's coding agents' plan windows, from OpenVibe.Codes (server/usage/routes.js).
app.use('/api/me/usage', require('./usage/routes')(requireAuth));
// The service worker's kill switch (server/sw/config.js): every site's worker asks it.
app.use('/api/v1/sw-config', require('./sw/config').createSwConfigRoutes());
app.use('/api/v1/levels', require('./levels/routes').publicRouter({ db, requireAuth }));
app.use('/api/v1/me/levels', require('./levels/routes').settingsRouter({ db, requireAuth }));
// The wallet's own API (MONEY.md D12): the person's Balance and Vibes through Billing, their activity, the projects
// they administer, and the Vibes Pay charge the pay sheet shows. Bearer person tokens; see server/wallet/routes.js.
app.use('/api/wallet', rateLimit({ windowMs: 60_000, max: 120 }), createWalletRoutes(db, requireAuth, { selfToken }));
// Versioned user modules: portable per-person preferences and summaries (server/identity/modules.js).
app.use('/api/modules', require('./identity/modules').userRouter(requireAuth));

// Developer projects, apps, credentials, grants and quotas (server/developer, ADR-014). Bearer user
// tokens only.
app.use('/api/v1/projects', rateLimit({ windowMs: 60_000, max: 60 }), require('./developer/routes').router());
// The owner's confirmation inbox (plan T2 WS-Z2 slice 4, server/developer/confirmations.js): the same Bearer-only rules.
app.use('/api/v1/confirmations', rateLimit({ windowMs: 60_000, max: 60 }), require('./developer/confirmations').router());
// Their network.app.* / credential / grant events go to OpenVibe.Events through an outbox when
// OV_EVENTS_INTERNAL_URL is set (server/developer/event-relay.js); off otherwise.
await require('./developer/event-relay').startRelay(db, { eventsUrl: config.eventsInternalUrl, privateKey, issuer: config.jwt.issuer });
require('./registry/machines').resumeOwed(db);   // machine events an earlier process could not write before it stopped
// network.user.updated (WS-B task 2): profile, role and ban changes, recorded by triggers on users and relayed
// through the same outbox (server/identity/profile-events.js).
await require('./identity/profile-events').start(db);
// network.identity.linked_person.changed: a linked account's shown answer changed (server/identity/linked-people.js).
require('./identity/linked-people').start(db);
require('./identity/grants-admin').start(db);
// Pending confirmations past expires_at are recorded expired every minute (reads report them expired before that).
require('./developer/confirmations').setNotifier(notificationService);
require('./developer/confirmations').start(db);
// The Action Center (plan 2026-10-28 §3.10, server/actions): the person's agent work from Actor, Codes and AI and their
// pending confirmations, in five buckets, for the ✦ beside the bell on every site.
let feedApi = null;
// How many people are here now and today: one reading a minute for the footer, the menu's Today and the feed's cards.
const peopleCounts = require('./frame/people-counts').createPeopleCounts({ db, seen: require('./frame/seen') });
let termDiscovery = null;
{
    // The queue's sources (server/actions/sources.js): the four built in, plus any typed in OV_ACTIONS_SOURCES (empty by
    // default), each checked against openvibe-contracts; the built-ins keep their own URLs below.
    const actionSources = require('./actions/sources').sourcesFrom(process.env);
    const actions = require('./actions').createActions({ db, selfToken, sources: actionSources.sources, refused: actionSources.refused, urls: {
        ...actionSources.urls,
        actor: process.env.OV_ACTOR_INTERNAL_URL || 'http://127.0.0.1:4950',
        codes: process.env.OV_CODES_INTERNAL_URL || 'http://127.0.0.1:4900',
        ai: process.env.OV_AI_INTERNAL_URL || 'http://127.0.0.1:4700',
        domains: process.env.OV_DOMAINS_INTERNAL_URL || 'http://127.0.0.1:5070',
    } });
    app.use('/api/v1/me/actions', rateLimit({ windowMs: 60_000, max: 120 }), require('./actions').router({ actions, requireAuth, requireDock }));
    // The Dock's state (the Dock plan 2026-10-30, K-D1, server/dock): one row per person, so the little floating
    // surface every OpenVibe site draws follows them across every domain (localStorage is per site). Its counts are
    // the Action Center's own, so a page view never fans out further than the aggregator's 10 s cache already does.
    const dock = require('./dock').createDock({ db, actions, notifications: notificationService });
    app.use('/api/v1/me/dock', require('./dock').router({ dock, requireAuth: requireDock('dock') }));
    // The menu's "Choose your feeds" (2026-11-07): the sites' menu cards a person chose, in their order, follow them
    // across every site (localStorage is per site). Stored in their preferences row, one JSON value; 60 writes a
    // minute per person, like the Dock's. GET answers the v2 default-on shape for a person who never chose.
    const menuFeeds = require('./menu-feeds').createMenuFeeds({ db });
    app.use('/api/v1/me/menu-feeds', require('./menu-feeds').router({ menuFeeds, requireAuth }));
    app.use('/api/v1/me/feed-seen', require('./feed-seen').router({ requireAuth }));
    // One feed for all of OpenVibe (feed.item@1): Network reads Events and the sites' public APIs into
    // feed_items, and serves the menu's /api/frame/feed and Community's /api/v1/feed from the same rows.
    feedApi = require('./feed/api').createFeedApi({
        db, config, privateKey, issuer: config.jwt.issuer, publicKey, presence: require('./frame/seen'), people: peopleCounts, log: console,
        notifications: notificationService,
    });
    app.locals.feedApi = feedApi;
    app.use('/api/v1/feed', feedApi.router);
    feedApi.start();
    // OpenVibe Terms (plan-link-graph-1218): the registry every site's linker reads (openvibe-shared/ov-terms.js), and the
    // requests OpenVibe.Wiki answers with articles.
    const termDocs = require('./terms/seeds').createDocsSource({
        sites: () => require('./frame/sites').LISTED_SITES,
        enabled: process.env.NETWORK_TERMS_DOCS != null ? /^(1|true|on)$/i.test(process.env.NETWORK_TERMS_DOCS) : config.nodeEnv === 'production',
    });
    const terms = require('./terms').createTerms({ db, sites: () => require('./frame/sites').LISTED_SITES, catalog: require('./domains/catalog'), docs: termDocs });
    terms.refresh().catch(() => {});
    app.locals.terms = terms;
    app.locals.termDocs = termDocs;
    // The discovery worker (plan-link-graph-1218 piece 4): a publishing site posts a new page's text, a small
    // OpenVibe.AI workflow lists notable unknown concepts, and a concept seen twice becomes an open term request.
    termDiscovery = require('./terms/discovery').createDiscovery({
        db, terms, sites: () => require('./frame/sites').LISTED_SITES,
        aiUrl: process.env.OV_AI_INTERNAL_URL || 'http://127.0.0.1:4700', privateKey, issuer: config.jwt.issuer,
    });
    app.use('/api/v1/terms', require('./terms/discovery').router({
        discovery: termDiscovery, requireAuth,
        serviceGuard: require('./identity/principals').guard('identity.subject.resolve', { ownApp: (req) => String((req.body && req.body.service) || '') }),
    }));
    app.use('/api/v1/terms', require('./terms').router({ terms, requireAuth }));
    // /glossary (plan-link-graph-1218 piece 7): the registry as an indexable page, from the same in-memory
    // list the API serves (terms.get()), grouped by kind with DefinedTermSet JSON-LD.
    app.get('/glossary', (_req, res) => {
        res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }));
        res.send(require('./terms/glossary').render({ terms: terms.get().terms, releaseId: release.release }));
    });
    const homeScreen = require('./home-screen').createHomeScreen({ db });
    app.use('/api/v1/me/home-screen', require('./home-screen').router({ homeScreen, requireAuth }));
    // People's own controls (design 2026-11-11, piece 4): the active arrangement per surface and device,
    // saved layouts, share links, the gallery and the ui.layout.suggest call. Every write is validated
    // through openvibe-sdk/ui-layout; each change queues network.layout.changed in the same transaction.
    const layouts = require('./layouts').createLayouts({ db, selfToken, aiUrl: process.env.OV_AI_INTERNAL_URL || 'http://127.0.0.1:4700', baseUrl: config.baseUrl });
    app.use('/api/v1/me/layouts', require('./layouts').router({ layouts, requireAuth }));
    app.use('/api/v1/layouts', require('./layouts').publicRouter({ layouts, requireAuth }));
    // The pages a share link and the gallery open: /layouts and /layouts/s/:token (server/layouts/page.js).
    app.use(require('./layouts/page').pages({ layouts, baseUrl: config.baseUrl }));
    // The Dock's timer, for a first-party service and not for a person (plan L48 R2): Vibe starts the focus timer of
    // the person it is talking with, and it counts down in the Dock's pill on every OpenVibe site. The service names
    // the person and writes the timer and nothing else (network.dock.timer.write, granted to Chat alone).
    app.use('/api/v1/people', require('./dock').serviceRouter({ dock }));
    // A product reads the active layout one person made for its own surface (network.layout.read).
    app.use('/api/v1/people', require('./layouts').serviceRouter({ layouts }));
    // The Locker key directory (design 2026-11-06, LOCKER-DESIGN-2026-11-06.md §4): my public keys, my
    // wrapped private keys and anybody's public keys (server/locker/keys.js). Mounted after the Dock's
    // service route, which writes the timer of one person.
    const locker = require('./locker/keys');
    // Writes come from Network itself or from an OpenVibe site's exact origin (ov-locker.js), never from *.openvibe.tools.
    const isFirstPartyOrigin = (o) => { const n = normalizeOriginForCors(o); return !!n && buildAllowedOriginsSet().has(n); };
app.use('/api/v1/me/keys', locker.meRouter(requireAuth, { notifications: notificationService, isFirstPartyOrigin, requireCompanion: requireDock('locker.login.manage'), requireFill: requireDock('run.fill.approve') }));
    app.use('/api/v1/people', locker.peopleRouter(requireAuth));
}

// The consent registry (L24, 2026-10-31; contracts 0.256.0): every use of a person's content or likeness for AI or
// data is off until that person turns it on. The person's choices sit behind the session (like the Dock's) and are
// never cached; services ask the purpose check with a service token holding network.consent.read, while the
// current AI activity/lender choices check requires its own dedicated network.ai_activity.read grant.
const consent = require('./consent').createConsent({ db });
app.locals.consent = consent;   // /oauth/confirm records an app's sign-in answer through it (C4)
app.use('/api/v1/me/consent', require('./consent').router({ consent, requireAuth }));
app.use('/internal/consent', require('./consent').internalRouter({ consent }));

// Label preferences (L1, 2026-10-31; contracts 0.257.0 network.label-prefs@1): show, blur or hide for each of
// the six labels, stored in the person's site prefs so one choice covers every OpenVibe site. Session only.
const labelPrefs = require('./labels').createLabelPrefs({ db });
app.use('/api/v1/me/label-prefs', require('./labels').router({ labelPrefs, requireAuth }));


// Notification API (authenticated users)
app.use('/api/notifications', createNotificationRoutes(db, notificationService, requireAuth, requireDock));

// Push Notifications API
const pushService = require('./push/push-service');
await pushService.initVapid(db);
app.use('/api/push', requireAuth, require('./push/routes'));

// Cross-site history (what the account touched anywhere on the network). Its AI analysis (plan 372) stays off unless
// NETWORK_HISTORY_AI=1, and even then each person turns it on for themselves.
// Network signs the person's own openvibe.ai token for each send (AI refuses a Network session's audience).
const historyAi = { enabled: process.env.NETWORK_HISTORY_AI === '1', aiUrl: process.env.OV_AI_INTERNAL_URL || 'http://127.0.0.1:4700', privateKey, issuer: config.jwt.issuer };
app.use('/api/history', rateLimit({ windowMs: 60_000, max: 60 }), await require('./history/routes').createHistoryRoutes(db, requireAuth, { ai: historyAi }));
app.use('/api/v1/history', rateLimit({ windowMs: 60_000, max: 60 }), await require('./history/routes').createHistoryRoutes(db, requireAuth, { ai: historyAi }));

// "Sign in everywhere" chain targets (public: the fanout page reads them before hopping)
app.get('/api/sso/targets', (req, res) => {
    const { ssoTargets } = require('./auth/sso-targets');
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ targets: ssoTargets() });
});

// Discord bot admin API
function requireAdmin(req, res, next) {
    if (!req.user || req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Admin access required' });
    }
    next();
}
// Terms, Privacy and DMCA for this domain (openvibe-shared/legal; every site serves its own). The shared pages carry
// og:title/og:description and no share image (Shared cannot know which card a site serves), so the network's own card
// is added to the head here, and the small Twitter card they declare becomes the large one that image needs.
{
    const legal = require('openvibe-shared/legal');
    const pageLinks = require('./frame/page-links');
    const card = require('openvibe-shared/social').url('network', 'https://openvibe.network/shared');
    const tags = `<meta property="og:image" content="${card}"><meta property="og:image:alt" content="OpenVibe.Network: one account for every OpenVibe site"><meta name="twitter:image" content="${card}">`;
    // Shared's legal template draws the navbar without links, so its fallback (Home, My Account, Themes) was the
    // Network list on /terms, /privacy and /dmca. Add this host's own list to the init call (Shared stays untouched).
    const navLinks = JSON.stringify(pageLinks.NETWORK);
    // /privacy's AI companies, from OpenVibe.AI's list (server/privacy/ai-companies.js; NETWORK_PRIVACY_AI_COMPANIES=1).
    const aiCompanies = require('./privacy/ai-companies');
    const aiCompanyList = aiCompanies.createAiCompanies({ aiUrl: config.services.ai.internalUrl });
    app.get(legal.PATHS, (req, res, next) => {
        const send = res.send.bind(res);
        res.send = (body) => {
            let html = String(body)
                .replace('<meta name="twitter:card" content="summary">', '<meta name="twitter:card" content="summary_large_image">')
                .replace('try{OpenVibeNavbar.init({service:', `try{OpenVibeNavbar.init({links:${navLinks},service:`)
                .replace('</head>', `${tags}</head>`);
            html = require('./privacy/exit-log').insert(html);   // the exit's abuse log in "How long we keep things"
            const list = res.locals.aiCompanies;
            if (list) {
                html = aiCompanies.insert(html, aiCompanies.render(list));
                // The list changes; a page that could not load it, or has an old one, is asked again soon.
                res.set('Cache-Control', aiCompanies.cacheControl(list));
            }
            return send(html);
        };
        if (String(req.path || '').replace(/^\/+|\/+$/g, '') !== 'privacy' || !aiCompanies.enabled()) return next();   // the legal handler's own reading of the path
        aiCompanyList.get().then((list) => { res.locals.aiCompanies = list; next(); }, () => { res.locals.aiCompanies = { companies: null, at: 0, failedAt: Date.now() }; next(); });
    }, legal.handler({ id: 'network', service: 'network', host: 'openvibe.network', name: 'OpenVibe.Network', profile: 'account' }));
    app.get('/tos', (_req, res) => res.redirect(301, '/terms'));
}

// The tool catalog, re-served from here: every OpenVibe site's content-security policy already allows
// openvibe.network, so the navbar's search works on hosts that may not call openvibe.tools directly.
app.get('/api/catalog.json', async (req, res) => {
    const toolsCatalog = require('./domains/catalog');
    const { catalog } = await toolsCatalog.getCatalog().catch(() => toolsCatalog.peek());
    res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300, stale-while-revalidate=86400' }).json(catalog);
});

// The avatar: one picture per account, hosted on openvibe.media, used by every site (server/profile/avatar.js).
const avatarService = require('./profile/avatar').createAvatarService({ db, config, requireAuth, selfToken });
app.use('/api/profile/avatar', rateLimit({ windowMs: 60_000, max: 20 }), avatarService.api);
app.use('/avatar', rateLimit({ windowMs: 60_000, max: 600 }), avatarService.pub);
app.locals.avatarService = avatarService;
app.use('/api/v1/profile-pictures', rateLimit({ windowMs: 60_000, max: 600 }), require('./profile/pictures').createPictureRoutes({ db, requireAuth }));
// Public profiles (plan T21 step 3): openvibe.network/@<username> and GET /api/v1/profiles/:username (CORS-open,
// server/public-cors.js), with the items from OpenVibe.Inventory (server/profile/public.js).
const userCards = require('./profile/card').createUserCards({ db, profiles: publicProfiles, selfToken, questUrl: process.env.OV_QUEST_INTERNAL_URL || 'http://127.0.0.1:4980', liveUrl: config.services.live.internalUrl, identify: identifyCardViewer });
function identifyCardViewer(req) {
    // Optional viewer identity for the card's actions: a missing, expired or revoked token
    // reads as anonymous (Profile/Channel only), never a 401. No renewal here — a plain read
    // must not rotate the session's cookies.
    const { sessionToken, verifySession } = require('./auth/session');
    const token = sessionToken(req);
    if (!token) return Promise.resolve(null);
    return verifySession(token, authCtx()).then(async (out) => {
        if (out.error || !out.user || out.user.is_anon) return null;
        const subject = await require('./identity/subjects').ensureUserSubject(db, out.user).catch(() => null);
        if (!subject) return null;
        // The card's staff tools follow the same capability map every service uses (ADR-022),
        // so a role change reaches the card without a second list of who counts as staff.
        const claims = require('./auth/staff-claims').staffClaims(out.user);
        // 12-19 (review of #1528): the admin Users tab is the owner's only (requireOwner), so the card's "In admin"
        // follows the same check, with the subject just ensured
        const owner = require('./auth/owner-guard').isOwner({ ...out.user, subject_id: subject });
        return { id: out.user.id, subject, username: out.user.username, role: out.user.role, staff: claims, owner };
    });
}
app.get('/api/v1/people/:username/card', rateLimit({ windowMs: 60_000, max: 240 }), userCards.api);
app.use('/api/v1/me/card-visibility', rateLimit({ windowMs: 60_000, max: 60 }), userCards.settings(requireAuth));
app.use('/api/v1/profiles', rateLimit({ windowMs: 60_000, max: 240 }), publicProfiles.api);
app.get('/api/v1/people/@:handle/page', rateLimit({ windowMs: 60_000, max: 240 }), publicProfiles.pageApi);
app.get('/@:username', rateLimit({ windowMs: 60_000, max: 120 }), publicProfiles.pageHandler);
app.get('/u/:subject_id', rateLimit({ windowMs: 60_000, max: 120 }), publicProfiles.subjectHandler);

// The OpenVibe Frame: analytics-ranked navigation + footer copy for every site (server/frame).
// /api/chrome is the old name, kept for copies of openvibe-shared older than 1.11.0.
// The menu's day counts (Report's daily activity): the strip's "today" counts reuse the same cached read.
const frameToday = require('./frame/today').createToday({ db, reportUrl: config.services.report.internalUrl, people: peopleCounts });
const frameService = await require('./frame/service').createFrameService(db, config, analytics, { privateKey, issuer: config.jwt.issuer, selfToken, requireAuth, today: () => frameToday.get(), people: peopleCounts, feed: feedApi });
app.use('/api/v1/frame/today', rateLimit({ windowMs: 60_000, max: 240 }), frameToday.router);
const frameLimit = rateLimit({ windowMs: 60_000, max: 240 });
app.use('/api/frame', frameLimit, frameService.router);
app.use('/api/chrome', frameLimit, frameService.router);
// The composer's Ask runs: the answer streams here (AG-UI events), resumable from Last-Event-ID. A person's own run.
app.use('/api/v1/runs', rateLimit({ windowMs: 60_000, max: 240 }), frameService.runsRouter);
frameService.start();
// /api/v1/registry/featured follows the navigation's usage ranking.
ecosystem.setRanking(() => frameService.ranking());

// Tool domains: public list for the Tools gateway, owner-only management (docs/shared-contracts.md §1).
const toolDomains = await require('./domains/routes').createDomainRoutes(db, requireAuth);
app.use('/api/domains', rateLimit({ windowMs: 60_000, max: 120 }), toolDomains.publicRouter);
app.use('/api/admin/domains', toolDomains.adminRouter);
app.use('/api/admin/discord', createDiscordRoutes(db, discordService, requireAuth, requireAdmin));

// Registry operators (plan T2): cell and instance route weights, draining, node principal status; staff session only.
app.use('/api/admin/registry', require('./registry/registry-admin').createRegistryAdmin(db, requireAuth, requireAdmin));

// Setup API for first-run bootstrapping and status checks
app.use('/api/setup', createSetupRoutes(db, config));

// Admin panel API
// OpenVibe.Events' dead-letter queue and replays, owner-only (WS-F task 3).
app.use('/api/admin/events', requireAuth, require('./admin/events-ops').createEventsOps({ db, eventsUrl: config.eventsInternalUrl, privateKey, issuer: config.jwt.issuer }));
// Service grants: owner-only, audited, network.principal_grant.changed (WS-D task 3).
app.use('/api/admin/grants', requireAuth, require('./identity/grants-admin').router(db));
// Community theme review queue (WS-E task 2): submissions stay private until an admin approves them.
app.use('/api/admin/themes', requireAuth, requireAdmin, require('./themes/routes').reviewRouter());
// Operator parity checklist (WS-D task 5): where each operator job is done now, with each service's readiness.
// The admin panel's Hosting tab, live (12-12): production measured now, on this machine; the shared nodes come from
// /api/v1/machines on the page.
app.use('/api/admin/hosting-plan', requireAuth, requireAdmin, require('./admin/hosting-plan').router({ db }));
// Brand profiles, read back (plan new 373): what each listed brand account shows the public now. Read only; off
// until NETWORK_BRAND_PROFILES lists handles.
app.use('/api/admin/brand-profiles', requireAuth, requireAdmin, require('./profile/brand-check').router({ db, list: () => config.brandProfiles }));
app.use('/api/admin/operator-checklist', requireAuth, requireAdmin, require('./admin/operator-checklist').router({ statusRows: () => require('./status/routes').rows(ecosystem) }));
// The Storage tab's cloud scan: Network asks OpenVibe.Media itself, with Network's own service token and the
// owner's usr_ in X-OV-Subject (server/admin/storage.js).
app.use('/api/admin/storage', requireAuth, requireAdmin, require('./admin/storage').router({ selfToken, services: config.services }));
// The account merge endpoint is gone. Hide its former staff path before the broad admin guard so callers get 404.
app.use('/api/admin/account-merges', (_req, res) => res.status(404).json({ error: 'Not found' }));
// ── Admin panel proxies to the services that own each job (server/admin/service-proxies.js) ──
// Mounted before createAdminRoutes's admin-only guard: the streamer-mod proxy also serves global moderators for the
// staff moderation queues; each proxy still checks its own role and Live/Chat check it again.
app.use('/api/admin', require('./admin/service-proxies').createServiceProxies({ requireAuth, signToken, services: config.services }));
app.use('/api/admin', createAdminRoutes(db, notificationService, emailService, requireAuth));

// Analytics admin API
const createAnalyticsRoutes = require('./admin/analytics-routes');
app.use('/api/admin/analytics', createAnalyticsRoutes(analytics, requireAuth, config, { selfToken, rollups: analyticsRollups.state }));

// Internal API (server-to-server, capability-scoped service tokens only)
app.use('/internal', require('./internal/routes'));

// ── Host Canonicalization ────────────────────────────────────
// my.openvibe.network is legacy — 301 to the account hub's own home, openvibe.my (nginx will also do this).
app.use((req, res, next) => {
    if (getRequestHost(req) === 'my.openvibe.network') {
        const { pathFromNetwork, isHubPath } = require('./my/routes');
        const targetPath = isHubPath(req.path) ? pathFromNetwork(req.path) : '/';
        const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
        return res.redirect(302, `https://openvibe.my${targetPath}${query}`);   // 302 while openvibe.my is new (my/routes.js)
    }
    next();
});

// ── Static Files ─────────────────────────────────────────────
app.get(['/login.html', '/admin.html'], (req, res) => {
    if (req.path === '/login.html') return redirectWithoutHtml(req, res, '/login');
    if (req.path === '/admin.html') return redirectWithoutHtml(req, res, '/admin');
    return res.status(404).end();
});

// Landing page at the apex root. Its numbers are Network's own, read with the rest of its activity once a minute:
// accounts (people, not guests or banned ones) and how many public services answered their last health check (a
// count is left out until at least half of them have been checked once).
require('./home/activity').configure({
    picture: require('./feed/pictures').createPictures({ privateKey, baseUrl: config.baseUrl || config.jwt.issuer || 'https://openvibe.network' }).addressOf,
    // Visits per site this week, from the open stats (page views the shared navbar counts): the front door's
    // intents are ordered by them (plan L43).
    popularity: async () => {
        const d = await openStats.collect(7);
        return d && Array.isArray(d.sites) ? Object.fromEntries(d.sites.map((s) => [s.id, Number(s.pageviews) || 0])) : null;
    },
    accounts: async () => (await db.prepare('SELECT COUNT(*) AS cnt FROM users WHERE COALESCE(is_anon, 0) = 0 AND COALESCE(is_banned, 0) = 0 AND COALESCE(is_test, 0) = 0').get()).cnt,
    services: () => {
        const live = require('./status/routes').rows(ecosystem).filter((r) => r.exposure && r.exposure.state === 'live');
        const known = live.filter((r) => r.status !== 'unknown');
        return known.length && known.length * 2 >= live.length ? { up: known.filter((r) => r.status === 'up').length, live: known.length } : null;
    },
});
const homePaymentsOpen = require('./home/payments').createPaymentsStatus({ billingUrl: config.services.billing.internalUrl });
app.get(['/', '/index.html'], (req, res) => {
    if (req.path === '/index.html') return redirectWithoutHtml(req, res, '/');
    return require('./home/render').sendHome(req, res, { releaseId: release.release, paymentsOpen: homePaymentsOpen });
});
// The hub of the whole network (SEO-9): every open site, from the same registry the home reads, so the two cannot
// disagree. Built at boot from the site list, so a deploy is the only thing that changes it.
require('./ai-activity-page').mount(app, { day: aiDay, releaseId: release.release });
app.get('/sites', (_req, res) => {
    res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }));
    res.send(require('./sites/page').render({ releaseId: release.release }));
});
app.get('/llms.txt', (_req, res) => res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(require('./home/render').llmsTxt()));
app.get('/llms-full.txt', (_req, res) => res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(require('./home/render').llmsFullTxt({ baseUrl: config.baseUrl })));
// The crawl files the front door owes crawlers, built from openvibe-shared/seo (plan T11 lane D), ahead
// of express.static below so they answer the generated copy rather than public/.
app.use(require('./seo/routes').createSeoRoutes({ release, db }));
// Serve the verification file on Network's hosts independently of whether outbound pings are enabled.
const { createIndexNow, keyRoute } = require('openvibe-shared/indexnow');
const indexNowKey = config.indexnow.key.trim();
if (indexNowKey) keyRoute(app, indexNowKey, { host: config.baseUrl });
app.locals.publicPageIndexNow = createIndexNow({ host: config.my.baseUrl, key: indexNowKey });

// The wallet (MONEY.md D12) and the Vibes Pay sheet: their own pages, in the account pages' style. A guest is sent
// to sign in from the page, which then returns them to the same link.
function sendWalletPage(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return lookBoot.send(res, 'wallet.html');
}
function sendPayPage(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return lookBoot.send(res, 'pay.html');
}
app.get('/wallet', (_req, res) => sendWalletPage(res));
// Saved (plan 10.1): what the person saved on any site; their own, so not cached and not indexed.
app.get('/saved', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return lookBoot.send(res, 'saved.html');
});
app.get('/saved.html', (req, res) => redirectWithoutHtml(req, res, '/saved'));
app.get('/wallet.html', (req, res) => redirectWithoutHtml(req, res, '/wallet'));
// "Shared with me" (design 2026-11-06): everything other people have shared with this person, on
// every site, in one list. Its own page, in the kit's components and with no styles of its own.
app.get('/shared', require('./sharing/page').createSharedPage({ ...sharing, authCtx: authCtx() }));
// The Apps page (Compute plan E7): the catalogue, the walkthrough, the connected list and the log.
// connect.openvibe.network serves the same page at its root (the vhost is the nginx one; this is the
// page behind it).
const connectPage = require('./connect/page').createAppsPage({ db, config, gateway: connectGateway, authCtx: authCtx() });
// Sign in with an app (plan 3.5): /apps/:key/oauth/start and the one callback, /apps/oauth/callback.
app.use(require('./connect/oauth').createOAuthRoutes({ db, config, authCtx: authCtx() }));
app.get('/apps', connectPage);
app.get('/apps.html', (req, res) => redirectWithoutHtml(req, res, '/apps'));
app.get('/', (req, res, next) => {
    if (getRequestHost(req) === 'connect.openvibe.network') return connectPage(req, res);
    return next();
});
app.get('/pay/:id', (_req, res) => sendPayPage(res));

// Account hub (my.html) — the apex hosts the account hub under /my
// plus its client-routed sections.
app.get(require('./not-found').ACCOUNT_HUB_PATHS, (req, res) => {
    if (req.path === '/my.html') return redirectWithoutHtml(req, res, '/my');
    return sendMyAccountApp(res);
});

// Email verification lands here from the message itself — on whatever device the mail was
// opened, signed in or not — so it is its own page, not the signed-in account hub (which
// bounced to /login and dropped the token).
app.get('/verify-email', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    lookBoot.send(res, 'verify-email.html');
});

// Android App Links for OpenVibe Link (plan 2026-11-07 §13.2): /.well-known/assetlinks.json claims /link/auth for the
// release certificate in LINK_ANDROID_CERT_SHA256, and /link/auth is the plain page a browser shows when no app did.
require('./auth/app-links').mount(app);

// FedCM identity provider (browser-native sign-in for the other OpenVibe sites) — server/auth/fedcm.js
{
    const fedcm = require('./auth/fedcm');
    const ctx = () => ({ db, publicKey, privateKey, config });
    app.get('/.well-known/web-identity', fedcm.wellKnown(ctx));
    // WebAuthn Related Origin Requests: the exact product origins allowed to use Network's passkeys.
    app.get('/.well-known/webauthn', (_req, res) => {
        res.set('Content-Type', 'application/json; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=300');
        res.send(JSON.stringify({ origins: require('./webauthn-origins').origins() }));
    });
    // OpenID Connect discovery at the issuer's root (and RFC 8414's name for it): server/auth/oidc.js
    require('./auth/oidc').mount(app);
    app.use('/fedcm', fedcm.createFedcmRoutes(ctx));
}

// Silent cross-site session check (hidden iframe from any OpenVibe site) — see server/auth/sso-check.js
app.get('/sso/check', require('./auth/sso-check').createSsoCheckRoute(() => ({ db, publicKey, config })));
// The httpOnly ov_sso cookie follows the page cookie (the account chooser's switch) — see server/auth/sso-check.js
app.post('/sso/sync', require('./auth/sso-check').createSsoSyncRoute(() => ({ db, publicKey, config })));

// Sign-in / sign-out everywhere: the redirect chain through every first-party site.
app.get(['/sso/fanout', '/sso/fanout.html'], (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    lookBoot.send(res, 'sso-fanout.html');
});

// The public pages carry the look before first paint; the ones the static file server would answer by their own
// file name (public/*.html) get it here, ahead of express.static below (plan L42).
app.use(lookBoot.middleware());
app.use('/vendor/passkeys', express.static(path.join(path.dirname(require.resolve('@simplewebauthn/browser')), '../esm')));
// The old brand addresses (/manifest.webmanifest, /assets/logo-192.png…) answer openvibe-shared's current files, not
// local copies (server/brand-family.js, plan 149).
require('./brand-family').mount(app);
app.use(express.static(path.join(__dirname, '..', 'public'), { setHeaders: require('./static-headers').publicStaticHeaders }));

// openvibe-shared: the OpenVibe.Shared release package.json pins, from node_modules.
const sharedFiles = require('openvibe-shared/files');

// Web-push service worker: must be served from THIS origin (scope /), so each site
// exposes the shared worker at /openvibe-sw.js rather than loading it from Network.
app.get('/openvibe-sw.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(sharedFiles.path('openvibe-sw.js'));
});

// Serve openvibe-shared client-side libs (notification-ui.js, navbar.js, etc.) to every site at
// https://openvibe.network/shared/<file>, and the same release at /shared/v1/<file> (OpenVibe.Shared
// README, compatibility policy). Only the package's browser files: its server modules, tests and
// scripts are not served. A ?v= equal to the file's content hash (navbar.js asks for nav-icons.js
// that way) is cacheable forever; anything else gets five minutes.
const sharedRev = new Map();
const sharedHandler = require('openvibe-shared/serve').handler();
function serveShared(req, res, next) {
    const name = req.path.slice(1);
    // The share cards (openvibe-shared/social, social/<service>.jpg): the home page's og:image is Network's own card.
    const social = require('openvibe-shared/social');
    if (social.isCard(name)) {
        const hashed = social.url(name.slice(7, -4), '').endsWith(`?v=${req.query.v}`);
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Cache-Control', cache.assetHeaders(name, { hashed }));
        return res.sendFile(social.path(name));
    }
    // Everything else Shared serves by itself (plan 7.9, 12-09): the tab icons it names in every head
    // (/shared/favicon/<site>.svg, /shared/favicon.ico), the app icons and the manifests. openvibe.link's head named
    // /shared/favicon/network.svg and this host answered 404.
    if (!sharedFiles.isBrowserFile(name)) return sharedHandler(req, res, next);
    if (!sharedRev.has(name)) sharedRev.set(name, require('./shared-rev').rev(name));
    res.setHeader('Access-Control-Allow-Origin', '*');
    // Override helmet's same-origin policies so other domains can load these scripts
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'unsafe-none');
    res.setHeader('Cache-Control', cache.assetHeaders(name, { hashed: req.query.v === sharedRev.get(name) }));
    res.sendFile(sharedFiles.path(name));
}
app.use('/shared/v1', serveShared);
app.use('/shared', serveShared);

// GET /release.json, and POST /release-metrics: open tabs' update outcomes into /metrics
// (release_client_updates_total, openvibe-shared 1.5.0).
release.mount(app, { registry: observability.registry });

// Avatar serving
const avatarDir = path.resolve(config.avatars.path);
if (!fs.existsSync(avatarDir)) fs.mkdirSync(avatarDir, { recursive: true });
app.use('/data/avatars', express.static(avatarDir, { maxAge: '7d' }));

// Serve clean auth + recovery routes
// People type /register and /signup: the sign-in page's create-account view (WS-B task 10), query kept.
app.get(['/register', '/signup', '/sign-up'], (req, res) => {
    const q = new URLSearchParams(req.query);
    q.set('tab', 'register');
    res.redirect(302, `/login?${q}`);
});
// The sites the sign-in page may send people back to after a sign-in that is not an app's (?return=, a site menu's
// "switch account" or "add another account"): every https origin of the CORS allow-list (the service manifests'
// domains, the admin list, the defaults). Public: the manifests are.
app.get('/api/auth/return-origins', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ origins: [...buildAllowedOriginsSet()].filter((o) => o.startsWith('https://')).sort() });
});

app.get(['/login', '/forgot-password', '/reset-password'], async (req, res, next) => {
    // The sign-in page carries its provider buttons in the HTML, so it stays indexable (plan §AB.20).
    try {
        // Only the sign-in view carries the buttons: /forgot-password and /reset-password are the same file, and a
        // reset page that says "sign in with Google" would be a trap.
        const providersPage = require('./auth/providers/page');
        const { html } = await providersPage.signInPage({ db: app.locals.db, baseUrl: config.baseUrl, providers: req.path === '/login', path: req.path, returnTo: req.path === '/login' ? providersPage.loginReturnTarget(req.originalUrl) : '', url: req.originalUrl, phone: qrPageSignin.enabled });
        // A minute of shared caching: the provider list changes only when the owner sets a key, and the page stays
        // indexable (no private, no no-store).
        res.type('html').set('Cache-Control', cache.htmlHeaders({ maxAge: 60 })).send(html);
    } catch (err) { next(err); }
});

// The publication reviewer queue: a server-rendered staff page (openvibe-shared/kit) before the
// admin SPA's catch-all. It asks each publication's own review-queue endpoint with the person's token.
app.use('/admin/review', require('./admin/review-queue').createReviewQueueRouter({ requireAuth, config, privateKey: app.locals.privateKey, db }));
// Crawlers (the owner, 12-23): which crawlers read the sites and how much they take, from OpenVibe.Report's traffic;
// a server-rendered staff page, read-only, before the admin SPA's catch-all.
app.use('/admin/crawlers', require('./admin/crawlers').createCrawlersRouter({ requireAuth, config }));

// The names preview (item 124): the cards a new person sees after a first sign-in, drawn on the sign-in page with real
// dealt names that are held for nobody (login.js, GET /api/auth/names/preview answers staff only, switch staff or on).
app.get('/admin/names-preview', async (req, res, next) => {
    try {
        const { html } = await require('./auth/providers/page').signInPage({ db: app.locals.db, baseUrl: config.baseUrl, providers: false, path: req.path });
        res.type('html').set({ 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex' }).send(html);
    } catch (err) { next(err); }
});

// Admin panel — serve the SPA for /admin and any client-routed sub-path
// (e.g. /admin/settings, /admin/analytics/overview). Auth is checked client-side.
app.get(['/admin', '/admin/*'], (req, res) => {
    lookBoot.send(res, 'admin.html');
});

// The direct feed entry. A person typing openvibe.network/feed (a page load) gets the home with the menu's Feed open
// (#ov-menu=feed), which has a visible Close, Escape and Back and the home under it (plan 83); raw JSON had none of them.
// A script, a reader or curl (not asking for a page) still gets the same public feed the menu consumes, filters kept.
if (feedApi) app.get('/feed/coupons', feedApi.handleCouponOffers);
app.get('/feed', (req, res) => {
    res.vary('Accept').vary('Sec-Fetch-Dest');
    const dest = String(req.get('sec-fetch-dest') || '');
    const page = dest ? dest === 'document' && req.accepts(['json', 'html']) === 'html' : req.accepts(['json', 'html']) === 'html';
    if (page) return res.redirect(302, '/#ov-menu=feed');
    return res.redirect(302, '/api/v1/feed' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''));
});

// Anything no route above answered is a 404: JSON under /api, /internal and /oauth, otherwise a small
// noindex page (server/not-found.js). The account hub is served only at its own paths.
app.use(require('./not-found').notFound);

// ── Start ────────────────────────────────────────────────────
const timers = [];   // the periodic maintenance below, cleared on stop
// Zero-downtime restarts (as OpenVibe.Live): when systemd owns the listener (deploy/systemd/openvibe-network.socket)
// it hands it over as file descriptor 3, and connections that arrive during a restart wait in the kernel's accept
// queue instead of being refused (each restart was ~7 s of 502s for every site's sign-in and navbar, 2026-10-17).
// Without the socket unit this is the usual listen on the configured port.
const socketActivated = process.env.LISTEN_FDS === '1' && Number(process.env.LISTEN_PID) === process.pid;
if (socketActivated) console.log('[Server] socket-activated: listening on the socket systemd handed over (fd 3)');
const server = app.listen(...(socketActivated ? [{ fd: 3 }] : [config.port, config.host]), () => {
    // The home page renders the Tools catalog it already holds: fetch it now, not on the first visit.
    require('./domains/catalog').refresh().catch(() => {});
    // Docs pages for the terms registry: read each open site's /llms.txt docs list at boot and hourly (plan-link-graph-1218).
    if (app.locals.termDocs && app.locals.termDocs.enabled) {
        const refreshTermDocs = () => app.locals.termDocs.refresh().then(() => app.locals.terms.refresh())
            .catch((err) => console.warn('[Terms] docs refresh failed:', (err && err.message) || err));
        refreshTermDocs();
        timers.push(setInterval(refreshTermDocs, require('./terms/seeds').DOCS_REFRESH_MS));
    }
    console.log(`\n╔═══════════════════════════════════════╗`);
    console.log(`║   OpenVibe.Network — Identity Service ║`);
    console.log(`╠═══════════════════════════════════════╣`);
    console.log(`║  Port: ${String(config.port).padEnd(30)}║`);
    console.log(`║  URL:  ${config.baseUrl.padEnd(30)}║`);
    console.log(`║  Auth: ${config.loginUrl.padEnd(30)}║`);
    console.log(`╚═══════════════════════════════════════╝\n`);

    // Open stats (/stats, /api/v1/stats): every window computed soon after boot and kept warm, so no reader waits for it
    // (Report's home asks 7 days, /stats 30, the year view 90: only 30 was warm, so the others waited up to 9 s).
    timers.push(setTimeout(() => { for (const d of [30, 7, 90]) openStats.collect(d).catch(() => {}); }, 15 * 1000),
        setInterval(() => { for (const d of [30, 7, 90]) openStats.collect(d, { refresh: true }).catch(() => {}); }, openStats.ttlMs - 15 * 1000));

    // ── Periodic Maintenance ─────────────────────────────────
    // Clean expired notifications every hour
    timers.push(setInterval(() => require('./identity/usernames').maintenance(db).catch((e) => console.warn('[Username] upkeep failed:', e.code)), 60_000));
    // The OpenVibe exit's abuse log: 30 days after a stream's last bytes, unless a complaint holds it (server/link/exit.js).
    timers.push(setInterval(() => require('./link/exit').prune(db, Date.now()).catch((e) => console.warn('[Exit log] prune failed:', e.message)), 60 * 60 * 1000));
    // Routes' history: 90 days, whether NETWORK_ROUTES is on now or was once (server/link/routing-admin.js).
    timers.push(setInterval(() => require('./link/routing-admin').prune(db, Date.now()).catch((e) => console.warn('[Routes] history prune failed:', e.message)), 60 * 60 * 1000));
    timers.push(setInterval(() => notificationService.maintenance().catch((e) => console.warn('[Notifications] maintenance failed:', e.message)), 60 * 60 * 1000));

    // Process email queue every 2 minutes
    timers.push(setInterval(() => emailService.processQueue(notificationService).catch((e) => console.warn('[Email] queue failed:', e.message)), 2 * 60 * 1000));
    // Failed mail rings the bell (server/notifications/email-watch.js): more than 20 failures in an hour, or one email
    // failing for over an hour, sends the owner and the admins one bell notice a day, never an email.
    const emailWatch = require('./notifications/email-watch').createEmailWatch({ db, notifications: notificationService, baseUrl: config.baseUrl });
    timers.push(setInterval(() => emailWatch.check().catch((e) => console.warn('[Email] failure watch failed:', e.message)), 10 * 60 * 1000));
    // Finish any delivery-report merge a crash or a failed statement left undone (a send's row beside its waiting
    // report or stand-in row), so each email counts once without waiting for another report.
    const sweepEmailReports = () => require('./notifications/resend-webhook').reconcilePending(db).catch((e) => console.warn('[Email] report sweep failed:', e.message));
    timers.push(setTimeout(sweepEmailReports, 60 * 1000), setInterval(sweepEmailReports, 10 * 60 * 1000));

    // Send due notification digests every 15 minutes (hourly/daily/weekly, never during quiet hours)
    timers.push(setInterval(() => runDigests(Date.now(), { db, notificationService, emailService }).catch((e) => console.warn('[Digest] run failed:', e.message)), 15 * 60 * 1000));

    // P1 uses its own UTC partitions, rotated through the same direct DB owner role as migrations.
    if (analyticsP1Maintenance) timers.push(setInterval(analyticsP1Maintenance.run, 15 * 60_000));

    // Raw analytics retention (ADR-021) is scheduled by the PostgreSQL tracker itself: events older
    // than 30 days go, in bounded batches; hourly/daily rollups stay.
    // The rollups against the raw requests (server/analytics/rollup-check.js): 10 minutes after boot, then hourly.
    timers.push(setTimeout(() => void analyticsRollups.check(), 10 * 60_000), setInterval(() => void analyticsRollups.check(), 60 * 60_000));

    // User modules of a retired owning service (onOwnerRemoved, server/identity/modules.js): writes stop at
    // once; delete-after-retention records go retentionDays after Network first saw the retirement.
    const sweepModules = async () => {
        try {
            const n = await require('./identity/modules').sweepRetired(db);
            if (n) console.log(`[Modules] Deleted ${n} record(s) of retired namespace owners`);
        } catch (e) { console.warn('[Modules] retired-owner sweep:', e.message); }
    };
    timers.push(setTimeout(sweepModules, 5 * 60 * 1000), setInterval(sweepModules, 24 * 60 * 60 * 1000));
    // Profiles linked by a code: each looked up again about once a month, twenty an hour (server/identity/code-links.js).
    timers.push(setInterval(() => require('./identity/code-links').recheck(db).catch((e) => console.warn('[Code links] recheck failed:', e.message)), 60 * 60 * 1000));
    // Exports past their deadline are built, archives past 7 days deleted, deletions past their 30-day grace carried out (ADR-033).
    const sweepAccountData = async () => {
        try {
            const n = await require('./identity/account-data').sweep(db, { dir: ACCOUNT_EXPORT_DIR, notify: notifyAccountData });
            if (n.built || n.expired || n.deleted) console.log(`[AccountData] sweep: ${JSON.stringify(n)}`);
        } catch (e) { console.warn('[AccountData] sweep failed:', e.message); }
    };
    timers.push(setTimeout(sweepAccountData, 60 * 1000), setInterval(sweepAccountData, 2 * 60 * 1000));
    // Consents past their expires_at are marked and emitted (L24). Bookkeeping only: every check already computes
    // expiry from the row, so a late sweep never changes an answer.
    const sweepConsent = async () => {
        try { const n = await consent.sweep(); if (n) console.log(`[Consent] expired ${n} choice(s)`); } catch (e) { console.warn('[Consent] expiry sweep failed:', e.message); }
    };
    timers.push(setTimeout(sweepConsent, 30 * 1000), setInterval(sweepConsent, 15 * 60 * 1000));
    // Plan 167: verified mesh domains are looked up again once a day; a record gone for NETWORK_MESH_DOMAIN_LAPSE_DAYS days ends the
    // proof. Runs only with NETWORK_MESH_DOMAINS on, the same switch as the routes.
    require('./link/mesh-domains').startRecheck(db, timers);

    // Sign-in-on-your-phone transfers live 120 s. A sweep every minute deletes the expired rows
    // (the audit_log keeps the outcome); checks also compare expires_at, so a late sweep never matters.
    if (qrSignin.enabled) {
        const sweepQr = async () => {
            try { const n = await qrSignin.sweep(); if (n) console.log(`[QR sign-in] swept ${n} expired row(s)`); }
            catch (e) { console.warn('[QR sign-in] sweep failed:', e.message); }
        };
        timers.push(setTimeout(sweepQr, 30 * 1000), setInterval(sweepQr, 60 * 1000));
    }

    // Weekly unknown-term review for the link registry: checks the persisted schedule soon after boot and hourly, so
    // restarts catch up a missed week instead of resetting a seven-day timer (the discovery worker above fills
    // term_discoveries; the registry's known terms are excluded at review time).
    if (termDiscovery) {
        const weekly = () => termDiscovery.reviewIfDue().catch((e) => console.warn('[Terms] weekly review failed:', e && e.message ? e.message : e));
        timers.push(setTimeout(weekly, 60 * 1000), setInterval(weekly, 60 * 60 * 1000));
    }

    // The sign-in key watch (server/auth/providers/watch.js): Setup's Test of every switched-on sign-in app on a
    // schedule, so a disabled app reaches the owner as an operator alert. Off unless NETWORK_SIGNIN_WATCH_MINUTES is set.
    const signinWatchMinutes = require('./auth/providers/watch').minutesFrom(process.env);
    if (signinWatchMinutes) {
        const watch = require('./auth/providers/watch').createWatch({
            db, baseUrl: config.baseUrl, fetch: app.locals.signIn && app.locals.signIn.fetch,
            notify: (uid, n) => notificationService.create({ user_id: uid, ...n }),
            revise: (uid, id, fields) => notificationService.revise(id, uid, fields),
        });
        const runWatch = () => watch.run().catch((e) => console.warn('[SignIn] key watch failed:', e.message));
        timers.push(setTimeout(runWatch, 2 * 60 * 1000), setInterval(runWatch, signinWatchMinutes * 60 * 1000));
        console.log(`[SignIn] key watch: every ${signinWatchMinutes} min`);
    }

    // Clean expired sessions daily
    timers.push(setInterval(async () => {
        try {
            const cleaned = (await db.prepare("DELETE FROM user_sessions WHERE expires_at < datetime('now') OR is_active = 0").run()).changes;
            if (cleaned > 0) console.log(`[Sessions] Cleaned ${cleaned} expired sessions`);
        } catch (e) { console.warn('[Sessions] cleanup failed:', e.message); }
    }, 24 * 60 * 60 * 1000));
});

// ── Stop (roadmap WS-P lifecycle; openvibe-sdk/service) ───────
// systemd sends SIGTERM on a restart or deploy. The maintenance timers, the registry, drift and library
// pollers, the frame refreshes, the profile-event and grant-expiry timers stop (nothing new starts); the
// server stops taking connections, closes idle keep-alive ones and lets requests in flight finish (8 s at
// most, Connection: close); then the developer/profile/grant event relay finishes its send in progress
// (unsent rows stay in the outbox), analytics flush and close, the database and the Valkey connection
// close, and the process exits 0, within 10 s (well inside the unit's stop timeout). The email queue
// resumes on the next start.
const { gracefulStop, within } = svc;
gracefulStop({
    name: 'Network', server, drainMs: 8000, deadlineMs: 10000, deadlineExitCode: 1,
    stop: [
        () => { for (const t of timers) { clearTimeout(t); clearInterval(t); } },
        () => ecosystem.stop(),
        () => deployDrift.stop(),
        () => libraryTags.stop(),
        () => frameService.stop(),
        () => require('./identity/profile-events').stop(),
        () => require('./identity/linked-people').stop(),
        () => require('./identity/grants-admin').stop(),
        () => require('./developer/confirmations').stop(),
        () => (analyticsCollector ? analyticsCollector.stop() : undefined),
        () => svc.telemetry.stop(),
    ],
    close: [
        () => within(1000, require('./registry/machines').flushOwed()),   // the events of machine changes the outbox had not taken yet
        () => within(1500, require('./developer/event-relay').stopRelay(db)),
        () => analytics.destroy().catch(() => {}),
        () => db.close(),
        () => valkey && valkey.close().catch(() => {}),
    ],
});

return { app, server };
})();
ready.catch((err) => {
    console.error('[Network] failed to start:', err);
    process.exit(1);
});

module.exports = { ready };
