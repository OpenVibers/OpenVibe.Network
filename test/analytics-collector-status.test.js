'use strict';
/**
 * Network's own analytics collector shows its settled sends in /api/ready (plan card 61, DATA-02): unset, explicitly
 * empty and host-less collectors are skipped (an empty host list is an intentional disablement even without a
 * visitor key); set-but-off with approved hosts fails; a cold collector is skipped until a batch settles. Outcomes come
 * from the SDK collector's own settled counters, never from the transport: a reply that arrives after the SDK gave
 * up is not a delivery, and a batch the SDK refused (an unusable token) is a failure. Each host is judged on its own,
 * so a healthy sibling never hides another host's failure. A failure is optional (never 503) and no URL leaks.
 */
const test = require('node:test');
const assert = require('node:assert');
const { createAnalyticsCollector, collectorReadinessCheck, SITE } = require('../server/analytics/collector');
const { createNetworkReadiness } = require('../server/observability');

const INGEST_URL = 'https://ingest.example.test/hidden-receiver/api/v1/analytics/ingest';
const VISITOR_KEY = Buffer.alloc(32, 7).toString('base64url');
const silent = { warn() {}, log() {}, error() {} };
const config = { analytics: { ingestUrl: INGEST_URL, visitorKey: VISITOR_KEY, hosts: [SITE] } };
const turn = () => new Promise((r) => setImmediate(r));

function hit(collector, host = SITE) {
    const req = { method: 'GET', headers: { host, 'user-agent': 'test' }, url: '/api/v1/terms', originalUrl: '/api/v1/terms', route: { path: '/api/v1/terms' }, baseUrl: '', ips: [] };
    const listeners = {};
    const res = { statusCode: 200, getHeader: () => '2', on: (n, f) => { listeners[n] = f; }, once: (n, f) => { listeners[n] = f; }, prependListener: (n, f) => { listeners[n] = f; } };
    collector(req, res, () => {});
    (listeners.finish || (() => {}))();
}

test('unset, explicitly empty and host-less collectors are skipped; set but off with hosts fails', async () => {
    assert.deepStrictEqual(collectorReadinessCheck({ collector: null, config: {} })(), { skipped: 'not configured' });
    assert.deepStrictEqual(collectorReadinessCheck({ collector: null, config: { analytics: { ingestUrl: '  ' } } })(), { skipped: 'not configured' });
    assert.match(collectorReadinessCheck({ collector: null, config, env: {} })(), /collector is off/);
    const hostless = createAnalyticsCollector({ config: { analytics: { ...config.analytics, hosts: undefined } }, env: { NETWORK_ANALYTICS_P1_SOURCES: '{}' }, getServiceToken: () => 't', fetchImpl: async () => new Response(null, { status: 202 }), log: silent });
    assert.deepStrictEqual(collectorReadinessCheck({ collector: hostless, config })(), { skipped: 'no approved Network site hosts' });
});

test('an intentionally empty host list is skipped, not degraded, even when the collector is off for another reason', () => {
    // The operator emptied svc:network to disable Network's own collection and left no visitor key: not a failure.
    for (const analytics of [{ ingestUrl: INGEST_URL, sources: '{}' }, { ingestUrl: INGEST_URL, sources: '{"svc:live":["openvibe.live"]}' }, { ingestUrl: INGEST_URL, hosts: [] }]) {
        const collector = createAnalyticsCollector({ config: { analytics }, env: {}, getServiceToken: () => 't', fetchImpl: async () => new Response(null, { status: 202 }), log: silent });
        assert.strictEqual(collector, null, 'no visitor key: the collector is off');
        assert.deepStrictEqual(collectorReadinessCheck({ collector, config: { analytics }, env: {} })(), { skipped: 'no approved Network site hosts' });
    }
    assert.deepStrictEqual(collectorReadinessCheck({ collector: null, config: { analytics: { ingestUrl: INGEST_URL } }, env: { NETWORK_ANALYTICS_P1_SOURCES: '{}' } })(), { skipped: 'no approved Network site hosts' });
});

