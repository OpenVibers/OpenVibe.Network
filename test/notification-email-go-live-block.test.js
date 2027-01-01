'use strict';
// A block made after a go-live notice, before its email goes out, stops the email (the owner, audit 12-24):
//   - the queue reads blocks again right before each send, either way, also for a block made while its page waited;
//   - a blocked go-live's email is done with, the notice stays in the bell, everyone else still gets theirs;
//   - a block that cannot be read holds that one email for the next pass, never "no block";
//   - the digest leaves a blocked go-live, or the same streamer's Today schedule, out of its summary and is done with it;
//   - a block the digest cannot read holds that digest for the next run;
//   - block-during-guard: a block made while the queue's guard (dup, caps) is read still stops the email; one taken
//     back before the last read does not;
//   - block-during-theme: a block made while the digest's theme is looked up (after quiet hours and the claim) leaves
//     that go-live out, list and total; with no block both items go; blocks unreadable then put the claim back.
//   node --import ./test/helpers/pg-preload.mjs test/notification-email-go-live-block.test.js
const assert = require('assert');
const https = require('https');
const { EventEmitter } = require('events');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { EmailService } = require('../server/notifications/email-service');
const { runDigests } = require('../server/notifications/digest');

const STREAMER = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA0';
const ANN = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA1';
const BEN = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA2';
const CAT = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA3';
const DEE = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA4';
const EVE = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA5';
const FAY = 'usr_01KAAAAAAAAAAAAAAAAAAAAAA6';

