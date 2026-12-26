'use strict';
/**
 * Network's own analytics collector shows its settled sends in /api/ready (plan card 61, DATA-02): unset, explicitly
 * empty and host-less collectors are skipped (an empty host list is an intentional disablement even without a
 * visitor key); set-but-off with approved hosts fails; a cold collector is skipped until a batch settles. Outcomes come
 * from the SDK collector's own settled counters, never from the transport: a reply that arrives after the SDK gave
 * up is not a delivery, and a batch the SDK refused (an unusable token) is a failure. Each host is judged on its own,
 * so a healthy sibling never hides another host's failure. A failure is optional (never 503) and no URL leaks. A
 * batch is labelled once, when it settles, with its own cause and time: reading /api/ready early or late never turns
 * a token failure into an ingest one, and a failure no batch was seen to start reads as unknown, with no time. The
 * public check carries no traffic counts or per-batch delivery times, and a failure reads since its run began.
 */
const test = require('node:test');
const assert = require('node:assert');
const { createAnalyticsCollector, collectorReadinessCheck, createHostOutcomes, SITE } = require('../server/analytics/collector');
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
        assert.strictEqual(cold.detail.hosts[SITE].state, 'no batch yet');
        assert.strictEqual(collector.stats().delivered, 0);

        hit(collector); await collector.flush();
        const warm = check();
        assert.strictEqual(warm.ok, undefined);
        assert.strictEqual(collector.stats().delivered, 1);
        assert.strictEqual(warm.detail.hosts[SITE].state, 'delivering');
        assert.strictEqual(warm.detail.hosts[SITE].last_failure, null);

        answer = 503; hit(collector); await collector.flush();
        const lost = check();
        assert.strictEqual(lost.ok, false);
        assert.match(lost.error, /^ingest failing for openvibe\.network since .* \(ingest\)$/);
        assert.strictEqual(collector.stats().failedBatches, 1);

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
        assert.strictEqual(recovered.detail.hosts[SITE].state, 'delivering');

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
        assert.strictEqual(collector.stats().dropped, 1);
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
        assert.strictEqual(collector.stats().delivered, 0);
        assert.strictEqual(collector.stats().dropped, 1);
        assert.strictEqual(after.ok, false, 'a late 202 does not contradict the dropped counter');
        assert.strictEqual(after.detail.hosts[SITE].state, 'failing');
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
        assert.strictEqual(after.detail.hosts[SITE].state, 'delivering');
        assert.strictEqual(after.detail.hosts[LINK].last_failure, 'ingest');
        assert.strictEqual(after.detail.hosts[LINK].state, 'failing');
    } finally {
        await collector.stop();
    }
});

test('a settled token failure reads as token, at its settle time, whether /api/ready reads it early or late (inert SDK)', async () => {
    for (const readEarly of [true, false]) {
        let clock = 1000;
        const counters = { captured: 1, delivered: 0, dropped: 0, failedBatches: 0, buffered: 1 };
        let settle;
        const inFlight = new Promise((r) => { settle = r; });
        const sdk = { stats: () => ({ ...counters }), flush: () => inFlight };
        const outcome = createHostOutcomes(() => clock);
        const getToken = outcome.token(async () => { throw new Error('no grant'); }, () => sdk);
        await assert.rejects(getToken());
        // The SDK has counted the batch failed; its settle callbacks have not run yet. No ingest occurred.
        Object.assign(counters, { failedBatches: 1, dropped: 1, buffered: 0 });
        clock = 2000;
        if (readEarly) {
            const early = outcome.read(sdk);
            assert.notStrictEqual(early.failure, 'ingest', 'a read before the batch settles never guesses its cause');
            assert.strictEqual(early.last, null);
        }
        settle(); await turn();
        clock = 9000;
        const after = outcome.read(sdk);
        assert.deepStrictEqual(after, { okAt: null, failAt: 2000, failure: 'token', last: 'fail' }, `read early: ${readEarly}`);
    }
});

test('a failure no batch was seen to start reads as unknown, with no time, however often it is read', async () => {
    let clock = 1000;
    const counters = { captured: 2, delivered: 0, dropped: 1, failedBatches: 1, buffered: 1 };
    const sdk = { stats: () => ({ ...counters }), flush: () => Promise.resolve() };
    const outcome = createHostOutcomes(() => clock);
    const first = outcome.read(sdk);
    clock = 5000;
    assert.deepStrictEqual(outcome.read(sdk), first);
    assert.deepStrictEqual(first, { okAt: null, failAt: null, failure: 'unknown', last: 'fail' });
    const collector = Object.assign(() => {}, { hosts: [SITE], stats: sdk.stats, outcomes: () => ({ [SITE]: { stats: sdk.stats(), outcome: outcome.read(sdk) } }) });
    assert.match(collectorReadinessCheck({ collector, config })().error, /openvibe\.network since an unknown time \(unknown\)/);
    // The next seen batch delivers: ok again, the unknown failure still shown.
    let settle;
    const inFlight = new Promise((r) => { settle = r; });
    sdk.flush = () => inFlight;
    assert.strictEqual(await outcome.token(async () => 't', () => sdk)(), 't');
    Object.assign(counters, { delivered: 1, buffered: 0 });
    clock = 7000;
    settle(); await turn();
    assert.deepStrictEqual(outcome.read(sdk), { okAt: 7000, failAt: null, failure: 'unknown', last: 'ok' });
});

