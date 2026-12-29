'use strict';
// Quiet hours, the digest, push off and urgent notices, end to end across both delivery boundaries (the real
// sendPush up to web-push, the real email queue and digest run up to the mail sender), in each person's own
// zone, with the clock moved. Two people with the same 22:00–07:00 window: Aiko in Tokyo, Luis in Los Angeles.
//   - 18:00Z (03:00 Tokyo, 10:00 LA): a normal notice pushes and mails Luis only; Aiko's mail waits, her push is
//     not sent later; a critical notice reaches Aiko's phone and inbox at once, unless she turned push off for
//     that category (then her inbox only); a digested category never mails one by one.
//   - Email off wins over the digest: Luis chose Daily for chat and then turned Email off: no digest, and the
//     items are not saved up for the day he turns Email back on.
//   - 23:30Z (08:30 Tokyo): Aiko's held mail goes, and her daily digest comes at her own morning.
//   - An Email off, or quiet hours, saved while the digest run is sending someone else's digest hold this
//     person's digest (the quiet one until the window ends).
//   - A quiet window that cannot be read holds a normal push and a normal mail (never read as "no window"),
//     the queue goes on for everyone else, and critical notices still go.
//   node --import ./test/helpers/pg-preload.mjs test/notification-delivery-local-time.test.js
const assert = require('assert');
const webPush = require('web-push');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { EmailService } = require('../server/notifications/email-service');
const { runDigests } = require('../server/notifications/digest');
const pushService = require('../server/push/push-service');

