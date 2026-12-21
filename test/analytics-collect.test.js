'use strict';
/**
 * Analytics P1 collector wiring for Network itself (server/analytics/collector.js, plan-analytics-1219 turning it on):
 * - with ANALYTICS_INGEST_URL + ANALYTICS_VISITOR_KEY configured, a finished request becomes one bounded event
 *   posted to Network's ingest with a svc:network self-token scoped network.analytics.ingest; the visitor is a
 *   daily-rotating salted hash of the trusted client address and user agent, no account is named, and no raw address,
 *   URL, query, username or user agent enters the batch;
 * - only approved hosts are collected, each under its own canonical site (default openvibe.network; configured by
 *   config.analytics.hosts or NETWORK_ANALYTICS_P1_SOURCES's svc:network list), so Link's /machines is not Network;
 * - routes are the full Express templates (mount prefixes included, e.g. /api/v1/feed and /api/v1/terms), never `/`
 *   or raw paths; the production mount captures earlier routes such as /openapi.json;
 * - the self-signer only mints the ingest capability while its principal grant is active (revocation stops minting);
 * - unset ingest URL: off (null), nothing mounted or sent;
 * - half-configured or invalid key: off with one warning, never a boot failure;
 * - the collector's own ingest uploads are skipped (no self-ingest loop).
 */
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {
    createAnalyticsCollector, createNetworkTokenSource, SITE, INGEST_SCOPE, approvedHosts,
} = require('../server/analytics/collector');
const { createSelfTokens } = require('../server/identity/self-token');
const { bootServer } = require('./helpers/boot-server');

const INGEST = 'https://network.test/api/v1/analytics/ingest';
const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');
const silent = { warn() {}, log() {}, error() {} };
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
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

/** A real HTTP request whose Host header can be chosen (Node fetch does not let a caller override Host). */
function request(base, pathname, { method = 'GET', host = SITE, headers = {}, body } = {}) {
    const u = new URL(base);
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: u.hostname, port: u.port, path: pathname, method,
            headers: { host, ...headers },
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
        });
        req.on('error', reject);
        if (body != null) req.write(body);
        req.end();
    });
}

