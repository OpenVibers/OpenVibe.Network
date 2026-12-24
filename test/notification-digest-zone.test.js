'use strict';
// A daily or weekly digest at 08:00 in the person's own zone, even with no quiet hours saved (migration 0136):
//   - the API: `tz` sent with a digest choice is kept as the digest's zone; an unknown zone is refused and changes
//     nothing; a later choice without `tz` keeps the saved zone; "off" forgets it;
//   - runDigests: with no quiet hours, a Tokyo daily digest waits for 08:00 in Tokyo (23:00Z), not 08:00 UTC;
//     quiet hours that are on still decide the zone; quiet hours saved off do not override the zone sent with the
//     digest choice (the page shows the device's zone then), and only fill in when none was sent; with no zone at all
//     it stays 08:00 UTC;
//   - one person, one zone: the zone sent with the latest digest choice is the zone of every digested category, so
//     the hour no longer depends on which category's notice happens to be the oldest;
//   - a digest chosen without `tz` (a /my tab from before this release) keeps its own zone, else takes the zone of
//     the person's other digests, never UTC beside them.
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

// ── 3. Quiet hours that are on still decide the zone ─────────────────────────────────────────
// Lena keeps quiet hours on in Los Angeles (23:00–06:00) and picked a digest on a device set to Tokyo. 14:30Z is
// 06:30 PST (outside the window, before 08:00) and 23:30 in Tokyo: read in Tokyo it would be due.
await notifications.setQuietHours(2, { enabled: true, start: '23:00', end: '06:00', tz: 'America/Los_Angeles' });
await notifications.setPreference(2, 'economy', { digest: 'daily', tz: 'Asia/Tokyo' });
await notifications.create({ user_id: 2, type: 'COINS_RECEIVED', category: 'economy', priority: 'normal', title: 'Coins for Lena', service: 'network' });
sent.length = 0;
result = await runDigests(Date.parse('2026-01-15T14:30:00Z'), deps);   // 06:30 PST, 23:30 in Tokyo
assert.strictEqual(sent.filter((m) => m.to === 'lena@example.test').length, 0, 'the zone of quiet hours that are on decides');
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

// ── 5. Quiet hours saved off do not override the device's zone ───────────────────────────────
// Mika turned quiet hours off months ago in Los Angeles, now lives in Tokyo and picks Daily there (/my shows her
// Tokyo in the quiet-hours card, since it is off). Read in the stale Los Angeles zone it is due from 16:00Z, 01:00 at
// night in Tokyo, and at 22:59Z (07:59 in Tokyo, 14:59 PST) it would already have gone.
await db.prepare("INSERT INTO users (id, username, email, password_hash, email_verified) VALUES (4, 'mika', 'mika@example.test', 'x', 1), (5, 'ren', 'ren@example.test', 'x', 1), (6, 'ana', 'ana@example.test', 'x', 1)").run();
await notifications.setQuietHours(4, { enabled: false, start: '22:00', end: '07:00', tz: 'America/Los_Angeles' });
await notifications.setPreference(4, 'economy', { digest: 'daily', tz: 'Asia/Tokyo' });
await notifications.create({ user_id: 4, type: 'COINS_RECEIVED', category: 'economy', priority: 'normal', title: 'Coins for Mika', service: 'network' });
sent.length = 0;
result = await runDigests(Date.parse('2026-01-16T22:59:00Z'), deps);   // 07:59 in Tokyo
assert.strictEqual(sent.filter((m) => m.to === 'mika@example.test').length, 0, 'before 08:00 in Tokyo it waits');
result = await runDigests(Date.parse('2026-01-16T23:00:00Z'), deps);   // 08:00 in Tokyo, 15:00 PST
assert.strictEqual(sent.filter((m) => m.to === 'mika@example.test').length, 1, '08:00 in Tokyo sends it, quiet hours being off');
// With no zone sent (a choice from before 0136), quiet hours saved off still give the zone, as before.
await notifications.setQuietHours(6, { enabled: false, start: '22:00', end: '07:00', tz: 'America/Los_Angeles' });
await notifications.setPreference(6, 'economy', { digest: 'daily' });
await notifications.create({ user_id: 6, type: 'COINS_RECEIVED', category: 'economy', priority: 'normal', title: 'Coins for Ana', service: 'network' });
sent.length = 0;
result = await runDigests(Date.parse('2026-01-16T14:00:00Z'), deps);   // 06:00 PST, 14:00 UTC
assert.strictEqual(sent.filter((m) => m.to === 'ana@example.test').length, 0, 'no digest zone: the saved quiet-hours zone, not UTC');
result = await runDigests(Date.parse('2026-01-16T16:00:00Z'), deps);   // 08:00 PST
assert.strictEqual(sent.filter((m) => m.to === 'ana@example.test').length, 1);

