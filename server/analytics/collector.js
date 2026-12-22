'use strict';

/**
 * Server request analytics for OpenVibe.Network itself (plan-analytics-1219 P1, turning it on).
 *
 * One bounded event per finished request goes to Network's P1 ingest through openvibe-sdk/analytics. Off unless
 * ANALYTICS_INGEST_URL is set: a missing 32-byte ANALYTICS_VISITOR_KEY or service-token signer turns the collector
 * off with one warning, never the service. Network's application serves several hosts, so requests are only
 * collected on the approved site hosts: when NETWORK_ANALYTICS_P1_SOURCES is unset the default is `openvibe.network`;
 * when set it must be a valid source map whose `svc:network` sites are canonical domains owned by Network (the same
 * explicit allowlist and single-owner rule as the P1 receiver). An explicitly empty, invalid or other-service-only
 * map turns collection off instead of falling back to the default. Each approved host is its own SDK collector under
 * that canonical site; requests on other hosts are ignored rather than attributed to Network.
 *
 * Behind Network's proxy, `req.ip` is Express's trusted client address (trust proxy = Cloudflare → Nginx → Node).
 * Without a trusted forwarded client address the collector passes null to the SDK, which omits visitor and session
 * IDs instead of hashing the socket peer. `describeRequest` sends the full Express route template (mount prefix
 * included) through the estate's metrics routeLabel, or a server-set fixed label for middleware routes such as
 * Link's `/machines` hub, never a raw path or query. The local ingest route itself is never collected, even when
 * the outbound receiver lives at a different path.
 *
 * Network signs its own svc:network token with selfToken (scope network.analytics.ingest) only while the documented
 * principal grant for client `network`, capability `network.analytics.ingest`, audience `openvibe.network` is
 * active: a missing, expired or revoked grant stops minting. The deployment must list the approved site(s) under
 * svc:network in NETWORK_ANALYTICS_P1_SOURCES and set ANALYTICS_INGEST_URL + ANALYTICS_VISITOR_KEY to turn it on.
 */
const { collect } = require('openvibe-sdk/analytics');
const { routeLabel } = require('openvibe-shared/metrics');
const contracts = require('openvibe-contracts');
const { skip } = require('openvibe-shared/ready');
const { parseSourceSites, MOUNT: P1_MOUNT } = require('./p1-routes');

const SITE = 'openvibe.network';
const INGEST_SCOPE = 'network.analytics.ingest';
const CLIENT_ID = 'network';
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ROUTE_LABEL_RE = /^\/(?!\/)[A-Za-z0-9_:/.*{}@+-]{0,199}$/;
const LOCAL_INGEST_PATH = `${P1_MOUNT}/ingest`.toLowerCase();
let canonicalOwners = null;

function normalizeHost(value) {
    return String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/:\d+$/, '').replace(/\.$/, '');
}

function requestHost(req) {
    const raw = req && req.headers && req.headers.host;
    if (typeof raw !== 'string') return '';
    return normalizeHost(raw.split(',')[0]);
}

/** Manifest domain -> canonical service owner, from Contracts. Duplicate domains are ambiguous (null). */
function ownersByHost() {
    if (canonicalOwners) return canonicalOwners;
    const owners = new Map();
    const manifests = contracts && contracts.services && Array.isArray(contracts.services.manifests) ? contracts.services.manifests : [];
    for (const service of manifests) {
        for (const domain of Array.isArray(service.domains) ? service.domains : []) {
            const host = normalizeHost(domain);
            if (!HOST_RE.test(host)) continue;
            if (owners.has(host) && owners.get(host) !== service.id) owners.set(host, null);
            else owners.set(host, service.id);
        }
    }
    canonicalOwners = owners;
    return owners;
}

function networkOwnedHost(host) {
    return ownersByHost().get(host) === CLIENT_ID;
}

/** Validate an explicit host list: every entry must be a valid canonical domain owned by Network. */
function ownedHosts(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const value of list) {
        const host = normalizeHost(value);
        if (!HOST_RE.test(host) || !networkOwnedHost(host)) return [];
        if (!out.includes(host)) out.push(host);
    }
    return out;
}

/** Parse the explicit source map with the receiver's own uniqueness rules and keep only Network-owned sites. */
function sourceMapHosts(raw) {
    let sources;
    try { sources = parseSourceSites(raw); } catch { return []; }
    const own = sources.get('svc:network');
    if (!own || !own.size) return [];
    return ownedHosts([...own]);
}

/**
 * The approved canonical site hosts: explicit option, config sources/hosts, or NETWORK_ANALYTICS_P1_SOURCES.
 * The default openvibe.network applies only when no host configuration is present; configured empty, invalid or
 * other-service-only maps fail closed (no hosts).
 */