const claimsOf = (authorization) => JSON.parse(Buffer.from(String(authorization).slice(7).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));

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

    // Explicitly configured host/source maps fail closed; the default applies only when unset; canonical ownership enforced.
    assert.deepStrictEqual(approvedHosts({ hosts: [], analytics: {}, env: {} }), [], 'explicit empty hosts option is not the default');
    assert.deepStrictEqual(approvedHosts({ analytics: { hosts: [] }, env: {} }), [], 'explicit empty config hosts is not the default');
    assert.deepStrictEqual(approvedHosts({ analytics: {}, env: {} }), [SITE], 'unset host configuration defaults to openvibe.network');
    for (const bad of ['', 'not-json', '{}', '[]', JSON.stringify({ 'svc:live': ['openvibe.live'] }),
        JSON.stringify({ 'svc:network': [] }), JSON.stringify({ 'svc:network': ['openvibe.live'] }),
        JSON.stringify({ 'svc:network': ['openvibe.network', 'openvibe.live'] }),
        JSON.stringify({ 'svc:network': ['openvibe.network'], 'svc:live': ['openvibe.network'] }),
        JSON.stringify({ 'svc:network': ['www.openvibe.network'] })]) {
        assert.deepStrictEqual(approvedHosts({ analytics: {}, env: { NETWORK_ANALYTICS_P1_SOURCES: bad } }), [], `configured source map fails closed: ${bad}`);
    }
    assert.deepStrictEqual(approvedHosts({
        analytics: {}, env: { NETWORK_ANALYTICS_P1_SOURCES: JSON.stringify({ 'svc:live': ['openvibe.live'], 'svc:network': [SITE, 'openvibe.link'] }) },
    }), [SITE, 'openvibe.link'], 'only canonical Network-owned svc:network sites are approved');
    const emptyMapCollector = createAnalyticsCollector({
        config: { analytics: { ingestUrl: INGEST, visitorKey: VISITOR_KEY } }, env: { NETWORK_ANALYTICS_P1_SOURCES: '{}' },
        getServiceToken: () => 't', fetchImpl: fakeFetch([]), log: silent,
    });
    assert.ok(emptyMapCollector && Array.isArray(emptyMapCollector.hosts) && emptyMapCollector.hosts.length === 0,
        'explicitly empty source map: no approved hosts');

    // Configured: approved hosts, trusted client address, full route templates and production mount order.
    const calls = [];
    const selfToken = createSelfTokens({ privateKey, issuer: 'https://openvibe.network' });
    const collector = createAnalyticsCollector({
        config: { analytics: { ingestUrl: INGEST + '/', visitorKey: VISITOR_KEY, hosts: [SITE, 'openvibe.link'] } },
        getServiceToken: async () => {
            const token = selfToken('openvibe.network', [INGEST_SCOPE]);
            if (!token) throw new Error('Network analytics service token unavailable');
            return token;
        },
        fetchImpl: fakeFetch(calls), log: silent,
    });
    assert.ok(collector && typeof collector === 'function', 'configured env: collector middleware built');
    assert.deepStrictEqual(collector.hosts, [SITE, 'openvibe.link'], 'the approved hosts are the configured sites');
    const app = express();
    app.set('trust proxy', 2);   // as server/index.js: Cloudflare → Nginx → Node
    app.use(collector);          // production mounts the collector before every route, including /openapi.json
    app.get('/openapi.json', (_req, res) => res.json({ ok: true }));
    const feed = express.Router(); feed.get('/', (_req, res) => res.json({ ok: true })); app.use('/api/v1/feed', feed);
    const terms = express.Router(); terms.get('/', (_req, res) => res.json({ ok: true })); app.use('/api/v1/terms', terms);
    app.get('/api/v1/profiles/:username', (_req, res) => res.json({ ok: true }));
    app.get('/machines', (_req, res) => res.json({ ok: true }));
    app.post('/api/v1/analytics/ingest', (_req, res) => res.json({ accepted: 0, duplicates: 0, dropped: 0 }));
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const ua = 'Mozilla/5.0 (X11; Linux x86_64) HiddenRawAgent/9.9';
    try {
        // Two requests by the same browser/UA behind Network's proxy from different client addresses.
        await request(base, '/api/v1/feed?secret=raw-feed-query', { headers: { 'user-agent': ua, 'x-forwarded-for': '198.51.100.1, 10.0.0.1' } });
        await request(base, '/api/v1/feed?secret=raw-feed-query-2', { headers: { 'user-agent': ua, 'x-forwarded-for': '198.51.100.1, 10.0.0.1' } });
        await request(base, '/api/v1/terms?secret=raw-terms-query', { headers: { 'user-agent': ua, 'x-forwarded-for': '198.51.100.2, 10.0.0.1' } });
        await request(base, '/api/v1/profiles/alice-private?token=raw-token', { headers: { 'user-agent': ua, 'x-forwarded-for': '198.51.100.3, 10.0.0.1' } });
        await request(base, '/openapi.json', { headers: { 'user-agent': ua, 'x-forwarded-for': '198.51.100.4, 10.0.0.1' } });
        // Link's machines page comes from the same app on its own host; it is attributed to Link, not Network.
        await request(base, '/machines', { host: 'openvibe.link', headers: { 'user-agent': ua, 'x-forwarded-for': '198.51.100.5, 10.0.0.1' } });
        // A host that is not approved is ignored.
        await request(base, '/api/v1/terms?secret=unapproved', { host: 'not-approved.example', headers: { 'user-agent': ua, 'x-forwarded-for': '198.51.100.6, 10.0.0.1' } });
        // The collector's own ingest path is skipped, even though the collector is mounted before it.
        await request(base, '/api/v1/analytics/ingest', { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': ua }, body: '{"events":[]}' });
        await collector.flush();
        await collector.stop();
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    assert.strictEqual(calls.length, 2, 'one ingest batch per approved site with events');
    for (const call of calls) {
        assert.strictEqual(call.url, INGEST, 'trailing slash trimmed');
        const auth = call.headers.get('authorization');
        assert.match(auth, /^Bearer [^.]+\.[^.]+\.[^.]+$/, 'a signed service token is presented');
        const claims = claimsOf(auth);
        assert.strictEqual(claims.sub, 'svc:network');
        assert.deepStrictEqual(claims.aud, ['openvibe.network']);
        assert.ok(claims.cap.includes(INGEST_SCOPE), 'the collector token carries only Network\'s ingest scope');
        assert.strictEqual(new Set(call.body.events.map((e) => e.site)).size, 1, 'each site collector batches one site');
    }
    const events = calls.flatMap((call) => call.body.events);
    assert.strictEqual(events.length, 6, 'only approved hosts and non-ingest requests are collected');
    assert.ok(events.every((e) => e.site === SITE || e.site === 'openvibe.link'), 'every event names an approved site');
    assert.ok(!events.some((e) => e.site === 'not-approved.example'), 'an unapproved host is not collected');
    const feedEvents = events.filter((e) => e.route === '/api/v1/feed');
    assert.strictEqual(feedEvents.length, 2, 'the feed router records its full mount template (/api/v1/feed), not /');
    assert.strictEqual(feedEvents[0].site, SITE);
    assert.strictEqual(feedEvents[0].visitor, feedEvents[1].visitor, 'same trusted address + UA: same visitor');
    assert.strictEqual(feedEvents[0].session, feedEvents[1].session, 'same visitor within the session gap: same session');
    const termsEvents = events.filter((e) => e.route === '/api/v1/terms');
    assert.strictEqual(termsEvents.length, 1, 'the terms router records its full mount template (/api/v1/terms), not /');
    assert.match(feedEvents[0].visitor, /^[0-9a-f]{64}$/, 'visitor is a salted hash');
    assert.notStrictEqual(termsEvents[0].visitor, feedEvents[0].visitor, 'a different trusted client address with the same UA is a distinct visitor');
    assert.notStrictEqual(termsEvents[0].session, feedEvents[0].session, 'a different trusted client address starts its own session');
    const profileEvent = events.find((e) => e.route === '/api/v1/profiles/:username');
    assert.ok(profileEvent, 'the route template keeps the parameter placeholder');
    assert.ok(events.some((e) => e.site === SITE && e.route === '/openapi.json'), 'the earlier /openapi.json route is collected');
    const linkEvent = events.find((e) => e.site === 'openvibe.link');
    assert.ok(linkEvent, 'Link\'s /machines is collected under its approved host site, not Network');
    assert.ok(!events.some((e) => e.site === SITE && e.kind === 'page' && e.route === '/machines'), 'Link\'s machine hub is not counted as Network');
    assert.ok(!events.some((e) => e.route === '/'), 'no router mount is recorded as /');
    assert.ok(!events.some((e) => /analytics\/ingest/i.test(String(e.route || ''))), 'the ingest path itself is not counted');
    const raw = JSON.stringify(calls.map((call) => call.body));
    for (const secret of ['raw-feed-query', 'raw-terms-query', 'raw-token', 'alice-private', 'unapproved', '198.51.100', 'HiddenRawAgent']) {
        assert.ok(!raw.includes(secret), `no raw value in the batch: ${secret}`);
    }
    assert.deepStrictEqual([collector.stats().captured, collector.stats().delivered, collector.stats().buffered], [6, 6, 0],
        'stats count the captured and delivered events across the approved site collectors');

    // A direct request with no trusted forwarded client address omits visitor and session IDs rather than hashing the socket.
    {
        const directCalls = [];
        const directCollector = createAnalyticsCollector({
            config: { analytics: { ingestUrl: INGEST, visitorKey: VISITOR_KEY } },
            getServiceToken: () => 't', fetchImpl: fakeFetch(directCalls), log: silent,
        });
        const directApp = express();
        directApp.set('trust proxy', 2);
        directApp.use(directCollector);
        directApp.get('/direct', (_req, res) => res.json({ ok: true }));
        const directServer = await new Promise((resolve) => { const s = directApp.listen(0, '127.0.0.1', () => resolve(s)); });
        try {
            await request(`http://127.0.0.1:${directServer.address().port}`, '/direct', { headers: { 'user-agent': ua } });
            await directCollector.flush();
        } finally {
            await new Promise((resolve) => directServer.close(resolve));
            await directCollector.stop();
        }
        const directEvents = directCalls.flatMap((c) => c.body.events);
        assert.strictEqual(directEvents.length, 1, 'the direct request is still counted');
        assert.strictEqual(directEvents[0].visitor, null, 'no trusted client address: visitor omitted, not the socket hashed');
        assert.strictEqual(directEvents[0].session, null, 'no trusted client address: session omitted');
        assert.ok(!JSON.stringify(directCalls).includes('127.0.0.1'), 'the loopback socket is never hashed or sent');
    }

    // The local ingest route is never collected, even when the outbound receiver is configured at another path.
    {
        const skipCalls = [];
        const skipCollector = createAnalyticsCollector({
            config: { analytics: { ingestUrl: 'https://network.test/collect', visitorKey: VISITOR_KEY } },
            getServiceToken: () => 't', fetchImpl: fakeFetch(skipCalls), log: silent,
        });
        const skipApp = express();
        skipApp.set('trust proxy', 2);
        skipApp.use(skipCollector);
        skipApp.post('/api/v1/analytics/ingest', (_req, res) => res.json({ accepted: 0, duplicates: 0, dropped: 0 }));
        skipApp.get('/other', (_req, res) => res.json({ ok: true }));
        const skipServer = await new Promise((resolve) => { const s = skipApp.listen(0, '127.0.0.1', () => resolve(s)); });
        const skipBase = `http://127.0.0.1:${skipServer.address().port}`;
        try {
            await request(skipBase, '/api/v1/analytics/ingest', {
                method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': ua, 'x-forwarded-for': '198.51.100.9, 10.0.0.1' }, body: '{"events":[]}',
            });
            await skipCollector.flush();
            assert.strictEqual(skipCollector.stats().captured, 0, 'local ingest route skipped even with a different outbound receiver path');
            assert.strictEqual(skipCalls.length, 0, 'no self-ingest loop at a different receiver path');
            await request(skipBase, '/other', { headers: { 'user-agent': ua, 'x-forwarded-for': '198.51.100.10, 10.0.0.1' } });
            await skipCollector.flush();
        } finally {
            await new Promise((resolve) => skipServer.close(resolve));
            await skipCollector.stop();
        }
        assert.strictEqual(skipCollector.stats().captured, 1, 'ordinary routes are still collected');
        const skipEvents = skipCalls.flatMap((c) => c.body.events);
        assert.strictEqual(skipEvents.length, 1);
        assert.strictEqual(skipEvents[0].route, '/other');
    }

    // The self-signer only mints the ingest capability while the documented principal grant is active.
    {
        let active = true;
        let minted = 0;
        const database = {
            prepare(sql) {
                assert.match(sql, /FROM principal_grants/);
                return { async all(clientId, audience) {
                    assert.deepStrictEqual([clientId, audience], ['network', 'openvibe.network']);
                    return active ? [{ capability: INGEST_SCOPE, namespaces: '[]' }] : [];
                } };
            },
        };
        const tokenSource = createNetworkTokenSource({
            getDb: () => database,
            getSelfToken: (audience, caps) => { minted++; return selfToken(audience, caps); },
        });
        const token = await tokenSource();
        const tokenClaims = claimsOf(`Bearer ${token}`);
        assert.strictEqual(tokenClaims.sub, 'svc:network');
        assert.ok(tokenClaims.cap.includes(INGEST_SCOPE));
        assert.strictEqual(minted, 1);
        active = false;
        await assert.rejects(tokenSource(), /no active grant for network network\.analytics\.ingest/, 'a revoked grant stops minting');
        assert.strictEqual(minted, 1, 'the self-signer is not called without an active grant');
    }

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
        await request(`http://127.0.0.1:${loopServer.address().port}`, '/api/v1/analytics/ingest', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"events":[]}',
        });
        await loopCollector.flush();
    } finally {
        await new Promise((resolve) => loopServer.close(resolve));
        await loopCollector.stop();
    }
    assert.strictEqual(loopCollector.stats().captured, 0, 'the ingest path itself is not counted');
    assert.strictEqual(loopCalls.length, 0, 'no self-ingest loop');

    // Production mount: boot the real server with the collector enabled, approved hosts and real signing keys; verify
    // full route templates, host sites, no raw URLs, no ingest self-count, and revocation stopping token minting.
    {
        const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-net-analytics-keys-'));
        fs.writeFileSync(path.join(keyDir, 'private.pem'), privateKey);
        fs.writeFileSync(path.join(keyDir, 'public.pem'), publicKey);
        const ingestCalls = [];
        const ingestServer = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (chunk) => chunks.push(chunk));
            req.on('end', () => {
                const text = Buffer.concat(chunks).toString();
                let body = null;
                try { body = JSON.parse(text); } catch { /* leave null */ }
                ingestCalls.push({ url: req.url, method: req.method, headers: req.headers, body });
                res.statusCode = 202;
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify({ accepted: body && Array.isArray(body.events) ? body.events.length : 0, duplicates: 0, dropped: 0 }));
            });
        });
        await new Promise((resolve) => ingestServer.listen(0, '127.0.0.1', resolve));
        const ingestUrl = `http://127.0.0.1:${ingestServer.address().port}/api/v1/analytics/ingest`;
        let srv = null;
        try {
            srv = await bootServer({ env: {
                JWT_PRIVATE_KEY: path.join(keyDir, 'private.pem'),
                JWT_PUBLIC_KEY: path.join(keyDir, 'public.pem'),
                ANALYTICS_INGEST_URL: ingestUrl,
                ANALYTICS_VISITOR_KEY: VISITOR_KEY,
                NETWORK_ANALYTICS_P1_SOURCES: JSON.stringify({ 'svc:network': [SITE, 'openvibe.link'] }),
            } });
            const database = srv.app.locals.db;
            await database.prepare(`INSERT INTO principal_grants (client_id, capability, audience, namespaces, granted_by)
                VALUES ('network', ?, 'openvibe.network', '[]', 'test')
                ON CONFLICT (client_id, capability, audience) DO UPDATE SET revoked_at = NULL, expires_at = NULL`).run(INGEST_SCOPE);
            const ua = 'Mozilla/5.0 (X11; Linux x86_64) ProductionMountProbe/1.0';
            const hit = (pathname, opts = {}) => request(srv.base, pathname, {
                ...opts,
                headers: { 'user-agent': ua, 'x-forwarded-for': '198.51.100.200, 10.0.0.1', ...(opts.headers || {}) },
            });
            await hit('/openapi.json');
            await hit('/api/v1/feed?secret=raw-production-feed');
            await hit('/api/v1/terms?secret=raw-production-term');
            await hit('/machines?ov_handoff=raw-production-handoff', { host: 'openvibe.link' });
            await hit('/machines?sso=none', { host: 'openvibe.link' });
            await hit('/machines/dev_01ABC/screen?desk=raw-production-desk', { host: 'openvibe.link' });
            await hit('/pair', { host: 'openvibe.link' });
            await hit('/panel', { host: 'openvibe.link' });
            await hit('/api/v1/terms?secret=raw-unapproved', { host: 'not-approved.example' });
            await hit('/api/v1/analytics/ingest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"events":[]}' });
            const allEvents = () => ingestCalls.flatMap((c) => c.body && Array.isArray(c.body.events) ? c.body.events : []);
            const waitFor = async (predicate, ms = 8000) => {
                const deadline = Date.now() + ms;
                while (Date.now() < deadline) {
                    if (predicate()) return true;
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                return false;
            };
            assert.ok(await waitFor(() => allEvents().length >= 8), `production server delivers the captured events (saw ${allEvents().length})`);
            await new Promise((resolve) => setTimeout(resolve, 300));
            const prodEvents = allEvents();
            assert.strictEqual(prodEvents.length, 8, `only approved hosts and non-ingest requests are collected: ${prodEvents.map((e) => `${e.site} ${e.route}`).join(', ')}`);
            assert.ok(prodEvents.some((e) => e.site === SITE && e.route === '/api/v1/feed'), 'feed records /api/v1/feed');
            assert.ok(prodEvents.some((e) => e.site === SITE && e.route === '/api/v1/terms'), 'terms records /api/v1/terms');
            assert.ok(prodEvents.some((e) => e.site === SITE && e.route === '/openapi.json'), 'the earlier Network route is collected');
            const linkEvents = prodEvents.filter((e) => e.site === 'openvibe.link');
            assert.strictEqual(linkEvents.length, 5, 'guest redirect, hub view and aliases on Link are collected under openvibe.link');
            assert.ok(linkEvents.every((e) => e.route === '/machines'), `Link /machines labels guest redirects, hub views and aliases: ${linkEvents.map((e) => e.route).join(', ')}`);
            assert.ok(!prodEvents.some((e) => e.route === '/'), 'no route records /');
            assert.ok(!prodEvents.some((e) => /analytics\/ingest/i.test(String(e.route || ''))), 'ingest itself is not collected');
            for (const call of ingestCalls) {
                assert.strictEqual(call.url, '/api/v1/analytics/ingest');
                assert.match(String(call.headers.authorization || ''), /^Bearer [^.]+\.[^.]+\.[^.]+$/);
                const tokenClaims = claimsOf(call.headers.authorization);
                assert.strictEqual(tokenClaims.sub, 'svc:network');
                assert.deepStrictEqual(tokenClaims.aud, ['openvibe.network']);
                assert.ok(tokenClaims.cap.includes(INGEST_SCOPE));
            }
            const rawProd = JSON.stringify(ingestCalls.map((c) => c.body));
            for (const secret of ['raw-production-feed', 'raw-production-term', 'raw-production-handoff', 'raw-production-desk', 'raw-unapproved', 'not-approved', '198.51.100', 'ProductionMountProbe']) {
                assert.ok(!rawProd.includes(secret), `no raw value reaches the production collector batch: ${secret}`);
            }
            // Revoke the documented grant: the collector must stop minting and no further batch reaches ingest.
            await database.prepare("UPDATE principal_grants SET revoked_at = ov_now(), revoked_by = 'test' WHERE client_id = 'network' AND capability = ? AND audience = 'openvibe.network'").run(INGEST_SCOPE);
            await hit('/openapi.json');
            await new Promise((resolve) => setTimeout(resolve, 1600));
            assert.strictEqual(allEvents().length, 8, 'after revoking the grant no batch is uploaded (the self-signer is not asked to mint)');
        } finally {
            if (srv) await srv.stop();
            await new Promise((resolve) => { ingestServer.closeAllConnections?.(); ingestServer.close(resolve); });
            fs.rmSync(keyDir, { recursive: true, force: true });
        }
    }

    console.log('analytics-collect: env-gated Network collector posts bounded hashed events from approved hosts with full route templates and a granted svc:network ingest token; unset, half-configured and invalid keys stay off; revocation stops minting; ingest path skipped');
})().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
