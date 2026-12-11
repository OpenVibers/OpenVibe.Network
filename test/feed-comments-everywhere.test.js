'use strict';
// 12-11 (the owner: "you should be able to comment on things, like … Facebook … interconnected with the
// openvibe.community and, like, the forum … when someone actually posts on something, it'll actually make … a thread"):
// Community lets a browser open threads for a few kinds only, so a news story, a deal or a game in the feed had no
// comments. A public feed item's thread is opened by Network itself (its own token, the item's title as the label);
// anything else goes with the person's token as before. Community's forum reads a public item by its source; a kept
// duplicate card takes its twin's id when its own (an address) cannot name a thread.
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createFrameService } = require('../server/frame/service');
const { createFeedApi } = require('../server/feed/api');
const store = require('../server/feed/store');
const { oneCardPerPage } = require('../server/feed/card');

const THREAD = 'cth_AbCdEfGhIjKlMnOpQrStUv';
const claimsOf = (auth) => JSON.parse(Buffer.from(String(auth).replace(/^Bearer /, '').split('.')[1], 'base64url').toString('utf8'));

(async () => {
    const db = getDb();
    await store.upsertItem(db, { source_service: 'news', source_type: 'story', source_id: 'sty_1', kind: 'news', title: 'The river is open again',
        text: 'Boats are back.', url: 'https://openvibe.news/s/river', site: 'news', site_name: 'News', origin: 'system', visibility: 'public', counts: {} });
    await store.upsertItem(db, { source_service: 'news', source_type: 'story', source_id: 'sty_2', kind: 'news', title: 'Followers only',
        url: 'https://openvibe.news/s/quiet', site: 'news', site_name: 'News', origin: 'user', visibility: 'followers', counts: {} });

    const asked = [];
    const community = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            asked.push({ path: req.url, auth: req.headers.authorization || '', body: body ? JSON.parse(body) : null });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ thread: { id: THREAD, comment_count: 0 }, created: true }));
        });
    });
    await new Promise((r) => community.listen(0, '127.0.0.1', r));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const feed = createFeedApi({ db, config: {}, publicKey: '', startCollectors: false });
    const svc = await createFrameService(db, { services: { community: { internalUrl: `http://127.0.0.1:${community.address().port}` } } }, null,
        { privateKey, issuer: 'https://openvibe.network', feed });
    const app = express();
    app.use('/api/v1/feed', feed.router);
    app.use('/api/frame', svc.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const resolve = (ref, headers = {}) => fetch(`${base}/api/frame/comments/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ ref }) });
    try {
        // A public news story: Network opens it, with its title.
        let r = await resolve({ service: 'news', type: 'story', id: 'sty_1' }, { Authorization: 'Bearer abcdefghijklmnop.qrstu' });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(asked.at(-1).body, { ref: { service: 'news', type: 'story', id: 'sty_1', label: 'The river is open again' } });
        const c = claimsOf(asked.at(-1).auth);
        assert.deepStrictEqual([c.sub, c.aud, c.cap], ['svc:network', ['openvibe.community'], ['community.comment.write']], "Network's own token, not the person's");
        // Not public, or not in the feed: the person's token, as before (Community keeps its rules).
        await resolve({ service: 'news', type: 'story', id: 'sty_2' }, { Authorization: 'Bearer abcdefghijklmnop.qrstu' });
        assert.strictEqual(asked.at(-1).auth, 'Bearer abcdefghijklmnop.qrstu');
        assert.deepStrictEqual(asked.at(-1).body, { ref: { service: 'news', type: 'story', id: 'sty_2' } });
        await resolve({ service: 'blog', type: 'post', id: 'pst_x' });
        assert.strictEqual(asked.at(-1).auth, '', 'signed out, not a feed item: no token');

        // Community's forum reads a public item by its source.
        r = await fetch(`${base}/api/v1/feed/items/ref?service=news&type=story&id=sty_1`);
        assert.strictEqual(r.status, 200);
        const { item } = await r.json();
        assert.deepStrictEqual([item.title, item.url, item.site_name], ['The river is open again', 'https://openvibe.news/s/river', 'News']);
        assert.strictEqual((await fetch(`${base}/api/v1/feed/items/ref?service=news&type=story&id=sty_2`)).status, 404, 'followers only is not public');
        assert.strictEqual((await fetch(`${base}/api/v1/feed/items/ref?service=News!&type=story&id=x`)).status, 400);
    } finally {
        server.close(); community.close();
    }

    // A kept duplicate takes the id that names a thread.
    const url = 'https://openvibe.blog/@openvibe/post';
    const kept = oneCardPerPage([
        { id: 'f:blog:post:pst_01ABC', kind: 'update', site: 'blog', url, title: 'New post on the openvibe blog', text: '', counts: {} },
        { id: `f:blog:post:${url}`, kind: 'update', site: 'blog', url, title: 'The post', text: 'Its words.', counts: {} },
    ]);
    assert.deepStrictEqual(kept.map((k) => [k.id, k.title]), [['f:blog:post:pst_01ABC', 'The post']], 'the rich card, with the id a thread can be opened for');
    console.log('feed-comments-everywhere: any public feed item can be commented on');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
