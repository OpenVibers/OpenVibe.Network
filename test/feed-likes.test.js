'use strict';
// The feed's likes (12-16: "every card with views, comment, like and share … add a like / rating feature"):
//   - attachCounts adds each card's item reaction from Community's batch route in one call per page:
//     counts.likes = the source's own likes + up, liked: true when the person's own mine is 1;
//   - the person's Bearer is forwarded as the Frame's comment proxy forwards it, never a cookie;
//   - signed-out answers are cached 30 s, signed-in ones are not;
//   - Community not answering within 1.5 s, or unreachable, leaves the cards without these numbers, never an error.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createFeedApi } = require('../server/feed/api');

const P1 = 'Bearer tok_person_one_12345';
const P2 = 'Bearer tok_person_two_67890';

(async () => {
    const db = getDb();
    const A = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
    const B = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7X';
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    await store.upsertItem(db, { source_service: 'live', source_type: 'stream', source_id: 's1', kind: 'stream', title: 'Stream one', text: 'hello', url: 'https://openvibe.live/@alex/s1', site: 'live', site_name: 'Live', actor_subject: A, counts: { likes: 5 }, occurred_at: iso(now - 120000) });
    await store.upsertItem(db, { source_service: 'blog', source_type: 'post', source_id: 'p1', kind: 'update', title: 'Post one', text: '', url: 'https://openvibe.blog/p/1', site: 'blog', site_name: 'Blog', actor_subject: A, counts: {}, occurred_at: iso(now - 60000) });
    await store.upsertItem(db, { source_service: 'wiki', source_type: 'page', source_id: 'missing-1', kind: 'wiki', title: 'Missing page', text: '', url: 'https://openvibe.wiki/w', site: 'wiki', site_name: 'Wiki', actor_subject: A, counts: { likes: 4 }, occurred_at: iso(now - 90000) });

    const asked = [];
    let slowAnswer = null;
    const community = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (u.pathname === '/api/v1/views/counts') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ counts: {} }));
            }
            const refs = JSON.parse(u.searchParams.get('refs') || '[]');
            const rec = { path: u.pathname, refs, section: u.searchParams.get('section') || '', auth: req.headers.authorization || '', cookie: req.headers.cookie || '' };
            asked.push(rec);
            if (u.pathname !== '/api/v1/comments/reactions') { res.writeHead(404); return res.end('{}'); }
            if (slowAnswer) { setTimeout(() => { try { slowAnswer(rec, res); } catch { /* aborted */ } }, 2200); return; }
            const counts = {};
            for (const r of refs) {
                const k = `${r.service}:${r.type}:${r.id}`;
                if (k === 'live:stream:s1') counts[k] = { up: 3, down: 1, mine: rec.auth === P1 ? 1 : 0 };
                else if (k === 'blog:post:p1') counts[k] = { up: 2, down: 0, mine: 0 };
                // wiki:page:missing-1: no thread, left out
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ counts }));
        });
    });
    await new Promise((r) => community.listen(0, '127.0.0.1', r));
    const communityBase = `http://127.0.0.1:${community.address().port}`;

    const slow = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const u = new URL(req.url, 'http://x');
            const refs = JSON.parse(u.searchParams.get('refs') || '[]');
            setTimeout(() => {
                const counts = {};
                for (const r of refs) counts[`${r.service}:${r.type}:${r.id}`] = { up: 9, down: 0, mine: 0 };
                try { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ counts })); } catch { /* gone */ }
            }, 2200);
        });
    });
    const slowSockets = new Set();
    slow.on('connection', (s) => { slowSockets.add(s); s.on('close', () => slowSockets.delete(s)); });
    await new Promise((r) => slow.listen(0, '127.0.0.1', r));
    const slowBase = `http://127.0.0.1:${slow.address().port}`;

    const config = require('../server/config');
    const counts = require('../server/views/counts');
    counts._cache.clear();
    counts._likesCache.clear();
    config.services.media = { ...(config.services.media || {}), internalUrl: communityBase };
    config.services.community = { ...(config.services.community || {}), internalUrl: communityBase };

    const feed = createFeedApi({ db, config, startCollectors: false, now: () => now });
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
    const likeCalls = () => asked.filter((a) => a.path === '/api/v1/comments/reactions');
    try {
        // Signed out: one call for the page, source likes plus the reactions' up, no liked.
        let res = await getFeed();
        assert.strictEqual(res.status, 200);
        const s1 = cardOf(res.body, 'f:live:stream:s1');
        const p1 = cardOf(res.body, 'f:blog:post:p1');
        const missing = cardOf(res.body, 'f:wiki:page:missing-1');
        assert.deepStrictEqual(s1.counts, { likes: 8 }, 'the source\'s own 5 likes plus the 3 upvotes');
        assert.deepStrictEqual(p1.counts, { likes: 2 }, 'no source likes: the reactions\' upvotes alone');
        assert.deepStrictEqual(missing.counts, { likes: 4 }, 'a ref with no thread keeps the source\'s own likes');
        assert.strictEqual(s1.liked, undefined, 'signed out is never liked');
        assert.strictEqual(p1.liked, undefined);
        const calls1 = likeCalls();
        assert.strictEqual(calls1.length, 1, 'one call for the whole page');
        assert.strictEqual(calls1[0].section, 'item');
        assert.deepStrictEqual(calls1[0].refs.map((r) => `${r.service}:${r.type}:${r.id}`).sort(), ['blog:post:p1', 'live:stream:s1', 'wiki:page:missing-1'], 'refs go as Community EntityRefs { service, type, id }');
        assert.deepStrictEqual([calls1[0].auth, calls1[0].cookie], ['', ''], 'signed out: no token, no cookie');

        // Signed out again: the cached answer (30 s), no second Community call.
        res = await getFeed();
        assert.deepStrictEqual(cardOf(res.body, 'f:live:stream:s1').counts, { likes: 8 });
        assert.strictEqual(likeCalls().length, 1, 'the signed-out counts are cached 30 s');
        // Past 30 s: asked again.
        for (const [, entry] of counts._likesCache) entry.at = Date.now() - 31000;
        res = await getFeed();
        assert.deepStrictEqual(cardOf(res.body, 'f:live:stream:s1').counts, { likes: 8 });
        assert.strictEqual(likeCalls().length, 2, 'after 30 s the signed-out counts are read again');

        // Signed in: the person's own Bearer is forwarded (never a cookie), the answer is not the signed-out cache,
        // and mine === 1 sets liked: true.
        res = await getFeed({ Authorization: P1, Cookie: 'ov_token=should-not-travel' });
        assert.strictEqual(res.status, 200);
        const s1in = cardOf(res.body, 'f:live:stream:s1');
        assert.deepStrictEqual(s1in.counts, { likes: 8 });
        assert.strictEqual(s1in.liked, true, 'the person liked it');
        assert.strictEqual(cardOf(res.body, 'f:blog:post:p1').liked, undefined, 'mine 0 is not liked');
        assert.strictEqual(res.headers.get('cache-control'), 'private, no-store');
        const calls2 = likeCalls();
        assert.strictEqual(calls2.length, 3, 'signed in: a fresh read, not the signed-out cache');
        assert.deepStrictEqual([calls2[2].auth, calls2[2].cookie], [P1, ''], 'the person\'s Bearer, never a cookie');

        // Another person: their own mine.
        res = await getFeed({ Authorization: P2 });
        assert.strictEqual(cardOf(res.body, 'f:live:stream:s1').liked, undefined, 'not liked by P2');
        assert.strictEqual(likeCalls()[3].auth, P2);
        assert.strictEqual(likeCalls().length, 4, 'each signed-in read asks as that person');

        // Community slow (answers after 2.2 s): the page goes out without the reactions' numbers, never an error.
        await store.upsertItem(db, { source_service: 'live', source_type: 'stream', source_id: 's2', kind: 'stream', title: 'Stream two', text: '', url: 'https://openvibe.live/@bob/s2', site: 'live', site_name: 'Live', actor_subject: B, counts: { likes: 6 }, occurred_at: iso(now - 1000) });
        config.services.community = { ...(config.services.community || {}), internalUrl: slowBase };
        const t0 = Date.now();
        res = await getFeed();
        const elapsed = Date.now() - t0;
        assert.strictEqual(res.status, 200, 'a slow Community is never an error');
        assert.ok(elapsed >= 1300 && elapsed < 3000, `the page waited about 1.5 s, not 2.2 s (${elapsed} ms)`);
        assert.deepStrictEqual(cardOf(res.body, 'f:live:stream:s2').counts, { likes: 6 }, 'no reaction numbers: the source\'s own likes stay');
        assert.strictEqual(cardOf(res.body, 'f:live:stream:s2').liked, undefined);
        assert.deepStrictEqual(cardOf(res.body, 'f:live:stream:s1').counts, { likes: 5 }, 'and no cached likes on the others either');

        // Community unreachable: the same.
        config.services.community = { ...(config.services.community || {}), internalUrl: 'http://127.0.0.1:1' };
        await store.upsertItem(db, { source_service: 'blog', source_type: 'post', source_id: 'p2', kind: 'update', title: 'Post two', text: '', url: 'https://openvibe.blog/p/2', site: 'blog', site_name: 'Blog', actor_subject: B, counts: { likes: 1 }, occurred_at: iso(now - 500) });
        res = await getFeed();
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(cardOf(res.body, 'f:blog:post:p2').counts, { likes: 1 }, 'unreachable Community: cards still render');

        console.log('feed-likes: one batch call per page, source likes + up, liked from the person\'s token, 30 s signed-out cache, 1.5 s timeout');
    } finally {
        server.close(); community.close();
        for (const s of slowSockets) s.destroy();
        slow.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
