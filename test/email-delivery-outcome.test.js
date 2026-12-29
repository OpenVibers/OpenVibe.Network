'use strict';
// Plan card 78 (OPS-05): a log row for mail the provider accepted is not proof of delivery. The send keeps
// Resend's message id, and Resend's signed delivered/delayed/bounced reports land on that same row with their
// time and reason. Synthetic only: the provider and its webhook are local stand-ins, no mail leaves the test.
// Review of ff3fc637: (1) a report that lands before the send's row is applied once, never lost or doubled;
// (2) failed/suppressed are outcomes, a later report never undoes a failure, and every failure counts once
// (admin summary, breakdown, open stats); (3) outcome times keep UTC and the admin shows their true age.
// Review of 4a29a93f: (1) an interrupted merge never counts one email twice (one transaction, a retry, then the
// sweep); (2) the summary's UTC times read their true age, and a late failure is dated by its receipt.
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
require('../server/async-routes');   // as server/index.js: a rejected handler answers 500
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
    req.setTimeout = () => req;   // the sender bounds each provider call (email-service.js); the stand-in answers at once
    req.destroy = () => {};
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

    // Review of 4a29a93f (1): an interrupted merge never leaves one email counted twice. An early bounce makes a
    // stand-in row; the send's row then lands while the merge breaks off (a lost connection, synthetic) before the
    // stand-in is removed. The send's row and its merge are one transaction, retried once; what is still left, the
    // sweep (after each report and on the email timer) finishes.
    const getMetrics = async () => {
        const s2 = adminApp.listen(0);
        try { return (await (await fetch(`http://127.0.0.1:${s2.address().port}/api/admin/email`)).json()).metrics.summary; } finally { s2.close(); }
    };
    const realPrepare = db.prepare.bind(db);
    let cuts = 0;
    db.prepare = (sql) => {
        if (cuts > 0 && /DELETE FROM email_delivery_log w/.test(sql)) { cuts--; throw new Error('connection lost (synthetic)'); }
        return realPrepare(sql);
    };
    const quietly = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };
    const s0 = await getMetrics();
    await report('email.bounced', 'syn-cut', { to: ['ops05-i@example.test'], bounce: { message: 'No such user' } });
    cuts = 1;
    replies.push([200, { id: 'syn-cut' }]);
    assert.equal(await quietly(() => email._sendEmail({ to: 'ops05-i@example.test', subject: 'I', textBody: 'i', emailType: 'test' })), true);
    assert.equal(cuts, 0, 'the merge was interrupted once');
    assert.equal(await rowsFor('syn-cut'), 1, 'an interrupted merge does not leave the send beside its stand-in');
    assert.deepEqual(Object.values(await db.prepare('SELECT email_type, outcome FROM email_delivery_log WHERE provider_id = ?').get('syn-cut')), ['test', 'bounced']);
    assert.equal(await waiting('syn-cut'), 0);
    // Interrupted twice: the send's row is kept on its own; the next sweep merges it.
    await report('email.bounced', 'syn-cut-twice', { to: ['ops05-j@example.test'], bounce: { message: 'No such user' } });
    cuts = 2;
    replies.push([200, { id: 'syn-cut-twice' }]);
    assert.equal(await quietly(() => email._sendEmail({ to: 'ops05-j@example.test', subject: 'J', textBody: 'j', emailType: 'test' })), true);
    assert.equal(await count("SELECT COUNT(*) AS n FROM email_delivery_log WHERE provider_id = ? AND email_type = 'test'", 'syn-cut-twice'), 1, 'the send is never lost from the log');
    assert.equal(await resendWebhook.reconcilePending(db), 1, 'the sweep finishes the one merge left');
    assert.equal(await rowsFor('syn-cut-twice'), 1);
    assert.equal((await db.prepare('SELECT outcome FROM email_delivery_log WHERE provider_id = ?').get('syn-cut-twice')).outcome, 'bounced');
    assert.equal(await waiting('syn-cut-twice'), 0);
    assert.equal(await resendWebhook.reconcilePending(db), 0, 'nothing is left to merge');
    db.prepare = realPrepare;
    const s1 = await getMetrics();
    assert.deepEqual([s1.total - s0.total, s1.failed - s0.failed, s1.sent - s0.sent], [2, 2, 0], 'two bounced emails count twice in all, once each: ' + JSON.stringify([s0, s1]));

    // Review of 4a29a93f (2): a failure reported days after the send is dated by its receipt. Every row is three days
    // old; Resend now reports a bounce for the still-accepted send "a".
    await db.prepare("UPDATE email_delivery_log SET created_at = datetime('now', '-3 day'), outcome_received_at = CASE WHEN outcome_received_at IS NULL THEN NULL ELSE datetime('now', '-3 day') END").run();
    const old = await getMetrics();
    assert.deepEqual([Number(old.failed_24h), Number(old.sent_24h)], [0, 0], 'nothing failed in the last day yet');
    await report('email.bounced', 'syn-accepted', { to: ['ops05-a@example.test'], bounce: { message: 'Mailbox full' } });
    const late = await getMetrics();
    assert.equal(Number(late.failed_24h), 1, 'the late bounce failed in the last 24 hours');
    assert.equal(Number(late.failed), Number(old.failed) + 1);
    const lastFailedAge = Date.now() - Date.parse(String(late.last_failed_at).replace(' ', 'T') + 'Z');
    assert.ok(lastFailedAge >= -5000 && lastFailedAge < 5 * 60000, 'the last failure is the bounce just received, not its 3-day-old send: ' + late.last_failed_at);
    assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(late.last_failed_at), 'the same UTC text as created_at');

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
        api: async () => ({ ok: true, can_edit: true, email: { enabled: true }, metrics: { summary: { last_sent_at: zoneless(5 * 60000), last_failed_at: zoneless(10 * 60000) }, by_type: [{ email_type: 'test', status: 'suppressed', count: 1 }], recent: [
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
    // Review of 4a29a93f (2): the summary's UTC times read their true age too, not "just now".
    assert.ok(html.includes('<strong>Last email sent:</strong> 5m ago'), 'the last send, 5 minutes ago in UTC, reads 5m ago');
    assert.ok(html.includes('<strong>Last failure:</strong> 10m ago'), 'the last failure, 10 minutes ago in UTC, reads 10m ago');

    // Review of a1f7a6c9: keeping the report never stands between a bounce and its suppression. Before the delivery
    // log kept reports, a failed log write was only skipped; now the report's merge and the sweep of other messages
    // run on every report, and a failure there must not leave a bouncing address receiving mail.
    await db.prepare("INSERT INTO users (username, email, email_verified, password_hash) VALUES ('ops05k', 'ops05-k@example.test', 1, 'x')").run();
    const suppressed = async () => (await db.prepare("SELECT email_bounced_at, email_verified FROM users WHERE username = 'ops05k'").get());
    const post = async (type, emailId, extra = {}) => {
        const body = JSON.stringify({ type, created_at: new Date().toISOString(), data: { email_id: emailId, to: ['ops05-k@example.test'], ...extra } });
        return (await fetch(base, { method: 'POST', headers: sign(body), body })).status;
    };
    // (a) The sweep of other messages fails (a statement timeout, synthetic): this bounce is kept, answered 200 and
    // suppresses the address; the email timer's sweep runs again.
    let failAt = /SELECT provider_id FROM \(/;
    db.prepare = (sql) => { if (failAt && failAt.test(sql)) { failAt = null; throw new Error('statement timeout (synthetic)'); } return realPrepare(sql); };
    assert.equal(await quietly(() => post('email.bounced', 'syn-sweep-cut', { bounce: { message: 'No such user' } })), 200, 'a failed sweep of other messages does not fail this report');
    assert.equal(failAt, null, 'the sweep was cut once');
    let k = await suppressed();
    assert.ok(k.email_bounced_at && Number(k.email_verified) === 0, 'the bouncing address is suppressed though the sweep failed');
    assert.equal(await rowsFor('syn-sweep-cut'), 1, 'and the bounce is kept, as one stand-in row');
    // (b) Keeping the report itself fails: the address is suppressed anyway, the answer is 500 so Resend sends the
    // report again, and the retry keeps it once.
    await db.prepare("UPDATE users SET email_bounced_at = NULL, email_verified = 1 WHERE username = 'ops05k'").run();
    failAt = /INSERT INTO email_provider_reports/;
    assert.equal(await quietly(() => post('email.complained', 'syn-keep-cut')), 500, 'a report that could not be kept asks Resend to send it again');
    assert.equal(failAt, null, 'keeping the report was cut once');
    k = await suppressed();
    assert.ok(k.email_bounced_at, 'the complaint suppresses the address though its report was not kept');
    assert.equal(await rowsFor('syn-keep-cut'), 0, 'nothing half-kept');
    assert.equal(await post('email.complained', 'syn-keep-cut'), 200, 'the retry is kept');
    assert.equal(await rowsFor('syn-keep-cut'), 1, 'once');
    db.prepare = realPrepare;

    server.close();
    console.log('email delivery outcome: accepted, delayed, delivered and bounced stay distinct');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
