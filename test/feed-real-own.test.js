'use strict';
// A creator's own feed cards carry their real numbers (Task 15, 12-16):
//   - when the request has a person's Bearer and a card's creator (actor_subject or ref.creator) is that person's
//     subject, Media's counts are read with real=1 using Network's own service token (audience openvibe.media);
//   - counts.real (people, watched, engaged, watch_seconds, by_site, …) rides only on those cards, every other
//     card stays public-only, and a signed-out answer never has real;
//   - signed-in answers are private, no-store (checked for both feed/api.js and the Frame relay).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createFeedApi } = require('../server/feed/api');
const { signToken } = require('../server/auth/routes');

(async () => {
    const db = getDb();
    const A = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
    const B = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7X';
    const SVC = 'svc_network_test_token';
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id) VALUES (91, 'alice', 'x', ?), (92, 'bob', 'x', ?) ON CONFLICT DO NOTHING").run(A, B);
    await store.upsertItem(db, { source_service: 'live', source_type: 'stream', source_id: 's1', kind: 'stream', title: 'Stream one', text: '', url: 'https://openvibe.live/@alice/s1', site: 'live', site_name: 'Live', actor_subject: A, counts: {}, occurred_at: iso(now - 120000) });
    await store.upsertItem(db, { source_service: 'blog', source_type: 'post', source_id: 'p1', kind: 'update', title: 'Post one', text: '', url: 'https://openvibe.blog/p/1', site: 'blog', site_name: 'Blog', actor_subject: A, counts: {}, occurred_at: iso(now - 60000) });
    await store.upsertItem(db, { source_service: 'wiki', source_type: 'page', source_id: 'b1', kind: 'wiki', title: 'Bob page', text: '', url: 'https://openvibe.wiki/w/b1', site: 'wiki', site_name: 'Wiki', actor_subject: B, counts: {}, occurred_at: iso(now - 90000) });

    const views = { 'live:stream:s1': 12, 'blog:post:p1': 8, 'wiki:page:b1': 4 };
    const realFor = (key) => ({
        people: key === 'live:stream:s1' ? 7 : 3,
        watched: key === 'live:stream:s1' ? 6 : 2,
        engaged: 2,
        completed: 1,
        watch_seconds: 93,
        avg_watch_seconds: 15.5,
        by_site: [{ site: key.split(':')[0], views: views[key] || 0, watched: 1 }],
    });
    const publicCalls = [];
    const realCalls = [];
    const fake = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            res.setHeader('content-type', 'application/json');
            if (u.pathname === '/api/v1/comments/reactions') return res.end(JSON.stringify({ counts: {} }));
            if (u.pathname !== '/api/v1/views/counts') { res.writeHead(404); return res.end('{}'); }
            const auth = req.headers.authorization || '';
            if (u.searchParams.get('real') === '1') {
                const ref = { service: u.searchParams.get('service'), kind: u.searchParams.get('kind'), id: u.searchParams.get('id') };
                realCalls.push({ ...ref, auth });
                if (auth !== `Bearer ${SVC}`) { res.writeHead(401); return res.end('{}'); }
                const key = `${ref.service}:${ref.kind}:${ref.id}`;
                return res.end(JSON.stringify({ ref, counts: { views: views[key] || 0, peak_concurrent: null, real: realFor(key) } }));
            }
            const refs = JSON.parse(u.searchParams.get('refs') || '[]');
            publicCalls.push({ refs, auth });
            const counts = {};
            for (const r of refs) counts[`${r.service}:${r.kind}:${r.id}`] = { views: views[`${r.service}:${r.kind}:${r.id}`] || 0, peak_concurrent: null };
            return res.end(JSON.stringify({ counts }));
        });
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const fakeBase = `http://127.0.0.1:${fake.address().port}`;

    const baseConfig = require('../server/config');
    baseConfig.services.media = { ...(baseConfig.services.media || {}), internalUrl: fakeBase };
    baseConfig.services.community = { ...(baseConfig.services.community || {}), internalUrl: fakeBase };
    const cfg = { ...baseConfig, jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' }, services: baseConfig.services };
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const counts = require('../server/views/counts');
    counts._cache.clear();
    counts._likesCache.clear();
    const selfTokenCalls = [];
    const selfToken = (audience, caps) => { selfTokenCalls.push([audience, caps]); return SVC; };
    const feed = createFeedApi({ db, config: cfg, privateKey: keys.privateKey, issuer: cfg.jwt.issuer, publicKey: keys.publicKey, selfToken, startCollectors: false, now: () => now });
    const app = express();
    app.use('/api/v1/feed', feed.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const feedBase = `http://127.0.0.1:${server.address().port}/api/v1/feed`;
    const getFeed = async (headers = {}) => {
        const r = await fetch(`${feedBase}?limit=20`, { headers });
        return { status: r.status, headers: r.headers, body: await r.json() };
    };
    const cardOf = (body, id) => body.items.find((c) => c.id === id);
    const alice = await db.prepare('SELECT * FROM users WHERE id = 91').get();
    const bob = await db.prepare('SELECT * FROM users WHERE id = 92').get();
    const aliceToken = signToken(alice, keys.privateKey, cfg);
    const bobToken = signToken(bob, keys.privateKey, cfg);

    try {
        // Signed out: public counts only; no real on any card; no service token minted; public cache.
        let res = await getFeed();
        assert.strictEqual(res.status, 200);
        const s1 = cardOf(res.body, 'f:live:stream:s1');
        const p1 = cardOf(res.body, 'f:blog:post:p1');
        const b1 = cardOf(res.body, 'f:wiki:page:b1');
        assert.strictEqual(s1.counts.views, 12);
        assert.strictEqual(p1.counts.views, 8);
        assert.strictEqual(b1.counts.views, 4);
        assert.ok(!('real' in s1.counts) && !('real' in p1.counts) && !('real' in b1.counts), 'signed out has no real numbers');
        assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=30');
        assert.strictEqual(realCalls.length, 0, 'signed out: Media is not asked for real counts');
        assert.strictEqual(selfTokenCalls.length, 0, 'no service token minted for signed-out reads');

        // Alice signed in: her own two cards carry counts.real from Media (service token + real=1); Bob's card stays public.
        res = await getFeed({ Authorization: `Bearer ${aliceToken}`, Cookie: 'ov_token=should-not-travel' });
        assert.strictEqual(res.status, 200);
        const s1in = cardOf(res.body, 'f:live:stream:s1');
        const p1in = cardOf(res.body, 'f:blog:post:p1');
        const b1in = cardOf(res.body, 'f:wiki:page:b1');
        assert.deepStrictEqual(s1in.counts.real, realFor('live:stream:s1'), 'own card carries people, watched, engaged, watch_seconds, by_site');
        assert.deepStrictEqual(p1in.counts.real, realFor('blog:post:p1'));
        assert.ok(!('real' in b1in.counts), 'another person\'s card stays public-only');
        assert.strictEqual(s1in.counts.views, 12);
        assert.strictEqual(res.headers.get('cache-control'), 'private, no-store', 'signed-in answers are private, no-store');
        assert.deepStrictEqual(realCalls.map((c) => `${c.service}:${c.kind}:${c.id}`).sort(), ['blog:post:p1', 'live:stream:s1'], 'only her own cards are read with real=1');
        assert.ok(realCalls.every((c) => c.auth === `Bearer ${SVC}`), 'Media is asked with Network\'s own service token');
        assert.ok(selfTokenCalls.some(([aud, caps]) => aud === 'openvibe.media' && Array.isArray(caps) && caps.includes('media.object.read')), 'self token for audience openvibe.media');

        // Bob signed in: his own card has real, Alice's do not.
        const before = realCalls.length;
        res = await getFeed({ Authorization: `Bearer ${bobToken}` });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('cache-control'), 'private, no-store');
        assert.deepStrictEqual(cardOf(res.body, 'f:wiki:page:b1').counts.real, realFor('wiki:page:b1'));
        assert.ok(!('real' in cardOf(res.body, 'f:live:stream:s1').counts), 'Alice\'s card has no real for Bob');
        assert.ok(!('real' in cardOf(res.body, 'f:blog:post:p1').counts));
        assert.deepStrictEqual(realCalls.slice(before).map((c) => `${c.service}:${c.kind}:${c.id}`), ['wiki:page:b1'], 'only Bob\'s own card is read with real=1');

        // Signed out again: still no real (nothing carried over from a signed-in answer).
        res = await getFeed();
        assert.strictEqual(res.status, 200);
        assert.ok(!('real' in cardOf(res.body, 'f:live:stream:s1').counts));
        assert.ok(!('real' in cardOf(res.body, 'f:wiki:page:b1').counts));
        assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=30');

        // A profile feed that is all the creator's own cards (20): only the first 12 refs are read with real=1, in
        // feed order, and never more than 4 Media calls are in flight at once; the rest keep public counts only.
        counts._cache.clear();
        counts._likesCache.clear();
        const ownItems = Array.from({ length: 20 }, (_, i) => ({ ref: { service: 'media', kind: 'vod', id: `own${i + 1}`, creator: A }, counts: { views: 1 } }));
        let active = 0;
        let maxActive = 0;
        const realFetches = [];
        const slowFetch = async (url) => {
            const u = new URL(String(url));
            if (u.pathname === '/api/v1/views/counts' && u.searchParams.get('real') === '1') {
                realFetches.push(u.searchParams.get('id'));
                active++;
                if (active > maxActive) maxActive = active;
                await new Promise((resolve) => setTimeout(resolve, 15));
                active--;
                return { ok: true, status: 200, json: async () => ({ counts: { views: 1, real: { people: 2, watched: 1, by_site: [] } } }) };
            }
            if (u.pathname === '/api/v1/comments/reactions') return { ok: true, status: 200, json: async () => ({ counts: {} }) };
            const refs = JSON.parse(u.searchParams.get('refs') || '[]');
            return { ok: true, status: 200, json: async () => ({ counts: Object.fromEntries(refs.map((r) => [`${r.service}:${r.kind}:${r.id}`, { views: 1 }])) }) };
        };
        const attached = await counts.attachCounts(ownItems, { auth: 'Bearer person_token_123456', viewerSubject: A, selfToken: () => SVC, fetchImpl: slowFetch });
        assert.deepStrictEqual(realFetches, ownItems.slice(0, 12).map((it) => it.ref.id), 'only the first 12 own refs are read with real=1, in feed order');
        assert.ok(maxActive <= 4, `never more than 4 Media calls in flight (was ${maxActive})`);
        assert.ok(attached.slice(0, 12).every((it) => it.counts.real && it.counts.real.people === 2), 'the first 12 carry real');
        assert.ok(attached.slice(12).every((it) => !('real' in it.counts)), 'the rest keep public counts only');

        // The Frame relay path passes the verified viewer's subject and selfToken, and is private, no-store for Bearer.
        const frame = fs.readFileSync(path.join(__dirname, '..', 'server/frame/service.js'), 'utf8');
        assert.ok(frame.includes('attachCounts(items, { auth, viewerSubject, selfToken })'), 'relay passes viewerSubject and selfToken');
        assert.ok(frame.includes('personOf(req)') && frame.includes("res.set('Cache-Control', auth ? 'private, no-store' : 'public, max-age=30')"), 'relay identifies the Bearer\'s person and keeps signed-in answers private');
        const api = fs.readFileSync(path.join(__dirname, '..', 'server/feed/api.js'), 'utf8');
        assert.ok(api.includes('viewerSubject: auth && viewer ? viewer.subject : null, selfToken: mediaSelfToken'), 'feed/api passes viewerSubject and selfToken');
        assert.ok(api.includes("'Cache-Control': personal(req) ? 'private, no-store' : 'public, max-age=30'") && api.includes("req.cookies.ov_token"), 'feed/api keeps signed-in answers private, by Bearer or cookie');
    } finally {
        server.close();
        fake.close();
        counts._cache.clear();
        counts._likesCache.clear();
    }
    console.log('feed real own: ok');
})().catch((error) => { console.error(error); process.exit(1); });
