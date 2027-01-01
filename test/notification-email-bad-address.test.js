'use strict';
// An address that cannot be mailed ends its email instead of trying for ever (the owner, 12-31: "how come so many
// emails failed": 713 of 728 in a day were one notice to one account whose address was a username):
//   - an address without an @ is never handed to the provider, and its notice leaves the queue;
//   - the provider's no to an address ends that email after one try; an outage or a limit keeps it for the next pass;
//   - the people behind it in the queue get theirs in the same pass; the notice itself stays in the bell;
//   - an address longer than 254 characters (a row from before sign-up capped it) is no address either;
//   - (review) a refusal that answers after the account changed its address does not end the email: the next pass
//     mails the new address;
//   - (review) the digest and password-reset lines do not name the address either;
//   - signing up checks the address before it looks the address up.
//   node --import ./test/helpers/pg-preload.mjs test/notification-email-bad-address.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { EmailService } = require('../server/notifications/email-service');

(async () => {
    const db = getDb();
    const LONG = `a@${'b'.repeat(300)}.test`;
    const log = console.log, err = console.error, said = [];
    console.log = (...a) => said.push(a.join(' ')); console.error = (...a) => said.push(a.join(' '));
    process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_bad_address';
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
    await db.prepare(`INSERT INTO users (id, username, email, password_hash, email_verified) VALUES
        (1, 'riot', 'RiotOnly', 'x', 0), (2, 'cleo', 'cleo@example.test', 'x', 1), (3, 'nope', 'nope@refused.test', 'x', 1), (4, 'dana', 'dana@later.test', 'x', 1),
        (5, 'lena', ?, 'x', 0), (6, 'swap', 'swap@refused.test', 'x', 1)`).run(LONG);
    // The provider, by address: a no to the address, an outage, or yes.
    const asked = [];
    const real = https.request;
    https.request = (o, cb) => {
        const req = new EventEmitter(); let text = '';
        Object.assign(req, { setTimeout() {}, destroy() {}, write(t) { text += t; }, async end() {
            const to = JSON.parse(text).to[0]; asked.push(to);
            // The account fixes its address while this send is out; the no comes after.
            if (to === 'swap@refused.test') await db.prepare("UPDATE users SET email = 'swap@fixed.test' WHERE id = 6").run();
            const [status, body] = to.endsWith('@refused.test') ? [422, { message: 'Invalid `to` field. The email address needs to follow the format.' }]
                : to.endsWith('@later.test') ? [503, { message: 'try again later' }] : [200, { id: `m_${asked.length}` }];
            const res = new EventEmitter(); res.statusCode = status; cb(res);
            setImmediate(() => { res.emit('data', JSON.stringify(body)); res.emit('end'); });
        } });
        return req;
    };
    try {
        const notifications = new NotificationService(db);
        const email = new EmailService(db);
        await email.ready;
        const insert = db.prepare(`INSERT INTO notifications (id, user_id, type, category, priority, title, service, created_at) VALUES (?, ?, 'GENERIC', 'system', 'critical', 'Hello', 'network', ?)`);
        const at = (s) => new Date(Date.now() - s * 1000).toISOString().replace('T', ' ').slice(0, 19);
        await insert.run('n-riot', 1, at(40)); await insert.run('n-nope', 3, at(30)); await insert.run('n-dana', 4, at(20)); await insert.run('n-cleo', 2, at(10));
        await insert.run('n-long', 5, at(8)); await insert.run('n-swap', 6, at(6));
        const done = async (id) => Number((await db.prepare('SELECT is_emailed FROM notifications WHERE id = ?').get(id)).is_emailed);

        await email.processQueue(notifications);
        assert.deepStrictEqual(asked, ['nope@refused.test', 'dana@later.test', 'cleo@example.test', 'swap@refused.test'], 'the provider is never asked about something that is no address');
        assert.deepStrictEqual([await done('n-riot'), await done('n-nope'), await done('n-dana'), await done('n-cleo'), await done('n-long')], [1, 1, 0, 1, 1], 'the bad addresses are done with, the outage waits, cleo has hers');
        assert.strictEqual(await done('n-swap'), 0, 'a no about the old address does not end the email to the new one');

        await email.processQueue(notifications);
        assert.deepStrictEqual(asked.slice(4), ['dana@later.test', 'swap@fixed.test'], 'only the outage and the changed address are tried again');
        assert.strictEqual(await done('n-swap'), 1, 'the new address has it');
        assert.strictEqual((await db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE is_dismissed = 0 AND is_read = 0").get()).c, 6, 'every notice is still in the bell');

        assert.strictEqual(await email.sendPasswordResetEmail({ to: 'cleo@example.test', username: 'cleo', resetUrl: 'https://openvibe.network/reset?t=x' }), true);
        assert.strictEqual(await email.sendDigestEmail({ to: 'cleo@example.test', username: 'cleo', userId: 2, items: [{ title: 'Hello', created_at: at(5) }] }), true);
        assert.ok(said.some((l) => /Password reset email sent/.test(l)) && said.some((l) => /daily digest/.test(l)), 'both sends are logged');
        assert.ok(!said.some((l) => /RiotOnly|refused\.test|fixed\.test|cleo@|bbbbbbbb/.test(l)), 'no address is written to the log');
    } finally { https.request = real; console.log = log; console.error = err; }

    const routes = fs.readFileSync(path.join(__dirname, '../server/auth/routes.js'), 'utf8');
    const register = routes.slice(routes.indexOf("'Registration is currently closed'"), routes.indexOf('INSERT INTO users (username, email'));
    assert.ok(/addressCheck\.check\(email\)/.test(register) && register.indexOf('addressCheck.check(email)') < register.indexOf('Email already in use'), 'signing up checks the address first (test/address-check.test.js)');
    // Signing up with what is no address, against the real route: test/register-email-shape.test.js.
    console.log('✓ a bad address ends its email; an outage does not');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
