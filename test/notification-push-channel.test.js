'use strict';
// The per-category push channel (migration 0125) and how it meets quiet hours and urgent notices:
//   - the API: push round-trips per category (on, off, back to the default), other choices untouched;
//   - create(): no explicit choice pushes; "push off" keeps the notice in the bell without a push, and
//     never touches the email choice; quiet hours in the person's own zone hold a normal push and let a
//     critical one through; an explicit "push off" also holds a critical one (the person's choice, as
//     "email off" is for mail);
//   - upsert(): a keyed first sighting follows the same rule.
//   node --import ./test/helpers/pg-preload.mjs test/notification-push-channel.test.js
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const createNotificationRoutes = require('../server/notifications/routes');
const pushService = require('../server/push/push-service');
const { signToken } = require('../server/auth/routes');

(async () => {
const db = getDb();
await db.prepare(`INSERT INTO users (id, username, email, password_hash, email_verified) VALUES
    (1, 'pia', 'pia@example.test', 'x', 1),
    (2, 'kenji', 'kenji@example.test', 'x', 1)`).run();
const notifications = new NotificationService(db);

const pushes = [];
const origSend = pushService.sendPush;
pushService.sendPush = async (userId, payload) => { pushes.push({ userId, title: payload.title }); };
const realNow = Date.now;

// ── 1. The API ────────────────────────────────────────────────────────────────────────────────
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
const pia = await db.prepare('SELECT * FROM users WHERE id = 1').get();
const token = signToken(pia, keys.privateKey, config);
const app = express();
app.use(express.json());
Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
app.use('/api/notifications', createNotificationRoutes(db, notifications, requireAuth));
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = (method, path, body) => fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
const prefOf = async (category) => (await call('GET', '/api/notifications/preferences')).body.preferences.find((p) => p.category === category);

try {
    let r = await call('PUT', '/api/notifications/preferences', { category: 'social', email: true, digest: 'daily' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual((await prefOf('social')).push, null, 'no explicit push choice is stored as NULL (on)');

    r = await call('PUT', '/api/notifications/preferences', { category: 'social', push: false });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    let social = await prefOf('social');
    assert.strictEqual(Number(social.push), 0, 'push off is saved for the category');
    assert.deepStrictEqual([Number(social.email), social.digest], [1, 'daily'], 'the email channel and digest are untouched');

    r = await call('PUT', '/api/notifications/preferences', { category: 'social', sound: false });
    assert.strictEqual(Number((await prefOf('social')).push), 0, 'changing another channel keeps push off');

    r = await call('PUT', '/api/notifications/preferences', { category: 'social', push: null });
    assert.strictEqual((await prefOf('social')).push, null, 'null returns push to the default');
} finally {
    await new Promise((r) => server.close(r));
}

try {
    // ── 2. create(): the channel ──────────────────────────────────────────────────────────────
    pushes.length = 0;
    const plain = await notifications.create({ user_id: 1, type: 'FOLLOW', category: 'social', priority: 'normal', title: 'Default push', service: 'live' });
    assert.ok(plain);
    assert.deepStrictEqual(pushes.map((p) => p.title), ['Default push'], 'no explicit choice: pushed');

    await notifications.setPreference(1, 'social', { push: false, email: true, digest: 'off' });
    pushes.length = 0;
    const quietOne = await notifications.create({ user_id: 1, type: 'FOLLOW', category: 'social', priority: 'high', title: 'Bell only', service: 'live' });
    assert.ok(quietOne, 'push off still creates the notice');
    assert.strictEqual(pushes.length, 0, 'push off: nothing pushed');
    const row = await db.prepare('SELECT is_read, is_dismissed FROM notifications WHERE id = ?').get(quietOne.id);
    assert.deepStrictEqual([Number(row.is_read), Number(row.is_dismissed)], [0, 0], 'it waits unread in the bell');
    const full = await db.prepare('SELECT n.*, u.email_verified, u.email_bounced_at FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.id = ?').get(quietOne.id);
    assert.strictEqual(await notifications.shouldEmail(full), true, 'push off leaves the email channel as chosen');

    // Push off holds even a critical notice in that category: the person's explicit choice.
    await notifications.setPreference(1, 'system', { push: false });
    pushes.length = 0;
    assert.ok(await notifications.create({ user_id: 1, type: 'GENERIC', category: 'system', priority: 'critical', title: 'Critical, push off', service: 'network' }));
    assert.strictEqual(pushes.length, 0, 'an explicit push off holds a critical push too');

    // Another category keeps pushing.
    pushes.length = 0;
    await notifications.create({ user_id: 1, type: 'GENERIC', category: 'chat', priority: 'normal', title: 'Chat still pushes', service: 'live' });
    assert.deepStrictEqual(pushes.map((p) => p.title), ['Chat still pushes'], 'the choice is per category');

    // ── 3. create(): quiet hours in the person's own zone, with the urgent exception ─────────────
    // Kenji's window is 22:00–07:00 Asia/Tokyo (UTC+9). 14:30Z is 23:30 in Tokyo; 22:30Z is 07:30.
    await notifications.setQuietHours(2, { enabled: true, start: '22:00', end: '07:00', tz: 'Asia/Tokyo' });
    Date.now = () => Date.parse('2026-01-15T14:30:00Z');
    pushes.length = 0;
    assert.ok(await notifications.create({ user_id: 2, type: 'FOLLOW', category: 'social', priority: 'normal', title: 'Night follow', service: 'live' }));
    assert.strictEqual(pushes.length, 0, '23:30 Tokyo: a normal push waits');
    assert.ok(await notifications.create({ user_id: 2, type: 'GENERIC', category: 'system', priority: 'critical', title: 'Night alert', service: 'network' }));
    assert.deepStrictEqual(pushes.map((p) => p.title), ['Night alert'], 'a critical push breaks through quiet hours');

    Date.now = () => Date.parse('2026-01-15T22:30:00Z');
    pushes.length = 0;
    assert.ok(await notifications.create({ user_id: 2, type: 'FOLLOW', category: 'social', priority: 'normal', title: 'Morning follow', service: 'live' }));
    assert.deepStrictEqual(pushes.map((p) => p.title), ['Morning follow'], '07:30 Tokyo: pushes again (14:30 UTC would not be)');

    // Quiet hours plus push off: still nothing, critical included.
    await notifications.setPreference(2, 'stream', { push: false });
    Date.now = () => Date.parse('2026-01-15T14:30:00Z');
    pushes.length = 0;
    assert.ok(await notifications.create({ user_id: 2, type: 'GENERIC', category: 'stream', priority: 'critical', title: 'Stream critical', service: 'live' }));
    assert.strictEqual(pushes.length, 0, 'push off wins over the critical break-through');
    Date.now = realNow;

    // ── 4. upsert(): a keyed first sighting follows the same channel ─────────────────────────────
    pushes.length = 0;
    const keyed = await notifications.upsert({ user_id: 1, key: 'social:digest-check', type: 'GENERIC', category: 'social', title: 'Keyed, push off', service: 'live' });
    assert.strictEqual(keyed.created, true);
    assert.strictEqual(pushes.length, 0, 'upsert honours push off');
    const keyedChat = await notifications.upsert({ user_id: 1, key: 'chat:mention', type: 'GENERIC', category: 'chat', title: 'Keyed chat', service: 'live' });
    assert.strictEqual(keyedChat.created, true);
    assert.deepStrictEqual(pushes.map((p) => p.title), ['Keyed chat'], 'upsert pushes where push is on');
} finally {
    Date.now = realNow;
    pushService.sendPush = origSend;
}

console.log('notification push channel: ok');
})().catch((err) => { console.error(err); process.exit(1); });
