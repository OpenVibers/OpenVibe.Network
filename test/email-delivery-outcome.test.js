'use strict';
// Plan card 78 (OPS-05): a log row for mail the provider accepted is not proof of delivery. The send keeps
// Resend's message id, and Resend's signed delivered/delayed/bounced reports land on that same row with their
// time and reason. Synthetic only: the provider and its webhook are local stand-ins, no mail leaves the test.
process.env.RESEND_API_KEY = 'synthetic';
process.env.RESEND_WEBHOOK_SECRET = 'whsec_' + Buffer.from('synthetic-ops05-signing-key').toString('base64');
const assert = require('assert');
const crypto = require('crypto');
const https = require('https');
const { EventEmitter } = require('events');
const express = require('express');
const { initDb } = require('../server/db/database');
const { EmailService } = require('../server/notifications/email-service');
const resendWebhook = require('../server/notifications/resend-webhook');

// The provider: each POST /emails answers with the next scripted reply; every call is counted.
const replies = [];
let calls = 0;
https.request = (opts, onRes) => {
    assert.equal(opts.hostname, 'api.resend.com');
    calls++;
    const req = new EventEmitter();
    req.write = () => {};
    req.end = () => setImmediate(() => {
        const [status, body] = replies.shift();
        const res = new EventEmitter();
        res.statusCode = status;
        onRes(res);
        res.emit('data', JSON.stringify(body));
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
    const report = async (type, emailId, extra = {}) => {
        const body = JSON.stringify({ type, created_at: '2026-12-21T10:00:05.000Z', data: { email_id: emailId, to: ['ops05-b@example.test'], ...extra } });
        const r = await fetch(base, { method: 'POST', headers: sign(body), body });
        assert.equal(r.status, 200, `${type} is accepted`);
    };
    const row = (to) => db.prepare('SELECT status, provider_id, outcome, outcome_at, outcome_reason FROM email_delivery_log WHERE recipient = ? ORDER BY id DESC LIMIT 1').get(to);

    // A form that never reached the provider is not counted at all.
    assert.equal(await email._sendEmail({ to: '', subject: 'x', textBody: 'x' }), false);
    assert.equal(calls, 0, 'no recipient, no provider call');

    // Accepted: the provider took it and has said nothing since, so delivery is unknown.
    replies.push([200, { id: 'syn-accepted' }]);
    assert.equal(await email._sendEmail({ to: 'ops05-a@example.test', subject: 'A', textBody: 'a', emailType: 'test' }), true);
    let a = await row('ops05-a@example.test');
    assert.equal(a.status, 'sent');
    assert.equal(a.provider_id, 'syn-accepted', 'the provider message id is kept');
    assert.equal(a.outcome, null, 'accepted is not delivered');

    // Deferred, then delivered; a late or replayed "delayed" never turns delivered back.
    replies.push([200, { id: 'syn-deferred' }]);
    assert.equal(await email._sendEmail({ to: 'ops05-b@example.test', subject: 'B', textBody: 'b', emailType: 'test' }), true);
    await report('email.delivery_delayed', 'syn-deferred');
    let b = await row('ops05-b@example.test');
    assert.equal(b.outcome, 'delayed');
    assert.equal(b.outcome_at, '2026-12-21 10:00:05', 'the provider report time is kept');
    await report('email.delivered', 'syn-deferred');
    await report('email.delivery_delayed', 'syn-deferred');
    b = await row('ops05-b@example.test');
    assert.equal(b.outcome, 'delivered');

    // Rejected by the mailbox: the reason lands on the send's own row, and the address is suppressed as before.
    replies.push([200, { id: 'syn-rejected' }]);
    assert.equal(await email._sendEmail({ to: 'ops05-c@example.test', subject: 'C', textBody: 'c', emailType: 'test' }), true);
    const before = (await db.prepare('SELECT COUNT(*) AS n FROM email_delivery_log').get()).n;
    await report('email.bounced', 'syn-rejected', { to: ['ops05-c@example.test'], bounce: { message: 'Mailbox does not exist' } });
    const c = await row('ops05-c@example.test');
    assert.equal(c.outcome, 'bounced');
    assert.equal(c.outcome_reason, 'Mailbox does not exist');
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM email_delivery_log').get()).n, before, 'no second, unlinked row');

    // The provider refusing the request (validation) is a failure with no id, never "accepted".
    replies.push([422, { message: 'Invalid `to` field' }]);
    assert.equal(await email._sendEmail({ to: 'ops05-d@example.test', subject: 'D', textBody: 'd', emailType: 'test' }), false);
    const d = await row('ops05-d@example.test');
    assert.equal(d.status, 'failed');
    assert.equal(d.provider_id, null);

    // An unknown outcome never triggers a resend: one provider call per send.
    assert.equal(calls, 4, 'no retries or recovery sends');
    a = await row('ops05-a@example.test');
    assert.equal(a.outcome, null, 'reports for other messages leave it alone');

    server.close();
    console.log('email delivery outcome: accepted, delayed, delivered and bounced stay distinct');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