test('cold, lost receiver, recovery and a missing token are visible and never 503', async () => {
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
        assert.strictEqual(warm.detail.hosts[SITE].last_failure, null);

        answer = 503; hit(collector); await collector.flush();
        const lost = check();
        assert.strictEqual(lost.ok, false);
        assert.match(lost.error, /ingest failing for openvibe\.network since .* \(ingest\); 1 events dropped/);
        assert.strictEqual(lost.detail.failed_batches, 1);

        const ready = createNetworkReadiness({ db: { prepare: () => ({ get: async () => ({ n: 1 }) }) }, getKeys: () => ({}), release: null, production: false, analyticsCheck: check });
        const body = await ready.run();
        assert.strictEqual(body.ready, true, 'an optional transport failure never makes Network not ready');
        assert.ok(body.degraded.includes('analytics_collector'));
        assert.strictEqual(body.checks.analytics_collector.status, 'fail');
        assert.ok(!JSON.stringify(body).includes('hidden-receiver'), 'the receiver URL never appears');

        answer = 'down'; hit(collector); await collector.flush();
        assert.strictEqual(check().detail.hosts[SITE].last_failure, 'ingest');

        answer = 202; hit(collector); await collector.flush();
        const recovered = check();
        assert.strictEqual(recovered.ok, undefined, 'a delivered batch after the failure is ok again');
        assert.strictEqual(recovered.detail.hosts[SITE].last_failure, 'ingest', 'the last failure stays visible');
        assert.ok(recovered.detail.hosts[SITE].last_delivered_at >= recovered.detail.hosts[SITE].last_failure_at);

        token = null; hit(collector); await collector.flush();
        assert.match(check().error, /\(token\)/);
    } finally {
        await collector.stop();
    }
});

test('a batch the SDK drops after a token it cannot use is a failure, not healthy', async () => {
    let token = 't';
    const collector = createAnalyticsCollector({ config, getServiceToken: async () => token, fetchImpl: async () => new Response(null, { status: 202 }), log: silent });
    const check = collectorReadinessCheck({ collector, config });
    try {
        hit(collector); await collector.flush();
        assert.strictEqual(check().ok, undefined);
        token = 'not a token';   // whitespace: the SDK refuses it and drops the batch without sending
        hit(collector); await collector.flush();
        const after = check();
        assert.strictEqual(after.detail.dropped, 1);
        assert.strictEqual(after.ok, false, 'dropped work is not reported healthy');
        assert.strictEqual(after.detail.hosts[SITE].last_failure, 'token');
    } finally {
        await collector.stop();
    }
});

test('a reply that arrives after the SDK timed the send out never counts as delivered', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let release;
    let sent;
    const sending = new Promise((r) => { sent = r; });
    const fetchImpl = () => { sent(); return new Promise((r) => { release = r; }); };
    const collector = createAnalyticsCollector({ config, getServiceToken: async () => 't', fetchImpl, log: silent });
    const check = collectorReadinessCheck({ collector, config });
    try {
        hit(collector);
        const settled = collector.flush();
        await sending;
        t.mock.timers.tick(3000);              // the SDK's send timeout: it gives up and counts the batch dropped
        await settled;
        release(new Response(null, { status: 202 }));   // the receiver's late answer
        await turn(); await turn();
        const after = check();
        assert.strictEqual(after.detail.delivered, 0);
        assert.strictEqual(after.detail.dropped, 1);
        assert.strictEqual(after.ok, false, 'a late 202 does not contradict the dropped counter');
        assert.strictEqual(after.detail.hosts[SITE].last_delivered_at, null);
        assert.strictEqual(after.detail.hosts[SITE].last_failure, 'ingest');
    } finally {
        t.mock.timers.reset();
        await collector.stop();
    }
});

test('a healthy sibling host never hides another host\'s unresolved failure', async () => {
    const LINK = 'openvibe.link';
    const both = { analytics: { ...config.analytics, hosts: [SITE, LINK] } };
    const fetchImpl = async (_url, init) => {
        const site = JSON.parse(init.body).events[0].site;
        return new Response(null, { status: site === LINK ? 503 : 202 });
    };
    const collector = createAnalyticsCollector({ config: both, getServiceToken: async () => 't', fetchImpl, log: silent });
    const check = collectorReadinessCheck({ collector, config: both });
    try {
        hit(collector, LINK); await collector.flush();
        hit(collector, SITE); await collector.flush();   // the sibling delivers after the failure
        const after = check();
        assert.strictEqual(after.ok, false, 'openvibe.link is still failing');
        assert.match(after.error, /ingest failing for openvibe\.link since/);
        assert.ok(!after.error.includes(`${SITE} since`));
        assert.strictEqual(after.detail.hosts[SITE].last_failure, null);
        assert.ok(after.detail.hosts[SITE].last_delivered_at);
        assert.strictEqual(after.detail.hosts[LINK].last_failure, 'ingest');
        assert.strictEqual(after.detail.hosts[LINK].last_delivered_at, null);
    } finally {
        await collector.stop();
    }
});
