'use strict';
/**
 * Analytics P1 collector wiring for Network itself (server/analytics/collector.js, plan-analytics-1219 turning it on):
 * - with ANALYTICS_INGEST_URL + ANALYTICS_VISITOR_KEY configured, a finished request becomes one bounded event
 *   posted to Network's ingest with a svc:network self-token scoped network.analytics.ingest; the visitor is a
 *   daily-rotating salted hash, no account is named, and no raw address enters the batch;
 * - unset ingest URL: off (null), nothing mounted or sent;
 * - half-configured or invalid key: off with one warning, never a boot failure;
 * - the collector's own ingest uploads are skipped (no self-ingest loop).
 */
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const { createAnalyticsCollector, SITE, INGEST_SCOPE } = require('../server/analytics/collector');
const { createSelfTokens } = require('../server/identity/self-token');

const INGEST = 'https://network.test/api/v1/analytics/ingest';
const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');
const silent = { warn() {}, log() {}, error() {} };
const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function fakeFetch(calls) {
    return async (url, init = {}) => {
        calls.push({
            url: String(url),
            headers: new Headers(init.headers),
            body: JSON.parse(String(init.body || '{}')),
        });
        return new Response(null, { status: 202 });
    };
}

(async () => {
    // Unset: off, nothing mounted or sent.
    assert.strictEqual(createAnalyticsCollector({ config: { analytics: {} }, getServiceToken: () => 't', fetchImpl: fakeFetch([]), log: silent }), null,
        'no ingest URL: no collector');

    // Half-configured: off with a warning, never a throw.
    const warnings = [];
    const logged = { warn: (m) => warnings.push(String(m)), log() {}, error() {} };
    assert.strictEqual(createAnalyticsCollector({ config: { analytics: { ingestUrl: INGEST } }, getServiceToken: () => 't', fetchImpl: fakeFetch([]), log: logged }), null,
        'ingest without a visitor key: no collector');
    assert.match(warnings.join('\n'), /ANALYTICS_VISITOR_KEY/, 'the missing visitor key is warned');
    warnings.length = 0;
    assert.strictEqual(createAnalyticsCollector({
        config: { analytics: { ingestUrl: INGEST, visitorKey: VISITOR_KEY } },
        fetchImpl: fakeFetch([]), log: logged,
    }), null, 'ingest without a token signer: no collector');
    assert.match(warnings.join('\n'), /service-token signer/, 'the missing signer is warned');
    warnings.length = 0;
    assert.strictEqual(createAnalyticsCollector({
        config: { analytics: { ingestUrl: INGEST, visitorKey: 'not-a-32-byte-key' } },
        getServiceToken: () => 't', fetchImpl: fakeFetch([]), log: logged,
    }), null, 'invalid visitor key: no collector');
    assert.match(warnings.join('\n'), /collector off/, 'the invalid key is warned, not thrown');

    // Configured: one request becomes one ingest event, self-token scoped, visitor hashed, no account, no raw IP.
    const calls = [];
    const selfToken = createSelfTokens({ privateKey, issuer: 'https://openvibe.network' });
    const collector = createAnalyticsCollector({
        config: { analytics: { ingestUrl: INGEST + '/', visitorKey: VISITOR_KEY } },
        getServiceToken: async () => {
            const token = selfToken('openvibe.network', [INGEST_SCOPE]);
            if (!token) throw new Error('Network analytics service token unavailable');
            return token;
        },
        fetchImpl: fakeFetch(calls), log: silent,
    });
    assert.ok(collector && typeof collector === 'function', 'configured env: collector middleware built');
    const app = express();
    app.use(collector);
    app.get('/api/v1/home/:slug', (_req, res) => res.json({ ok: true }));
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/home/streams`);
        assert.strictEqual(res.status, 200);
        await res.text();
        await collector.flush();
        await collector.stop();
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    assert.strictEqual(calls.length, 1, 'one ingest batch');
    assert.strictEqual(calls[0].url, INGEST, 'trailing slash trimmed');
    const auth = calls[0].headers.get('authorization');
    assert.match(auth, /^Bearer [^.]+\.[^.]+\.[^.]+$/, 'a signed service token is presented');
    const claims = JSON.parse(Buffer.from(auth.slice(7).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    assert.strictEqual(claims.sub, 'svc:network');
    assert.deepStrictEqual(claims.aud, ['openvibe.network']);
    assert.ok(claims.cap.includes(INGEST_SCOPE), 'the collector token carries only Network\'s ingest scope');
    const events = calls[0].body.events;
    assert.strictEqual(events.length, 1, 'one event in the batch');
    const e = events[0];
    assert.strictEqual(e.site, SITE);
    assert.strictEqual(e.site, 'openvibe.network');
    assert.strictEqual(e.route, '/api/v1/home/:slug', 'route template, not the requested slug');
    assert.strictEqual(e.method, 'GET');
    assert.strictEqual(e.status, 200);
    assert.match(e.visitor, /^[0-9a-f]{64}$/, 'visitor is a salted hash');
    assert.strictEqual(e.account, null, 'no account named by the collector alone');
    assert.ok(!JSON.stringify(calls[0].body).includes('127.0.0.1'), 'no raw address in the batch');
    assert.deepStrictEqual([collector.stats().captured, collector.stats().delivered], [1, 1], 'stats count the captured and delivered event');

    // The collector mounted on Network skips its own ingest uploads (no loop).
    const loopCalls = [];
    const loopCollector = createAnalyticsCollector({
        config: { analytics: { ingestUrl: INGEST, visitorKey: VISITOR_KEY } },
        getServiceToken: () => 't', fetchImpl: fakeFetch(loopCalls), log: silent,
    });
    const loopApp = express();
    loopApp.use(loopCollector);
    loopApp.post('/api/v1/analytics/ingest', (_req, res) => res.json({ accepted: 0, duplicates: 0, dropped: 0 }));
    const loopServer = await new Promise((resolve) => {
        const s = loopApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
        const res = await fetch(`http://127.0.0.1:${loopServer.address().port}/api/v1/analytics/ingest`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"events":[]}' });
        await res.text();
        await loopCollector.flush();
    } finally {
        await new Promise((resolve) => loopServer.close(resolve));
        await loopCollector.stop();
    }
    assert.strictEqual(loopCollector.stats().captured, 0, 'the ingest path itself is not counted');
    assert.strictEqual(loopCalls.length, 0, 'no self-ingest loop');

    console.log('analytics-collect: env-gated Network collector posts one hashed event with its svc:network ingest token; unset, half-configured and invalid keys stay off; ingest path skipped');
})().catch((e) => { console.error(e); process.exit(1); });