(async () => {
    const db = getDb();
    const log = console.log; console.log = () => {};
    process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_go_live_block';
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
    await db.prepare(`INSERT INTO users (id, username, password_hash, subject_id, email, email_verified) VALUES
        (1, 'streamer', 'x', ?, 'streamer@example.test', 1), (2, 'ann', 'x', ?, 'ann@example.test', 1),
        (3, 'ben', 'x', ?, 'ben@example.test', 1), (4, 'cat', 'x', ?, 'cat@example.test', 1),
        (5, 'dee', 'x', ?, 'dee@example.test', 1), (6, 'eve', 'x', ?, 'eve@example.test', 1),
        (7, 'fay', 'x', ?, 'fay@example.test', 1)`).run(STREAMER, ANN, BEN, CAT, DEE, EVE, FAY);
    const notifications = new NotificationService(db);
    const email = new EmailService(db);
    await email.ready;
    assert.strictEqual(email.isEnabled, true, 'email is on for the test');
    // What reaches Resend: the real _sendEmail with only the provider call stubbed (the last block read runs inside it).
    const sent = [];
    const mails = [];
    https.request = (o, cb) => {
        const req = new EventEmitter(); let body = '';
        Object.assign(req, { setTimeout() {}, destroy() {}, write(t) { body += t; }, end() {
            const mail = JSON.parse(body);
            sent.push(mail.to[0]);
            mails.push({ to: mail.to[0], subject: mail.subject, textBody: mail.text });
            const res = new EventEmitter(); res.statusCode = 200; cb(res);
            setImmediate(() => { res.emit('data', JSON.stringify({ id: `re_${sent.length}` })); res.emit('end'); });
        } });
        return req;
    };
    // Blocks that cannot be read, while `unreadable` is set.
    const readBlocks = notifications._blocksEitherWay.bind(notifications);
    let unreadable = false;
    notifications._blocksEitherWay = async (pairs) => { if (unreadable) throw new Error('blocks unreadable'); return readBlocks(pairs); };
    const goLive = (userId) => notifications.create({ user_id: userId, type: 'STREAM_LIVE', category: 'stream', priority: 'normal',
        title: 'streamer is live', message: 'Late show', sender_id: 1, sender_name: 'streamer', service: 'live', url: 'https://openvibe.live/streamer' });
    const block = (blocker, blocked, active = 1) => db.prepare(`INSERT INTO user_blocks (blocker_subject, blocked_subject, active) VALUES (?, ?, ?)
        ON CONFLICT (blocker_subject, blocked_subject) DO UPDATE SET active = excluded.active`).run(blocker, blocked, active);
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
    unreadable = true;
    await email.processQueue(notifications);
    unreadable = false;
    assert.deepStrictEqual(sent, [], 'an unreadable block is not read as "no block"');
    assert.strictEqual(await emailed(dee.id), 0, 'her email waits for the next pass');
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent, ['dee@example.test'], 'with no block, the go-live email goes out');

    // block-during-guard: eve blocks the streamer while the queue reads its guard (dup, caps), with no cap and no
    // quiet hours in the way. The block is read after the guard, the theme and the sender, right before the send.
    const guard = notifications.emailGuard.bind(notifications);
    let duringGuard = null;
    notifications.emailGuard = async (n) => { if (duringGuard) await duringGuard(n); return guard(n); };
    sent.length = 0;
    const eve = await goLive(6);
    duringGuard = async (n) => { if (Number(n.user_id) === 6) await block(EVE, STREAMER); };
    await email.processQueue(notifications);
    assert.deepStrictEqual(sent, [], 'a block made while the guard was read stops the go-live email');
    assert.strictEqual(await emailed(eve.id), 1, 'that email is done with');
    assert.strictEqual(Number((await db.prepare('SELECT is_dismissed FROM notifications WHERE id = ?').get(eve.id)).is_dismissed), 0, 'her notice stays in the bell');
    // fay blocks the streamer during the guard too, and takes it back while the sender address is looked up: the last
    // read finds no block, and she gets exactly one email.
    const fay = await goLive(7);
    const from = email.getFromEmail.bind(email);
    email.getFromEmail = async (service) => { await block(FAY, STREAMER, 0); return from(service); };
    duringGuard = async (n) => { if (Number(n.user_id) === 7) await block(FAY, STREAMER); };
    await email.processQueue(notifications);
    await email.processQueue(notifications);
    duringGuard = null;
    email.getFromEmail = from;
    notifications.emailGuard = guard;
    assert.deepStrictEqual(sent, ['fay@example.test'], 'a block taken back before the last read: one send');
    assert.strictEqual(await emailed(fay.id), 1);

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
    assert.deepStrictEqual([...sent].sort(), ['ann@example.test', 'dee@example.test']);
    assert.strictEqual(await emailed(annD.id), 1, 'the blocked go-live is done with');
    assert.strictEqual(await emailed(deeD.id), 1);
    // ann's digest itself: only the clip, never the blocked streamer.
    const annMail = mails.find((m) => m.to === 'ann@example.test');
    assert.ok(/Clip ready/.test(annMail.textBody) && !/streamer is live/.test(annMail.textBody), 'it lists the clip and not the blocked go-live');
    const to = (addr) => mails.find((m) => m.to === addr);

    // The same streamer's Today schedule (low priority, so only a digest mails it) is kept from a block either way when
    // it is made; a block made since leaves it out of the digest too.
    const schedule = (userId) => notifications.create({ user_id: userId, type: 'STREAM_SCHEDULED', category: 'stream', priority: 'low',
        service: 'today', title: 'streamer scheduled a stream', message: 'Late show · 21:00', sender_id: 1, sender_name: 'streamer' });
    await db.prepare('UPDATE notifications SET is_emailed = 1').run();
    await db.prepare('DELETE FROM user_blocks').run();
    await db.prepare('DELETE FROM notification_digest_runs').run();
    sent.length = 0; mails.length = 0;
    const annS = await schedule(2), deeS = await schedule(5);
    await notifications.create({ user_id: 2, type: 'GENERIC', category: 'stream', priority: 'normal', title: 'Clip two', service: 'live' });
    await block(ANN, STREAMER);
    await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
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
    unreadable = true;
    const held = await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    unreadable = false;
    assert.strictEqual(held.sent, 0, 'an unreadable block sends no digest');
    assert.deepStrictEqual(sent, [], 'and is not read as "no block"');
    assert.strictEqual(await emailed(deeL.id), 0, 'her go-live waits for the next run');
    await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    assert.strictEqual(sent.length, 1, 'once blocks read again, the digest goes out');
    assert.strictEqual(await emailed(deeL.id), 1);

    // block-during-theme: ann's go-live and a clip are both allowed when the digest reads them, past quiet hours and
    // the claim; the streamer blocks her while the digest's theme is looked up. The block is read after that, for
    // every sender at once, and the digest is drawn again: the clip only, one in the total.
    const theme = email._themeOf.bind(email);
    let duringTheme = null;
    email._themeOf = async (userId, service) => { if (duringTheme && service == null) await duringTheme(Number(userId)); return theme(userId, service); };
    const digestRound = async (during) => {
        await db.prepare('UPDATE notifications SET is_emailed = 1').run();
        await db.prepare('DELETE FROM user_blocks').run();
        await db.prepare('DELETE FROM notification_digest_runs').run();
        await db.prepare("DELETE FROM notifications WHERE type = 'STREAM_LIVE'").run();
        sent.length = 0; mails.length = 0;
        const live = await goLive(2);
        const clip = await notifications.create({ user_id: 2, type: 'GENERIC', category: 'stream', priority: 'normal', title: 'Clip three', service: 'live' });
        duringTheme = during;
        const run = await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
        duringTheme = null;
        return { live, clip, run };
    };
    const blockedMidway = await digestRound(async (userId) => { if (userId === 2) await block(STREAMER, ANN); });
    assert.strictEqual(blockedMidway.run.sent, 1, "ann's digest still goes, for the clip");
    assert.strictEqual(mails.length, 1);
    assert.strictEqual(mails[0].subject, 'Your OpenVibe digest: 1 new', 'the total counts the clip only');
    assert.ok(/Clip three/.test(mails[0].textBody) && !/streamer is live/.test(mails[0].textBody), 'the list leaves out the go-live blocked midway');
    assert.deepStrictEqual([await emailed(blockedMidway.live.id), await emailed(blockedMidway.clip.id)], [1, 1], 'both are done with');
    // Neither blocked: both items, two in the total.
    const neither = await digestRound(null);
    assert.strictEqual(neither.run.sent, 1);
    assert.strictEqual(mails[0].subject, 'Your OpenVibe digest: 2 new', 'with no block, both are counted');
    assert.ok(/Clip three/.test(mails[0].textBody) && /streamer is live/.test(mails[0].textBody), 'and both are listed');
    // Blocks that cannot be read at that last moment: nothing goes, nothing is done with, and the claim is put back, so
    // the very next run (no runs cleared in between) sends the digest.
    const unread = await digestRound(async (userId) => { if (userId === 2) unreadable = true; });
    unreadable = false;
    assert.strictEqual(unread.run.sent, 0, 'an unreadable block at the last read sends no digest');
    assert.deepStrictEqual(sent, []);
    assert.deepStrictEqual([await emailed(unread.live.id), await emailed(unread.clip.id)], [0, 0], 'and marks nothing');
    const again = await runDigests(Date.now(), { db, notificationService: notifications, emailService: email });
    assert.strictEqual(again.sent, 1, 'the claim was put back: the next run sends it');
    assert.strictEqual(mails[0].subject, 'Your OpenVibe digest: 2 new');
    email._themeOf = theme;

    console.log = log;
    console.log('✓ a block made before a go-live email is sent stops it, in the queue and the digest');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