(async () => {
const db = getDb();
const log = console.log; console.log = () => {};
const warn = console.warn; console.warn = () => {};
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_delivery_local_time';
await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
await db.prepare(`INSERT INTO users (id, username, email, password_hash, email_verified) VALUES
    (1, 'aiko', 'aiko@example.test', 'x', 1),
    (2, 'luis', 'luis@example.test', 'x', 1),
    (3, 'mika', 'mika@example.test', 'x', 1)`).run();
const NAME = { 1: 'aiko', 2: 'luis', 3: 'mika' };

const notifications = new NotificationService(db);
const emailService = new EmailService(db);
await emailService.ready;
assert.strictEqual(emailService.isEnabled, true, 'the email service is enabled for the test');
const mails = [];
emailService._sendEmail = async (opts) => { mails.push({ to: NAME[opts.userId], type: opts.emailType, subject: opts.subject }); return true; };

const pushes = [];
const disabledPush = webPush.sendNotification;
webPush.sendNotification = async (sub, payload) => { pushes.push({ to: sub.endpoint.split('/').pop(), title: JSON.parse(payload).title }); };
await pushService.initVapid(db);
for (const id of [1, 2, 3]) await pushService.subscribe(id, { endpoint: `https://push.example.com/sub/${NAME[id]}`, keys: { p256dh: 'p256', auth: 'auth' } });

await notifications.setQuietHours(1, { enabled: true, start: '22:00', end: '07:00', tz: 'Asia/Tokyo' });
await notifications.setQuietHours(2, { enabled: true, start: '22:00', end: '07:00', tz: 'America/Los_Angeles' });
await notifications.setQuietHours(3, { enabled: false, tz: 'Asia/Tokyo' });
await notifications.setPreference(1, 'social', { email: true });
await notifications.setPreference(2, 'social', { email: true });
await notifications.setPreference(1, 'system', { push: false });
await notifications.setPreference(1, 'chat', { digest: 'daily' });             // no email choice: the digest is the choice
await notifications.setPreference(2, 'chat', { digest: 'daily' });
await notifications.setPreference(2, 'chat', { email: false });                 // then Email off
await notifications.setPreference(3, 'chat', { digest: 'daily' });

const realNow = Date.now;
const at = (iso) => { Date.now = () => Date.parse(iso); return Date.parse(iso); };
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
const notify = async (userId, category, priority, title) => { await notifications.create({ user_id: userId, type: 'GENERIC', category, priority, title, message: title, service: 'live' }); await settle(); };
const took = (list) => { const out = list.map((x) => `${x.to}: ${x.title || x.type}`); list.length = 0; return out.sort(); };
const pending = async (userId, title) => Number((await db.prepare('SELECT is_emailed FROM notifications WHERE user_id = ? AND title = ?').get(userId, title)).is_emailed) === 0;

try {
    // ── 18:00Z: 03:00 in Tokyo (quiet), 10:00 in Los Angeles ─────────────────────────────────────
    const night = at('2027-01-14T18:00:00Z');
    await notify(1, 'social', 'normal', 'Aiko social');
    await notify(2, 'social', 'normal', 'Luis social');
    assert.deepStrictEqual(took(pushes), ['luis: Luis social'], 'quiet hours in Tokyo hold Aiko\'s normal push; Luis is awake');
    await emailService.processQueue(notifications);
    assert.deepStrictEqual(took(mails), ['luis: notification:GENERIC'], 'the same rule for mail: only Luis is mailed');
    assert.ok(await pending(1, 'Aiko social'), 'Aiko\'s mail waits for her morning');

    await notify(1, 'social', 'critical', 'Aiko urgent');
    await notify(1, 'system', 'critical', 'Aiko account');
    assert.deepStrictEqual(took(pushes), ['aiko: Aiko urgent'], 'a critical notice breaks through quiet hours; push off for system still holds it');
    await emailService.processQueue(notifications);
    assert.deepStrictEqual(took(mails), ['aiko: notification:GENERIC', 'aiko: notification:GENERIC'], 'both critical notices are mailed at once (push off is not email off)');

    await notify(1, 'chat', 'normal', 'Aiko chat');
    await notify(2, 'chat', 'normal', 'Luis chat');
    assert.deepStrictEqual(took(pushes), ['luis: Luis chat'], 'a digested category still pushes by its own switch and quiet hours');
    await emailService.processQueue(notifications);
    assert.deepStrictEqual(took(mails), [], 'a digested category is never mailed one by one');

    await runDigests(night, { db, notificationService: notifications, emailService });
    assert.deepStrictEqual(took(mails), [], 'no digest inside Aiko\'s quiet hours, and none for Luis: he turned Email off for chat');
    assert.ok(!(await pending(2, 'Luis chat')), 'Luis\'s chat items are not saved up while Email is off');

    // ── 23:30Z: 08:30 in Tokyo ───────────────────────────────────────────────────────────────────
    const morning = at('2027-01-14T23:30:00Z');
    await emailService.processQueue(notifications);
    assert.deepStrictEqual(took(mails), ['aiko: notification:GENERIC'], 'Aiko\'s held mail goes when her window ends');
    assert.deepStrictEqual(took(pushes), [], 'a push held by quiet hours is never sent later');
    await runDigests(morning, { db, notificationService: notifications, emailService });
    assert.deepStrictEqual(took(mails), ['aiko: notification_digest:daily'], 'Aiko\'s daily digest comes at her morning; still none for Luis');

    // Luis turns Email back on: the chat he had while it was off is not mailed now.
    await notifications.setPreference(2, 'chat', { email: true });
    await runDigests(at('2027-01-15T16:30:00Z'), { db, notificationService: notifications, emailService });   // 08:30 in LA
    assert.deepStrictEqual(took(mails), [], 'nothing from the time Email was off');
    await notify(2, 'chat', 'normal', 'Luis chat later');
    took(pushes);
    await runDigests(at('2027-01-16T16:30:00Z'), { db, notificationService: notifications, emailService });
    assert.deepStrictEqual(took(mails), ['luis: notification_digest:daily'], 'with Email back on, his next digest has what came since');

    // ── Email off saved while the run sends someone else's digest ────────────────────────────────
    const nextMorning = at('2027-01-17T23:30:00Z');                    // 08:30 on the 18th in Tokyo
    await notify(1, 'chat', 'normal', 'Aiko chat 2');
    await notify(3, 'chat', 'normal', 'Mika chat');
    took(pushes);
    const realDigest = emailService.sendDigestEmail;
    emailService.sendDigestEmail = async function (opts) {
        if (opts.userId === 1) await notifications.setPreference(3, 'chat', { email: false });
        return realDigest.call(this, opts);
    };
    try {
        await runDigests(nextMorning, { db, notificationService: notifications, emailService });
    } finally { emailService.sendDigestEmail = realDigest; }
    assert.deepStrictEqual(took(mails), ['aiko: notification_digest:daily'], 'Mika turned Email off before her turn: her digest is held');
    await runDigests(nextMorning + 60 * 60 * 1000, { db, notificationService: notifications, emailService });
    assert.deepStrictEqual(took(mails), [], 'and it does not go on the next run');

    // Quiet hours turned on while the run sends someone else's digest hold this one until they end.
    await notifications.setPreference(3, 'chat', { email: true });
    const dayAfter = at('2027-01-18T23:30:00Z');                       // 08:30 on the 19th in Tokyo
    await notify(1, 'chat', 'normal', 'Aiko chat 3');
    await notify(3, 'chat', 'normal', 'Mika chat 2');
    took(pushes);
    emailService.sendDigestEmail = async function (opts) {
        if (opts.userId === 1) await notifications.setQuietHours(3, { enabled: true, start: '08:00', end: '09:00' });
        return realDigest.call(this, opts);
    };
    try {
        await runDigests(dayAfter, { db, notificationService: notifications, emailService });
    } finally { emailService.sendDigestEmail = realDigest; }
    assert.deepStrictEqual(took(mails), ['aiko: notification_digest:daily'], 'Mika\'s new quiet window holds her digest');
    await runDigests(at('2027-01-19T00:30:00Z'), { db, notificationService: notifications, emailService });   // 09:30 in Tokyo
    assert.deepStrictEqual(took(mails), ['mika: notification_digest:daily'], 'and it goes when the window ends, with only what came since Email was back on');
    await notifications.setQuietHours(3, { enabled: false });

    // ── A quiet window that cannot be read ───────────────────────────────────────────────────────
    at('2027-01-19T18:00:00Z');                                          // 10:00 in LA, 03:00 in Tokyo
    await notifications.setQuietHours(1, { enabled: false });
    const realQuiet = notifications.inQuietHours;
    notifications.inQuietHours = async function (userId, ...rest) {
        if (userId === 2) throw new Error('quiet hours unreadable');
        return realQuiet.call(this, userId, ...rest);
    };
    try {
        await notify(2, 'social', 'normal', 'Luis unreadable');
        await notify(1, 'social', 'normal', 'Aiko awake');
        await notify(2, 'social', 'critical', 'Luis urgent');
        assert.deepStrictEqual(took(pushes), ['aiko: Aiko awake', 'luis: Luis urgent'], 'an unreadable window holds a normal push, not a critical one');
        await emailService.processQueue(notifications);
        assert.deepStrictEqual(took(mails), ['aiko: notification:GENERIC', 'luis: notification:GENERIC'], 'the queue goes on: Aiko and Luis\'s critical notice are mailed');
        assert.ok(await pending(2, 'Luis unreadable'), 'Luis\'s normal mail waits until his window can be read');
    } finally { notifications.inQuietHours = realQuiet; }
    await emailService.processQueue(notifications);
    assert.deepStrictEqual(took(mails), ['luis: notification:GENERIC'], 'once it can be read (10:00 in LA), the mail goes');

    // ── Changed while the run waited, and two runs at once (review of cb39550b) ──────────────────────
    // Each digest is sent from a list read when the run began; the address, the items and the run itself are
    // checked again right before the send. Aiko and Mika have no quiet window now; Game is hourly for both.
    await notifications.setPreference(1, 'game', { digest: 'hourly' });
    await notifications.setPreference(3, 'game', { digest: 'hourly' });
    const sent = [];
    const recordDigest = (before) => async function (opts) {
        if (before) await before(opts);
        sent.push({ to: opts.to, items: opts.items.map((i) => i.title), total: opts.total });
        return realDigest.call(this, opts);
    };
    const run = (iso) => runDigests(at(iso), { db, notificationService: notifications, emailService });

    // Two runs at once (one held past the next tick by a slow mail upstream): one digest.
    await notify(1, 'game', 'normal', 'Aiko game');
    took(pushes);
    await Promise.all([run('2027-01-20T03:00:00Z'), run('2027-01-20T03:00:00Z')]);
    assert.deepStrictEqual(took(mails), ['aiko: notification_digest:hourly'], 'two runs at once send one digest, not two');

    // While the run mails Aiko, Mika changes her address and dismisses one notice: hers goes to the new address
    // and lists only what still waits.
    await notify(1, 'game', 'normal', 'Aiko game 2');
    await notify(3, 'game', 'normal', 'Mika game');
    await notify(3, 'game', 'normal', 'Mika game dismissed');
    took(pushes);
    emailService.sendDigestEmail = recordDigest(async (opts) => {
        if (opts.userId !== 1) return;
        await db.prepare("UPDATE users SET email = 'mika.new@example.test' WHERE id = 3").run();
        await db.prepare("UPDATE notifications SET is_dismissed = 1 WHERE user_id = 3 AND title = 'Mika game dismissed'").run();
    });
    try { await run('2027-01-20T04:30:00Z'); } finally { emailService.sendDigestEmail = realDigest; }
    assert.deepStrictEqual(sent.splice(0), [
        { to: 'aiko@example.test', items: ['Aiko game 2'], total: 1 },
        { to: 'mika.new@example.test', items: ['Mika game'], total: 1 },
    ], 'the address she has now, and not the notice she dismissed');
    took(mails);

    // Her address starts bouncing while the run mails Aiko: nothing goes to it, and her notice waits.
    await notify(1, 'game', 'normal', 'Aiko game 3');
    await notify(3, 'game', 'normal', 'Mika game 2');
    took(pushes);
    emailService.sendDigestEmail = recordDigest(async (opts) => {
        if (opts.userId === 1) await db.prepare('UPDATE users SET email_bounced_at = ov_now() WHERE id = 3').run();
    });
    try { await run('2027-01-20T06:00:00Z'); } finally { emailService.sendDigestEmail = realDigest; }
    assert.deepStrictEqual(sent.splice(0).map((m) => m.to), ['aiko@example.test'], 'no digest to an address that bounced meanwhile');
    took(mails);
    assert.ok(await pending(3, 'Mika game 2'), 'her notice still waits');
    await db.prepare('UPDATE users SET email_bounced_at = NULL WHERE id = 3').run();

    // A send that fails gives the period back: the next run sends it (not an hour later).
    const realSend = emailService._sendEmail;
    emailService._sendEmail = async (opts) => (opts.userId === 3 ? false : realSend(opts));
    try { await run('2027-01-20T06:15:00Z'); } finally { emailService._sendEmail = realSend; }
    assert.deepStrictEqual(took(mails), [], 'the send failed');
    await run('2027-01-20T06:20:00Z');
    assert.deepStrictEqual(took(mails), ['mika: notification_digest:hourly'], 'and the next run sends it');
    assert.ok(!(await pending(3, 'Mika game 2')));

    // The email queue, the same: an address changed and a notice dismissed while it mailed someone else.
    await notifications.setPreference(3, 'social', { email: true });
    // Aiko's is critical so the queue (critical first, then by time and id) surely mails it before Mika's.
    await notify(1, 'social', 'critical', 'Aiko queue');
    await notify(3, 'social', 'normal', 'Mika queue');
    await notify(3, 'social', 'normal', 'Mika queue dismissed');
    took(pushes);
    const queued = [];
    const realOne = emailService.sendNotificationEmail;
    emailService.sendNotificationEmail = async function (opts) {
        if (opts.notification.user_id === 1) {
            await db.prepare("UPDATE users SET email = 'mika.newer@example.test' WHERE id = 3").run();
            await db.prepare("UPDATE notifications SET is_dismissed = 1 WHERE user_id = 3 AND title = 'Mika queue dismissed'").run();
        }
        queued.push(`${opts.to}: ${opts.notification.title}`);
        return realOne.call(this, opts);
    };
    try { await emailService.processQueue(notifications); } finally { emailService.sendNotificationEmail = realOne; }
    assert.deepStrictEqual(queued, ['aiko@example.test: Aiko queue', 'mika.newer@example.test: Mika queue'], 'the queue mails the address she has now, and not the notice she dismissed');
    took(mails);
} finally {
    Date.now = realNow;
    webPush.sendNotification = disabledPush;
    console.log = log;
    console.warn = warn;
}

console.log('notification delivery in local time: ok');
})().catch((err) => { console.error(err); process.exit(1); });