function approvedHosts({ hosts, analytics = {}, env = process.env } = {}) {
    if (hosts !== undefined) return ownedHosts(hosts);
    if (analytics.sources !== undefined) return sourceMapHosts(analytics.sources);
    if (analytics.hosts !== undefined && analytics.hosts !== null) return ownedHosts(analytics.hosts);
    if (analytics.sites !== undefined && analytics.sites !== null) return ownedHosts(analytics.sites);
    if (env && Object.prototype.hasOwnProperty.call(env, 'NETWORK_ANALYTICS_P1_SOURCES') && env.NETWORK_ANALYTICS_P1_SOURCES !== undefined) {
        return sourceMapHosts(env.NETWORK_ANALYTICS_P1_SOURCES);
    }
    return [SITE];
}

/** The full Express route template (mount prefix included), or null. Never a raw URL or query. */
function describeRequest(req) {
    try {
        if (!req) return { route: null };
        if (typeof req.ovAnalyticsRoute === 'string' && ROUTE_LABEL_RE.test(req.ovAnalyticsRoute)) return { route: req.ovAnalyticsRoute };
        if (!req.route) return { route: null };
        const label = routeLabel(req);
        return { route: label && label !== 'unmatched' ? label : null };
    } catch {
        return { route: null };
    }
}

/**
 * Network's trusted client address behind Cloudflare → Nginx → Node, as Express computes it. Without a trusted
 * forwarded address (no X-Forwarded-For accepted by the app's trust proxy) returns null so the SDK omits visitor and
 * session IDs instead of hashing the socket peer.
 */
function clientIp(req) {
    if (!req) return null;
    let ips;
    try { ips = req.ips; } catch { ips = null; }
    if (!Array.isArray(ips) || ips.length === 0) return null;
    return typeof req.ip === 'string' && req.ip ? req.ip : null;
}

function isLocalIngest(req) {
    const raw = req && (req.originalUrl !== undefined ? req.originalUrl : req.url);
    if (typeof raw !== 'string' || !raw) return false;
    return raw.split('?', 1)[0].toLowerCase().replace(/\/+$/, '') === LOCAL_INGEST_PATH;
}

/**
 * The service-token provider for Network's own collector: require an active principal grant before asking the
 * self-signer to mint the capability. `getDb` and `getSelfToken` are read lazily because the collector mounts
 * before the database and signing keys load at boot.
 */
function createNetworkTokenSource({ getDb, getSelfToken, clientId = CLIENT_ID, audience = SITE, capability = INGEST_SCOPE } = {}) {
    return async function getServiceToken() {
        const db = typeof getDb === 'function' ? await getDb() : getDb;
        if (!db || typeof db.prepare !== 'function') throw new Error('Network analytics service token unavailable: database unavailable');
        const { grantsFor } = require('../identity/principals');
        const grants = await grantsFor(db, clientId, audience);
        if (!grants.some((grant) => grant && grant.capability === capability)) {
            throw new Error(`Network analytics service token unavailable: no active grant for ${clientId} ${capability} (${audience})`);
        }
        const token = typeof getSelfToken === 'function' ? await getSelfToken(audience, [capability]) : null;
        if (!token) throw new Error('Network analytics service token unavailable');
        return token;
    };
}

function emptyStats() { return { captured: 0, delivered: 0, dropped: 0, failedBatches: 0, buffered: 0 }; }

/**
 * The outbound transport's last outcome, so a lost receiver is visible instead of silently dropped. Failure kinds are
 * a fixed vocabulary (`token`, `timeout`, `network`, `http_<status>`); no URL, token or error message is kept.
 */
function createTransportState(now = Date.now) {
    const state = { okAt: null, failAt: null, failure: null };
    const fail = (kind) => { state.failAt = now(); state.failure = kind; };
    return {
        fetch: (fetchImpl) => async (url, init) => {
            let response;
            try { response = await fetchImpl(url, init); } catch (e) {
                fail(e && (e.name === 'AbortError' || e.name === 'TimeoutError') ? 'timeout' : 'network');
                throw e;
            }
            const status = Number(response && response.status);
            if (status === 202) state.okAt = now();
            else fail(Number.isInteger(status) && status >= 100 && status <= 599 ? `http_${status}` : 'network');
            return response;
        },
        token: (getServiceToken) => async () => {
            try { return await getServiceToken(); } catch (e) { fail('token'); throw e; }
        },
        snapshot: () => ({ ...state }),
    };
}

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

