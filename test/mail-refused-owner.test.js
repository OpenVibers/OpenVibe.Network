'use strict';
// An address where mail does not arrive tells its owner (the owner, 12-31):
//   1. the provider's no to the address at send time (addressRefused) marks the account that still holds it, for every
//      kind of mail: users.email_bounced_at and email_bounce_reason, with no address in the reason. An address changed
//      since, another person's account, or an outage marks nothing; a marked account is not mailed again;
//   2. GET /api/auth/email/status tells only its owner; an empty Email field takes the address out (it used to keep it),
//      off the Email addresses card too; one that is confirmed and still works needs a fresh sign-in to go;
//   3. /my says "Mail does not arrive at this address. Change it or take it out." with both buttons, and that email is
//      optional (the Chrome look: test/my-mail-dead-chrome.test.js).
//   node --import ./test/helpers/pg-preload.mjs test/mail-refused-owner.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');
const { bootServer } = require('./helpers/boot-server');
const { EmailService } = require('../server/notifications/email-service');
const { NotificationService } = require('../server/notifications/notification-service');

const REFUSAL = 'Invalid `to` field. The email address needs to follow the `email@example.com` format.';

(async () => {
    process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_refused_owner';
    const srv = await bootServer();
    const real = https.request;
    try {
        const db = srv.app.locals.db;
        await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
        await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('registration_open', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
        await srv.app.locals.emailService.reload();   // the server's own sender, for the route's mail below
        // The provider, by address: a no to the address (with the address in its words), an outage, or yes.
        const asked = [];
        https.request = (o, cb) => {
            const req = new EventEmitter(); let text = '';
            Object.assign(req, { setTimeout() {}, destroy() {}, write(t) { text += t; }, end() {
                const to = JSON.parse(text).to[0]; asked.push(to);
                const [status, body] = to.toLowerCase().endsWith('@dead-mail.net') ? [422, { message: `${REFUSAL} Got ${to}` }]
                    : to.endsWith('@later-mail.net') ? [503, { message: 'try again later' }] : [200, { id: `m_${asked.length}` }];
                const res = new EventEmitter(); res.statusCode = status; cb(res);
                setImmediate(() => { res.emit('data', JSON.stringify(body)); res.emit('end'); });
            } });
            return req;
        };
        const add = async (username, email) => (await db.prepare("INSERT INTO users (username, email, password_hash, email_verified) VALUES (?, ?, 'x', 1) RETURNING id").run(username, email)).lastInsertRowid;
        const ids = {};
        for (const name of ['nora', 'dina', 'vera', 'rose', 'hana', 'sami', 'gus', 'ola', 'otto', 'pat']) ids[name] = await add(`rf_${name}`, `${name}@dead-mail.net`);
        const mark = async (id) => db.prepare('SELECT email_bounced_at, email_bounce_reason FROM users WHERE id = ?').get(id);
        const mail = new EmailService(db);
        await mail.ready;

        // 1. Every kind of mail: a notice, a digest, a link, a reset, a security notice, a restart link, a Help reply.
        await mail.sendNotificationEmail({ to: 'nora@dead-mail.net', notification: { id: null, user_id: ids.nora, type: 'GENERIC', title: 'Hi', service: 'network' } });
        await mail.sendDigestEmail({ to: 'dina@dead-mail.net', userId: ids.dina, items: [], total: 1 });
        await mail.sendVerificationEmail({ to: 'vera@dead-mail.net', verifyUrl: 'https://openvibe.network/verify-email?token=x' });
        await mail.sendPasswordResetEmail({ to: 'rose@dead-mail.net', resetUrl: 'https://openvibe.network/reset?x' });
        await mail.sendAccountSecurityNotice({ to: 'sami@dead-mail.net', message: 'Changed.' });
        await mail.sendAccountRestartEmail({ to: 'gus@dead-mail.net', url: 'https://openvibe.network/restart?x' });
        await mail.sendHelpGuestReplyEmail({ to: 'HANA@Dead-Mail.net', subject: 'Help', url: 'https://openvibe.help/t/x' });
        for (const name of ['nora', 'dina', 'vera', 'rose', 'sami', 'gus', 'hana']) {
            const m = await mark(ids[name]);
            assert.ok(m.email_bounced_at, `${name}: the refused address is marked`);
            assert.strictEqual(m.email_bounce_reason, `${REFUSAL} Got the address`, `${name}: the provider's words, no address in them`);
        }

        // Only while the address is still the account's own, and only that person's account.
        await db.prepare("UPDATE users SET email = 'ola@new.example.org' WHERE id = ?").run(ids.ola);
        await mail.sendNotificationEmail({ to: 'ola@dead-mail.net', notification: { user_id: ids.ola, type: 'GENERIC', title: 'Hi', service: 'network' } });
        assert.strictEqual((await mark(ids.ola)).email_bounced_at, null, 'an address changed since the send is not marked');
        await mail.sendDigestEmail({ to: 'otto@dead-mail.net', userId: ids.pat, items: [], total: 1 });
        assert.strictEqual((await mark(ids.otto)).email_bounced_at, null, 'a send for one person never marks another account');
        assert.strictEqual((await mark(ids.pat)).email_bounced_at, null, 'nor that person, whose address it is not');
        // Without a person, two accounts holding the address in different case: only the one written so is marked.
        const twinA = await add('rf_twin_a', 'Twin@dead-mail.net'), twinB = await add('rf_twin_b', 'twin@dead-mail.net');
        await mail.sendPasswordResetEmail({ to: 'twin@dead-mail.net', resetUrl: 'https://openvibe.network/reset?x' });
        assert.deepStrictEqual([!!(await mark(twinA)).email_bounced_at, !!(await mark(twinB)).email_bounced_at], [false, true], 'never two accounts for one send');
        await db.prepare("UPDATE users SET email = 'twin@later-mail.net' WHERE id = ?").run(twinB);
        await mail.sendPasswordResetEmail({ to: 'TWIN@dead-mail.net', resetUrl: 'https://openvibe.network/reset?x' });
        assert.ok((await mark(twinA)).email_bounced_at, 'the one account that holds it in another case is');
        const later = await add('rf_later', 'lee@later-mail.net');
        await mail.sendNotificationEmail({ to: 'lee@later-mail.net', notification: { user_id: later, type: 'GENERIC', title: 'Hi', service: 'network' } });
        assert.strictEqual((await mark(later)).email_bounced_at, null, 'an outage is not the address: nothing is marked');

        // A marked account is not mailed again: its next notice stays in the bell, the provider is not asked.
        const notices = new NotificationService(db);
        await db.prepare("INSERT INTO notifications (id, user_id, type, category, priority, title, service) VALUES ('rf-n2', ?, 'GENERIC', 'system', 'critical', 'Again', 'network')").run(ids.nora);
        asked.length = 0;
        await mail.processQueue(notices);
        assert.ok(!asked.includes('nora@dead-mail.net'), 'no more mail is tried at a marked address');
        console.log('✓ a refused address is marked for every kind of mail, only on the account that holds it');

        // 2. The owner is told; an empty field takes the address out.
        const call = async (url, { token, body, method = 'GET' } = {}) => {
            const r = await fetch(srv.base + url, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
                body: body ? JSON.stringify(body) : undefined });
            return { status: r.status, data: await r.json().catch(() => null) };
        };
        let r = await call('/api/auth/register', { method: 'POST', body: { username: 'rf_owner', password: 'fixture-password', email: 'owner@dead-mail.net' } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.data));
        const owner = { token: r.data.token, id: r.data.user.id };
        await call('/api/v1/me/emails', { token: owner.token });   // the Email addresses card keeps the main address too
        assert.ok(await db.prepare('SELECT 1 FROM account_emails WHERE user_id = ? AND is_primary = 1').get(owner.id));
        await mail.sendPasswordResetEmail({ to: 'owner@dead-mail.net', resetUrl: 'https://openvibe.network/reset?x' });
        r = await call('/api/auth/email/status', { token: owner.token });
        assert.deepStrictEqual([r.data.email, r.data.bounced, r.data.bounce_reason], ['owner@dead-mail.net', true, `${REFUSAL} Got the address`], 'the owner is told');
        assert.strictEqual((await call('/api/auth/email/status')).status, 401, 'nobody else is');

        r = await call('/api/auth/profile', { method: 'PUT', token: owner.token, body: { expect_user_id: String(owner.id), email: '' } });
        assert.strictEqual(r.status, 200, JSON.stringify(r.data));
        const gone = await db.prepare('SELECT email, email_bounced_at, email_bounce_reason FROM users WHERE id = ?').get(owner.id);
        assert.deepStrictEqual([gone.email, gone.email_bounced_at, gone.email_bounce_reason], [null, null, null], 'an empty field takes the dead address out');
        assert.ok(!await db.prepare('SELECT 1 FROM account_emails WHERE user_id = ?').get(owner.id), 'off the Email addresses card too');
        r = await call('/api/auth/email/status', { token: owner.token });
        assert.deepStrictEqual([r.data.email, r.data.bounced, r.data.addresses], [null, false, []], 'nothing names it any more');

        // A confirmed address that works is how the account gets back in: taking it out needs a fresh sign-in.
        await db.prepare("UPDATE users SET email = 'works@example.org', email_verified = 1 WHERE id = ?").run(owner.id);
        const { signToken } = require('../server/auth/routes');
        const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(owner.id);
        const stale = signToken(user, srv.app.locals.privateKey, srv.app.locals.config, { authTime: 1 });
        r = await call('/api/auth/profile', { method: 'PUT', token: stale, body: { expect_user_id: String(owner.id), email: '' } });
        assert.deepStrictEqual([r.status, r.data.code], [401, 'auth.sign_in_again'], JSON.stringify(r.data));
        assert.match(r.data.reauth_url, /reauth=1/);
        assert.strictEqual((await db.prepare('SELECT email FROM users WHERE id = ?').get(owner.id)).email, 'works@example.org', 'it stays without one');
        asked.length = 0;
        r = await call('/api/auth/profile', { method: 'PUT', token: owner.token, body: { expect_user_id: String(owner.id), email: '' } });
        assert.strictEqual(r.status, 200, 'a fresh sign-in takes it out');
        assert.strictEqual((await db.prepare('SELECT email FROM users WHERE id = ?').get(owner.id)).email, null);
        assert.deepStrictEqual(asked, ['works@example.org'], 'the address that worked hears it was taken out');
        assert.ok(await db.prepare("SELECT 1 FROM audit_log WHERE user_id = ? AND action = 'email_address_removed'").get(owner.id), 'and the account history keeps it');
        console.log('✓ the owner is told; an empty field takes the address out, a working one after a fresh sign-in');
    } finally { https.request = real; await srv.stop(); }

    // 3. The page: the words, both buttons, an empty field sent as empty, email optional.
    const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const my = read('public/my.html');
    const box = my.slice(my.indexOf('id="mail-dead"'), my.indexOf('</section>', my.indexOf('id="mail-dead"')));
    assert.match(box, /Mail does not arrive at this address\.<\/strong> Change it or take it out\./);
    assert.match(box, /id="mail-dead-change">Change it</);
    assert.match(box, /id="mail-dead-remove">Take it out</);
    // The main address stands once, in Account › Email addresses (ask 152 §4), with its own save.
    const emailsPart = my.slice(my.indexOf('id="sec-emails"'), my.indexOf('id="sec-standing"'));
    assert.match(emailsPart, /<label for="pf-email">Main address \(optional\)<\/label>/);
    assert.ok(!my.slice(my.indexOf('id="profile-form"'), my.indexOf('</form>', my.indexOf('id="profile-form"'))).includes('pf-email'), 'not in Edit Profile too');
    const profile = read('public/js/my/profile.js');
    const saveMain = profile.slice(profile.indexOf("getElementById('primary-email-form')"));
    assert.ok(/const typed = document\.getElementById\('pf-email'\)\.value\.trim\(\);/.test(saveMain)
        && /if \(typed === String\(currentUser\?\.email \|\| ''\)\) return;/.test(saveMain) && /email: typed \}/.test(saveMain)
        && !/pf-email'\)\.value \|\| undefined/.test(profile), 'an emptied field is sent as empty; an untouched one is not sent');
    assert.ok(!/email:/.test(profile.slice(profile.indexOf("getElementById('profile-form').addEventListener('submit'"), profile.indexOf("getElementById('primary-email-form')"))), 'Edit Profile sends no address');
    console.log('✓ /my says it in words with both buttons, and email is optional');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
