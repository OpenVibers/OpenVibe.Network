'use strict';
/**
 * Network's own analytics collector shows its transport in /api/ready (plan card 61, DATA-02): unset, explicitly
 * empty and host-less collectors are skipped; set-but-off fails; a cold collector is skipped until a batch is sent;
 * a lost receiver (HTTP error, network error, missing token) is a named, optional failure that never 503s; a 202
 * after it is ok again with the failure still shown. Wire success is not read as a deploy, and no URL leaks.
 */
const test = require('node:test');
const assert = require('node:assert');
const { createAnalyticsCollector, collectorReadinessCheck, SITE } = require('../server/analytics/collector');
const { createNetworkReadiness } = require('../server/observability');

const INGEST_URL = 'https://ingest.example.test/hidden-receiver/api/v1/analytics/ingest';
const VISITOR_KEY = Buffer.alloc(32, 7).toString('base64url');
const silent = { warn() {}, log() {}, error() {} };
const config = { analytics: { ingestUrl: INGEST_URL, visitorKey: VISITOR_KEY, hosts: [SITE] } };

function hit(collector) {
    const req = { method: 'GET', headers: { host: SITE, 'user-agent': 'test' }, url: '/api/v1/terms', originalUrl: '/api/v1/terms', route: { path: '/api/v1/terms' }, baseUrl: '', ips: [] };
    const listeners = {};
    const res = { statusCode: 200, getHeader: () => '2', on: (n, f) => { listeners[n] = f; }, once: (n, f) => { listeners[n] = f; }, prependListener: (n, f) => { listeners[n] = f; } };
    collector(req, res, () => {});
    (listeners.finish || (() => {}))();
}

test('unset, explicitly empty and host-less collectors are skipped; set but off fails', async () => {
    assert.deepStrictEqual(collectorReadinessCheck({ collector: null, config: {} })(), { skipped: 'not configured' });
    assert.deepStrictEqual(collectorReadinessCheck({ collector: null, config: { analytics: { ingestUrl: '  ' } } })(), { skipped: 'not configured' });
    assert.match(collectorReadinessCheck({ collector: null, config })(), /collector is off/);
    const hostless = createAnalyticsCollector({ config: { analytics: { ...config.analytics, hosts: undefined } }, env: { NETWORK_ANALYTICS_P1_SOURCES: '{}' }, getServiceToken: () => 't', fetchImpl: async () => new Response(null, { status: 202 }), log: silent });
    assert.deepStrictEqual(collectorReadinessCheck({ collector: hostless, config })(), { skipped: 'no approved Network site hosts' });
});

test('cold, lost transport, recovery and a missing token are visible and never 503', async () => {
    let answer = 202;
    let token = 't';
    const fetchImpl = async () => {
        if (answer === 'down') throw new TypeError('fetch failed');
        return new Response(null, { status: answer });
    };
    const collector = createAnalyticsCollector({ config, getServiceToken: async () => { if (!token) throw new Error('no grant'); return token; }, fetchImpl, log: silent });
    const check = collectorReadinessCheck({ collector, config });
    try {
        const cold = check();
        assert.strictEqual(cold.skipped, 'no batch sent yet');
        assert.strictEqual(cold.detail.delivered, 0);

        hit(collector); await collector.flush();
        const warm = check();
        assert.strictEqual(warm.ok, undefined);
        assert.strictEqual(warm.detail.delivered, 1);
        assert.strictEqual(warm.detail.last_failure, null);

        answer = 503; hit(collector); await collector.flush();
        const lost = check();
        assert.strictEqual(lost.ok, false);
        assert.match(lost.error, /ingest failing since .* \(http_503\); 1 events dropped/);
        assert.strictEqual(lost.detail.failed_batches, 1);

        const ready = createNetworkReadiness({ db: { prepare: () => ({ get: async () => ({ n: 1 }) }) }, getKeys: () => ({}), release: null, production: false, analyticsCheck: check });
        const body = await ready.run();
        assert.strictEqual(body.ready, true, 'an optional transport failure never makes Network not ready');
        assert.ok(body.degraded.includes('analytics_collector'));
        assert.strictEqual(body.checks.analytics_collector.status, 'fail');
        assert.ok(!JSON.stringify(body).includes('hidden-receiver'), 'the receiver URL never appears');

        answer = 'down'; hit(collector); await new Promise((r) => setTimeout(r, 1100)); await collector.flush();
        assert.strictEqual(check().detail.last_failure, 'network');

        answer = 202; hit(collector); await new Promise((r) => setTimeout(r, 1100)); await collector.flush();
        const recovered = check();
        assert.strictEqual(recovered.ok, undefined, 'a 202 after the failure is ok again');
        assert.strictEqual(recovered.detail.last_failure, 'network', 'the last failure stays visible');
        assert.ok(recovered.detail.last_delivered_at > recovered.detail.last_failure_at);

        token = null; hit(collector); await new Promise((r) => setTimeout(r, 1100)); await collector.flush();
        assert.match(check().error, /\(token\)/);
    } finally {
        await collector.stop();
    }
});
