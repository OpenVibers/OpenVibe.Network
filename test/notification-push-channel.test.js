'use strict';
// The per-category push channel (migration 0125) and how it meets quiet hours and urgent notices:
//   - the API: push round-trips per category (on, off, back to the default), other choices untouched;
//   - create(): no explicit choice pushes; "push off" keeps the notice in the bell without a push, and
//     never touches the email choice; quiet hours in the person's own zone hold a normal push and let a
//     critical one through; an explicit "push off" also holds a critical one (the person's choice, as
//     "email off" is for mail);
//   - upsert(): a keyed first sighting follows the same rule.
// Review of 6bcf1098:
//   - concurrent edits of one category's channels each keep their own choice (no whole-row rewrite);
//   - "false" (a string), 0 and "0" turn a channel off; anything not a yes/no is refused and changes nothing;
//   - a "push off" saved after create()/upsert() read the row, or while sendPush reads the subscriptions,
//     still holds that push: the channel is evaluated at dispatch.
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
// Records each call create()/upsert() makes; section 5 runs the real sendPush and its dispatch gate.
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

    // Non-boolean "off": a string "false" (a form, a query-string client) was truthy and stored push ON.
    for (const off of ['false', '0', 0]) {
        await call('PUT', '/api/notifications/preferences', { category: 'social', push: true });
        r = await call('PUT', '/api/notifications/preferences', { category: 'social', push: off });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(Number((await prefOf('social')).push), 0, `push ${JSON.stringify(off)} is off`);
    }
    r = await call('PUT', '/api/notifications/preferences', { category: 'social', email: 'false' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(Number((await prefOf('social')).email), 0, 'email "false" is off');
    for (const bad of ['no', 'off', '', 2, {}, []]) {
        r = await call('PUT', '/api/notifications/preferences', { category: 'social', push: bad, email: true });
        assert.strictEqual(r.status, 400, `push ${JSON.stringify(bad)} is refused`);
        social = await prefOf('social');
        assert.deepStrictEqual([Number(social.push), Number(social.email)], [0, 0], `a refused ${JSON.stringify(bad)} changes nothing`);
    }
    r = await call('PUT', '/api/notifications/preferences', { category: 'social', push: null, email: true });
    assert.strictEqual(r.status, 200);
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

    // ── 2b. Two edits of one category at once each keep their own channel ───────────────────────
    for (const [a, b] of [[{ push: false }, { email: true }], [{ email: false }, { push: false }], [{ push: false }, { digest: 'daily' }], [{ sound: false }, { push: false }]]) {
        await notifications.resetPreference(1, 'game');
        await notifications.setPreference(1, 'game', { push: true, email: true, sound: true });
        await Promise.all([notifications.setPreference(1, 'game', a), notifications.setPreference(1, 'game', b)]);
        const game = await notifications._getPrefByCategory.get(1, 'game');
        for (const [k, v] of Object.entries({ ...a, ...b })) {
            const got = k === 'digest' ? game.digest : Number(game[k]);
            assert.strictEqual(got, typeof v === 'boolean' ? Number(v) : v, `${JSON.stringify(a)} with ${JSON.stringify(b)}: ${k} kept`);
        }
    }
    // A first write still stores the defaults for what it does not name.
    await notifications.resetPreference(1, 'game');
    await notifications.setPreference(1, 'game', { push: false });
    const fresh = await notifications._getPrefByCategory.get(1, 'game');
    assert.deepStrictEqual([fresh.enabled, fresh.sound, fresh.toasts, fresh.email, fresh.digest, fresh.push].map((v) => v == null ? v : Number(v) || v),
        [1, 1, 1, null, null, 0], 'a first write keeps the defaults beside the named channel');
    await notifications.resetPreference(1, 'game');

    // ── 2c. A "push off" that lands after create() read the row still holds the push ─────────────
    // The toggle is saved while the notice is being written (inside the insert's transaction, after the
    // category row was read): the push decision must read it at dispatch.
    const origAnnounce = notifications._announce;
    let lateToggle = null;
    notifications._announce = async function (...args) {
        if (lateToggle) { await notifications.setPreference(1, lateToggle, { push: false }); lateToggle = null; }
        return origAnnounce.apply(this, args);
    };
    try {
        lateToggle = 'achievement';
        pushes.length = 0;
        assert.ok(await notifications.create({ user_id: 1, type: 'GENERIC', category: 'achievement', priority: 'normal', title: 'Late toggle', service: 'live' }));
        assert.strictEqual(pushes.length, 0, 'create(): push off saved mid-create holds the push');
        lateToggle = 'economy';
        const lateKeyed = await notifications.upsert({ user_id: 1, key: 'economy:late', type: 'GENERIC', category: 'economy', title: 'Late keyed', service: 'live' });
        assert.strictEqual(lateKeyed.created, true);
        assert.strictEqual(pushes.length, 0, 'upsert(): push off saved mid-upsert holds the push');
    } finally {
        notifications._announce = origAnnounce;
        await notifications.resetPreference(1, 'achievement');
        await notifications.resetPreference(1, 'economy');
    }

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

// ── 5. The real sendPush asks the channel again right before it sends ─────────────────────────
// The toggle lands while sendPush reads the person's subscriptions, after create() decided to push.
const webPush = require('web-push');
const disabledSend = webPush.sendNotification;
const sent = [];
webPush.sendNotification = async (sub) => { sent.push(sub.endpoint); };
let onSubsRead = null;
const watched = new Proxy(db, {
    get(target, prop) {
        if (prop === 'prepare') {
            return (sql) => {
                const stmt = target.prepare(sql);
                if (!/^SELECT \* FROM push_subscriptions WHERE user_id = \?/.test(sql)) return stmt;
                return { all: async (...a) => { const rows = await stmt.all(...a); if (onSubsRead) { const f = onSubsRead; onSubsRead = null; await f(); } return rows; } };
            };
        }
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
    },
});
try {
    await pushService.initVapid(watched);
    await pushService.subscribe(1, { endpoint: 'https://push.example.com/sub/pia', keys: { p256dh: 'p256', auth: 'auth' } });

    sent.length = 0;
    await notifications.create({ user_id: 1, type: 'GENERIC', category: 'service', priority: 'normal', title: 'Sent', service: 'live' });
    for (let i = 0; i < 20 && !sent.length; i++) await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(sent, ['https://push.example.com/sub/pia'], 'the real path sends when push is on');

    sent.length = 0;
    let subsRead = false;
    onSubsRead = async () => { subsRead = true; await notifications.setPreference(1, 'service', { push: false }); };
    await notifications.create({ user_id: 1, type: 'GENERIC', category: 'service', priority: 'critical', title: 'Toggled at dispatch', service: 'live' });
    for (let i = 0; i < 20 && !subsRead; i++) await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.ok(subsRead, 'sendPush read the subscriptions');
    assert.deepStrictEqual(sent, [], 'a push off saved during dispatch holds the push');

    // The gate itself: true or an error sends nothing.
    await pushService.sendPush(1, { title: 'x' }, { held: async () => true });
    await pushService.sendPush(1, { title: 'x' }, { held: async () => { throw new Error('unreadable'); } });
    assert.deepStrictEqual(sent, [], 'held, or unreadable, sends nothing');
    await pushService.sendPush(1, { title: 'x' }, { held: async () => false });
    assert.strictEqual(sent.length, 1, 'not held: sent');
} finally {
    webPush.sendNotification = disabledSend;
    await pushService.unsubscribeAll(1);
}

console.log('notification push channel: ok');
})().catch((err) => { console.error(err); process.exit(1); });
