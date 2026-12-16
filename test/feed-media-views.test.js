'use strict';
// Media pictures and files in Network's feed (views plan step 5, Task 23): a picture or file card's view ref is
// Media's object store ref { service: 'media', kind: 'object', id }, so Media's counts attach to it like any other card.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createFeedApi } = require('../server/feed/api');
const counts = require('../server/views/counts');

(async () => {
    // The ref of a picture or file card is the Media object ref; other cards keep their own refs.
    assert.deepStrictEqual(counts.refOf({ source_service: 'pics', source_type: 'picture', source_id: 'pic_01M6SV8E153FM2T70WAF14TB4W' }), { service: 'media', kind: 'object', id: 'pic_01M6SV8E153FM2T70WAF14TB4W' }, 'a Pics picture is a Media object');
    assert.deepStrictEqual(counts.refOf({ source_service: 'media-hub', source_type: 'picture', source_id: 'pic_01M6SV8E153FM2T70WAF14TB4W' }), { service: 'media', kind: 'object', id: 'pic_01M6SV8E153FM2T70WAF14TB4W' }, 'a Video picture is a Media object');
    assert.deepStrictEqual(counts.refOf({ source_service: 'download', source_type: 'file', source_id: 'fil_01M6SV8E153FM2T70WAF14TB4W' }), { service: 'media', kind: 'object', id: 'fil_01M6SV8E153FM2T70WAF14TB4W' }, 'a Download file is a Media object');
    assert.deepStrictEqual(counts.refOf({ source_service: 'media', source_type: 'object', source_id: 'med_01M6SV8E153FM2T70WAF14TB4W' }), { service: 'media', kind: 'object', id: 'med_01M6SV8E153FM2T70WAF14TB4W' }, 'a Media object card is unchanged');
    assert.deepStrictEqual(counts.refOf({ source_service: 'live', source_type: 'stream', source_id: '9' }), { service: 'live', kind: 'stream', id: '9' }, 'other cards are not Media objects');

    const db = getDb();
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const PIC = 'pic_01M6SV8E153FM2T70WAF14TB4W';
    await store.upsertItem(db, {
        source_service: 'pics', source_type: 'picture', source_id: PIC, kind: 'pic', title: 'A picture', text: '',
        url: 'https://openvibe.pics/p/pic1', site: 'pics', site_name: 'Pics', actor_subject: null, actor_name: 'Alex',
        picture_url: 'https://openvibe.media/t/pic1.jpg', counts: {}, occurred_at: iso(now - 60_000),
    });

    const asked = [];
    const media = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (u.pathname === '/api/v1/views/counts') {
                const refs = JSON.parse(u.searchParams.get('refs') || '[]');
                asked.push(refs);
                const out = {};
                for (const r of refs) {
                    const k = `${r.service}:${r.kind}:${r.id}`;
                    if (k === `media:object:${PIC}`) out[k] = { views: 42, peak_concurrent: null };
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ counts: out }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ counts: {} }));
        });
    });
    await new Promise((r) => media.listen(0, '127.0.0.1', r));
    const mediaBase = `http://127.0.0.1:${media.address().port}`;

    const config = require('../server/config');
    counts._cache.clear();
    counts._likesCache.clear();
    config.services.media = { ...(config.services.media || {}), internalUrl: mediaBase };
    config.services.community = { ...(config.services.community || {}), internalUrl: mediaBase };

    const feed = createFeedApi({ db, config, startCollectors: false, now: () => now });
    const app = express();
    app.use('/api/v1/feed', feed.router);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const r = await fetch(`${base}/api/v1/feed?limit=10`);
        assert.strictEqual(r.status, 200);
        const body = await r.json();
        const card = body.items.find((c) => c.id === `f:pics:picture:${PIC}`);
        assert.ok(card, 'the picture card is in the feed');
        assert.deepStrictEqual(card.counts, { views: 42 }, 'its Media object counts are attached like any card');
        assert.ok(asked.some((refs) => refs.some((x) => x.service === 'media' && x.kind === 'object' && x.id === PIC)), 'Media was asked for the media:object:<id> ref, not pics:picture');
    } finally {
        server.close();
        media.close();
    }
    console.log('feed media views: picture card refs are media:object:<id> and their counts attach');
})().catch((err) => { console.error(err); process.exit(1); });
