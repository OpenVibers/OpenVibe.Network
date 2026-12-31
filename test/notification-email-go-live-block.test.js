'use strict';
// A block made after a go-live notice, before its email goes out, stops the email (the owner, audit 12-24):
//   - the queue reads blocks again right before each send, either way, also for a block made while its page waited;
//   - a blocked go-live's email is done with, the notice stays in the bell, everyone else still gets theirs;
//   - a block that cannot be read holds that one email for the next pass, never "no block";
//   - the digest leaves a blocked go-live, or the same streamer's Today schedule, out of its summary and is done with it;
//   - a block the digest cannot read holds that digest for the next run.
//   node --import ./test/helpers/pg-preload.mjs test/notification-email-go-live-block.test.js
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { EmailService } = require('../server/notifications/email-service');
const { runDigests } = require('../server/notifications/digest');

const STREAMER = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA0';
const ANN = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA1';
const BEN = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA2';
const CAT = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA3';
const DEE = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA4';

(async () => {
    const db = getDb();
    const log = console.log; console.log = () => {};
    process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_go_live_block';
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
    await db.prepare(`INSERT INTO users (id, username, password_hash, subject_id, email, email_verified) VALUES
        (1, 'streamer', 'x', ?, 'streamer@example.test', 1), (2, 'ann', 'x', ?, 'ann@example.test', 1),
        (3, 'ben', 'x', ?, 'ben@example.test', 1), (4, 'cat', 'x', ?, 'cat@example.test', 1),
        (5, 'dee', 'x', ?, 'dee@example.test', 1)`).run(STREAMER, ANN, BEN, CAT, DEE);
    const notifications = new NotificationService(db);
    const email = new EmailService(db);
    await email.ready;
    assert.strictEqual(email.isEnabled, true, 'email is on for the test');
    const sent = [];
    email._sendEmail = async (opts) => { sent.push(opts.to); return true; };
    const goLive = (userId) => notifications.create({ user_id: userId, type: 'STREAM_LIVE', category: 'stream', priority: 'normal',
        title: 'streamer is live', message: 'Late show', sender_id: 1, sender_name: 'streamer', service: 'live', url: 'https://openvibe.live/streamer' });
    const block = (blocker, blocked) => db.prepare('INSERT INTO user_blocks (blocker_subject, blocked_subject, active) VALUES (?, ?, 1)').run(blocker, blocked);
    const emailed = async (id) => Number((await db.prepare('SELECT is_emailed FROM notifications WHERE id = ?').get(id)).is_emailed);

    // ── The queue ────────────────────────────────────────────────────────────────────────────
    const ann = await goLive(2), ben = await goLive(3), cat = await goLive(4);
    assert.ok(ann && ben && cat, 'nobody had blocked anybody when the streamer went live');
    await block(ANN, STREAMER);          // ann blocks the streamer after the notice
    await block(STREAMER, BEN);          // the streamer blocks ben after the notice
    // cat's block lands while the queue's page waits: the page was read before it.
    const read = notifications.getPendingEmails.bind(notifications);
    notifications.getPendingEmails = async (after) => { const page = await read(after); if (!after) await block(CAT, STREAMER); return page; };
    await email.processQueue(notifications);
    notifications.getPendingEmails = read;
    assert.deepStrictEqual(sent, [], 'no go-live email to anyone with a block either way, even one made while the page waited');
    assert.deepStrictEqual([await emailed(ann.id), await emailed(ben.id), await emailed(cat.id)], [1, 1, 1], 'those emails are done with, not tried every pass');
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent, [], 'and the next pass sends none either');
    assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE is_dismissed = 0').get()).c), 3, 'the notices stay in the bell');

    // A block that cannot be read holds dee's email; once it reads again (no block), she gets it.
    const dee = await goLive(5);
    const blocks = notifications._blockedEitherWayById;
    notifications._blockedEitherWayById = { get: async () => { throw new Error('blocks unreadable'); } };
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent, [], 'an unreadable block is not read as "no block"');
    assert.strictEqual(await emailed(dee.id), 0, 'her email waits for the next pass');
    notifications._blockedEitherWayById = blocks;
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent, ['dee@example.test'], 'with no block, the go-live email goes out');

    // ── The digest ───────────────────────────────────────────────────────────────────────────
    await db.prepare('UPDATE notifications SET is_emailed = 1').run();
    await db.prepare('DELETE FROM user_blocks').run();
    sent.length = 0;
    await notifications.setPreference(2, 'stream', { digest: 'hourly' });
    await notifications.setPreference(5, 'stream', { digest: 'hourly' });
    await db.prepare("DELETE FROM notifications WHERE type = 'STREAM_LIVE'").run();
    const annD = await goLive(2), deeD = await goLive(5);
    await notifications.create({ user_id: 2, type: 'GENERIC', category: 'stream', priority: 'normal', title: 'Clip ready', service: 'live' });
    await block(STREAMER, ANN);
    const result = await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    assert.strictEqual(result.sent, 2, 'both digests go out');
    assert.deepStrictEqual(sent.sort(), ['ann@example.test', 'dee@example.test']);
    assert.strictEqual(await emailed(annD.id), 1, 'the blocked go-live is done with');
    assert.strictEqual(await emailed(deeD.id), 1);
    email._sendEmail = async (opts) => { sent.push(opts); return true; };
    // ann's digest itself: only the clip, never the blocked streamer.
    await db.prepare('DELETE FROM notification_digest_runs').run();
    await db.prepare("UPDATE notifications SET is_emailed = 0 WHERE user_id = 2").run();
    sent.length = 0;
    await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    assert.strictEqual(sent.length, 1, 'ann gets one digest');
    assert.ok(/Clip ready/.test(sent[0].textBody) && !/streamer is live/.test(sent[0].textBody), 'it lists the clip and not the blocked go-live');

    // The same streamer's Today schedule (low priority, so only a digest mails it) is kept from a block either way when
    // it is made; a block made since leaves it out of the digest too.
    const schedule = (userId) => notifications.create({ user_id: userId, type: 'STREAM_SCHEDULED', category: 'stream', priority: 'low',
        service: 'today', title: 'streamer scheduled a stream', message: 'Late show · 21:00', sender_id: 1, sender_name: 'streamer' });
    await db.prepare('UPDATE notifications SET is_emailed = 1').run();
    await db.prepare('DELETE FROM user_blocks').run();
    await db.prepare('DELETE FROM notification_digest_runs').run();
    sent.length = 0;
    const annS = await schedule(2), deeS = await schedule(5);
    await notifications.create({ user_id: 2, type: 'GENERIC', category: 'stream', priority: 'normal', title: 'Clip two', service: 'live' });
    await block(ANN, STREAMER);
    await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    const to = (addr) => sent.find((m) => m.to === addr);
    assert.strictEqual(sent.length, 2, 'both digests go out');
    assert.ok(/Clip two/.test(to('ann@example.test').textBody) && !/scheduled a stream/.test(to('ann@example.test').textBody),
        "ann's digest leaves out the schedule of the streamer she blocked since");
    assert.ok(/scheduled a stream/.test(to('dee@example.test').textBody), 'dee, with no block, still reads it');
    assert.deepStrictEqual([await emailed(annS.id), await emailed(deeS.id)], [1, 1], 'the blocked schedule is done with');

    // A block that cannot be read holds the whole digest (nothing sent, nothing marked); the next run sends it.
    await db.prepare('DELETE FROM user_blocks').run();
    await db.prepare('DELETE FROM notification_digest_runs').run();
    await db.prepare("DELETE FROM notifications WHERE type = 'STREAM_LIVE'").run();
    sent.length = 0;
    const deeL = await goLive(5);
    notifications._blockedEitherWayById = { get: async () => { throw new Error('blocks unreadable'); } };
    const held = await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    notifications._blockedEitherWayById = blocks;
    assert.strictEqual(held.sent, 0, 'an unreadable block sends no digest');
    assert.deepStrictEqual(sent, [], 'and is not read as "no block"');
    assert.strictEqual(await emailed(deeL.id), 0, 'her go-live waits for the next run');
    await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    assert.strictEqual(sent.length, 1, 'once blocks read again, the digest goes out');
    assert.strictEqual(await emailed(deeL.id), 1);

    console.log = log;
    console.log('✓ a block made before a go-live email is sent stops it, in the queue and the digest');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
