'use strict';
// Failed mail rings the bell (the owner, 12-31: 713 failures a day of one notice went unnoticed for weeks). With a moved
// clock: the line at 20 failures in an hour, one notice failing three times over more than an hour, the second notice
// of a day, a restart, two processes at once, an address in the provider's words (also its mailbox name alone), an admin
// banned while the notices are written, and an outage that ends within the hour under the line, which says nothing. The
// notice reaches the bell of the owner and the admins, never their email.
//   node --import ./test/helpers/pg-preload.mjs test/email-watch.test.js
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { createEmailWatch, plainReason } = require('../server/notifications/email-watch');

const OWNER = `usr_${'0'.repeat(25)}1`;
const REFUSED = (who) => `Resend API 422: Invalid \`to\` field. The email address needs to follow the \`email@example.com\` format. Got ${who}`;
const at = (text) => Date.parse(text.replace(' ', 'T') + 'Z');

(async () => {
    const db = getDb();
    const env = { OWNER_SUBJECT: OWNER };
    await db.prepare(`INSERT INTO users (id, username, email, password_hash, role, subject_id, is_banned) VALUES
        (1, 'owner', 'owner@staff.test', 'x', 'admin', ?, 0), (2, 'ada', 'ada@staff.test', 'x', 'admin', NULL, 0),
        (3, 'riot', 'RiotOnly', 'x', 'user', NULL, 0), (4, 'gone', 'gone@staff.test', 'x', 'admin', NULL, 1)`).run(OWNER);
    const notifications = new NotificationService(db);
    // The admin asked for admin notices by email: still none goes.
    await db.prepare("INSERT INTO notification_preferences (user_id, category, enabled, email) VALUES (2, 'admin', 1, 1)").run();
    const notice = await notifications.create({ user_id: 3, type: 'GENERIC', category: 'social', title: 'Hi' });

    let clock = at('2026-12-27 10:00:00');
    const watch = createEmailWatch({ db, notifications, env, now: () => clock });
    const fail = (when, { to = 'nora@dead.test', id = null, error = 'Resend API 503: try again later', type = 'notification:GENERIC' } = {}) =>
        db.prepare("INSERT INTO email_delivery_log (email_type, recipient, status, error_message, notification_id, created_at) VALUES (?, ?, 'failed', ?, ?, ?)")
            .run(type, to, error, id, when);
    const bell = () => db.prepare("SELECT user_id, title, message, url, is_emailed FROM notifications WHERE type = 'OPERATOR_ALERT' ORDER BY user_id, created_at").all();

    // The provider's words with the address taken out, also one that is a username (no @) and one in another case.
    assert.strictEqual(plainReason(REFUSED('nora@dead.test'), 'nora@dead.test'),
        'Invalid `to` field. The email address needs to follow the `email@example.com` format. Got the address');
    assert.strictEqual(plainReason(REFUSED('RiotOnly'), 'riotonly'), plainReason(REFUSED('x@y.test'), 'x@y.test'));
    assert.strictEqual(plainReason('Riotous mail to RiotOnly.', 'RiotOnly'), 'Riotous mail to the address.', 'only the whole word goes');
    assert.strictEqual(plainReason('   ', 'a@b.test'), null);
    // The mailbox name alone, as a mail server says it, and the address with its @ written %40, go too; a short one
    // (an "a" in the words) stays.
    assert.strictEqual(plainReason('550 5.1.1 nora... User unknown', 'nora@dead.test'), '550 5.1.1 the address... User unknown');
    assert.strictEqual(plainReason('Mailbox John.Smith1987 is full', 'john.smith1987@dead.test'), 'Mailbox the address is full');
    assert.strictEqual(plainReason('Got nora%40dead.test', 'nora@dead.test'), 'Got the address');
    assert.strictEqual(plainReason('Not a mailbox here', 'a@dead.test'), 'Not a mailbox here');

    // 1. An outage that ends by itself within the hour, under the line: 15 failures, each notice tried again every two
    //    minutes (three to five times), says nothing, then or later.
    for (let i = 0; i < 15; i++) await fail(`2026-12-27 09:${String(30 + i * 2).padStart(2, '0')}:00`, { to: `p${i % 4}@later.test` });
    assert.strictEqual((await watch.check()).trouble, false, 'under the line within the hour: nothing');
    clock = at('2026-12-27 11:30:00');
    assert.strictEqual((await watch.check()).trouble, false, 'and nothing once it is over');
    assert.deepStrictEqual(await bell(), []);

    // 2. The line at 20: exactly 20 in the last hour says nothing; the 21st rings, once, for the owner and the admins.
    for (let i = 0; i < 18; i++) await fail(`2026-12-27 11:${String(i * 3).padStart(2, '0')}:00`, { to: i % 2 ? 'nora@dead.test' : 'NORA@dead.test', error: REFUSED(i % 2 ? 'nora@dead.test' : 'NORA@dead.test') });
    await fail('2026-12-27 11:20:00', { to: 'RiotOnly', id: notice.id, error: REFUSED('RiotOnly') });
    await fail('2026-12-27 11:21:00', { to: 'ola@later.test', type: 'password_reset' });
    clock = at('2026-12-27 12:00:00');
    assert.strictEqual((await watch.check()).trouble, false, '20 failures in the hour: under the line');
    await fail('2026-12-27 11:25:00', { to: 'ola@later.test', type: 'password_reset' });
    const first = await watch.check();
    assert.deepStrictEqual(first, { trouble: true, noticed: true, day: '2026-12-27', sent: 2 });
    const rows = await bell();
    assert.deepStrictEqual(rows.map((r) => r.user_id), [1, 2], 'the owner and the admin; not a person, not a banned admin');
    for (const r of rows) {
        assert.strictEqual(r.title, 'Emails are failing');
        assert.strictEqual(r.message, '21 emails failed in the last hour, to 3 addresses. The provider said: "Invalid `to` field. '
            + 'The email address needs to follow the `email@example.com` format. Got the address". See Admin, Email: '
            + 'https://openvibe.network/admin#email. This notice comes at most once a day.');
        assert.strictEqual(r.url, 'https://openvibe.network/admin#email');
        assert.ok(!/nora|riot|ola|later\.test|dead\.test/i.test(r.message), 'no address, in any case');
        assert.strictEqual(Number(r.is_emailed), 1, 'written as emailed: never by email');
    }
    const queued = (await notifications.getPendingEmails()).filter((n) => n.type === 'OPERATOR_ALERT');
    assert.deepStrictEqual(queued, [], 'not in the email queue, though the admin asked for admin mail');
    assert.deepStrictEqual(await db.prepare('SELECT day, failed, addresses FROM email_failure_notices').all(), [{ day: '2026-12-27', failed: 21, addresses: 3 }]);

    // 3. The second of a day: worse later the same day says nothing more, nor after a restart (a new watch).
    clock = at('2026-12-27 18:00:00');
    for (let i = 0; i < 40; i++) await fail(`2026-12-27 17:${String(i).padStart(2, '0')}:00`);
    assert.deepStrictEqual(await watch.check(), { trouble: true, noticed: false, day: '2026-12-27', sent: 0 });
    const restarted = createEmailWatch({ db, notifications, env, now: () => clock });
    assert.strictEqual((await restarted.check()).noticed, false, 'a restart keeps the day');
    assert.strictEqual((await bell()).length, 2);

    // 4. One notice failing three times, its failures more than an hour apart, rings on its own, under the line. Two
    //    failures do not, nor three within the hour.
    clock = at('2026-12-29 08:41:00');
    await fail('2026-12-29 08:00:00', { to: 'RiotOnly', id: notice.id, error: REFUSED('RiotOnly') });
    await fail('2026-12-29 08:40:00', { to: 'RiotOnly', id: notice.id, error: REFUSED('RiotOnly') });
    for (const m of ['10', '20', '30']) await fail(`2026-12-29 08:${m}:00`, { to: 'brief@later.test', type: 'verify' });
    assert.strictEqual((await watch.check()).trouble, false, 'twice, and three times within the hour: nothing');
    clock = at('2026-12-29 09:15:00');
    await fail('2026-12-29 09:10:00', { to: 'RiotOnly', id: notice.id, error: REFUSED('RiotOnly') });
    assert.deepStrictEqual(await restarted.check(), { trouble: true, noticed: true, day: '2026-12-29', sent: 2 });
    const second = (await bell()).filter((r) => r.user_id === 1)[1];
    assert.strictEqual(second.message, 'One email failed again and again for over an hour: 3 failures in the last day, to 1 address. '
        + 'The provider said: "Invalid `to` field. The email address needs to follow the `email@example.com` format. Got the address". '
        + 'See Admin, Email: https://openvibe.network/admin#email. This notice comes at most once a day.');

    // Three different emails to one person over more than an hour (Help's answers name no notice) are not one email failing
    // again: nothing rings, and the day stays free for a real outage.
    clock = at('2026-12-30 12:00:00');
    for (const t of ['10:00', '10:40', '11:20']) await fail(`2026-12-30 ${t}:00`, { to: 'guest@later.test', type: 'help_answer' });
    assert.deepStrictEqual(await restarted.check(), { trouble: false, noticed: false, day: '2026-12-30', sent: 0 });

    // 5. Two processes at once on a new day: one notice for each person, not two.
    clock = at('2026-12-31 12:00:00');
    for (let i = 0; i < 25; i++) await fail(`2026-12-31 11:${String(10 + i).padStart(2, '0')}:00`, { to: `q${i}@later.test` });
    const other = createEmailWatch({ db, notifications, env, now: () => clock });
    const both = await Promise.all([watch.check(), other.check()]);
    assert.deepStrictEqual(both.map((r) => r.noticed).sort(), [false, true], 'one of the two takes the day');
    assert.strictEqual((await bell()).length, 6, 'two people, three days');
    assert.match((await bell()).filter((r) => r.user_id === 2)[2].message, /^25 emails failed in the last hour, to 25 addresses\. The provider said: "try again later"\. /);

    // Days older than 30 are forgotten.
    await db.prepare("INSERT INTO email_failure_notices (day, failed, addresses) VALUES ('2026-11-01', 1, 1)").run();
    await watch.check();
    assert.deepStrictEqual((await db.prepare('SELECT day FROM email_failure_notices ORDER BY day').all()).map((r) => r.day), ['2026-12-27', '2026-12-29', '2026-12-31']);
    // 6. An admin banned while the pass writes (here: as the owner's notice is written, after the list was read) is
    //    told nothing; the owner still is.
    clock = at('2027-01-02 12:00:00');
    for (let i = 0; i < 25; i++) await fail(`2027-01-02 11:${String(10 + i).padStart(2, '0')}:00`, { to: `s${i}@later.test` });
    const banning = { create: async (data, opts) => {
        if (data.user_id === 1) await db.prepare('UPDATE users SET is_banned = 1 WHERE id = 2').run();
        return notifications.create(data, opts);
    } };
    const count = async (uid) => (await bell()).filter((r) => r.user_id === uid).length;
    const [owner, ada] = [await count(1), await count(2)];
    const banned = createEmailWatch({ db, notifications: banning, env, now: () => clock });
    assert.deepStrictEqual(await banned.check(), { trouble: true, noticed: true, day: '2027-01-02', sent: 1 });
    assert.deepStrictEqual([await count(1) - owner, await count(2) - ada], [1, 0], 'the owner is told, the banned admin is not');
    console.log('email-watch: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
