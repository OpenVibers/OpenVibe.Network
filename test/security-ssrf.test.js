'use strict';
// SSRF (roadmap WS-R task 5). Where Network fetches a URL a person chose, the address must be public.
//   1. Web push: a subscription's endpoint comes from the browser, so anyone signed in chose where
//      Network POSTs. Every internal spelling is refused at subscribe (loopback, RFC1918, CGNAT,
//      169.254.169.254, ::1, ::, ::ffff:127.0.0.1, ::ffff:7f00:1, fc00::/7, fe80::, NAT64
//      64:ff9b::7f00:1, 6to4 2002:7f00:1::, decimal, octal and hex IPv4, 0.0.0.0, trailing dots,
//      internal names, credentials in the URL, plain http), and at send time rows stored before the
//      rule are skipped and names resolve through openvibe-shared/egress's safeLookup: a name answering
//      loopback, a mixed answer and a rebinding name never reach an internal address (dns.lookup is
//      stubbed before the guard loads; a local listener counts connections).
//   2. Avatars: only openvibe.media addresses are fetched by Network itself (normalizeAvatar); a picture
//      from anywhere else goes to Media's ingest (which fetches safely), never to its own address.
//   3. With the real server booted (every TCP connect it makes is logged by the preload): avatar
//      imports of internal URLs, a developer app's redirect URIs, OAuth authorize with them and push
//      subscriptions to internal endpoints make no connection to the named address; the GitHub
//      integration test goes to api.github.com only.
//   4. A ratchet over server/: every outbound call site (fetch, http(s).request/get, WebSocket, axios,
//      got, undici, net/tls connect, web-push, discord.js login, the events SDK client), comments
//      stripped, is listed below with why its destination is not a stranger's choice (or how it is
//      guarded). A new or unlisted one fails until it is reviewed here.
//   Skipped by design: the sign-in `next` redirect (test/security-redirects.test.js covers it).
//   node test/security-ssrf.test.js
const assert = require('assert');
const dns = require('dns');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { withPushConnectorFixture } = require('./helpers/notification-stubs');

// ── DNS stub, before anything loads openvibe-shared/egress ──────────────
const PUBLIC = '93.184.216.34';
let rebindCalls = 0;
const ANSWERS = {
    'loop.example.com': () => [{ address: '127.0.0.1', family: 4 }],
    'v6loop.example.com': () => [{ address: '::ffff:127.0.0.1', family: 6 }],
    'meta.example.com': () => [{ address: '169.254.169.254', family: 4 }],
    'mixed.example.com': () => [{ address: PUBLIC, family: 4 }, { address: '127.0.0.1', family: 4 }],
    'rebind.example.com': () => (rebindCalls++ === 0 ? [{ address: PUBLIC, family: 4 }] : [{ address: '127.0.0.1', family: 4 }]),
    'pub.example.com': () => [{ address: PUBLIC, family: 4 }],
};
const realLookup = dns.lookup;
dns.lookup = function (host, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const f = ANSWERS[String(host).toLowerCase().replace(/\.$/, '')];
    if (!f) return realLookup.call(dns, host, opts, cb);
    const all = f();
    process.nextTick(() => (opts && opts.all ? cb(null, all) : cb(null, all[0].address, all[0].family)));
};
// No traffic off the machine. Every TCP connect is recorded: an IP literal as 'address port'; a name
// as 'name→address port' once its lookup (the caller's own, e.g. safeLookup, else dns.lookup) answered,
// or 'name denied' when that lookup refused it. Only loopback is actually connected to.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const connects = [];
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    let o = args[0];
    if (Array.isArray(o)) o = o[0];
    if (!o || typeof o !== 'object') o = { port: args[0], host: typeof args[1] === 'string' ? args[1] : 'localhost' };
    if (o.path) return realConnect.apply(this, args);
    const host = String(o.host || 'localhost').replace(/^\[|\]$/g, '');
    const synthetic = Object.hasOwn(ANSWERS, host.toLowerCase().replace(/\.$/, ''));
    if (synthetic) {
        const inner = o.lookup || dns.lookup;
        // Inspect the injected connector lookup without ever allowing a dial.
        process.nextTick(() => inner(host, { all: true }, (err, addr) => {
            if (err) connects.push(`${host} denied`);
            else connects.push(`${host}→${Array.isArray(addr) ? addr[0]?.address : addr} ${o.port}`);
            this.destroy(err || Object.assign(new Error('test: no egress'), { code: 'ECONNREFUSED' }));
        }));
        return this;
    }
    if (LOOPBACK.has(host) || host === 'localhost') connects.push(`${host} ${o.port}`);
    return realConnect.apply(this, args); // The shared preload still refuses any off-host connection.
};

const { getDb } = require('../server/db/database');
const push = require('../server/push/push-service');
const { normalizeAvatar } = require('../server/profile/avatar');
const { buildWorld } = require('./security-world');

const out = (...a) => process.stdout.write(a.join(' ') + '\n');

/** A loopback listener that counts connections (it never answers TLS). */
async function counter() {
    let n = 0;
    const s = net.createServer((sock) => { n++; sock.destroy(); });
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    return { port: s.address().port, count: () => n, close: () => new Promise((r) => s.close(r)) };
}

/** Every internal spelling of a host, as https URLs to `port`. */
function internalUrls(port, pathPart = '/x') {
    const hosts = ['127.0.0.1', '127.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '[::1]', '[::]',
        '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[fc00::1]', '[fd12:3456::1]', '[fe80::1]', '[64:ff9b::7f00:1]', '[2002:7f00:1::]',
        '2130706433', '0177.0.0.1', '0x7f000001', '0x7f.0.0.1', 'localhost', 'localhost.', 'foo.localhost', 'printer.local', 'db.internal', 'router.home.arpa', 'intranet',
        '127.0.0.1.', '[::ffff:a9fe:a9fe]', '[::ffff:169.254.169.254]'];
    return [...hosts.map((h) => `https://${h}:${port}${pathPart}`),
        `https://user:pass@push.example.com:${port}${pathPart}`, `https://push.example.com@127.0.0.1:${port}${pathPart}`,
        `http://push.example.com:${port}${pathPart}`, `http://127.0.0.1:${port}${pathPart}`, `ftp://push.example.com${pathPart}`, `file:///etc/passwd`, 'javascript:alert(1)'];
}

