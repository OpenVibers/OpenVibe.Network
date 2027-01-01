'use strict';
// A deleted account leaves its addresses nowhere in the email log. Erasure went by user_id only, so the log's rows
// that name no account (a reset link sent to the address, a bounce's stand-in row from the Resend webhook) kept the
// address; and a bounce that arrived after erasure found no send row and wrote a new stand-in with the address.
//   node test/erased-account-email-log.test.js
// A mail still waiting on Resend when the account is erased writes its row after the erasure: it keeps no address,
// subject or account either, and no address is left in the provider's reason.
process.env.RESEND_API_KEY = 'synthetic';
process.env.RESEND_WEBHOOK_SECRET = 'whsec_' + Buffer.from('synthetic-erased-log-key').toString('base64');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const express = require('express');

// The provider: each POST /emails waits until the test answers it, picked by its text: reply(word, status, body).
const waiting = [];
https.request = (opts, onRes) => {
    assert.equal(opts.hostname, 'api.resend.com');
    const req = new EventEmitter();
    let payload = '';
    req.write = (chunk) => { payload += chunk; };
    req.setTimeout = () => req;
    req.destroy = () => {};
    req.end = () => waiting.push({ payload, answer: (status, body) => {
        const res = new EventEmitter();
        res.statusCode = status;
        onRes(res);
        res.emit('data', JSON.stringify(body));
        res.emit('end');
    } });
    return req;
};
const answered = async (n) => { while (waiting.length < n) await new Promise((r) => setImmediate(r)); };
const reply = (word, status, body) => {
    const i = waiting.findIndex((w) => w.payload.includes(word));
    assert.ok(i >= 0, `a waiting mail with ${word}`);
    waiting.splice(i, 1)[0].answer(status, body);
};
const { initDb } = require('../server/db/database');
const { newUserSubjectId } = require('../server/identity/subjects');
const accounts = require('../server/identity/account-data');
const resendWebhook = require('../server/notifications/resend-webhook');
const { EmailService } = require('../server/notifications/email-service');