test('a token lookup that outlives its batches labels each one token at its settle time, whenever it is read', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    let answer;
    let asked = 0;
    let called;
    const calling = new Promise((r) => { called = r; });
    const getServiceToken = () => { asked++; called(); return new Promise((r) => { answer = r; }); };
    const collector = createAnalyticsCollector({ config, getServiceToken, fetchImpl: async () => new Response(null, { status: 202 }), log: silent });
    const check = collectorReadinessCheck({ collector, config });
    try {
        hit(collector);
        const first = collector.flush();
        await calling;
        t.mock.timers.tick(3000); await first;         // the SDK's deadline: the batch settles while the lookup is pending
        hit(collector);
        const second = collector.flush();
        await turn();
        t.mock.timers.tick(3000); await second;        // the next batch waits on the same lookup and settles at 6000
        t.mock.timers.tick(5000);                      // nobody reads /api/ready until well after both settled
        answer('t'); await turn(); await turn();       // the lookup finally answers, after both batches gave up
        const after = check();
        assert.strictEqual(asked, 1, 'the second batch shared the pending lookup instead of being refused unseen');
        assert.strictEqual(collector.stats().failedBatches, 2);
        assert.strictEqual(collector.stats().delivered, 0);
        assert.strictEqual(after.detail.hosts[SITE].last_failure, 'token', 'no ingest occurred');
        // Both batches settled as token failures (3000, 6000); the host has been failing since the first one.
        assert.strictEqual(after.detail.hosts[SITE].last_failure_at, new Date(3000).toISOString());
        assert.match(after.error, /since 1970-01-01T00:00:03\.000Z \(token\)/);

        hit(collector);
        const third = collector.flush();
        await turn();
        answer('t'); await third;                      // a fresh lookup answers in time: delivered
        const recovered = check();
        assert.strictEqual(asked, 2);
        assert.strictEqual(recovered.ok, undefined);
        assert.strictEqual(recovered.detail.hosts[SITE].last_failure, 'token', 'the last failure stays visible');
    } finally {
        t.mock.timers.reset();
        await collector.stop();
    }
});

/** What a signed-out caller of the public GET /api/ready gets back, through the real handler. */
async function publicReady(check) {
    const ready = createNetworkReadiness({ db: { prepare: () => ({ get: async () => ({ n: 1 }) }) }, getKeys: () => ({}), release: null, production: false, analyticsCheck: check });
    let raw = '';
    const res = { statusCode: 0, setHeader() {}, end: (s) => { raw = s; } };
    await ready.handler({ method: 'GET', headers: {}, url: '/api/ready' }, res);
    const { latency_ms: _l, checked_at: _c, ...rest } = JSON.parse(raw).checks.analytics_collector;
    return rest;
}
const numbers = (v) => (v && typeof v === 'object' ? Object.values(v).flatMap(numbers) : typeof v === 'number' ? [v] : []);

test('the public /api/ready never discloses one visit: no traffic counts, no per-batch delivery time', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    const collector = createAnalyticsCollector({ config, getServiceToken: async () => 't', fetchImpl: async () => new Response(null, { status: 202 }), log: silent });
    const check = collectorReadinessCheck({ collector, config });
    try {
        hit(collector); await collector.flush();
        const before = await publicReady(check);
        assert.strictEqual(before.status, 'ok');
        assert.deepStrictEqual(numbers(before), [], 'no counter in the public check');
        t.mock.timers.tick(60000);
        hit(collector); await collector.flush();   // one person's request, collected and delivered a minute later
        assert.strictEqual(collector.stats().delivered, 2, 'the collector itself still counts it');
        assert.deepStrictEqual(await publicReady(check), before, 'a signed-out poller cannot see that one request happened');
    } finally {
        t.mock.timers.reset();
        await collector.stop();
    }
});

test('a failing host reads failing since the outage began; further failed batches move nothing public', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    let answer = 202;
    const collector = createAnalyticsCollector({ config, getServiceToken: async () => 't', fetchImpl: async () => new Response(null, { status: answer }), log: silent });
    const check = collectorReadinessCheck({ collector, config });
    try {
        hit(collector); await collector.flush();
        answer = 503;
        t.mock.timers.tick(1000);                     // 2000: the receiver goes away
        hit(collector); await collector.flush();
        const first = await publicReady(check);
        assert.strictEqual(first.status, 'fail');
        assert.match(first.error, /^ingest failing for openvibe\.network since 1970-01-01T00:00:02\.000Z \(ingest\)$/);
        t.mock.timers.tick(3000);                     // 5000: another visitor's batch fails too
        hit(collector); await collector.flush();
        assert.strictEqual(collector.stats().failedBatches, 2);
        assert.deepStrictEqual(await publicReady(check), first, 'still failing since 2000, and nothing moved with the visit');
        answer = 202;
        t.mock.timers.tick(1000);
        hit(collector); await collector.flush();
        const recovered = await publicReady(check);
        assert.strictEqual(recovered.status, 'ok');
        assert.strictEqual(recovered.detail.hosts[SITE].last_failure_at, new Date(2000).toISOString());
    } finally {
        t.mock.timers.reset();
        await collector.stop();
    }
});