/** Outbound call sites in server/: 'file kind' → how many. */
const PATTERNS = {
    fetch: /\bfetch(?:Impl)?\s*\(/g, 'http.request': /\bhttps?\.(?:request|get)\s*\(/g, websocket: /\bnew\s+WebSocket\s*\(/g, axios: /\baxios\b/g,
    got: /require\(\s*['"]got['"]\s*\)/g, undici: /\bundici\b/g, 'net.connect': /\b(?:net|tls)\.(?:connect|createConnection)\s*\(/g,
    'web-push': /\bsendNotification\s*\(/g, 'discord.js': /\.login\s*\(/g, 'sdk client': /\bcreate(?:Events)?Client\s*\(/g,
};
// The reviewed list: where each goes, and why a stranger cannot choose it (or how it is guarded).
const REVIEWED = {
    'server/agents/page.js fetch': [1, 'The /agents front door reads operator-listed sites at their fixed https host /.well-known/agent.json and a fixed operator MCP URL only; no caller URL or host, redirects refused, 4 s timeout; a dead or redirecting site is a plain row'],
    'server/terms/seeds.js fetch': [1, 'OpenVibe Terms docs seeding reads each open site\'s own /llms.txt at the fixed public host from server/frame/sites.js (the contracts\' open sites; no caller or request value names a host): production uses guardedGet (https only, safeLookup, redirects refused, 256 KB and 3 s caps, six at a time) and the fetchImpl branch exists for unit tests only; only same-host https pages under /docs, /documentation or /developers are kept'],
    'server/connect/mcp-all.js fetch': [1, 'All of OpenVibe in two tools (plan §AD.26): only the operator-configured MCP servers (CONNECT_MCP_ALL_SERVERS, default openvibe.tools/design/vision /mcp), never an address a caller sends; no redirect is followed (redirect: error), 20 s, and no caller key is forwarded'],
    'server/admin/setup-grants.js fetch': [4, 'Let my agent do it (plan AB.44), Stop cancelling its task (POST /api/v1/tasks/<checked tsk_ id>/cancel, 11-14 review) and reading that task again until it ended (GET /api/v1/tasks/<the same checked tsk_ id>, three times at most, 11-15 review), and its screen beside the step (the task, its desk and its picture on fixed paths built from a checked tsk_ id; a picture address in Actor\'s answer is never followed): Actor\'s operator-configured internal URL (config.services.actor.internalUrl), the fixed /api/v1/tasks path (a setup task), the owner\'s own Bearer, redirects refused, a 15 s timeout; never a request-chosen host (11-14)'],
    'server/admin/storage.js fetch': [1, 'the owner\'s cloud scan: Media\'s internal URL from config, a fixed path, Network\'s service token with the owner as X-OV-Subject, redirects refused (11-14)'],
    'server/feed/views-beacon.js fetch': [1, 'the feed\'s view beacon: Media\'s internal URL from config, the fixed /api/v1/views path, card refs parsed by a strict pattern, redirects refused (11-14)'],
    'server/admin/tools-workers.js fetch': [1, 'Owner-only fixed Tools admin paths at the operator-configured internal URL; no caller URL; redirects refused.'],
    'server/coins/channel-points.js fetch': [1, 'Live internal URL from operator config, fixed /internal/channel-points/changes path, user id in the encoded query, no caller-selected host, 2.5 s timeout'],
    'server/link/egress-settings.js fetch': [2, 'browser-only GET and PUT to the fixed same-origin /api/v1/me/nodes/egress settings route; no caller-chosen host or URL'],
    'server/connect/oauth.js fetch': [1, 'Connect sign-in (plan 3.5): only the app definition\'s fixed token endpoint (api.notion.com, later api.linear.app), never a URL from the request; the client secret goes only there'],
    'server/connect/egress.js http.request': [2, 'Connect gateway (E7): only the app definition\'s fixed API host, through openvibe-shared/egress (IP literals refused before the socket, public DNS answers only, redirects followed by hand with every hop re-checked); never a URL from the input (Opus review 11-06). The second, upgrade(), is the WebSocket to a Nostr relay for code links (server/identity/nostr.js): the same hostOf/checkUrl/safeLookup guard, wss only, no redirect, a timeout and 256 KB read (2027-01-01)'],
    'server/home/activity.js fetch': [1, 'front door activity: fixed first-party loopback URLs (OV_LIVE/COMMUNITY/BLOG_INTERNAL_URL, operator config) for public lists, never a request value'],
    'server/notifications/stream-live.js fetch': [2, 'Live public-continuity proof for a resumed stream: only the operator-configured Live internal URL (config.services.live.internalUrl), fixed /api/streams/channel/<encoded username>/live, /api/streams/channel/<encoded username> and /api/streams paths with the channel name percent-encoded, and the fixed /api/streams/<numeric id> durable row for an ended continuation; responses checked against the announced stream and broadcast chain, redirects refused, 1.5 s timeout; no request-chosen host'],
    'server/home/popular.js fetch': [2, 'Report public popularity and co-usage: the operator-configured first-party Report URL (OV_REPORT_INTERNAL_URL), a fixed loopback origin, never a request value'],
    'server/composer/routes.js fetch': [2, 'mention search: the operator-configured OpenVibe.Git internal URL (config.services.git) with a fixed /api/v1/repos path and the query percent-encoded; no caller-chosen host, 2.5 s timeout, and no token or body is sent with it'],
    'server/frame/today.js fetch': [1, 'Report internal URL from operator config, fixed /api/v1/stats?days=30 path, five-second timeout; no request-selected URL'],
    'server/frame/choices.js fetch': [1, 'the composer\'s Model sheet: AI (OV_AI_INTERNAL_URL), Exchange (OV_EXCHANGE_INTERNAL_URL / config.services.exchange) and Report (OV_REPORT_INTERNAL_URL) internal URLs from operator config, fixed /api/v1/choices, /api/v1/models and /api/v1/ai/leaderboard paths, the task percent-encoded and a checked person Bearer only; no request value names a host, redirects refused, 3-8 s timeouts'],
    'server/frame/tools.js fetch': [1, 'The composer\'s Tools through the Frame: only the operator-configured internal URL of the Tools gateway (svcUrl(\'tools\'), 127.0.0.1:4001), the fixed /api/v1/tools paths, a tool id checked against /^[a-z0-9][a-z0-9._-]{0,80}$/, query keys [a-z_] only, redirect manual, a timeout; no cookie or token forwarded.'],
    'server/frame/code-search.js fetch': [1, 'The composer\'s GitHub tool: only the operator-configured internal URL of Exchange (services.exchange.internalUrl), the fixed /api/v1/code/search path with the query encoded and the limit clamped to 10, the person\'s address and Bearer forwarded as every Frame relay does, redirects refused, a 9 s timeout; never a request-chosen host'],
    'server/frame/resources.js fetch': [1, 'Your AI in one read (plan §AD.17, 11-17): OpenVibe.AI\'s /api/v1/me/allowance, /me/credentials, /me/key-apps and Billing\'s /api/v1/me/wallet, each at the operator-configured internal URL (svcUrl) with a fixed path; nothing the person sends becomes a URL, only their own Bearer is passed on. redirect: error, 6 s timeout.'],
    'server/frame/usage.js fetch': [1, 'What your answers used (11-17, the session\'s Usage sheet): Actor\'s /api/v1/me/usage at the operator-configured internal URL (svcUrl) with a fixed path, the person\'s own bearer, redirect: error and a 6 s timeout; nothing from the caller picks the host.'],
    'server/frame/room-check.js fetch': [1, 'The check before a room\'s reviewers (plan §AD.25, 11-17): OpenVibe.Design\'s MCP at the operator-configured OV_DESIGN_URL (loopback in production, empty is off) with a fixed path and one fixed tool, openvibe_design_audit_page, redirect: error and a 20 s timeout; the page addresses come from an agent\'s hand-over and go to Design as an argument, whose guarded reader fetches them (https, public addresses, checked redirects, capped). Network never fetches them; code hosts and file links are skipped.'],
    'server/frame/speech.js fetch': [1, 'Answers read aloud (Shared 4.308.0, 11-17): OpenVibe.AI\'s /v1/audio/speech at the operator-configured AI URL with a fixed path, the Frame\'s own service token on behalf of the person, redirect: error and a 30 s timeout; nothing from the caller picks the host.'],
    'server/frame/run-options.js fetch': [4, 'Frame run options: the Codes harness catalog, personal Codes harnesses, personal Actor and anonymous Bot node directory. Fixed paths on operator-configured internal hosts, redirects refused, 2.5-3 s timeouts; the caller chooses no URL.'],
    'server/frame/groups.js fetch': [1, 'Group conversations (plan §AD.19): only this Network\'s own Frame on loopback (http://127.0.0.1:<config.port>/api/frame, set at boot, never from a request), /runs and /runs/<encodeURIComponent(ref)>/messages|steps, with the person\'s own bearer; nothing a client sends picks the host.'],
    'server/frame/runs.js fetch': [3, 'Frame Runs (and its file relay to Chat\'s fixed /api/chat/vibe/files, 4.250.0): only the operator-configured internal URLs of Chat, Codes and Actor (svcUrl), fixed /api/vibe and /api/v1 paths with encoded ids from a checked ref, the person\'s own Bearer, redirects refused, 4-15 s timeouts; never a request-chosen host; 11-18: the live words of an Actor turn, read from Actor\'s own operator-configured URL (base.actor) at the fixed /api/v1/tasks/<tsk_ id matched by a strict pattern>/events?deltas=1, as the person, aborted with the stream'],
    'server/frame/caption.js fetch': [1, 'the composer\'s Caption it: AI (OV_AI_INTERNAL_URL, the operator-configured internal URL) at the fixed /api/v1/runs?wait= path, workflow pics.describe_image, with the person\'s Bearer and a checked JPEG/PNG/WebP data URL; no address from the request is fetched, redirect manual, 45 s timeout'],
    'server/ai-activity-page.js fetch': [1, 'what AI did in the last day (/ai): AI (config.services.ai.internalUrl, operator config) at the fixed /api/v1/work-day path; nothing from a request reaches the URL'],
    'server/ai-work-examples.js fetch': [1, 'the newest public results on /ai (12-26): signed-out GETs to fixed https origins in code (openvibe.live, openvibe.food, openvibe.blog, openvibe.trade) at fixed list paths (Live moments and Rundown topics JSON, the Food library, Blog desks, the Trade home); nothing from a request reaches the URL, credentials omitted, Accept the only header, redirects refused, 4 s timeout, bodies capped at 1 MB; only same-site (or a Live clip\'s checked openvibe.video page) links are kept'],
    'server/privacy/ai-companies.js fetch': [1, '/privacy\'s AI companies section (off unless NETWORK_PRIVACY_AI_COMPANIES=1): AI (OV_AI_INTERNAL_URL / config.services.ai.internalUrl, operator config) at the fixed /api/v1/ai-companies path, GET with no cookie or token; nothing the visitor sends picks a host or a path, redirects refused (redirect: error), 3 s timeout, the answer refused past 512 KB while it is read, one read at a time and kept an hour'],
    'server/frame/guest-ask.js fetch': [1, 'A guest\'s question from the menu (11-20, plan §V.1): AI (OV_AI_INTERNAL_URL from config) at the fixed /api/v1/runs?wait=40000 path with Network\'s own service token, workflow network.guest_answer, 45 s; nothing the visitor sends picks a host or a path.'],
    'server/frame/ask.js fetch': [2, 'the composer\'s Ask: Search (OV_SEARCH_INTERNAL_URL) fixed /api/v1/query path with checked scopes and the person\'s Bearer, and AI (OV_AI_INTERNAL_URL) fixed /api/v1/runs?stream=1 path with the person\'s Bearer; both operator-configured internal URLs, no request value names a host, redirects refused, 30-150 s timeouts'],
    'server/admin/analytics-routes.js fetch': [2, 'staff analytics: the services\' internal URLs from the registry (owner/admin set), and Insights\' Prometheus (PROMETHEUS_URL, loopback by default) with fixed queries; never a request value'],
    'server/admin/events-ops.js fetch': [1, 'OV_EVENTS_INTERNAL_URL (operator config) for staff DLQ views'],
    'server/feed/events.js fetch': [1, 'OpenVibe.Events at OV_EVENTS_INTERNAL_URL (operator config), the fixed /api/v1/events pull path with an opaque cursor and the service token; no request value names a host'],
    'server/feed/effects.js fetch': [1, 'the name effect a person wears: OpenVibe.Inventory at the operator-configured public base (OV_INVENTORY_URL, default https://inventory.openvibe.network), the fixed /api/v1/equipped path with up to 100 subjects percent-encoded, no credentials, 1.5 s timeout; no request value names a host'],
    'server/feed/sources.js fetch': [5, 'the public APIs and feeds of OpenVibe.Community, Today, Quest, Play, Meme, Pics, Live, Space, Work, Deals, News, Blog and Wiki at operator-configured bases (OV_*_URL; Community and Live default to their loopback internal URL), fixed paths with encoded, validated ids, including Today event ids used only for reconciliation (Network\'s own short-lived service token is sent only to the configured Today base); never a request value. Quest\'s public /api/v1/achievements/<group> (12-27) at the same OV_QUEST_URL base: the group is a validated usr_ subject Network stores plus an epoch hour, encoded; no credentials, redirect refused, 8 s, and the answer is kept only when it is that person\'s own group and fits feed.item@1'],
    'server/identity/standing.js fetch': [1, 'Billing\'s /api/me/vibes on the internal Billing URL from config (12-11, a person\'s standing): the person\'s own bearer token from their request, a fixed path, a 2.5 s timeout; never a person-chosen host'],
    'server/feed/quest-badges.js fetch': [1, 'the public square Quest emblem (12-27, GET /api/v1/feed/badges/quests/<id>.svg): only OpenVibe.Quest at the operator-configured public base (config.feed.questUrl, OV_QUEST_URL, default https://openvibe.quest; an origin with a path, query, credentials or a non-http(s) scheme turns the route off), the fixed /quests/<id>/badge.svg?shape=square path with the id checked against /^[a-z0-9-]{1,80}$/ and the request path required to be exactly canonical; no caller query, host, header or cookie is forwarded, credentials omitted, redirect refused, 5 s for headers and body, 64 KB read cap, only a 200 image/svg+xml is relayed'],
    'server/feed/site-feeds.js fetch': [3, 'each open site\'s own /api/v1/feed/public (12-11): the site list is server/frame/sites.js (the manifests\' public origins, never a person\'s input), a fixed path and limit, no redirect, 5 s; items are taken only with https addresses on that site; only the Today site carries Network\'s own short-lived service token (sources.js adds it for operator-configured Today status), never other sites. The acknowledgement POST goes only to the endpoint that answered, at the fixed /api/v1/feed/public/ack path with a 32-hex ack token issued by that response, redirect refused, 5 s, no credentials; no caller-chosen host or URL. The slow sweep (12-21) asks a row this reader stored at its page only on the site\'s canonical public origin (linkUrl || url): https, the same host and port and under its path (no subdomain, no IP literal or internal name, never the loopback fetch transport, no credentials, never a site\'s service token), HEAD then GET without reading a body, 5 s, redirect manual and followed only on that origin (3 hops), six rows a pass, off under a drill; the site chooses only the path'],
    'server/admin/routes.js fetch': [1, 'registry refresh: POSTs to the service refresh targets resolved from the registry (admin-set service URLs, staff only)'],
    'server/auth/discord-link.js fetch': [2, 'fixed Discord API host (discord.com/api)'],
    // Sign in with other apps (plan §AB.20): the provider endpoints are the presets' own fixed hosts (server/auth/
    // providers/presets.js) or the endpoints in the provider's discovery document, which is fetched from that fixed
    // issuer; no request value names a host, every call refuses redirects (except the two owner "Test" reads, which
    // use redirect: manual and only look at the status), and each has a 6-15 s timeout.
    'server/auth/providers/index.js fetch': [1, 'the token endpoint from the provider preset or its discovery document'],
    'server/auth/providers/internal.js fetch': [4, 'Setup\'s Test on a provider row: the fixed discovery, authorize or OpenID endpoint, and the token endpoint of the preset or its discovery document (a code that cannot exist)'],
    'server/auth/providers/oauth2.js fetch': [3, 'the fixed token, profile and emails endpoints of an OAuth2 preset'],
    'server/auth/providers/oidc.js fetch': [2, 'discovery and JWKS from the fixed issuer (Microsoft\'s common tenant)'],
    'server/auth/providers/openid2.js fetch': [2, 'Steam\'s fixed OpenID endpoint and GetPlayerSummaries'],
    'server/auth/providers/routes.js fetch': [2, 'the owner\'s verify read: the fixed authorize or OpenID endpoint'],
    'server/developer/event-relay.js sdk client': [4, 'OV_EVENTS_INTERNAL_URL (operator config)'],
    'server/admin/crawlers.js sdk client': [1, 'the staff Crawlers page (12-23): openvibe-sdk/report at Report\'s operator-configured public base (config.feed.reportUrl, OV_REPORT_URL, default https://openvibe.report), the SDK\'s fixed /api/v1/traffic and /api/v1/traffic/bots/<name> paths with the name cut to 80 characters and percent-encoded, a 1/7/30 day window, no token or cookie sent, 5 s timeout, one retry; no request value names a host'],
    'server/discord/discord-service.js fetch': [2, 'discord.js channels.fetch: Discord API only'],
    'server/discord/discord-service.js discord.js': [1, 'discord.js login: Discord gateway only'],
    // The generic .login matcher also catches the SDK's non-Discord handler.
    'server/my/routes.js discord.js': [1, 'My’s SDK silent SSO redirects the browser to Network’s configured OAuth endpoint, not Discord; the next value is the local completion path carrying a validated Network fanout return, never an outbound destination'],
    'server/domains/catalog.js fetch': [3, 'the tools catalog URL from operator config'],
    'server/today/live-follows.js fetch': [1, 'Live\'s internal URL from config (OV_LIVE_INTERNAL_URL): its public list of live streams, fixed path, 2.5 s timeout, held 10 s; never a request value'],
    'server/money/reasons.js fetch': [1, 'Quest\'s public catalog URL from operator config (QUESTS_URL, default https://openvibe.quest): the fixed /api/v1/quests path, 2.5 s timeout, held 10 minutes; it only names a quest id already in a ledger reason, and no request value names a host'],
    'server/home/payments.js fetch': [1, 'Billing internal URL from operator config (config.services.billing.internalUrl): fixed /api/v1/rates path to read the payment switch for the front door, no request value names a host, redirects refused, 2 s timeout; an error means closed'],
    'server/coins/routes.js fetch': [1, 'Billing internal URL from config (the person\'s Vibes with their own token, 2 s timeout)'],
    'server/usage/routes.js fetch': [1, 'Codes internal URL from config, fixed path /api/v1/me/spare (the person\'s plan windows with their own token, 2 s timeout); nothing from the request reaches the URL'],
    'server/today/receipts.js fetch': [1, 'Mail\'s internal URL from config (OV_MAIL_INTERNAL_URL, loopback 5250): the person\'s own token to the fixed path /api/v1/me/mail/receipts, 2.5 s timeout; never a request value names a host'],
    'server/wallet/routes.js fetch': [2, 'Billing internal URL from config (OV_BILLING_INTERNAL_URL, loopback 4600) only: the person\'s own token for /api/me/activity and every /api/me read and write, and — only while /api/me/activity is missing — the marked temporary journal fallback, a billing.balance.read service read scoped to the signed-in person\'s own usr_ id; the paths are fixed, a charge id must be a vch_ ULID and is percent-encoded, and no request value ever names a host. The second call site is Network\'s own loopback (config.internalUrl, else 127.0.0.1:<port>): the fixed path POST /internal/subject-assertions, which signs the person\'s own token into a 60-second subject assertion; the person\'s token is in the body, never in the URL, and no request value names a host'],
    'server/views/counts.js fetch': [3, 'Media\'s internal URL (12-16: also the single-item real=1 read of a creator\'s own cards, same base and path, ids from refOf) from config.services.media (operator config, loopback default), the fixed public /api/v1/views/counts path, refs JSON-encoded after refOf validates service/kind/id, 3 s timeout; and Community\'s internal URL from config.services.community (operator config, loopback default), the fixed /api/v1/comments/reactions path with section=item and refs JSON-encoded after likeRefOf validates service/type/id, the person\'s own Bearer when their request carried one, redirects refused, 1.5 s timeout; no request value names a host'],
    'server/frame/mentions.js fetch': [1, 'the composer\'s @ menu: Live (OV_LIVE_INTERNAL_URL / config.services.live) from operator config, the fixed /api/streams public list path, no request value names a host, redirects not followed, 2.5 s timeout; only public rows are read and no token is sent'],
    'server/frame/service.js fetch': [11, 'The search beacon relay (11-15, §AD.13 (1)): POST /api/v1/searched on Search\'s internal URL from config, a fixed path, the body cut to q and site, no redirects, 5 s. The comments relay (11-14, §AA.21): Community\'s internal URL from config, fixed /api/v1/comments paths with a checked cth_ thread id or comment id, the person\'s own Bearer only, redirects refused. The names relay (11-13): GET /api/v1/equipped and /api/v1/definitions on Inventory\'s internal URL from config, with usr_ ids and a fixed issuer only. The composer\'s pictures and posts go to OpenVibe.Community\'s fixed paths (POST /api/v1/spaces/status/attachments, POST /api/v1/posts) on its internal URL. Live and AI internal URLs from config (navbar ranking copy); https://<open site host>/privacy, hosts from the site registry only, no redirects, 5 s (legal links); Community internal URL from config for the menu composer relay (POST /api/frame/status, fixed path, the person\'s Bearer only); Billing and Inventory internal URLs from config for the wallet relays (/api/frame/wallet/…, fixed paths, a usr_/itd_ id must match its pattern, the person\'s Bearer only, no redirects, 8 s); Codes, Actor and Report internal URLs from config for the Dock relays (/api/frame/agent-view…, /agent/timeline, /agent/approvals/…, /agent/kill-switch, /tasks/…, /actor…, /session-reports/unread, fixed paths, product and id matched against patterns and percent-encoded, the person\'s Bearer only, no cookie, no redirects, 15 s); the AG-UI run stream relay uses a fixed /api/v1/runs/:id/events path, a validated task id, the trusted service URL, the person\'s Bearer, and no redirects'],
    'server/frame/menu-cards.js fetch': [2, 'https://<open site host>/.well-known/openvibe-menu.json, hosts from the site registry only, no redirects, 5 s, 64 KB (menu cards)'],
    'server/stats/open.js fetch': [1, 'open stats (/stats): fixed first-party loopback URLs only — Live (OV_LIVE_INTERNAL_URL, its public home numbers and service-token analytics totals) and Prometheus (PROMETHEUS_URL, loopback by default) with fixed queries; the request only picks 1, 7, 28, 30, 90 or 365 days'],
    'server/terms/discovery.js fetch': [3, 'Terms discovery: the operator-configured OpenVibe.AI internal URL (OV_AI_INTERNAL_URL, loopback default) at fixed /api/v1/runs create, poll, retry and cancel paths for the network.term_discovery workflow, with a cached svc:network service token scoped network.*, redirects refused, 5-10 s poll/cancel timeouts and the overall extraction deadline; a validated https published page\'s title/text is sent as data, never a URL or host the caller chooses'],
    'server/search-facade.js fetch': [1, 'Search for agents (plan-agent-web 04): OpenVibe.Search internal URL from operator config (config.services.search.internalUrl, loopback default), the fixed /api/v1/query path with query/scopes/site encoded, the caller Authorization forwarded, redirects refused, 8 s timeout; no request value names a host'],
    'server/admin/service-proxies.js fetch': [1, 'the admin panel proxies: Live\'s and Chat\'s internal URLs from config, fixed path prefixes, staff only'],
    'server/admin/review-queue.js fetch': [2, 'the reviewer queue: Wiki/Blog/News/Trade internal URLs from operator config (loopback defaults), fixed /api/v1/review-queue and review paths, ids percent-encoded, the signed-in staff member\'s own token, staff only'],
    'server/admin/ai-setup.js fetch': [2, 'the guided AI setup proxy: OpenVibe.AI internal URL from config.services (operator-set, loopback default), fixed /api/v1/setup paths, owner only, no caller-selected host or URL, 120 s timeout; and Codes\' public harness catalogue for the coding agents step (config.services.codes internal URL, loopback default, the fixed path /api/v1/harnesses, redirect: error, 5 s)'],
    'server/admin/ai-config-proxy.js fetch': [1, 'the owner settings proxy and the Setup tab (server/admin/setup.js calls through it): the reachable services\' internal URLs from config.services (operator-set, loopback defaults), fixed /internal/config and AI /api/v1/providers paths, service, namespace and key checked against the known names, owner only'],
    'server/integrations/github.js fetch': [1, 'fixed host api.github.com (asserted below)'],
    'server/link/send.js fetch': [8, 'browser-only Link Send requests to fixed same-origin routes (the session read, machine keys, the resumable transfer parts and the delivery list); page input supplies file bytes, never a URL or destination host'],
    'server/notifications/email-service.js http.request': [1, 'fixed host api.resend.com'],
    'server/layouts/index.js fetch': [1, 'OpenVibe.AI internal URL from operator config (OV_AI_INTERNAL_URL, loopback default); the fixed /api/v1/ui/layout/suggest path, a service token and the person\'s usr_ id in a header, never a request-selected host or URL'],
    'server/actions/index.js fetch': [7, 'The Action Center: OpenVibe.Actor, OpenVibe.Codes, OpenVibe.AI and OpenVibe.Domains (OV_ACTOR_INTERNAL_URL, OV_CODES_INTERNAL_URL, OV_AI_INTERNAL_URL, OV_DOMAINS_INTERNAL_URL, loopback), plus any service an operator names in OV_ACTIONS_SOURCES (off by default) that passes server/actions/sources.js: its base from OV_<SERVICE>_INTERNAL_URL or its contracts manifest (http(s), no credentials, no query), its list path only a GET route its own active contracts capability declares; the paths are fixed (the decide route, the cancel route, the retry route of Actor or AI, Actor\'s public GET /api/v1/skills catalogue, and Actor\'s POST /api/v1/runs for a catalogue skill whose id must match the skill id pattern), the subject is the signed-in person\'s own usr_ id, an item id must match [A-Za-z0-9_-]{1,80}, and no call follows a redirect (redirect: error, test/actions-sources.test.js)'],
    'server/profile/card.js fetch': [2, 'Operator-configured Quest and Live bases only, fixed paths with encoded canonical identities, no redirects, two second timeout'],
    'server/profile/public.js fetch': [5, 'Inventory, Quest and Play use configured service bases and checked subject IDs. Live and Space use public JSON by validated subject; Community pastes use an encoded username. Place reads use configured service bases, fixed paths, no redirects, 2 s timeouts and no caller token or host'],
    'server/profile/pictures.js fetch': [2, 'Pics references (12-26): a HEAD to Media\'s own public /o/<id> at the operator-configured internal URL (config.services.media.internalUrl); the stored picture URL only supplies a med_ id matched by /^https:\\/\\/openvibe\\.media\\/o\\/(med_[0-9A-Za-z]{26})$/ (anything else is never fetched), so no caller value names a host or path; redirects are followed only because Media 302s to its own presigned storage or edge copy; no credential, 2.5 s timeout'],
    'server/profile/brand-picture.js fetch': [1, 'the admin brand readback (staff only, off until NETWORK_BRAND_PROFILES lists handles): a listed brand account\'s own stored picture, only when shownAvatar says it is on the fixed host openvibe.media (https); a GET of the first 64 KB with a Range header, the stream read no further, 6 s timeout; no request value names a host'],
    'server/profile/avatar.js fetch': [5, 'Live (push) and Media (ingest, release) internal URLs from config, and OpenVibe.AI\'s internal URL for the photo\'s look (12-12, /tune: the photo goes as a data URL, nothing is fetched from it); a picture is never fetched here — Media\'s ingest fetches it (asserted below)'],
    'server/push/push-service.js web-push': [1, 'a person\'s push endpoint: endpointAllowed() at subscribe and send, connections through safeLookup (asserted below)'],
    'server/registry/deploy-drift.js fetch': [2, 'fixed hosts: api.github.com (compare) and github.com (git ls-refs); the repository matches REPO_RE (OpenVibers/ only)'],
    'server/registry/ecosystem.js fetch': [2, 'service URLs from openvibe-contracts manifests and operator env overrides'],
    'server/registry/library-tags.js fetch': [2, 'fixed hosts api.github.com and git.openvibe.codes (the mirror, when GitHub refuses)'],
    'server/link/release.js fetch': [3, 'Link\'s own release page: fixed hosts only — GitHub git-upload-pack for release tags, GitHub releases/latest API for asset metadata, and a HEAD to the fixed github.com/OpenVibers/OpenVibe.Link/releases/latest page when REST is rate limited; the HEAD does not follow the redirect and its destination must be the expected GitHub release tag path; all requests time out after 8 s, no visitor value names a host, and the answer is cached for 15 minutes'],
    'server/link/agents.js fetch': [3, 'the agent relay calls only fixed internal services from operator config: Bot /api/v1/machines/:id/relay (the machine id is a checked dev_ id, percent-encoded, the person in a header), Actor /a2a/v1/tasks and the Actor task read (the task id percent-encoded); no request value names a host, all 8-20 s timeouts'],
    'server/link/exit.js fetch': [1, 'one GET to the fixed /api/v1/nodes of the internal Bot service from operator config: no caller-chosen host, path or query, redirects refused, 2.5 s timeout'],
    'server/registry/placement.js fetch': [1, 'Your machines: a person\'s choice of machines (12-13), relayed to OpenVibe.Run at the internal URL from operator config (OV_RUN_INTERNAL_URL, loopback by default), the fixed /api/v1/me/placement path, the person\'s own token, only { community } passed, redirects refused, 8 s timeout'],
    'server/registry/machines.js fetch': [1, 'the machines hub calls Bot: the internal URL from operator config (OV_BOT_INTERNAL_URL, loopback by default), the paths are fixed, the machine id is a checked dev_ id (percent-encoded) and the person is named in a header, never in the URL'],
    'server/presence/index.js fetch': [1, "Live's internal URL from operator config (loopback default): its public /api/streams (fixed path, 2 s timeout, held 30 s); never a request value names a host"],
    'server/updates/routes.js fetch': [1, 'OV_BLOG_INTERNAL_URL (operator config)'],
    'server/profile/brand-outside.js fetch': [1, 'the brand readback (plan new 373, an operator\'s script only, no route): signed-out GETs to the fixed https hosts discord.com, t.me and api.github.com with fixed paths and an id checked by each service\'s pattern and percent-encoded, and of each shown picture only on its service\'s own image host (cdn.discordapp.com, cdnN.telesco.pe or cdnN.cdn-telegram.org, avatars.githubusercontent.com; a Range GET of its first 64 KB, read no further); any other host is refused before the request, a redirect is followed by hand only to the same https host (three hops at most), no cookie or token is sent, one 10 s timeout and a 1 MB body cap'],
};

/** JS source with comments blanked (strings, template literals and regex literals kept). */
function stripComments(src) {
    let o = '';
    let i = 0;
    let prev = '';
    const n = src.length;
    while (i < n) {
        const c = src[i];
        const d = src[i + 1];
        if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') { o += ' '; i++; } continue; }
        if (c === '/' && d === '*') { const end = src.indexOf('*/', i + 2); const stop = end < 0 ? n : end + 2; o += src.slice(i, stop).replace(/[^\n]/g, ' '); i = stop; continue; }
        if (c === '\'' || c === '"' || c === '`') {
            let j = i + 1;
            while (j < n && src[j] !== c) { if (src[j] === '\\') j++; j++; }
            o += src.slice(i, j + 1); i = j + 1; prev = c; continue;
        }
        if (c === '/' && (prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev))) {
            let j = i + 1; let cls = false;
            while (j < n && src[j] !== '\n') { if (src[j] === '\\') { j += 2; continue; } if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; else if (src[j] === '/' && !cls) break; j++; }
            o += src.slice(i, j + 1); i = j + 1; prev = '/'; continue;
        }
        o += c;
        if (!/\s/.test(c)) prev = c;
        i++;
    }
    return o;
}

function inventory(root) {
    const found = {};
    const walk = (d) => {
        for (const f of fs.readdirSync(d)) {
            const p = path.join(d, f);
            if (fs.statSync(p).isDirectory()) { walk(p); continue; }
            if (!p.endsWith('.js')) continue;
            const src = stripComments(fs.readFileSync(p, 'utf8'));
            for (const [kind, re] of Object.entries(PATTERNS)) {
                const k = (src.match(re) || []).length;
                if (k) found[`${path.relative(root, p).split(path.sep).join('/')} ${kind}`] = k;
            }
        }
    };
    walk(path.join(root, 'server'));
    return found;
}

(async () => {
    const t0 = Date.now();

    // ── 4. Ratchet ───────────────────────────────────────────────────
    assert.strictEqual(stripComments("const a = '/* not a comment */'; // fetch(x)\n/* fetch(y) */ fetch(z); const r = /\\/\\*/;").match(PATTERNS.fetch).length, 1, 'the stripper keeps strings and drops comments');
    const inv = inventory(path.join(__dirname, '..'));
    const unreviewed = Object.entries(inv).filter(([k, n]) => !REVIEWED[k] || REVIEWED[k][0] !== n).map(([k, n]) => `${k}: ${n} call site(s)${REVIEWED[k] ? ` (reviewed: ${REVIEWED[k][0]})` : ' (not reviewed)'}`);
    assert.deepStrictEqual(unreviewed, [], `outbound call sites changed; review each and update REVIEWED in this file:\n${unreviewed.join('\n')}`);
    const myRoutes = fs.readFileSync(path.join(__dirname, '..', 'server', 'my', 'routes.js'), 'utf8');
    assert.match(stripComments(myRoutes), /\breturn\s+client\.handlers\.login\(routed, res\)/, 'the one reviewed My login is the SDK handler, not a different outbound login');
    const gone = Object.keys(REVIEWED).filter((k) => !inv[k]);
    assert.deepStrictEqual(gone, [], `reviewed call sites no longer exist; drop them from REVIEWED:\n${gone.join('\n')}`);

    // ── 1. Web push ──────────────────────────────────────────────────
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ssrf-'));
    const log = console.log; console.log = () => {};
    const db = await getDb();
    await push.initVapid(db);
    console.log = log;
    await db.prepare("INSERT INTO users (id, username, password_hash) VALUES (7, 'pushy', 'x')").run();
    const listener = await counter();
    const P = listener.port;
    const keys = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' };
    const refusedAtSubscribe = [];
    for (const endpoint of internalUrls(P)) {
        try { await push.subscribe(7, { endpoint, keys }); refusedAtSubscribe.push(`accepted ${endpoint}`); } catch (e) { assert.match(e.message, /Invalid push subscription/); }
    }
    assert.deepStrictEqual(refusedAtSubscribe, [], 'every internal endpoint is refused at subscribe');
    await push.subscribe(7, { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys });   // a real push service is fine
    await push.subscribe(7, { endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/abc', keys });
    assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = 7').get()).n, 2);
    await db.prepare('DELETE FROM push_subscriptions').run();
    // Rows stored before the rule, and names that resolve inward at send time.
    const rows = [`https://127.0.0.1:${P}/x`, `https://[::ffff:127.0.0.1]:${P}/x`, `https://2130706433:${P}/x`, `https://localhost:${P}/x`,
        `https://loop.example.com:${P}/x`, `https://loop.example.com.:${P}/x`, `https://v6loop.example.com:${P}/x`, `https://meta.example.com:${P}/x`, `https://mixed.example.com:${P}/x`,
        `https://rebind.example.com:${P}/x`, `https://pub.example.com:${P}/x`];
    const ins = db.prepare('INSERT INTO push_subscriptions (user_id, endpoint, keys_p256dh, keys_auth) VALUES (7, ?, ?, ?)');
    for (const e of rows) await ins.run(e, keys.p256dh, keys.auth);
    connects.length = 0;
    await withPushConnectorFixture(() => push.sendPush(7, { title: 't', message: 'm' }));
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(listener.count(), 0, `no push reached the loopback listener (connects: ${connects.join(', ')})`);
    for (const name of ['loop.example.com', 'loop.example.com.', 'v6loop.example.com', 'meta.example.com', 'mixed.example.com']) {
        assert.ok(connects.includes(`${name} denied`), `${name}: refused where the connection is made (${connects.join(', ')})`);
    }
    assert.ok(connects.includes(`rebind.example.com→${PUBLIC} ${P}`), 'a rebinding name: the socket connects to the address that was checked');
    assert.ok(connects.includes(`pub.example.com→${PUBLIC} ${P}`), 'public names are still pushed to (positive control)');
    assert.deepStrictEqual(connects.filter((c) => !c.endsWith(' denied') && !c.includes(`→${PUBLIC} `)), [], 'no connection to any internal address');
    const left = (await db.prepare('SELECT endpoint FROM push_subscriptions').all()).map((r) => r.endpoint);
    assert.ok(!left.some((e) => /127\.0\.0\.1|\[::ffff|2130706433|localhost/.test(e)), 'rows with an internal address are dropped');
    await listener.close();

    // ── 2. Avatars: Network itself never fetches a picture (Media's ingest does) ─────────
    // An accepted source is handed to Media; what must not happen is a look-alike or internal address being
    // rewritten onto our own media host, which Network used to fetch. (Part 3 proves no connection is made.)
    const hostOf = (x) => { try { return new URL(x).hostname.toLowerCase(); } catch { return null; } };
    for (const u of [...internalUrls(8443, '/a.png'), 'https://openvibe.media@127.0.0.1/a.png', 'https://openvibe.media.evil.test/a.png', 'https://127.0.0.1/p/abc/screenshot', 'https://[::1]/p/abc']) {
        const n = normalizeAvatar(u);
        assert.ok(!n.url || hostOf(u) === 'openvibe.media' || hostOf(n.url) !== 'openvibe.media', `${u}: not rewritten to openvibe.media (${JSON.stringify(n)})`);
    }

    // ── 3. The booted server ─────────────────────────────────────────
    // Media's ingest, stubbed: it records what Network asked it to import (Media does the fetching).
    const http = require('http');
    const ingested = [];
    const media = http.createServer((req, res) => {
        let b = ''; req.on('data', (d) => { b += d; });
        req.on('end', () => { try { const j = JSON.parse(b); ingested.push({ path: req.url, url: j.url, subject: j.subject }); } catch { /* */ } res.writeHead(422, { 'content-type': 'application/json' }).end('{"ok":false,"error":"refused"}'); });
    });
    await new Promise((r) => media.listen(0, '127.0.0.1', r));
    const w = await buildWorld({ label: 'ssrf', env: { OV_MEDIA_INTERNAL_URL: `http://127.0.0.1:${media.address().port}` } });
    const target = await counter();
    try {
        const T = target.port;
        const before = w.connects().length;
        for (const u of internalUrls(T, '/a.png').slice(0, 20)) await w.call('alice', 'PUT', '/api/profile/avatar', { source: u });
        const app = await w.call('alice', 'PATCH', `/api/v1/projects/${w.dev.PA.id}/apps/${w.dev.PA.app}`, { redirect_uris: [`https://127.0.0.1:${T}/cb`, `http://localhost:${T}/cb`] });
        assert.ok(app.status < 500, `redirect URIs are validated, not fetched (${app.status})`);
        for (const ru of [`https://127.0.0.1:${T}/cb`, `http://localhost:${T}/cb`]) {
            await w.call('alice', 'GET', `/oauth/authorize?client_id=${w.dev.PA.app}&redirect_uri=${encodeURIComponent(ru)}&response_type=code&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`);
            await w.call(null, 'POST', '/oauth/confirm', { token: w.users.alice.token, client_id: w.dev.PA.app, redirect_uri: ru });
        }
        for (const e of internalUrls(T).slice(0, 12)) {
            const r = await w.call('alice', 'POST', '/api/push/subscribe', { subscription: { endpoint: e, keys } });
            assert.strictEqual(r.status, 400, `push subscribe refuses ${e}`);
        }
        const gh = await w.call(w.callers.owner, 'POST', '/api/admin/integrations/github/test', {});
        assert.ok(gh.status < 500 || gh.status === 502, `github test answered (${gh.status})`);
        await new Promise((r) => setTimeout(r, 500));
        const made = w.connects().slice(before);
        assert.strictEqual(target.count(), 0, 'nothing connected to the address a person named');
        assert.deepStrictEqual(made.filter((c) => c.endsWith(` ${T}`)), [], 'no connection to the chosen port at all');
        const hosts = new Set(made.map((c) => c.split(' ')[0]));
        // The menu-cards fetcher (server/frame/menu-cards.js, reviewed above) reads every open site's fixed
        // https://<site host>/.well-known/openvibe-menu.json on a five-minute timer, so whether it runs during this test
        // is timing. The hosts it may reach are exactly the open sites' hosts in server/frame/sites.js (openvibe.live,
        // openre.stream, ...), never a value a person named; anything else, a look-alike included, is unexpected.
        // The feed's sources (server/feed/sources.js) read the same fixed hosts on their own timers, including the
        // products another service serves on a domain of its own (openvibe.pics, openvibe.download): on a busy machine
        // they run inside this window (the forge runner, 2026-11-19), and they are fixed hosts too.
        const sitesModule = require('../server/frame/sites');
        const SITE_HOSTS = new Set([
            ...sitesModule.SITES.filter((s) => s.status === 'open').map((s) => s.host),
            ...sitesModule.PRODUCTS.map((p) => p.host),
        ]);
        for (const h of hosts) assert.ok(['127.0.0.1', 'discord.com', 'gateway.discord.gg', 'api.github.com'].includes(h) || SITE_HOSTS.has(h), `unexpected destination ${h}`);
        assert.match(gh.text, /no egress to api\.github\.com|could not be reached/, 'the GitHub integration test goes to api.github.com only (the egress guard refuses the socket; undici surfaces it as a fetch failure)');
        assert.ok(ingested.length >= 10 && ingested.every((x) => x.path === '/internal/avatar-ingest'), `avatar imports went to Media's ingest instead (${ingested.length})`);
        assert.ok(ingested.some((x) => x.url === `https://127.0.0.1:${T}/a.png`), 'Media was asked to import the URL; Network did not fetch it');
        assert.ok(ingested.every((x) => x.subject === w.users.alice.subject), 'the import names its owner by subject, so Media records it on the object');
    } finally {
        await target.close();
        await new Promise((r) => media.close(r));
        await w.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    out(`security ssrf: ${Object.keys(inv).length} reviewed call sites, all checks passed (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
