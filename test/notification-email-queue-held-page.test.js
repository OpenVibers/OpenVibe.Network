'use strict';
// The email queue keeps moving past a full page of rows it may not send yet (#1872, the owner's audit of 12-24):
//   - 200 fresh go-live alerts held by one person's quiet hours, older than another person's normal email: the other
//     person's email goes out on this pass (it used to wait behind them until they went stale, two hours);
//   - 200 opt-in emails held by one person's daily cap: the same;
//   - two passes at once (the 2-minute timer while a slow send is still running) send each email once;
//   - a Resend call that never answers fails after a while, so that one pass cannot hold the queue for good.
//   node --import ./test/helpers/pg-preload.mjs test/notification-email-queue-held-page.test.js
const assert = require('assert');
const crypto = require('crypto');
const EventEmitter = require('events');
const https = require('https');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { EmailService } = require('../server/notifications/email-service');

const PAGE = 200;
const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);

(async () => {
    const db = getDb();
    const log = console.log; console.log = () => {};
    process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_queue_held_page';
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
    await db.prepare(`INSERT INTO users (id, username, email, password_hash, email_verified) VALUES
        (1, 'night', 'night@example.test', 'x', 1),
        (2, 'dana', 'dana@example.test', 'x', 1),
        (3, 'busy', 'busy@example.test', 'x', 1),
        (4, 'eli', 'eli@example.test', 'x', 1)`).run();
    const notifications = new NotificationService(db);
    const email = new EmailService(db);
    await email.ready;
    assert.strictEqual(email.isEnabled, true, 'the email service is enabled for the test');
    const sent = [];
    email._sendEmail = async (o) => { sent.push(o); return true; };

    const now = Date.now();
    await notifications.setQuietHours(1, { enabled: true, start: hhmm(now - 3600e3), end: hhmm(now + 3600e3), tz: 'UTC' });
    assert.strictEqual(await notifications.inQuietHours(1), true, 'the window holds now');

    const insert = db.prepare(`INSERT INTO notifications (id, user_id, type, category, priority, title, sender_id, sender_name, service, url, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const emailed = (id) => db.prepare('SELECT is_emailed FROM notifications WHERE id = ?').get(id).then((r) => Number(r.is_emailed));
    const waiting = (userId) => db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_emailed = 0').get(userId).then((r) => Number(r.c));

    // ── 1. A full page of fresh go-live alerts held by quiet hours ──
    for (let i = 0; i < PAGE; i++) {
        await insert.run(crypto.randomUUID(), 1, 'STREAM_LIVE', 'stream', 'high', `Streamer ${i} is live!`, 1000 + i, `Streamer ${i}`, 'live',
            `https://openvibe.live/@s${i}`, stamp(now - 30 * 60e3 + i * 1000));
    }
    const dana = crypto.randomUUID();
    await insert.run(dana, 2, 'STREAM_LIVE', 'stream', 'high', 'Kim is live!', 3000, 'Kim', 'live', 'https://openvibe.live/@kim', stamp(now - 60e3));
    sent.length = 0;
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent.map((o) => o.to), ['dana@example.test'], "dana's alert goes out on this pass; night's alerts wait for the morning");
    assert.strictEqual(await emailed(dana), 1);
    assert.strictEqual(await waiting(1), PAGE, "night's alerts stay pending (they may still send when the window ends)");
    await db.prepare('DELETE FROM notifications').run();

    // ── 2. A full page held by one person's daily cap ──
    await db.prepare("INSERT INTO notification_preferences (user_id, category, enabled, email) VALUES (3, 'social', 1, 1)").run();
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_user_daily_cap', '1', 'number') ON CONFLICT (key) DO UPDATE SET value = '1', type = 'number'").run();
    await db.prepare(`INSERT INTO email_delivery_log (email_type, recipient, subject, status, user_id) VALUES ('notification:GENERIC', 'busy@example.test', 'x', 'sent', 3)`).run();
    assert.strictEqual(await notifications.emailCaps(3), 'user-cap', "busy is at the day's cap");
    for (let i = 0; i < PAGE + 5; i++) {
        await insert.run(crypto.randomUUID(), 3, 'GENERIC', 'social', 'normal', `Reply ${i}`, null, null, 'network', null, stamp(now - 50 * 60e3 + i * 1000));
    }
    const eli = crypto.randomUUID();
    await insert.run(eli, 4, 'STREAM_LIVE', 'stream', 'high', 'Ana is live!', 3001, 'Ana', 'live', 'https://openvibe.live/@ana', stamp(now - 60e3));
    sent.length = 0;
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent.map((o) => o.to), ['eli@example.test'], "eli's alert goes out past busy's capped page");
    assert.strictEqual(await waiting(3), PAGE + 5, "busy's emails wait for the cap to lift");
    await db.prepare('DELETE FROM notifications').run();
    await db.prepare("DELETE FROM site_settings WHERE key = 'email_user_daily_cap'").run();

    // ── 3. Two passes at once, the first still waiting on a slow send ──
    const one = crypto.randomUUID();
    await insert.run(one, 4, 'GENERIC', 'system', 'critical', 'Security alert', null, null, 'network', null, stamp(now - 60e3));
    sent.length = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    email._sendEmail = async (o) => { sent.push(o); await gate; return true; };
    const first = email.processQueue(notifications);
    await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 50 && sent.length === 0; i++) await new Promise((r) => setImmediate(r));
    assert.strictEqual(sent.length, 1, 'the first pass is sending');
    const second = email.processQueue(notifications);
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    release();
    await Promise.all([first, second]);
    assert.strictEqual(sent.length, 1, 'the second pass does not send the same email again');
    assert.strictEqual(await emailed(one), 1);

    // ── 4. Resend never answers ──
    const plain = new EmailService(db);
    await plain.ready;
    let hung = null;
    const realRequest = https.request;
    https.request = () => {
        hung = Object.assign(new EventEmitter(), { write() {}, end() {}, setTimeout(ms, fn) { this.timeout = { ms, fn }; return this; },
            destroy(err) { this.emit('error', err); } });
        return hung;
    };
    const asked = plain._sendEmail({ to: 'eli@example.test', subject: 'x', htmlBody: '<p>x</p>', textBody: 'x' });
    for (let i = 0; i < 50 && !hung; i++) await new Promise((r) => setImmediate(r));
    https.request = realRequest;
    assert.ok(hung, 'the send reached Resend');
    assert.ok(hung.timeout && hung.timeout.ms > 0 && hung.timeout.ms <= 60_000, 'the Resend call has a time limit');
    hung.timeout.fn();
    assert.strictEqual(await asked, false, 'a call past its time limit is a failed send (the row stays pending)');
    const failed = await db.prepare("SELECT status, error_message FROM email_delivery_log WHERE recipient = 'eli@example.test' ORDER BY id DESC LIMIT 1").get();
    assert.strictEqual(failed.status, 'failed');

    console.log = log;
    console.log('email queue: held pages do not hold others back, and overlapping passes send once');
})().catch((e) => { console.error(e); process.exit(1); });