function sign(body) {
    const id = 'msg_' + crypto.randomBytes(6).toString('hex');
    const ts = String(Math.floor(Date.now() / 1000));
    const key = Buffer.from(process.env.RESEND_WEBHOOK_SECRET.slice(6), 'base64');
    const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
    return { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': 'v1,' + sig, 'content-type': 'application/json' };
}

(async () => {
    const quiet = console.log, warn = console.warn;
    console.log = () => {}; console.warn = () => {};
    const db = await initDb();
    const tag = crypto.randomBytes(4).toString('hex');
    const app = express();
    app.locals.db = db;
    app.use('/api/webhooks', resendWebhook());
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const bounce = async (emailId, to, message) => {
        const data = { ...(emailId ? { email_id: emailId } : {}), to: [to], bounce: { type: 'Permanent', ...(message ? { message } : {}) } };
        const body = JSON.stringify({ type: 'email.bounced', created_at: new Date().toISOString(), data });
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/webhooks/resend`, { method: 'POST', headers: sign(body), body });
        assert.equal(r.status, 200);
    };
    const person = async (name, email) => db.prepare(`INSERT INTO users (username, email, password_hash, role, subject_id, email_verified)
        VALUES (?, ?, 'x', 'user', ?, 1) RETURNING *`).get(`${name}_${tag}`, email, newUserSubjectId());
    const card = (user, email, verified) => db.prepare('INSERT INTO account_emails (id, user_id, email, verified, is_primary) VALUES (?, ?, ?, ?, 0)')
        .run(crypto.randomUUID(), user.id, email, verified);
    const logRow = (type, to, userId, providerId = null) => db.prepare(`INSERT INTO email_delivery_log (email_type, recipient, subject, status, user_id, provider_id)
        VALUES (?, ?, 's', 'sent', ?, ?)`).run(type, to, userId, providerId);
    const rowsTo = async (to) => Number((await db.prepare('SELECT COUNT(*) AS n FROM email_delivery_log WHERE LOWER(recipient) = LOWER(?)').get(to)).n);
    const run = async (label, fn) => { await fn(); quiet(`${label} passed`); };
    try {
        const main = `Alice-${tag}@example.test`, work = `alice-work-${tag}@example.test`;
        const shared = `bob-${tag}@example.test`, stranger = `stranger-${tag}@example.test`;
        const alice = await person('alice', main);
        await card(alice, work, 1);
        await card(alice, shared, 0);          // claimed, never verified: Bob's main address
        const bob = await person('bob', shared);
        const sentId = `re_sent_${tag}`;
        await logRow('notification:follow', main, alice.id, sentId);
        await logRow('password_reset', main.toLowerCase(), null);
        await bounce(`re_old_${tag}`, work);   // a bounce for a send the log has no row for: a stand-in
        await logRow('password_reset', shared, null);
        await logRow('test', stranger, null);
        assert.equal(await rowsTo(work), 1, 'the stand-in keeps the address while the account lives');

        const scheduled = await accounts.scheduleDeletion(db, alice, { auth_time: Math.floor(Date.now() / 1000) }, alice.username);
        const due = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(scheduled.body.deletion_id);
        assert.ok(await accounts.erase(db, due, { now: Date.parse(due.delete_after) }), 'erased');

        await run('erasure removes the log rows sent to its addresses, not only those keyed by its id', async () => {
            assert.equal(await rowsTo(main), 0, 'the reset link to the main address');
            assert.equal(await rowsTo(work), 0, "the webhook's stand-in row");
        });
        await run("another live account's address and a stranger's stay", async () => {
            assert.equal(await rowsTo(shared), 1, "Bob's row");
            assert.equal(await rowsTo(stranger), 1);
        });
        await run('a bounce after erasure counts once, with no address', async () => {
            await bounce(sentId, main.toLowerCase());
            assert.equal(await rowsTo(main), 0);
            const standIn = await db.prepare('SELECT recipient, status FROM email_delivery_log WHERE provider_id = ?').all(sentId);
            assert.deepEqual(standIn.map((r) => ({ ...r })), [{ recipient: '', status: 'failed' }]);
        });
        await run('an early bounce for a live account keeps its address', async () => {
            await bounce(`re_early_${tag}`, shared);
            const row = await db.prepare('SELECT recipient FROM email_delivery_log WHERE provider_id = ?').get(`re_early_${tag}`);
            assert.equal(row.recipient, shared);
            assert.ok(bob.id);
        });
        await run("a bounce after erasure keeps no address in the provider's reason", async () => {
            await bounce(`re_gone_${tag}`, work, `550 5.1.1 <${work}>: Recipient address rejected`);
            const row = await db.prepare('SELECT recipient, error_message FROM email_delivery_log WHERE provider_id = ?').get(`re_gone_${tag}`);
            assert.deepEqual({ ...row }, { recipient: '', error_message: '550 5.1.1 <the address>: Recipient address rejected' });
            const report = await db.prepare('SELECT outcome_reason FROM email_provider_reports WHERE provider_id = ?').get(`re_gone_${tag}`);
            assert.equal(report.outcome_reason, '550 5.1.1 <the address>: Recipient address rejected');
            await bounce(null, work, `550 <${work}> unknown`);   // no message id: its own row
            const own = await db.prepare("SELECT recipient, error_message FROM email_delivery_log WHERE provider_id IS NULL AND email_type = 'webhook:email.bounced' ORDER BY id DESC LIMIT 1").get();
            assert.deepEqual({ ...own }, { recipient: '', error_message: '550 <the address> unknown' });
        });

        await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
        const mail = new EmailService(db);
        await mail.ready;
        assert.ok(mail.isEnabled, 'the synthetic provider is configured');
        await run('a mail Resend answers after the erasure writes its row with no address, subject or account', async () => {
            const carolMain = `carol-${tag}@example.test`;
            const carol = await person('carol', carolMain);
            // Resend told of this mail's bounce before its send's row was written (an early report), while Carol lived.
            await bounce(`re_late_note_${tag}`, carolMain, `550 <${carolMain}> gone`);
            const reset = mail.sendPasswordResetEmail({ to: carolMain, username: carol.username, resetUrl: 'https://openvibe.network/reset?t=x' });
            const notice = mail.sendNotificationEmail({ to: carolMain, username: carol.username, subject: `${carol.username}, someone followed you`,
                notification: { id: null, user_id: carol.id, type: 'follow', title: 'Followed', service: 'network' } });
            const failing = mail.sendPasswordResetEmail({ to: carolMain, username: carol.username, resetUrl: 'https://openvibe.network/reset?t=y' });
            const strangerMail = mail.sendPasswordResetEmail({ to: stranger, username: 'x', resetUrl: 'https://openvibe.network/reset?t=z' });
            await answered(4);
            const mark = Number((await db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM email_delivery_log').get()).n);
            const s = await accounts.scheduleDeletion(db, carol, { auth_time: Math.floor(Date.now() / 1000) }, carol.username);
            const d = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(s.body.deletion_id);
            assert.ok(await accounts.erase(db, d, { now: Date.parse(d.delete_after) }), 'Carol erased');
            reply('reset?t=x', 200, { id: `re_late_reset_${tag}` });
            reply('someone followed you', 200, { id: `re_late_note_${tag}` });
            reply('reset?t=y', 503, { message: `upstream down for ${carolMain}` });
            reply('reset?t=z', 200, { id: `re_stranger_${tag}` });
            assert.equal(await reset, true);
            assert.equal(await notice, true);
            assert.equal(await failing, false);
            assert.equal(await strangerMail, true);
            assert.equal(await rowsTo(carolMain), 0, 'no row keeps her address');
            const late = await db.prepare(`SELECT email_type, recipient, subject, user_id, metadata, status, error_message, outcome, outcome_reason FROM email_delivery_log
                WHERE id > ? AND (provider_id IN (?, ?) OR (status = 'failed' AND email_type = 'password_reset')) ORDER BY id`).all(mark, `re_late_reset_${tag}`, `re_late_note_${tag}`);
            assert.deepEqual(late.map((r) => ({ ...r })).sort((x, y) => `${x.email_type}|${x.status}`.localeCompare(`${y.email_type}|${y.status}`)), [
                { email_type: 'notification:follow', recipient: '', subject: null, user_id: null, metadata: null, status: 'sent', error_message: null, outcome: 'bounced', outcome_reason: '550 <the address> gone' },
                { email_type: 'password_reset', recipient: '', subject: null, user_id: null, metadata: null, status: 'failed', error_message: 'Resend API 503: upstream down for the address', outcome: null, outcome_reason: null },
                { email_type: 'password_reset', recipient: '', subject: null, user_id: null, metadata: null, status: 'sent', error_message: null, outcome: null, outcome_reason: null },
            ], 'each still counted once');
            const kept = await db.prepare('SELECT recipient, subject FROM email_delivery_log WHERE provider_id = ?').get(`re_stranger_${tag}`);
            assert.equal(kept.recipient, stranger, 'a mail to an address nobody held keeps it, as before');
        });
        await run("a live person's mail keeps its row as before", async () => {
            const sent = mail.sendNotificationEmail({ to: shared, username: bob.username, subject: 'Hi', notification: { id: null, user_id: bob.id, type: 'follow', title: 'Hi' } });
            await answered(1);
            reply(shared, 200, { id: `re_bob_${tag}` });
            assert.equal(await sent, true);
            const row = await db.prepare('SELECT recipient, subject, user_id FROM email_delivery_log WHERE provider_id = ?').get(`re_bob_${tag}`);
            assert.deepEqual({ ...row }, { recipient: shared, subject: 'Hi', user_id: bob.id });
        });
        quiet('erased account email log passed');
    } finally {
        server.close();
        console.log = quiet; console.warn = warn;
    }
})().catch((e) => { console.error(e); process.exit(1); });
