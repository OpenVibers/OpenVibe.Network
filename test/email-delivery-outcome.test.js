'use strict';
// Plan card 78 (OPS-05): a log row for mail the provider accepted is not proof of delivery. The send keeps
// Resend's message id, and Resend's signed delivered/delayed/bounced reports land on that same row with their
// time and reason. Synthetic only: the provider and its webhook are local stand-ins, no mail leaves the test.
// Review of ff3fc637: (1) a report that lands before the send's row is applied once, never lost or doubled;
// (2) failed/suppressed are outcomes, a later report never undoes a failure, and every failure counts once
// (admin summary, breakdown, open stats); (3) outcome times keep UTC and the admin shows their true age.
// The admin page renders in a zone far from UTC, where a time read as local is hours off.
process.env.TZ = 'America/Los_Angeles';
process.env.RESEND_API_KEY = 'synthetic';
process.env.RESEND_WEBHOOK_SECRET = 'whsec_' + Buffer.from('synthetic-ops05-signing-key').toString('base64');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const https = require('https');
const { EventEmitter } = require('events');
const express = require('express');
const { initDb } = require('../server/db/database');
const { EmailService } = require('../server/notifications/email-service');
const resendWebhook = require('../server/notifications/resend-webhook');
const createAdminRoutes = require('../server/admin/routes');
const { createOpenStats } = require('../server/stats/open');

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
    const report = async (type, emailId, extra = {}, createdAt = '2026-12-21T10:00:05.000Z') => {
        const body = JSON.stringify({ type, created_at: createdAt, data: { email_id: emailId, to: ['ops05-b@example.test'], ...extra } });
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
    assert.equal(b.outcome_at, '2026-12-21T10:00:05.000Z', 'the provider report time is kept, in UTC with its zone');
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

    const count = async (sql, ...args) => Number((await db.prepare(sql).get(...args)).n);
    const rowsFor = (id) => count('SELECT COUNT(*) AS n FROM email_delivery_log WHERE provider_id = ?', id);
    const waiting = (id) => count('SELECT COUNT(*) AS n FROM email_provider_reports WHERE provider_id = ?', id);

    // (1) Early: Resend reports delayed, then delivered, before the send's row exists; a replay follows. The send
    // lands and takes the strongest report, once; nothing waits afterwards, and a later replay changes nothing.
    await report('email.delivery_delayed', 'syn-early', {}, '2026-12-21T10:00:01.000Z');
    await report('email.delivered', 'syn-early', {}, '2026-12-21T10:00:02.000Z');
    await report('email.delivered', 'syn-early', {}, '2026-12-21T10:00:02.000Z');
    assert.equal(await rowsFor('syn-early'), 0, 'a delivered report alone makes no log row');
    replies.push([200, { id: 'syn-early' }]);
    assert.equal(await email._sendEmail({ to: 'ops05-e@example.test', subject: 'E', textBody: 'e', emailType: 'test' }), true);
    let e = await row('ops05-e@example.test');
    assert.equal(e.outcome, 'delivered', 'the early delivered report is not lost');
    assert.equal(e.outcome_at, '2026-12-21T10:00:02.000Z');
    assert.equal(await waiting('syn-early'), 0, 'the report is applied once and no longer waits');
    await report('email.delivery_delayed', 'syn-early');
    e = await row('ops05-e@example.test');
    assert.equal(e.outcome, 'delivered', 'a replayed delayed after the send stays delivered');
    assert.equal(await rowsFor('syn-early'), 1, 'one row for the send');

    // (1) Early bounce, replayed: one stand-in row counts the failure; when the send lands, it replaces the stand-in.
    await report('email.bounced', 'syn-early-bounce', { to: ['ops05-f@example.test'], bounce: { message: 'No such user' } });
    await report('email.bounced', 'syn-early-bounce', { to: ['ops05-f@example.test'], bounce: { message: 'No such user' } });
    assert.equal(await rowsFor('syn-early-bounce'), 1, 'a replayed early bounce is one stand-in row, not two');
    replies.push([200, { id: 'syn-early-bounce' }]);
    assert.equal(await email._sendEmail({ to: 'ops05-f@example.test', subject: 'F', textBody: 'f', emailType: 'test' }), true);
    assert.equal(await rowsFor('syn-early-bounce'), 1, 'the send and its early bounce are one row');
    const f = await db.prepare('SELECT email_type, status, outcome, outcome_reason FROM email_delivery_log WHERE provider_id = ?').get('syn-early-bounce');
    assert.deepEqual([f.email_type, f.status, f.outcome, f.outcome_reason], ['test', 'sent', 'bounced', 'No such user']);
    assert.equal(await waiting('syn-early-bounce'), 0);
    await report('email.bounced', 'syn-early-bounce', { to: ['ops05-f@example.test'], bounce: { message: 'No such user' } });
    assert.equal(await rowsFor('syn-early-bounce'), 1, 'a bounce replayed after the send adds no row');

    // (2) Failure and suppression are outcomes too, and terminal: a later delayed or delivered never undoes them.
    replies.push([200, { id: 'syn-failed' }]);
    await email._sendEmail({ to: 'ops05-g@example.test', subject: 'G', textBody: 'g', emailType: 'test' });
    await report('email.delivery_delayed', 'syn-failed');
    await report('email.failed', 'syn-failed', { failed: { reason: 'reached_daily_quota' } });
    await report('email.delivered', 'syn-failed');
    await report('email.delivery_delayed', 'syn-failed');
    const g = await row('ops05-g@example.test');
    assert.deepEqual([g.outcome, g.outcome_reason], ['failed', 'reached_daily_quota'], 'failed stays failed, not Delayed');
    replies.push([200, { id: 'syn-suppressed' }]);
    await email._sendEmail({ to: 'ops05-h@example.test', subject: 'H', textBody: 'h', emailType: 'test' });
    await report('email.suppressed', 'syn-suppressed', { suppressed: { message: 'on the suppression list', type: 'OnAccountSuppressionList' } });
    await report('email.delivered', 'syn-suppressed');
    assert.equal((await row('ops05-h@example.test')).outcome, 'suppressed', 'suppressed is not Accepted');
    // A complaint after a bounce is the stronger word; a bounce never replaces a complaint.
    await report('email.complained', 'syn-rejected', { to: ['ops05-c@example.test'] });
    await report('email.bounced', 'syn-rejected', { to: ['ops05-c@example.test'], bounce: { message: 'late' } });
    assert.equal((await row('ops05-c@example.test')).outcome, 'complained');
    assert.equal(await rowsFor('syn-rejected'), 1, 'a linked complaint adds no row');

    // (2) Counted once. Rows now: a accepted; b, e delivered; c complained; d failed (422); f bounced; g failed;
    // h suppressed. Accepted-and-not-failed = a, b, e; failed = c, d, f, g, h; total 8.
    const adminApp = express();
    adminApp.use(express.json());
    adminApp.use('/api/admin', createAdminRoutes(db, {}, email, (req, res, next) => { req.user = { id: 77, role: 'admin', username: 'ops05admin' }; next(); }));
    const adminServer = adminApp.listen(0);
    const metrics = await (await fetch(`http://127.0.0.1:${adminServer.address().port}/api/admin/email`)).json();
    adminServer.close();
    const sum = metrics.metrics.summary;
    assert.deepEqual([Number(sum.total), Number(sum.sent), Number(sum.failed), Number(sum.sent_24h), Number(sum.failed_24h)], [8, 3, 5, 3, 5],
        'a bounce, complaint, failure or suppression is a failure, once, and no longer accepted: ' + JSON.stringify(sum));
    const byState = {};
    for (const r of metrics.metrics.by_type) byState[r.status] = (byState[r.status] || 0) + Number(r.count);
    assert.deepEqual(byState, { sent: 1, delivered: 2, complained: 1, failed: 2, bounced: 1, suppressed: 1 }, 'the breakdown shows each row by its reported state');
    const stats = await createOpenStats({ db, fetchImpl: async () => { throw new Error('offline'); }, toolsOf: () => ({ tools: [] }) }).collect(7);
    assert.deepEqual([stats.email.sent, stats.email.failed], [3, 5], 'the open stats count each email once, failures as failed');

    // (3) The admin Email tab, rendered: each state's chip, and true ages from UTC times in a zone far from UTC.
    const core = fs.readFileSync(path.join(__dirname, '../public/js/admin/core.js'), 'utf8');
    const content = fs.readFileSync(path.join(__dirname, '../public/js/admin/content.js'), 'utf8');
    const pick = (src, name) => src.slice(src.indexOf(`function ${name}(`), src.indexOf('\n}\n', src.indexOf(`function ${name}(`)) + 3);
    const el = { innerHTML: '' };
    const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
    const zoneless = (msAgo) => iso(msAgo).slice(0, 19).replace('T', ' ');
    const ui = vm.createContext({
        console, Date, Number, String, Array, Object, JSON, Math, RegExp,
        document: { getElementById: () => el, addEventListener: () => {} },
        adminTableCards: () => {},
        api: async () => ({ ok: true, can_edit: true, email: { enabled: true }, metrics: { summary: {}, by_type: [{ email_type: 'test', status: 'suppressed', count: 1 }], recent: [
            { email_type: 'test', recipient: 'r1@example.test', status: 'sent', outcome: 'bounced', outcome_at: iso(30 * 60000), outcome_reason: 'No such user', created_at: zoneless(2 * 3600000) },
            { email_type: 'test', recipient: 'r2@example.test', status: 'sent', outcome: null, outcome_at: null, created_at: zoneless(5 * 60000) },
            { email_type: 'test', recipient: 'r3@example.test', status: 'sent', outcome: 'failed', outcome_at: zoneless(10 * 60000), created_at: zoneless(15 * 60000) },
        ] } }),
    });
    vm.runInContext(pick(core, 'esc') + '\n' + pick(core, 'timeAgo') + '\n' + content, ui);
    await vm.runInContext('loadEmail()', ui);
    const html = el.innerHTML;
    const tr = (who) => html.slice(html.lastIndexOf('<tr>', html.indexOf(who)), html.indexOf('</tr>', html.indexOf(who)));
    assert.ok(tr('r1@example.test').includes('>Bounced<') && tr('r1@example.test').includes('30m ago') && tr('r1@example.test').includes('2h ago'), 'a bounce reads Bounced, with its true age');
    assert.ok(tr('r1@example.test').includes('No such user'));
    assert.ok(tr('r2@example.test').includes('>Accepted<') && tr('r2@example.test').includes('5m ago'), 'an unreported send reads Accepted, 5 minutes old');
    assert.ok(tr('r3@example.test').includes('>Failed<') && tr('r3@example.test').includes('10m ago'), 'a failure report reads Failed; an older zoneless time still reads as UTC');
    assert.ok(/>Suppressed</.test(html), 'the breakdown names suppressed');

    server.close();
    console.log('email delivery outcome: accepted, delayed, delivered and bounced stay distinct');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
