'use strict';
// The email queue keeps moving while many go-live emails wait out quiet hours (the owner's audit, 12-24):
//   - a critical email for someone else goes out on the next pass, even with a full page (200) of held rows older than it;
//   - held go-live rows that are already stale are marked done inside quiet hours, so the next pass reaches
//     everyone else's normal emails.
//   node --import ./test/helpers/pg-preload.mjs test/notification-email-queue-quiet-front.test.js
const assert = require('assert');
const crypto = require('crypto');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { EmailService } = require('../server/notifications/email-service');

const PAGE = 200;
const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);

(async () => {
    const db = getDb();
    const log = console.log; console.log = () => {};
    process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_queue_front';
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
    await db.prepare(`INSERT INTO users (id, username, email, password_hash, email_verified) VALUES
        (1, 'night', 'night@example.test', 'x', 1),
        (2, 'cleo', 'cleo@example.test', 'x', 1),
        (3, 'owl', 'owl@example.test', 'x', 1),
        (4, 'dana', 'dana@example.test', 'x', 1)`).run();
    const notifications = new NotificationService(db);
    const email = new EmailService(db);
    await email.ready;
    assert.strictEqual(email.isEnabled, true, 'the email service is enabled for the test');
    const sent = [];
    email._sendEmail = async (o) => { sent.push(o); return true; };

    // Quiet hours that hold right now (UTC, one hour either side), for the two people whose alerts wait.
    const now = Date.now();
    for (const id of [1, 3]) await notifications.setQuietHours(id, { enabled: true, start: hhmm(now - 3600e3), end: hhmm(now + 3600e3), tz: 'UTC' });
    assert.strictEqual(await notifications.inQuietHours(1), true, 'the window holds now');

    const insert = db.prepare(`INSERT INTO notifications (id, user_id, type, category, priority, title, sender_id, sender_name, service, url, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const pending = (id) => db.prepare('SELECT is_emailed FROM notifications WHERE id = ?').get(id).then((r) => Number(r.is_emailed));

    // ── 1. A critical email behind a full page of held go-live alerts ──
    // 200 fresh go-live alerts for night (each a different streamer, so none is a duplicate), all older than cleo's
    // critical security notice.
    for (let i = 0; i < PAGE; i++) {
        await insert.run(crypto.randomUUID(), 1, 'STREAM_LIVE', 'stream', 'high', `Streamer ${i} is live!`, 1000 + i, `Streamer ${i}`, 'live',
            `https://openvibe.live/@s${i}`, stamp(now - 30 * 60e3 + i * 1000));
    }
    const critical = crypto.randomUUID();
    await insert.run(critical, 2, 'GENERIC', 'system', 'critical', 'Security alert', null, null, 'network', null, stamp(now - 60e3));
    sent.length = 0;
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent.map((o) => o.to), ['cleo@example.test'], 'the critical email goes out on this pass; the held alerts still wait');
    assert.strictEqual(await pending(critical), 1, 'and is marked emailed');
    assert.strictEqual((await db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = 1 AND is_emailed = 0').get()).c, PAGE, 'the quiet-hours alerts stay pending');
    await db.prepare('DELETE FROM notifications').run();

    // ── 2. Stale go-live alerts held for quiet hours are marked done ──
    // 200 go-live alerts for owl from three hours ago (past the two-hour go-live age), and dana's normal go-live alert
    // after them; dana has no quiet hours.
    for (let i = 0; i < PAGE; i++) {
        await insert.run(crypto.randomUUID(), 3, 'STREAM_LIVE', 'stream', 'high', `Streamer ${i} is live!`, 2000 + i, `Streamer ${i}`, 'live',
            `https://openvibe.live/@s${i}`, stamp(now - 3 * 3600e3 + i * 1000));
    }
    const dana = crypto.randomUUID();
    await insert.run(dana, 4, 'STREAM_LIVE', 'stream', 'high', 'Kim is live!', 3000, 'Kim', 'live', 'https://openvibe.live/@kim', stamp(now - 60e3));
    sent.length = 0;
    await email.processQueue(notifications);
    // The queue pages on past owl's held rows, so dana's alert goes out on this same pass; none of owl's does.
    assert.deepStrictEqual(sent.map((o) => o.to), ['dana@example.test'], 'nothing of owl\'s is sent in quiet hours, and dana\'s alert goes out');
    assert.strictEqual((await db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = 3 AND is_emailed = 0').get()).c, 0, 'the stale alerts are marked done, quiet hours or not');
    assert.strictEqual(await pending(dana), 1);
    await email.processQueue(notifications);
    assert.strictEqual(sent.length, 1, 'the next pass has nothing left to send');

    console.log = log;
    console.log('email queue: critical first, and stale alerts held for quiet hours are marked done');
})().catch((e) => { console.error(e); process.exit(1); });
