'use strict';

/**
 * Server request analytics for OpenVibe.Network itself (plan-analytics-1219 P1, turning it on).
 *
 * One bounded event per finished request goes to Network's P1 ingest through openvibe-sdk/analytics. Off unless
 * ANALYTICS_INGEST_URL is set: a missing 32-byte ANALYTICS_VISITOR_KEY or service-token signer turns the collector
 * off with one warning, never the service. The collector hashes visitor identity itself (daily-rotating salted
 * HMAC); no raw IP or user agent enters the queue, and an account is never named without an identify hook. Network
 * signs its own svc:network token with selfToken (scope network.analytics.ingest); the deployment must list
 * svc:network / openvibe.network in NETWORK_ANALYTICS_P1_SOURCES and set ANALYTICS_INGEST_URL +
 * ANALYTICS_VISITOR_KEY to turn it on.
 */
const { collect } = require('openvibe-sdk/analytics');

const SITE = 'openvibe.network';
const INGEST_SCOPE = 'network.analytics.ingest';

/**
 * @returns {null | Function} the SDK collector middleware (with .stats/.flush/.stop), or null when off.
 */
function createAnalyticsCollector({ config, getServiceToken, fetchImpl = globalThis.fetch, log = console } = {}) {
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
    try {
        return collect({ site: SITE, ingestUrl, fetch: fetchImpl, visitorKey, getServiceToken });
    } catch (e) {
        log.warn(`[Analytics] collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector, SITE, INGEST_SCOPE };