/**
 * The /api/ready check for the producer side (optional: a lost receiver degrades, never 503s). Unset or explicitly
 * empty ANALYTICS_INGEST_URL and no approved hosts are `skipped`; set-but-off is a failure, as is a last send that
 * failed after the last delivered batch. Recovery (a 202 after the failure) is ok again, with the failure still shown.
 * Wire success here proves the receiver answered, not that a deploy or a rollup is live.
 */
function collectorReadinessCheck({ collector, config } = {}) {
    const ingestUrl = String(((config && config.analytics) || {}).ingestUrl || '').trim();
    return () => {
        if (!ingestUrl) return skip('not configured');
        if (!collector) return 'ANALYTICS_INGEST_URL is set but the collector is off (see the boot warning)';
        if (!collector.hosts || !collector.hosts.length) return skip('no approved Network site hosts');
        const s = collector.stats();
        const t = typeof collector.transport === 'function' ? collector.transport() : { okAt: null, failAt: null, failure: null };
        const detail = {
            hosts: collector.hosts.slice(), captured: s.captured, delivered: s.delivered, dropped: s.dropped,
            failed_batches: s.failedBatches, buffered: s.buffered,
            last_delivered_at: iso(t.okAt), last_failure_at: iso(t.failAt), last_failure: t.failure,
        };
        if (t.failAt != null && (t.okAt == null || t.failAt >= t.okAt)) {
            return { ok: false, error: `ingest failing since ${iso(t.failAt)} (${t.failure}); ${s.dropped} events dropped`, detail };
        }
        if (t.okAt == null) return skip('no batch sent yet', detail);
        return { detail };
    };
}

/**
 * @returns {null | Function} the SDK collector middleware (with .stats/.flush/.stop), or null when off.
 */
function createAnalyticsCollector({ config, getServiceToken, fetchImpl = globalThis.fetch, log = console, hosts, env = process.env } = {}) {
    const cfg = config || {};
    const analytics = cfg.analytics || {};
    const ingestUrl = String(analytics.ingestUrl || '').trim().replace(/\/+$/, '');
    if (!ingestUrl) return null;
    const visitorKey = String(analytics.visitorKey || '').trim();
    if (!visitorKey) {
        log.warn('[Analytics] collector off: ANALYTICS_INGEST_URL is set but ANALYTICS_VISITOR_KEY is not');
        return null;
    }
    if (typeof getServiceToken !== 'function') {
        log.warn('[Analytics] collector off: ANALYTICS_INGEST_URL is set but Network has no service-token signer');
        return null;
    }
    const sites = approvedHosts({ hosts, analytics, env });
    if (!sites.length && log && typeof log.warn === 'function') {
        log.warn('[Analytics] collector off: no approved Network site hosts (NETWORK_ANALYTICS_P1_SOURCES has no valid svc:network sites)');
    }
    try {
        const transport = createTransportState();
        const trackedFetch = transport.fetch(fetchImpl);
        const trackedToken = transport.token(getServiceToken);
        const collectors = new Map();
        for (const site of sites) {
            collectors.set(site, collect({
                site, ingestUrl, fetch: trackedFetch, visitorKey, getServiceToken: trackedToken,
                clientIp, describeRequest,
            }));
        }
        const all = () => [...collectors.values()];
        const collectorFor = (req) => {
            const host = requestHost(req);
            return collectors.get(host)
                || (host.startsWith('www.') ? collectors.get(host.slice(4)) : null);
        };
        const middleware = (req, res, next) => {
            if (isLocalIngest(req)) return next();
            const collector = collectorFor(req);
            if (!collector) return next();
            return collector(req, res, next);
        };
        middleware.stats = () => all().reduce((sum, collector) => {
            const s = collector.stats();
            for (const key of Object.keys(sum)) sum[key] += Number(s[key]) || 0;
            return sum;
        }, emptyStats());
        middleware.flush = () => Promise.all(all().map((collector) => collector.flush())).then(() => undefined);
        middleware.stop = () => Promise.all(all().map((collector) => collector.stop())).then(() => undefined);
        middleware.recordUpgrade = (req, result = {}) => {
            if (isLocalIngest(req)) return false;
            const collector = collectorFor(req);
            return collector ? collector.recordUpgrade(req, result) : false;
        };
        middleware.hosts = sites.slice();
        middleware.transport = transport.snapshot;
        return middleware;
    } catch (e) {
        log.warn(`[Analytics] collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector, createNetworkTokenSource, collectorReadinessCheck, SITE, INGEST_SCOPE, CLIENT_ID, LOCAL_INGEST_PATH, approvedHosts, describeRequest };
