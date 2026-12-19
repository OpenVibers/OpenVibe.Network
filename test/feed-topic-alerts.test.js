'use strict';
// Topic feed alerts (media brain item 164, Network slice): opt-in follows per topic, read only by
// the signed-in person, public rows only, minimal fields (no body, no author), per-subscription
// cursors, bounded answer/scan, and no unregistered outside host in server/feed (data-rights).
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const path = require('path');
const rights = require('openvibe-sdk/data-rights');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createFeedApi } = require('../server/feed/api');
const topicAlerts = require('../server/feed/topic-alerts');
const { signToken } = require('../server/auth/routes');

(async () => {
    const db = getDb();
    const A = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
    const B = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7X';
    const C = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7Y';
    const base = Date.now() - 3600000;
    const iso = (ms) => new Date(ms).toISOString();
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id) VALUES (91, 'topicalice', 'x', ?), (92, 'topicbob', 'x', ?), (93, 'topictest', 'x', ?) ON CONFLICT DO NOTHING").run(A, B, C);
    await db.prepare('UPDATE users SET is_test = 1 WHERE id = 93').run();

    let seq = 0;
    async function addItem({ title, text = '', kind = 'update', site = 'community', visibility = 'public', actor = A, site_name = 'Community' }) {
        const id = `ta-${++seq}`;
        await store.upsertItem(db, {
            source_service: 'community', source_type: 'post', source_id: id, kind, title, text,
            url: `https://community.openvibe.test/p/${id}`, site, site_name, actor_subject: actor,
            visibility, counts: {}, occurred_at: iso(base + seq * 1000),
        });
        return String(id);
    }

    // Before any subscription: this archived item is never delivered to a later follow.
    await addItem({ title: 'Old robot archive' });

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const cfg = { ...require('../server/config'), issuer: 'https://openvibe.network', jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const feed = createFeedApi({ db, config: cfg, privateKey: keys.privateKey, issuer: cfg.jwt.issuer, publicKey: keys.publicKey, selfToken: () => 'svc', startCollectors: false });
    const app = express();
    app.use('/api/v1/feed', feed.router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/feed`;
    const users = {
        alice: await db.prepare('SELECT * FROM users WHERE id = 91').get(),
        bob: await db.prepare('SELECT * FROM users WHERE id = 92').get(),
    };
    const tokens = { alice: signToken(users.alice, keys.privateKey, cfg), bob: signToken(users.bob, keys.privateKey, cfg) };
    const call = async (method, p, who = null, body = null) => {
        const headers = { ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}) };
        if (body != null) headers['content-type'] = 'application/json';
        const r = await fetch(baseUrl + p, { method, headers, ...(body != null ? { body: JSON.stringify(body) } : {}) });
        return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
    };

    try {
        // Signed out is refused; bad topics and service-less requests never write.
        assert.strictEqual((await call('GET', '/topic-alerts')).status, 401);
        assert.strictEqual((await call('PUT', '/topic-alerts/robot')).status, 401);
        assert.strictEqual((await call('DELETE', '/topic-alerts/robot')).status, 401);
        let r = await call('PUT', '/topic-alerts/x', 'alice');
        assert.strictEqual(r.status, 400); assert.strictEqual(r.body.code, 'feed.topic_invalid');
        r = await call('PUT', `/topic-alerts/${'a'.repeat(41)}`, 'alice');
        assert.strictEqual(r.status, 400);
        r = await call('PUT', '/topic-alerts/robot', 'alice', { notify_push: true });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.deepStrictEqual(r.body.subscription, { topic: 'robot', notify_push: true, last_item_id: r.body.subscription.last_item_id });
        assert.ok(r.body.subscription.last_item_id > 0, 'the cursor starts at the current newest public item');
        assert.match(String(r.headers.get('cache-control')), /private/);
        assert.match(String(r.headers.get('cache-control')), /no-store/);
        assert.strictEqual((await call('PUT', '/topic-alerts/robot', 'alice')).status, 200, 'following again is idempotent');
        r = await call('PUT', '/topic-alerts/robot', 'alice', { notify_push: false });
        assert.strictEqual(r.status, 200); assert.strictEqual(r.body.subscription.notify_push, false);

        // New items: only public, non-test matches are delivered; body text, author and followers rows never appear.
        const matchA = await addItem({ title: 'Robotics club builds a robot', text: 'secret body text should never appear', actor: A });
        const matchB = await addItem({ title: 'A robot waves on the stream', kind: 'clip', site: 'live', site_name: 'Live', actor: B });
        const noMatch = await addItem({ title: 'Robotic arm repair' });
        await addItem({ title: 'Robot secrets', visibility: 'followers' });
        await addItem({ title: 'Robot from a test account', actor: C });
        r = await call('GET', '/topic-alerts', 'alice');
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(r.body.alerts.map((a) => a.item.title).sort(), ['A robot waves on the stream', 'Robotics club builds a robot'].sort());
        assert.ok(r.body.alerts.every((a) => a.topic === 'robot'));
        for (const a of r.body.alerts) {
            assert.deepStrictEqual(Object.keys(a.item).sort(), ['at', 'id', 'kind', 'picture', 'site', 'site_name', 'title', 'url'].sort());
        }
        const raw = JSON.stringify(r.body);
        assert.ok(!raw.includes('secret body text'), 'body text never reaches an alert');
        assert.ok(!raw.includes('actor') && !raw.includes('alice') && !raw.includes('topicbob'), 'no author or handle leaks');
        assert.ok(!raw.includes('Robotic arm') && !raw.includes('Robot secrets') && !raw.includes('test account'), 'whole-word, public-only, test-account filtering');
        assert.ok(!raw.includes('Old robot archive'), 'archive before the follow is not replayed');
        // Cursor advanced; a second read delivers nothing new.
        const r2 = await call('GET', '/topic-alerts', 'alice');
        assert.strictEqual(r2.body.alerts.length, 0);
        assert.strictEqual(r2.body.subscriptions[0].last_item_id, r.body.subscriptions[0].last_item_id);

        // Another person has their own empty subscription and sees none of Alice's alerts.
        r = await call('PUT', '/topic-alerts/robot', 'bob');
        assert.strictEqual(r.status, 201);
        r = await call('GET', '/topic-alerts', 'bob');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.alerts, [], 'Bob subscribed after the items, so his cursor starts now');
        await addItem({ title: 'One robot for Bob' });
        const aliceAfterBob = await call('GET', '/topic-alerts', 'alice');
        const bobAfter = await call('GET', '/topic-alerts', 'bob');
        assert.deepStrictEqual(aliceAfterBob.body.alerts.map((a) => a.item.title), ['One robot for Bob']);
        assert.deepStrictEqual(bobAfter.body.alerts.map((a) => a.item.title), ['One robot for Bob']);

        // Limit: one alert per read, no loss, no duplicates, newest first across calls.
        for (const n of [1, 2, 3]) await addItem({ title: `Limit robot ${n}` });
        const got = [];
        for (let i = 0; i < 5; i++) {
            const one = await call('GET', '/topic-alerts?limit=1', 'alice');
            assert.strictEqual(one.status, 200);
            assert.ok(one.body.alerts.length <= 1);
            for (const a of one.body.alerts) got.push(a.item.title);
        }
        assert.deepStrictEqual(got.slice().sort(), ['Limit robot 1', 'Limit robot 2', 'Limit robot 3'].sort(), 'every alert delivered once');

        // Unsubscribe stops delivery; an unknown topic answers changed:false; re-following starts fresh.
        r = await call('DELETE', '/topic-alerts/nosuchtopic', 'alice');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.changed, false);
        r = await call('DELETE', '/topic-alerts/robot', 'alice');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, { topic: 'robot', active: false, changed: true });
        await addItem({ title: 'Another robot after unfollow' });
        assert.deepStrictEqual((await call('GET', '/topic-alerts', 'alice')).body.alerts, []);
        r = await call('PUT', '/topic-alerts/robot', 'alice');
        assert.strictEqual(r.status, 201);
        assert.deepStrictEqual((await call('GET', '/topic-alerts', 'alice')).body.alerts, [], 're-following does not replay the archive');

        // Bounded: 40 active topics is the ceiling.
        const extra = [];
        for (let i = 0; i < 40; i++) extra.push([A, `extra-${i}`]);
        for (const [s, t] of extra) await db.prepare('INSERT INTO feed_topic_alerts (subject_id, topic, active, notify_push, last_item_id) VALUES (?, ?, 1, 1, 0) ON CONFLICT DO NOTHING').run(s, t);
        r = await call('PUT', '/topic-alerts/over-the-limit', 'alice');
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.code, 'feed.topic_limit');

        // Pure matching and normalisation.
        assert.strictEqual(topicAlerts.normalizeTopic('  Go_Live!  '), 'go-live');
        assert.strictEqual(topicAlerts.normalizeTopic('x'), null);
        assert.strictEqual(topicAlerts.matchesTopic({ kind: 'stream', title: 'Go live from your browser' }, 'go-live'), true);
        assert.strictEqual(topicAlerts.matchesTopic({ kind: 'stream', title: 'Go live from your browser', visibility: 'followers' }, 'go-live'), false);
        assert.strictEqual(topicAlerts.matchesTopic({ kind: 'stream', title: 'Going life' }, 'go-live'), false);

        // openvibe-sdk/data-rights: the feed code names no outside host without a terms entry.
        assert.deepStrictEqual(rights.scan({ root: path.join(__dirname, '..'), dirs: ['server/feed'], ignore: [/openvibe\./] }), []);

        console.log('feed-topic-alerts: opt-in follows, public minimal alerts only, per-person cursors, limit/no-loss, unsubscribe/re-follow, 40-topic ceiling, data-rights scan clean');
    } finally {
        await new Promise((r) => server.close(r));
    }
})().catch((e) => { console.error(e); process.exit(1); });
