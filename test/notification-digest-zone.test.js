'use strict';
// A daily or weekly digest at 08:00 in the person's own zone, even with no quiet hours saved (migration 0134):
//   - the API: `tz` sent with a digest choice is kept as the digest's zone; an unknown zone is refused and changes
//     nothing; a later choice without `tz` keeps the saved zone; "off" forgets it;
//   - runDigests: with no quiet hours, a Tokyo daily digest waits for 08:00 in Tokyo (23:00Z), not 08:00 UTC;
//     a saved quiet-hours zone still wins over the digest's zone; with no zone at all it stays 08:00 UTC.
//   node --import ./test/helpers/pg-preload.mjs test/notification-digest-zone.test.js
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { EmailService } = require('../server/notifications/email-service');
const createNotificationRoutes = require('../server/notifications/routes');
const { runDigests } = require('../server/notifications/digest');
const { signToken } = require('../server/auth/routes');

(async () => {
const db = getDb();
const log = console.log; console.log = () => {};
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_digest_zone';
await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
await db.prepare(`INSERT INTO users (id, username, email, password_hash, email_verified) VALUES
    (1, 'yuki', 'yuki@example.test', 'x', 1),
    (2, 'lena', 'lena@example.test', 'x', 1),
    (3, 'omar', 'omar@example.test', 'x', 1)`).run();

const notifications = new NotificationService(db);
const emailService = new EmailService(db);
await emailService.ready;
assert.strictEqual(emailService.isEnabled, true, 'the email service is enabled for the test');
const sent = [];
emailService._sendEmail = async (opts) => { sent.push(opts); return true; };
const deps = { db, notificationService: notifications, emailService };
const zoneOf = async (userId, category) => (await db.prepare('SELECT digest_tz FROM notification_preferences WHERE user_id = ? AND category = ?').get(userId, category)).digest_tz;

// ── 1. The API ────────────────────────────────────────────────────────────────────────────────
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
const yuki = await db.prepare('SELECT * FROM users WHERE id = 1').get();
const token = signToken(yuki, keys.privateKey, config);
const app = express();
app.use(express.json());
Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
app.use('/api/notifications', createNotificationRoutes(db, notifications, requireAuth));
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const put = (body) => fetch(base + '/api/notifications/preferences', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

try {
    let r = await put({ category: 'social', digest: 'daily', tz: 'Asia/Tokyo' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(await zoneOf(1, 'social'), 'Asia/Tokyo', 'the zone sent with the digest choice is kept');

    r = await put({ category: 'social', digest: 'weekly', tz: 'Mars/Olympus' });
    assert.strictEqual(r.status, 400, 'an unknown zone is refused');
    const kept = await db.prepare("SELECT digest, digest_tz FROM notification_preferences WHERE user_id = 1 AND category = 'social'").get();
    assert.deepStrictEqual([kept.digest, kept.digest_tz], ['daily', 'Asia/Tokyo'], 'a refused choice changes nothing');

    r = await put({ category: 'social', digest: 'weekly' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(await zoneOf(1, 'social'), 'Asia/Tokyo', 'a choice without a zone keeps the saved one');

    r = await put({ category: 'social', digest: 'off', tz: 'Asia/Tokyo' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(await zoneOf(1, 'social'), null, '"off" forgets the zone');
} finally {
    await new Promise((r) => server.close(r));
}

// ── 2. No quiet hours: the digest's own zone ──────────────────────────────────────────────────
// 2026-01-15 08:00 in Tokyo (UTC+9) is 2026-01-14 23:00Z. Read as UTC, 22:59Z is long past 08:00 and was due.
await notifications.setPreference(1, 'economy', { digest: 'daily', tz: 'Asia/Tokyo' });
assert.strictEqual(await notifications.getQuietHours(1).then((q) => q.enabled), false, 'yuki never saved quiet hours');
await notifications.create({ user_id: 1, type: 'COINS_RECEIVED', category: 'economy', priority: 'normal', title: 'Coins for Yuki', service: 'network' });
let result = await runDigests(Date.parse('2026-01-14T22:59:00Z'), deps);
assert.strictEqual(result.sent, 0, '07:59 in Tokyo: the daily digest waits');
assert.strictEqual(sent.length, 0);
result = await runDigests(Date.parse('2026-01-14T23:00:00Z'), deps);
assert.strictEqual(result.sent, 1, '08:00 in Tokyo: the daily digest goes out');
assert.strictEqual(sent[0].to, 'yuki@example.test');

// ── 3. A saved quiet-hours zone still wins ────────────────────────────────────────────────────
// Lena saved quiet hours in Los Angeles (off) and picked a digest on a device set to Tokyo: 08:00 PST is 16:00Z.
await notifications.setQuietHours(2, { enabled: false, start: '22:00', end: '07:00', tz: 'America/Los_Angeles' });
await notifications.setPreference(2, 'economy', { digest: 'daily', tz: 'Asia/Tokyo' });
await notifications.create({ user_id: 2, type: 'COINS_RECEIVED', category: 'economy', priority: 'normal', title: 'Coins for Lena', service: 'network' });
sent.length = 0;
result = await runDigests(Date.parse('2026-01-15T10:00:00Z'), deps);   // 19:00 in Tokyo, 02:00 PST
assert.strictEqual(sent.filter((m) => m.to === 'lena@example.test').length, 0, 'the quiet-hours zone decides, not the device zone');
result = await runDigests(Date.parse('2026-01-15T16:00:00Z'), deps);   // 08:00 PST
assert.strictEqual(sent.filter((m) => m.to === 'lena@example.test').length, 1, '08:00 in Los Angeles sends it');

// ── 4. No zone anywhere: 08:00 UTC, as before ─────────────────────────────────────────────────
await notifications.setPreference(3, 'economy', { digest: 'daily' });
await notifications.create({ user_id: 3, type: 'COINS_RECEIVED', category: 'economy', priority: 'normal', title: 'Coins for Omar', service: 'network' });
sent.length = 0;
result = await runDigests(Date.parse('2026-01-20T07:59:00Z'), deps);
assert.strictEqual(sent.filter((m) => m.to === 'omar@example.test').length, 0, 'before 08:00 UTC it waits');
result = await runDigests(Date.parse('2026-01-20T08:00:00Z'), deps);
assert.strictEqual(sent.filter((m) => m.to === 'omar@example.test').length, 1, '08:00 UTC sends it');

console.log = log;
console.log('digest in the person\'s own zone: ok');
})().catch((err) => { console.error(err); process.exit(1); });
