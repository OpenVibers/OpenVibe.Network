'use strict';
// A go-live notice reaches nobody with a block between them and the streamer, either way (the owner's audit, 12-24),
// as a scheduled stream's notice already did: not a follower the streamer blocked, not a follower who blocked the
// streamer, and not someone who asked for every go-live. No notice row means no bell, push or email.
//   node --import ./test/helpers/pg-preload.mjs test/go-live-blocked-either-way.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { createEventsConsumer } = require('../server/notifications/events-consumer');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    const CAROL = ids.newId('user'), DAVE = ids.newId('user'), ERIN = ids.newId('user'), FRAN = ids.newId('user'), GUS = ids.newId('user'), HAL = ids.newId('user');
    await db.prepare(`INSERT INTO users (id, username, password_hash, subject_id) VALUES
        (20, 'carol', 'x', ?), (21, 'dave', 'x', ?), (22, 'erin', 'x', ?), (23, 'fran', 'x', ?), (24, 'gus', 'x', ?), (25, 'hal', 'x', ?)`)
        .run(CAROL, DAVE, ERIN, FRAN, GUS, HAL);
    const follow = (f) => db.prepare("INSERT INTO user_follows (follower_subject, target_type, target_id) VALUES (?, 'channel', ?)").run(f, CAROL);
    const block = (by, of) => db.prepare('INSERT INTO user_blocks (blocker_subject, blocked_subject, active) VALUES (?, ?, 1)').run(by, of);
    // Dave, Erin and Fran follow Carol; Gus and Hal get every go-live, and Dave does too.
    for (const f of [DAVE, ERIN, FRAN]) await follow(f);
    const notifications = new NotificationService(db);
    for (const uid of [21, 24, 25]) await notifications.setPreference(uid, 'stream_live_all', { enabled: true });
    await block(CAROL, DAVE);   // the streamer blocked a follower (who also gets every go-live)
    await block(ERIN, CAROL);   // a follower blocked the streamer
    await block(CAROL, GUS);    // the streamer blocked someone who gets every go-live
    // An older block that was lifted is no block.
    await block(FRAN, CAROL);
    await db.prepare('UPDATE user_blocks SET active = 0 WHERE blocker_subject = ? AND blocked_subject = ?').run(FRAN, CAROL);

    const SECRET = 's'.repeat(40);
    const consumer = await createEventsConsumer({ db, notifications, secrets: SECRET, log: { log() {}, warn() {}, error() {} } });
    const app = express();
    app.use('/internal/events', consumer.router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const started = {
            event_id: ids.newId('event'), event_type: 'live.stream.started', version: 1, source: 'live',
            actor: { type: 'user', id: CAROL }, subject: { type: 'stream', id: '901', revision: 1 }, visibility: 'public', priority: 'important',
            occurred_at: new Date().toISOString(),
            payload: { stream_id: 901, channel: { username: 'carol', display_name: 'Carol', url: 'https://openvibe.live/@carol', subject: { type: 'user', id: CAROL } }, title: 'Go', category: null, protocol: 'whip', is_nsfw: false, started_at: new Date().toISOString() },
        };
        const raw = JSON.stringify({ event: started, seq: 1 });
        const res = await fetch(`${base}/internal/events`, { method: 'POST', headers: { 'content-type': 'application/json', ...signDeliveryHeaders(raw, SECRET) }, body: raw });
        const body = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(body));
        assert.strictEqual(body.outcome, 'notified', JSON.stringify(body));
        const told = (await db.prepare("SELECT user_id FROM notifications WHERE type = 'STREAM_LIVE' AND sender_id = 20 ORDER BY user_id").all()).map((x) => Number(x.user_id));
        assert.deepStrictEqual(told, [23, 25], 'only Fran (a lifted block) and Hal (every go-live) are told');
        assert.deepStrictEqual(body.detail, { followers: 3, unresolved: 0, targets: 2, notified: 2 }, 'blocked people are not targets');
    } finally {
        server.close();
    }
    console.log('go-live: no notice across a block, either way, for followers and every-go-live subscribers');
})().catch((e) => { console.error(e); process.exit(1); });
