'use strict';
// A deleted account leaves its addresses nowhere in the email log. Erasure went by user_id only, so the log's rows
// that name no account (a reset link sent to the address, a bounce's stand-in row from the Resend webhook) kept the
// address; and a bounce that arrived after erasure found no send row and wrote a new stand-in with the address.
//   node test/erased-account-email-log.test.js
process.env.RESEND_WEBHOOK_SECRET = 'whsec_' + Buffer.from('synthetic-erased-log-key').toString('base64');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { initDb } = require('../server/db/database');
const { newUserSubjectId } = require('../server/identity/subjects');
const accounts = require('../server/identity/account-data');
const resendWebhook = require('../server/notifications/resend-webhook');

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
    const bounce = async (emailId, to) => {
        const body = JSON.stringify({ type: 'email.bounced', created_at: new Date().toISOString(), data: { email_id: emailId, to: [to], bounce: { type: 'Permanent' } } });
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
        quiet('erased account email log passed');
    } finally {
        server.close();
        console.log = quiet; console.warn = warn;
    }
})().catch((e) => { console.error(e); process.exit(1); });
