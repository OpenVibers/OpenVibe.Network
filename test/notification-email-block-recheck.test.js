'use strict';
// A block made after a go-live notice was written also stops its email (the owner's audit, 12-24): the email queue and
// the digest read the blocks again right before they send.
//   - a go-live held for quiet hours, then the viewer blocks the streamer: no email once the window ends;
//   - the streamer blocks the viewer instead: no email either (a block either way, as when the go-live is written);
//   - a block taken back, or no block: the email goes; a staff notice from a blocked person still goes;
//   - blocks that cannot be read hold that one email (never "no block"), and the next pass sends it;
//   - a digest leaves out an item from a person blocked since, and holds the whole digest while blocks cannot be read;
//   - every notice stays in the bell.
//   node --import ./test/helpers/pg-preload.mjs test/notification-email-block-recheck.test.js
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { EmailService } = require('../server/notifications/email-service');
const { runDigests } = require('../server/notifications/digest');

const subject = (n) => `usr_${String(n).padStart(26, '0')}`;
const hhmm = (min) => { const m = ((min % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };

(async () => {
    const db = getDb();
    const log = console.log; console.log = () => {};
    process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_block_recheck';
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
    const people = ['vic', 'sam', 'bea', 'cal', 'dee', 'eve', 'fay'];
    for (const [i, name] of people.entries()) {
        await db.prepare('INSERT INTO users (id, username, email, password_hash, email_verified, subject_id) VALUES (?, ?, ?, ?, 1, ?)')
            .run(i + 1, name, `${name}@example.test`, 'x', subject(i + 1));
    }
    const SAM = 2;
    const notifications = new NotificationService(db);
    const email = new EmailService(db);
    await email.ready;
    assert.strictEqual(email.isEnabled, true, 'the email service is enabled for the test');
    const sent = [];
    email._sendEmail = async (opts) => { sent.push(opts.to); return true; };
    const digests = [];
    const realDigest = email.sendDigestEmail.bind(email);
    email.sendDigestEmail = async (opts) => { digests.push({ to: opts.to, items: opts.items.map((i) => i.id) }); return realDigest(opts); };

    // Blocks that cannot be read, for one person at a time.
    const realBlocked = notifications._blockedEitherWayById;
    let unreadableFor = null;
    notifications._blockedEitherWayById = { get: async (sender, userId) => {
        if (Number(userId) === unreadableFor) throw new Error('blocks unreadable');
        return realBlocked.get(sender, userId);
    } };

    const at = (s) => new Date(Date.now() - s * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const insert = db.prepare(`INSERT INTO notifications (id, user_id, type, category, priority, title, sender_id, sender_name, service, created_at)
        VALUES (?, ?, ?, ?, ?, 'Sam is live', ?, 'Sam', 'live', ?)`);
    const goLive = (id, userId, sender = SAM, s = 60) => insert.run(id, userId, 'STREAM_LIVE', 'stream', 'normal', sender, at(s));
    const block = (blocker, blocked, active = 1) => db.prepare('INSERT INTO user_blocks (blocker_subject, blocked_subject, active) VALUES (?, ?, ?) ON CONFLICT (blocker_subject, blocked_subject) DO UPDATE SET active = excluded.active')
        .run(subject(blocker), subject(blocked), active);
    const emailed = async (id) => Number((await db.prepare('SELECT is_emailed FROM notifications WHERE id = ?').get(id)).is_emailed);

    // The notices are written first, with no block anywhere.
    await goLive('n-vic', 1); await goLive('n-bea', 3); await goLive('n-cal', 4); await goLive('n-dee', 5);
    await insert.run('n-fay', 7, 'GENERIC', 'system', 'critical', SAM, at(60));
    await db.prepare("INSERT INTO notification_preferences (user_id, category, enabled, email, digest) VALUES (6, 'stream', 1, NULL, 'hourly')").run();
    await goLive('n-eve-sam', 6); await goLive('n-eve-cal', 6, 4, 50);

    // Then the blocks are made, and vic's quiet hours hold her go-live.
    await block(SAM, 3);           // the streamer blocks bea
    await block(4, SAM); await block(4, SAM, 0);   // cal blocked sam and took it back
    await block(7, SAM);           // fay blocked sam: a staff notice still goes
    unreadableFor = 5;
    const nowMin = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
    await notifications.setQuietHours(1, { enabled: true, start: hhmm(nowMin - 60), end: hhmm(nowMin + 60), tz: 'UTC' });
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent.sort(), ['cal@example.test', 'fay@example.test'], 'no block, a block taken back, a staff notice: mailed');
    assert.strictEqual(await emailed('n-vic'), 0, 'quiet hours hold vic\'s go-live');
    assert.strictEqual(await emailed('n-bea'), 1, 'a block by the streamer ends bea\'s email');
    assert.strictEqual(await emailed('n-dee'), 0, 'blocks that cannot be read hold dee\'s email, never "no block"');
    sent.length = 0;

    // The window ends after vic blocked the streamer; dee's blocks can be read again.
    await block(1, SAM);
    await notifications.setQuietHours(1, { enabled: false });
    unreadableFor = null;
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent, ['dee@example.test'], 'vic\'s held go-live is not mailed after her block; dee\'s is');
    assert.strictEqual(await emailed('n-vic'), 1, 'vic\'s email is done with');

    // The digest: eve blocks sam after both items were written.
    await block(6, SAM);
    unreadableFor = 6;
    await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    assert.deepStrictEqual(digests, [], 'blocks that cannot be read hold the digest');
    assert.deepStrictEqual([await emailed('n-eve-sam'), await emailed('n-eve-cal')], [0, 0], 'nothing is marked while held');
    unreadableFor = null;
    await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    assert.deepStrictEqual(digests, [{ to: 'eve@example.test', items: ['n-eve-cal'] }], 'the digest leaves out the blocked streamer\'s go-live');
    assert.deepStrictEqual([await emailed('n-eve-sam'), await emailed('n-eve-cal')], [1, 1], 'both items are done with');

    assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE is_dismissed = 0').get()).c), 7, 'every notice is still in the bell');
    console.log = log;
    console.log('✓ a block made after a go-live was written also stops its email');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
