'use strict';

/**
 * Server request analytics for OpenVibe.Network itself (plan-analytics-1219 P1, turning it on).
 *
 * One bounded event per finished request goes to Network's P1 ingest through openvibe-sdk/analytics. Off unless
 * ANALYTICS_INGEST_URL is set: a missing 32-byte ANALYTICS_VISITOR_KEY or service-token signer turns the collector
 * off with one warning, never the service. Network's application serves several hosts, so requests are only
 * collected on the approved site hosts (by default `openvibe.network`, or the `svc:network` sites in
 * NETWORK_ANALYTICS_P1_SOURCES); each host is its own SDK collector with that canonical site. Requests on other hosts
 * are ignored rather than attributed to Network.
 *
 * Behind Network's proxy, `req.ip` is Express's trusted client address (trust proxy = Cloudflare → Nginx → Node), so
 * the SDK hashes that address or omits identity rather than grouping distinct visitors behind one socket peer.
 * `describeRequest` sends the full Express route template (mount prefix included) through the estate's metrics
 * routeLabel, never a raw path or query.
 *
 * Network signs its own svc:network token with selfToken (scope network.analytics.ingest) only while the documented
 * principal grant for client `network`, capability `network.analytics.ingest`, audience `openvibe.network` is
 * active: a missing, expired or revoked grant stops minting. The deployment must list the approved site(s) under
 * svc:network in NETWORK_ANALYTICS_P1_SOURCES and set ANALYTICS_INGEST_URL + ANALYTICS_VISITOR_KEY to turn it on.
 */
const { collect } = require('openvibe-sdk/analytics');
const { routeLabel } = require('openvibe-shared/metrics');

const SITE = 'openvibe.network';
const INGEST_SCOPE = 'network.analytics.ingest';
const CLIENT_ID = 'network';
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function normalizeHost(value) {
    return String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/:\d+$/, '').replace(/\.$/, '');
}

function requestHost(req) {
    const raw = req && req.headers && req.headers.host;
    if (typeof raw !== 'string') return '';
    return normalizeHost(raw.split(',')[0]);
}

/** The approved site hosts from an explicit option, config.analytics.hosts, or NETWORK_ANALYTICS_P1_SOURCES. */
function approvedHosts({ hosts, analytics = {}, env = process.env } = {}) {
    let list = hosts;
    if (!Array.isArray(list)) list = analytics.hosts;
    if (!Array.isArray(list)) list = analytics.sites;
    if (!Array.isArray(list) && env && env.NETWORK_ANALYTICS_P1_SOURCES) {
        try {
            const parsed = JSON.parse(env.NETWORK_ANALYTICS_P1_SOURCES);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed['svc:network'])) list = parsed['svc:network'];
        } catch { /* invalid source map: collector falls back to its own site */ }
    }
    const out = [];
    for (const value of Array.isArray(list) ? list : []) {
        const host = normalizeHost(value);
        if (HOST_RE.test(host) && !out.includes(host)) out.push(host);
    }
    return out.length ? out : [SITE];
}

/** The full Express route template (mount prefix included), or null. Never a raw URL or query. */
function describeRequest(req) {
    try {
        if (!req || !req.route) return { route: null };
        const label = routeLabel(req);
        return { route: label && label !== 'unmatched' ? label : null };
    } catch {
        return { route: null };
    }
}

/** Network's trusted client address behind Cloudflare → Nginx → Node, as Express computes it. */
function clientIp(req) {
    if (!req) return null;
    if (typeof req.ip === 'string' && req.ip) return req.ip;
    return req.socket ? req.socket.remoteAddress || null : null;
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
    try {
        const collectors = new Map();
        for (const site of sites) {
            collectors.set(site, collect({
                site, ingestUrl, fetch: fetchImpl, visitorKey, getServiceToken,
                clientIp, describeRequest,
            }));
        }
        const all = () => [...collectors.values()];
        const middleware = (req, res, next) => {
            const host = requestHost(req);
            const collector = collectors.get(host)
                || (host.startsWith('www.') ? collectors.get(host.slice(4)) : null);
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
            const host = requestHost(req);
            const collector = collectors.get(host)
                || (host.startsWith('www.') ? collectors.get(host.slice(4)) : null);
            return collector ? collector.recordUpgrade(req, result) : false;
        };
        middleware.hosts = sites.slice();
        return middleware;
    } catch (e) {
        log.warn(`[Analytics] collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector, createNetworkTokenSource, SITE, INGEST_SCOPE, CLIENT_ID, approvedHosts, describeRequest };
