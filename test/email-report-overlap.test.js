'use strict';
// PostgreSQL overlap test for plan card 78's report merge (server/notifications/resend-webhook.js): a send's
// transaction (its row and its merge) and a Resend report's transaction (keep the report, a stand-in row for a
// failure, the merge) really run on separate pooled connections. Under read committed each misses the other's
// uncommitted row, so without a per-message lock both commit unmerged: the email counts twice (its send beside a
// stand-in failure) or reads Accepted beside a waiting delivered report, until the sweep. Run with PostgreSQL:
// NETWORK_TEST_STORE=pg. Synthetic only: the provider and its webhook are local stand-ins, no mail leaves the test.
process.env.RESEND_API_KEY = 'synthetic';
process.env.RESEND_WEBHOOK_SECRET = 'whsec_' + Buffer.from('synthetic-ops05-overlap-key').toString('base64');
const assert = require('assert');
const crypto = require('crypto');
const https = require('https');
const { EventEmitter } = require('events');
const express = require('express');

const PG = process.env.NETWORK_TEST_STORE === 'pg';

// The provider: each POST /emails answers with the next scripted id.
const replies = [];
https.request = (opts, onRes) => {
    assert.equal(opts.hostname, 'api.resend.com');
    const req = new EventEmitter();
    req.write = () => {};
    req.setTimeout = () => req;   // the sender bounds each provider call (email-service.js); the stand-in answers at once
    req.destroy = () => {};
    req.end = () => setImmediate(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        onRes(res);
        res.emit('data', JSON.stringify({ id: replies.shift() }));
        res.emit('end');
    });
    return req;
};

function sign(body) {
    const id = 'msg_' + crypto.randomBytes(6).toString('hex');
    const ts = String(Math.floor(Date.now() / 1000));
    const key = Buffer.from(process.env.RESEND_WEBHOOK_SECRET.slice(6), 'base64');
    const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
    return { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': 'v1,' + sig, 'content-type': 'application/json' };
}

(async () => {
    if (!PG) {
        console.log('email-report-overlap: skipped on PGlite (set NETWORK_TEST_STORE=pg for the PostgreSQL overlap checks)');
        process.exit(0);
    }
    const { initDb } = require('../server/db/database');
    const { EmailService } = require('../server/notifications/email-service');
    const resendWebhook = require('../server/notifications/resend-webhook');
    const db = await initDb();
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
    const email = new EmailService(db);
    await email.ready;
    assert.ok(email.isEnabled, 'the synthetic provider is configured');

    const app = express();
    app.locals.db = db;
    app.use('/api/webhooks', resendWebhook());
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/webhooks/resend`;
    const report = async (type, emailId, to, extra = {}) => {
        const body = JSON.stringify({ type, created_at: '2026-12-22T10:00:05.000Z', data: { email_id: emailId, to: [to], ...extra } });
        const r = await fetch(base, { method: 'POST', headers: sign(body), body });
        assert.equal(r.status, 200, `${type} is accepted`);
    };
    const count = async (sql, ...args) => Number((await db.prepare(sql).get(...args)).n);
    const rowsFor = (id) => count('SELECT COUNT(*) AS n FROM email_delivery_log WHERE provider_id = ?', id);
    const waiting = (id) => count('SELECT COUNT(*) AS n FROM email_provider_reports WHERE provider_id = ?', id);
    const outcome = async (id) => (await db.prepare("SELECT outcome FROM email_delivery_log WHERE provider_id = ? AND email_type NOT LIKE 'webhook:%'").get(id))?.outcome ?? null;

    // Holds the first side's transaction open at one statement (after it ran, before COMMIT) until the other side
    // either finishes or asks for the message id's lock (then it would wait for this commit, so this one goes on).
    const realPrepare = db.prepare.bind(db);
    let hold = null;
    db.prepare = (sql) => {
        const stmt = realPrepare(sql);
        const wrap = (fn) => async (...args) => {
            if (hold && hold.entered && /pg_advisory_xact_lock/.test(sql)) hold.release();
            const out = await fn(...args);
            if (hold && !hold.entered && hold.at.test(sql)) { hold.entered = true; hold.reached(); await hold.gate; }
            return out;
        };
        return new Proxy(stmt, { get: (t, k) => (['run', 'get', 'all'].includes(k) ? wrap(t[k].bind(t)) : t[k]) });
    };
    async function overlap(at, first, second) {
        let release;
        hold = { at, entered: false };
        hold.gate = new Promise((r) => { release = r; });
        hold.release = release;
        const atPoint = new Promise((r) => { hold.reached = r; });
        const one = first();
        await Promise.race([atPoint, one.then(() => { throw new Error('the first side finished without reaching its hold point'); })]);
        const two = second().finally(release);
        await Promise.all([one, two]);
        hold = null;
    }
    const send = (to) => email._sendEmail({ to, subject: 'overlap', textBody: 'x', emailType: 'test' });

    // Resend bounces the email while the send's transaction commits: its row and merge ran, the report's whole
    // transaction runs before that commit. One row, bounced, nothing waiting.
    replies.push('syn-overlap-bounce');
    await overlap(/DELETE FROM email_provider_reports r WHERE r.provider_id = \?/,
        () => send('ov-a@example.test'),
        () => report('email.bounced', 'syn-overlap-bounce', 'ov-a@example.test', { bounce: { message: 'No such user' } }));
    assert.equal(await rowsFor('syn-overlap-bounce'), 1, 'a bounce landing while the send commits does not count the email twice');
    assert.equal(await outcome('syn-overlap-bounce'), 'bounced');
    assert.equal(await waiting('syn-overlap-bounce'), 0);

    // The same with delivered: the send's row reads Delivered at once, not Accepted until the sweep.
    replies.push('syn-overlap-delivered');
    await overlap(/DELETE FROM email_provider_reports r WHERE r.provider_id = \?/,
        () => send('ov-b@example.test'),
        () => report('email.delivered', 'syn-overlap-delivered', 'ov-b@example.test'));
    assert.equal(await outcome('syn-overlap-delivered'), 'delivered', 'a delivered report landing while the send commits is applied');
    assert.equal(await waiting('syn-overlap-delivered'), 0, 'and does not wait for the sweep');

    // The other way round: the report's transaction holds (after its stand-in row) while the send runs. One row.
    replies.push('syn-overlap-late');
    await overlap(/INSERT INTO email_delivery_log \(email_type, recipient, subject, status, error_message, metadata, provider_id\)/,
        () => report('email.bounced', 'syn-overlap-late', 'ov-c@example.test', { bounce: { message: 'No such user' } }),
        () => send('ov-c@example.test'));
    assert.equal(await rowsFor('syn-overlap-late'), 1, 'a send landing while the bounce commits does not count the email twice');
    assert.equal(await outcome('syn-overlap-late'), 'bounced');
    assert.equal(await waiting('syn-overlap-late'), 0);

    db.prepare = realPrepare;
    assert.equal(await resendWebhook.reconcilePending(db), 0, 'nothing was left for the sweep');
    server.close();
    console.log('email-report-overlap: a send and its report that overlap merge once');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
