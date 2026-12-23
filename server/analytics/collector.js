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
 * One approved host's settled send outcomes, read from the SDK collector's own counters (never from the transport,
 * so the reviewed outbound scope stays the SDK's and a late reply after the SDK gave up cannot read as delivered).
 * A batch is observed from its token lookup to the moment the SDK settles it, and is labelled then, once: `delivered`
 * advancing is a delivered batch, `failedBatches` advancing is a failure; the first failure after a delivered batch
 * (or the cold start) stamps the settle time as when the host began failing, and later failures in the same run keep
 * it, so the time says since when and never moves with each visitor's batch. Failure kinds
 * are a fixed vocabulary — `token` (the lookup failed, gave an unusable token or was still pending when the batch
 * settled) or `ingest` (a usable token, and the receiver did not acknowledge: HTTP error, network error or timeout);
 * no URL, token or error message is kept. Reading never labels or stamps anything, so the same settled batch reads
 * the same whenever /api/ready is asked: while a batch is in flight a read shows the state before it, and a failure
 * no batch was seen to start (nothing to attribute it to) reads as `unknown` with no time.
 *
 * A lookup that outlives its batch releases the SDK's token slot as soon as that batch settles and is shared by the
 * next batch, so the SDK never refuses a batch unseen for a still-pending lookup.
 */
function createHostOutcomes(now = () => Date.now()) {
    const state = { okAt: null, failAt: null, failure: null, last: null };
    const seen = { delivered: 0, failedBatches: 0 };
    let batch = null;          // the batch whose token lookup was seen, until the SDK settles it
    let lookup = null;         // the pending service-token lookup, shared until it settles
    const take = (s) => {
        const delta = { delivered: Math.max(0, s.delivered - seen.delivered), failed: Math.max(0, s.failedBatches - seen.failedBatches) };
        seen.delivered = Math.max(seen.delivered, s.delivered);
        seen.failedBatches = Math.max(seen.failedBatches, s.failedBatches);
        return delta;
    };
    /** A failed batch: the kind is the latest batch's, the time is when the current run of failures began. */
    const failed = (target, failure, at) => Object.assign(target, { failAt: target.last === 'fail' ? target.failAt : at, failure, last: 'fail' });
    /** Counters no seen batch owns: an unattributable failure (cause and time unknown) wins over a delivery. */
    const unseen = (target, delta) => {
        if (delta.failed) failed(target, 'unknown', null);
        else if (delta.delivered) target.last = 'ok';
        return target;
    };
    const usable = (token) => typeof token === 'string' && token.length > 0 && !/\s/.test(token);
    return {
        /** Wrap the token source for one SDK collector; `sdk()` is that collector, read lazily. */
        token: (getServiceToken, sdk) => async () => {
            const collector = sdk();
            unseen(state, take(collector.stats()));                // earlier batches nobody saw start
            const current = { token: 'pending' };
            batch = current;
            // The batch asking for this token is the SDK's in-flight send: flush() returns it without starting another.
            const settled = Promise.resolve(collector.flush());
            const done = () => {
                const delta = take(collector.stats());
                if (batch === current) batch = null;
                if (delta.failed) failed(state, current.token === 'ok' ? 'ingest' : 'token', now());
                else if (delta.delivered) Object.assign(state, { okAt: now(), last: 'ok' });
            };
            settled.then(done, done);
            if (!lookup) {
                const pending = Promise.resolve().then(() => getServiceToken());
                const clear = () => { if (lookup === pending) lookup = null; };
                pending.then(clear, clear);
                lookup = pending;
            }
            const gaveUp = settled.then(() => { throw new Error('Network analytics service token: the batch settled before the lookup'); });
            try {
                const token = await Promise.race([lookup, gaveUp]);
                if (current.token === 'pending') current.token = usable(token) ? 'ok' : 'unusable';
                return token;
            } catch (e) {
                if (current.token === 'pending') current.token = 'failed';
                throw e;
            }
        },
        /** The host's outcome as of now; never changes it. */
        read: (collector) => {
            if (batch) return { ...state };                        // the in-flight batch labels its own counters
            const s = collector.stats();
            return unseen({ ...state }, {
                delivered: Math.max(0, s.delivered - seen.delivered), failed: Math.max(0, s.failedBatches - seen.failedBatches),
            });
        },
    };
}

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

/**
 * The /api/ready check for the producer side (optional: a lost receiver degrades, never 503s). Unset or explicitly
 * empty ANALYTICS_INGEST_URL and no approved hosts (an intentional disablement, whatever else is set) are `skipped`;
 * set-but-off with approved hosts is a failure. Each approved host is judged on its own: any host whose latest
 * settled batch failed makes the check fail, even while a sibling host delivers. A host's delivered batch after its
 * failure is ok again, with the failure still shown. Wire success proves the receiver answered, not that a deploy or
 * a rollup is live.
 *
 * /api/ready answers anyone, signed out, uncached, and the SDK sends a batch within a second of each collected
 * request, so the check publishes no traffic counts (captured, delivered, dropped, failed or buffered events) and no
 * per-batch delivery time: those would show a single visit as it happens, which the public aggregate's
 * suppress-below-five rule and the loopback-only /metrics exist to prevent. Per host it shows only the state, the
 * last failure's kind and since when the current failure began. The counts stay in the collector's own stats().
 */
function collectorReadinessCheck({ collector, config, env = process.env } = {}) {
    const analytics = (config && config.analytics) || {};
    const ingestUrl = String(analytics.ingestUrl || '').trim();
    return () => {
        if (!ingestUrl) return skip('not configured');
        const hosts = collector ? (collector.hosts || []) : approvedHosts({ analytics, env });
        if (!hosts.length) return skip('no approved Network site hosts');
        if (!collector) return 'ANALYTICS_INGEST_URL is set but the collector is off (see the boot warning)';
        const perHost = typeof collector.outcomes === 'function' ? collector.outcomes() : {};
        const detail = { hosts: {} };
        const failing = [];
        let anyOk = false;
        for (const host of hosts) {
            const h = perHost[host] || {};
            const t = h.outcome || { okAt: null, failAt: null, failure: null, last: null };
            detail.hosts[host] = {
                state: t.last === 'fail' ? 'failing' : t.last === 'ok' ? 'delivering' : 'no batch yet',
                last_failure: t.failure, last_failure_at: iso(t.failAt),
            };
            if (t.last === 'fail') failing.push(`${host} since ${iso(t.failAt) || 'an unknown time'} (${t.failure})`);
            else if (t.last === 'ok') anyOk = true;
        }
        if (failing.length) return { ok: false, error: `ingest failing for ${failing.join('; ')}`, detail };
        if (!anyOk) return skip('no batch sent yet', detail);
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
        const collectors = new Map();
        const outcomes = new Map();
        for (const site of sites) {
            const outcome = createHostOutcomes();
            const sdk = collect({
                site, ingestUrl, fetch: fetchImpl, visitorKey, getServiceToken: outcome.token(getServiceToken, () => sdk),
                clientIp, describeRequest,
            });
            collectors.set(site, sdk);
            outcomes.set(site, outcome);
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
        middleware.outcomes = () => {
            const out = {};
            for (const [site, sdk] of collectors) out[site] = { stats: sdk.stats(), outcome: outcomes.get(site).read(sdk) };
            return out;
        };
        return middleware;
    } catch (e) {
        log.warn(`[Analytics] collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector, createNetworkTokenSource, collectorReadinessCheck, SITE, INGEST_SCOPE, CLIENT_ID, LOCAL_INGEST_PATH, approvedHosts, describeRequest, createHostOutcomes };