// ── 6. One person, one zone: the latest one sent ─────────────────────────────────────────────
// Ren picked Daily for social on a phone in Tokyo, then moved to Los Angeles and picked Daily for economy there.
// The social notice is the older one. 14:00Z is 23:00 in Tokyo and 06:00 PST: in Los Angeles it is not 08:00 yet.
await notifications.setPreference(5, 'social', { digest: 'daily', tz: 'Asia/Tokyo' });
await notifications.setPreference(5, 'economy', { digest: 'daily', tz: 'America/Los_Angeles' });
assert.strictEqual(await zoneOf(5, 'social'), 'America/Los_Angeles', 'the latest zone is the zone of every digested category');
await notifications.create({ user_id: 5, type: 'FOLLOW', category: 'social', priority: 'normal', title: 'A follower for Ren', service: 'network' });
await notifications.create({ user_id: 5, type: 'COINS_RECEIVED', category: 'economy', priority: 'normal', title: 'Coins for Ren', service: 'network' });
sent.length = 0;
result = await runDigests(Date.parse('2026-01-17T14:00:00Z'), deps);
assert.strictEqual(sent.filter((m) => m.to === 'ren@example.test').length, 0, 'the oldest notice\'s category does not pick the zone');
result = await runDigests(Date.parse('2026-01-17T16:00:00Z'), deps);   // 08:00 PST
assert.strictEqual(sent.filter((m) => m.to === 'ren@example.test').length, 1, '08:00 in Los Angeles sends one digest');
// "off" on one category forgets only that category's zone; a choice without a zone touches no other row.
await notifications.setPreference(5, 'social', { digest: 'off' });
await notifications.setPreference(5, 'economy', { digest: 'weekly' });
assert.strictEqual(await zoneOf(5, 'social'), null);
assert.strictEqual(await zoneOf(5, 'economy'), 'America/Los_Angeles');

// ── 7. A choice without a zone, on a category that never had one, takes the person's ─────────
// Kai picked Daily for social on the new /my in Los Angeles, then Daily for economy in a /my tab loaded before this
// release (its script sends no zone). Read in UTC, economy's digest came at 08:00Z, midnight in Los Angeles.
await db.prepare("INSERT INTO users (id, username, email, password_hash, email_verified) VALUES (8, 'kai', 'kai@example.test', 'x', 1)").run();
await notifications.setPreference(8, 'social', { digest: 'daily', tz: 'America/Los_Angeles' });
await notifications.setPreference(8, 'economy', { digest: 'daily' });
assert.strictEqual(await zoneOf(8, 'economy'), 'America/Los_Angeles', 'a choice without a zone takes the zone of the person\'s other digests');
await notifications.create({ user_id: 8, type: 'COINS_RECEIVED', category: 'economy', priority: 'normal', title: 'Coins for Kai', service: 'network' });
sent.length = 0;
result = await runDigests(Date.parse('2026-01-18T08:00:00Z'), deps);   // 00:00 PST
assert.strictEqual(sent.filter((m) => m.to === 'kai@example.test').length, 0, 'not at midnight in Los Angeles');
result = await runDigests(Date.parse('2026-01-18T16:00:00Z'), deps);   // 08:00 PST
assert.strictEqual(sent.filter((m) => m.to === 'kai@example.test').length, 1, '08:00 in Los Angeles sends it');
// A row from before 0136 (a digest with no zone) gets the person's zone the next time its digest is chosen.
await db.prepare("UPDATE notification_preferences SET digest_tz = NULL WHERE user_id = 8 AND category = 'economy'").run();
await notifications.setPreference(8, 'economy', { digest: 'weekly' });
assert.strictEqual(await zoneOf(8, 'economy'), 'America/Los_Angeles', 'a zoneless row takes the person\'s zone');

console.log = log;
console.log('digest in the person\'s own zone: ok');
})().catch((err) => { console.error(err); process.exit(1); });
