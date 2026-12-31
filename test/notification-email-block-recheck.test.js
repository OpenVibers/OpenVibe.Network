'use strict';
// A block made after a go-live notice was written also stops its email (the owner's audit, 12-24): the email queue and
// the digest read the blocks again right before they send.
//   - a go-live held for quiet hours, then the viewer blocks the streamer: no email once the window ends;
//   - the streamer blocks the viewer instead: no email either (a block either way, as when the go-live is written);
//   - a block taken back, or no block: the email goes; a staff notice from a blocked person still goes;
//   - blocks that cannot be read hold that one email (never "no block"), and the next pass sends it;
//   - a digest leaves out an item from a person blocked since, and holds the whole digest while blocks cannot be read;
//   - block-during-preparation: a block made while the queue draws the mail (theme, sender) still stops it; a block
//     made inactive meanwhile does not;
//   - block-during-digest: a block made while the digest is being drawn (after quiet hours and the claim) leaves that
//     item out, list and total; with no block both items go;
//   - every notice stays in the bell.
//   node --import ./test/helpers/pg-preload.mjs test/notification-email-block-recheck.test.js
const assert = require('assert');
const https = require('https');
const { EventEmitter } = require('events');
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
    const people = ['vic', 'sam', 'bea', 'cal', 'dee', 'eve', 'fay', 'gus', 'hal', 'ida', 'jo', 'kim', 'lee'];
    for (const [i, name] of people.entries()) {
        await db.prepare('INSERT INTO users (id, username, email, password_hash, email_verified, subject_id) VALUES (?, ?, ?, ?, 1, ?)')
            .run(i + 1, name, `${name}@example.test`, 'x', subject(i + 1));
    }
    const SAM = 2;
    const notifications = new NotificationService(db);
    const email = new EmailService(db);
    await email.ready;
    assert.strictEqual(email.isEnabled, true, 'the email service is enabled for the test');
    // What reaches Resend: the real _sendEmail with the provider call stubbed (the last check runs inside it).
    const sent = [];
    const digests = [];
    const realRequest = https.request;
    https.request = (o, cb) => {
        const req = new EventEmitter(); let body = '';
        Object.assign(req, { setTimeout() {}, destroy() {}, write(t) { body += t; }, end() {
            const mail = JSON.parse(body);
            if (String(mail.subject).startsWith('Your OpenVibe digest')) digests.push({ to: mail.to[0], subject: mail.subject, text: mail.text });
            else sent.push(mail.to[0]);
            const res = new EventEmitter(); res.statusCode = 200; cb(res);
            setImmediate(() => { res.emit('data', JSON.stringify({ id: `re_${sent.length + digests.length}` })); res.emit('end'); });
        } });
        return req;
    };

    // Blocks that cannot be read, for one person at a time.
    const realBlocked = notifications._blocksEitherWay.bind(notifications);
    let unreadableFor = null;
    let blockReads = 0;
    notifications._blocksEitherWay = async (pairs) => {
        blockReads++;
        if (pairs.some(([userId]) => userId === unreadableFor)) throw new Error('blocks unreadable');
        return realBlocked(pairs);
    };

    const at = (s) => new Date(Date.now() - s * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const insertTitled = db.prepare(`INSERT INTO notifications (id, user_id, type, category, priority, title, sender_id, sender_name, service, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'Sam', 'live', ?)`);
    const insert = { run: (id, userId, type, category, priority, sender, created) => insertTitled.run(id, userId, type, category, priority, 'Sam is live', sender, created) };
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
    assert.deepStrictEqual(digests.map((d) => [d.to, d.subject]), [['eve@example.test', 'Your OpenVibe digest: 1 new']], 'the digest leaves out the blocked streamer\'s go-live');
    assert.deepStrictEqual([await emailed('n-eve-sam'), await emailed('n-eve-cal')], [1, 1], 'both items are done with');
    digests.length = 0;

    // block-during-preparation: the queue reads the blocks only once the theme and the sender are ready, so a block
    // made while they are looked up still stops the email. gus (8) gets a go-live from kim (12): gus blocks kim while
    // the sender address is read. hal (9) gets one from kim too: a block made and taken back meanwhile lets it go.
    const GUS = 8; const HAL = 9; const KIM = 12; const LEE = 13;
    await goLive('n-gus', GUS, KIM); await goLive('n-hal', HAL, KIM);
    const realFrom = email.getFromEmail.bind(email);
    const duringFrom = new Map([
        ['n-gus', () => block(GUS, KIM)],
        ['n-hal', async () => { await block(HAL, KIM); await block(HAL, KIM, 0); }],
    ]);
    let preparing = null;
    const realSendOne = email.sendNotificationEmail.bind(email);
    email.sendNotificationEmail = async (opts) => { preparing = opts.notification.id; try { return await realSendOne(opts); } finally { preparing = null; } };
    email.getFromEmail = async (service) => {
        const during = duringFrom.get(preparing);
        if (during) { duringFrom.delete(preparing); await during(); }
        return realFrom(service);
    };
    sent.length = 0;
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent, ['hal@example.test'], 'block-during-preparation: a block made while the mail was drawn stops it; an inactive one does not');
    assert.deepStrictEqual([await emailed('n-gus'), await emailed('n-hal')], [1, 1], 'gus\'s email is done with, hal\'s is sent');
    assert.strictEqual(duringFrom.size, 0, 'both blocks were made during the preparation');
    email.getFromEmail = realFrom;
    email.sendNotificationEmail = realSendOne;

    // block-during-digest: ida (10) has two allowed items, from kim and lee; kim blocks ida while the digest is drawn
    // (after quiet hours and the claim): only lee's item goes, total 1. jo (11) has the same two; nobody blocks: both.
    const IDA = 10; const JO = 11;
    for (const who of [IDA, JO]) {
        await db.prepare("INSERT INTO notification_preferences (user_id, category, enabled, email, digest) VALUES (?, 'stream', 1, NULL, 'hourly')").run(who);
    }
    await insertTitled.run('d-ida-kim', IDA, 'STREAM_LIVE', 'stream', 'normal', 'Kim went live for ida', KIM, at(40));
    await insertTitled.run('d-ida-lee', IDA, 'STREAM_LIVE', 'stream', 'normal', 'Lee went live for ida', LEE, at(30));
    await insertTitled.run('d-jo-kim', JO, 'STREAM_LIVE', 'stream', 'normal', 'Kim went live for jo', KIM, at(40));
    await insertTitled.run('d-jo-lee', JO, 'STREAM_LIVE', 'stream', 'normal', 'Lee went live for jo', LEE, at(30));
    const realTheme = email._themeOf.bind(email);
    let drawnFor = [];
    email._themeOf = async (userId, service) => {
        drawnFor.push(Number(userId));
        if (Number(userId) === IDA) await block(KIM, IDA);
        return realTheme(userId, service);
    };
    blockReads = 0;
    await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    email._themeOf = realTheme;
    assert.deepStrictEqual(drawnFor.sort(), [IDA, JO], 'both digests were drawn');
    assert.strictEqual(blockReads, 2, 'one block read per digest, for all its items at once');
    const byTo = new Map(digests.map((d) => [d.to, d]));
    assert.strictEqual(byTo.size, 2, 'ida and jo each get one digest');
    assert.strictEqual(byTo.get('ida@example.test').subject, 'Your OpenVibe digest: 1 new', 'block-during-digest: the total counts only what is sent');
    assert.ok(byTo.get('ida@example.test').text.includes('Lee went live for ida'), 'lee\'s item is listed');
    assert.ok(!byTo.get('ida@example.test').text.includes('Kim went live'), 'kim\'s item, blocked while drawn, is not');
    assert.strictEqual(byTo.get('jo@example.test').subject, 'Your OpenVibe digest: 2 new', 'neither blocks: both items go');
    assert.ok(byTo.get('jo@example.test').text.includes('Kim went live for jo') && byTo.get('jo@example.test').text.includes('Lee went live for jo'), 'jo\'s digest lists both');
    assert.deepStrictEqual([await emailed('d-ida-kim'), await emailed('d-ida-lee')], [1, 1], 'ida\'s items are both done with');
    digests.length = 0;

    // A digest whose blocks cannot be read at that last moment is held and its claim put back: the next run sends it.
    await insertTitled.run('d-jo-late', JO, 'STREAM_LIVE', 'stream', 'normal', 'Lee went live again for jo', LEE, at(10));
    await db.prepare("UPDATE notification_digest_runs SET last_sent_at = '2000-01-01 00:00:00' WHERE user_id = ?").run(JO);
    unreadableFor = JO;
    await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    assert.deepStrictEqual(digests, [], 'unreadable at the last read: nothing is sent');
    assert.strictEqual(await emailed('d-jo-late'), 0, 'the item still waits');
    assert.strictEqual((await db.prepare("SELECT last_sent_at FROM notification_digest_runs WHERE user_id = ? AND period = 'hourly'").get(JO)).last_sent_at, '2000-01-01 00:00:00', 'the claim is put back');
    unreadableFor = null;
    await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    assert.deepStrictEqual(digests.map((d) => [d.to, d.subject]), [['jo@example.test', 'Your OpenVibe digest: 1 new']], 'the next run sends it');

    https.request = realRequest;
    assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE is_dismissed = 0').get()).c), 14, 'every notice is still in the bell');
    console.log = log;
    console.log('✓ a block made after a go-live was written also stops its email');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
