'use strict';
// An address that cannot be mailed ends its email instead of trying for ever (the owner, 12-31: "how come so many
// emails failed": 713 of 728 in a day were one notice to one account whose address was a username):
//   - an address without an @ is never handed to the provider, and its notice leaves the queue;
//   - the provider's no to an address ends that email after one try; an outage or a limit keeps it for the next pass;
//   - the people behind it in the queue get theirs in the same pass; the notice itself stays in the bell;
//   - signing up with something that is no address is refused in words.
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
    const log = console.log, err = console.error, said = [];
    console.log = (...a) => said.push(a.join(' ')); console.error = (...a) => said.push(a.join(' '));
    process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_bad_address';
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
    await db.prepare(`INSERT INTO users (id, username, email, password_hash, email_verified) VALUES
        (1, 'riot', 'RiotOnly', 'x', 0), (2, 'cleo', 'cleo@example.test', 'x', 1), (3, 'nope', 'nope@refused.test', 'x', 1), (4, 'dana', 'dana@later.test', 'x', 1)`).run();
    // The provider, by address: a no to the address, an outage, or yes.
    const asked = [];
    const real = https.request;
    https.request = (o, cb) => {
        const req = new EventEmitter(); let text = '';
        Object.assign(req, { setTimeout() {}, destroy() {}, write(t) { text += t; }, end() {
            const to = JSON.parse(text).to[0]; asked.push(to);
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
        const done = async (id) => Number((await db.prepare('SELECT is_emailed FROM notifications WHERE id = ?').get(id)).is_emailed);

        await email.processQueue(notifications);
        assert.deepStrictEqual(asked, ['nope@refused.test', 'dana@later.test', 'cleo@example.test'], 'the provider is never asked about something that is no address');
        assert.deepStrictEqual([await done('n-riot'), await done('n-nope'), await done('n-dana'), await done('n-cleo')], [1, 1, 0, 1], 'both bad addresses are done with, the outage waits, cleo has hers');

        await email.processQueue(notifications);
        assert.deepStrictEqual(asked.slice(3), ['dana@later.test'], 'only the outage is tried again');
        assert.strictEqual((await db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE is_dismissed = 0 AND is_read = 0").get()).c, 4, 'every notice is still in the bell');
        assert.ok(!said.some((l) => /RiotOnly|refused\.test|cleo@/.test(l)), 'no address is written to the log');
    } finally { https.request = real; console.log = log; console.error = err; }

    const routes = fs.readFileSync(path.join(__dirname, '../server/auth/routes.js'), 'utf8');
    const register = routes.slice(routes.indexOf("'Registration is currently closed'"), routes.indexOf('INSERT INTO users (username, email'));
    assert.ok(/addressCheck\.check\(email\)/.test(register) && register.indexOf('addressCheck.check(email)') < register.indexOf('Email already in use'), 'signing up checks the address first (test/address-check.test.js)');
    console.log('✓ a bad address ends its email; an outage does not');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
