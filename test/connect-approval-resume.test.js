'use strict';
// A resumed ask (server/connect/approvals.js, plan 378): with CONNECT_APPROVAL_RESUME on, the same person, caller, app,
// action and input digest asked again while the first ask is fresh gets that ask back instead of a second one:
// pending stays one line, an approval not yet used runs the retry once, a no stays a no. Fresh is the row's own expiry
// and the current TTL, whichever is sooner; a spent approval, another caller or another input asks again. Off by default.
//   node test/connect-approval-resume.test.js
const assert = require('assert');
const crypto = require('crypto');
const { getDb } = require('../server/db/database');
const subjects = require('../server/identity/subjects');
const vault = require('../server/connect/vault');
const callers = require('../server/connect/callers');
const approvals = require('../server/connect/approvals');
const { createGateway } = require('../server/connect/gateway');
const { createFirstParty } = require('../server/connect/first-party');
const { startApp } = require('./helpers/connect-app');

(async () => {
    const quiet = console.log;
    console.log = () => {};
    const db = getDb();
    await db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (10, 'owner', 'x', 'user')`).run();
    const owner = await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = 10').get());
    const config = { secrets: { key: crypto.randomBytes(32).toString('base64') } };

    let failures = 0;
    const check = async (name, fn) => { try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); } };
    const ask = (over = {}) => approvals.request(db, { subject: owner, callerId: 'cal_a', app: 'mail', action: 'mail.send', summary: 'Send to Ann', input: { to: 'ann' }, ...over });
    const pendingCount = async () => (await approvals.list(db, owner, { state: 'pending' })).length;
    const clear = () => db.prepare('DELETE FROM connect_approvals').run();

    const sent = [];
    const app = await startApp((req, res) => {
        if (req.url.startsWith('/send')) sent.push(req.url);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });

    const mailDef = () => ({
        key: 'mail', name: 'Mail', apiHost: app.host,
        auth: { kind: 'token', fields: [{ name: 'default', label: 'Token', where: 'header', header: 'Authorization', scheme: 'Bearer' }] },
        actions: [{ name: 'mail.send', title: 'Send', risk: 'send', description: 'send', input: { type: 'object', properties: { to: { type: 'string', minLength: 1 } }, required: ['to'], additionalProperties: false }, request: { method: 'POST', path: '/send' } }],
    });

    try {
        await check('off by default: the same input asks again', async () => {
            await clear();
            const a = await ask();
            const b = await ask();
            assert.notStrictEqual(a.id, b.id);
            assert.strictEqual(b.resumed, false);
            assert.strictEqual(await pendingCount(), 2);
        });

        await check('a pending ask resumes as the same line, not a second one', async () => {
            await clear();
            const a = await ask({ resume: true });
            const b = await ask({ resume: true });
            assert.strictEqual(a.resumed, false);
            assert.strictEqual(b.id, a.id, 'the same ask');
            assert.strictEqual(b.resumed, true);
            assert.strictEqual(b.expires_at, a.expires_at, 'the freshness window is not extended');
            assert.strictEqual(await pendingCount(), 1, 'the person sees one line');
        });

        await check('two identical asks at once, with no earlier one: one line, and both wait on it', async () => {
            await clear();
            const both = await Promise.all([ask({ resume: true }), ask({ resume: true }), ask({ resume: true })]);
            assert.strictEqual(new Set(both.map((a) => a.id)).size, 1, 'the asks at once are one ask, not one each');
            assert.deepStrictEqual(both.map((a) => a.resumed).sort(), [false, true, true]);
            assert.strictEqual(await pendingCount(), 1, 'the person sees one line, so one yes cannot become two sends');
            const off = await Promise.all([ask(), ask()]);
            assert.notStrictEqual(off[0].id, off[1].id, 'with the switch off, each call still asks on its own');
        });

        await check('another input or another caller is its own ask', async () => {
            await clear();
            const a = await ask({ resume: true });
            const other = await ask({ resume: true, input: { to: 'bob' } });
            const caller = await ask({ resume: true, callerId: 'cal_b' });
            const action = await ask({ resume: true, action: 'mail.delete' });
            assert.strictEqual(new Set([a.id, other.id, caller.id, action.id]).size, 4);
            assert.strictEqual(await pendingCount(), 4);
        });

        await check('an approval resumes once, then the same input asks again', async () => {
            await clear();
            const a = await ask({ resume: true });
            await approvals.decide(db, owner, a.id, 'approve');
            const b = await ask({ resume: true });
            assert.strictEqual(b.id, a.id);
            assert.strictEqual(b.state, 'approved', 'the earlier decision is shown');
            assert.deepStrictEqual(await approvals.wait(db, b.id, { timeoutMs: 0 }), { state: 'approved' });
            assert.deepStrictEqual(await approvals.wait(db, b.id, { timeoutMs: 0 }), { state: 'used' }, 'one approval, one action');
            const c = await ask({ resume: true });
            assert.notStrictEqual(c.id, a.id, 'a spent approval is never resumed');
            assert.strictEqual(c.state, 'pending');
        });

        await check('a no resumes as a no', async () => {
            await clear();
            const a = await ask({ resume: true });
            await approvals.decide(db, owner, a.id, 'deny');
            const b = await ask({ resume: true });
            assert.strictEqual(b.id, a.id);
            assert.strictEqual(b.state, 'denied');
            assert.deepStrictEqual(await approvals.wait(db, b.id, { timeoutMs: 0 }), { state: 'denied' });
            assert.strictEqual(await pendingCount(), 0, 'the person is not asked again');
        });

        await check('past its expiry, or older than the current TTL, an ask is not resumed', async () => {
            await clear();
            const a = await ask({ resume: true });
            await approvals.decide(db, owner, a.id, 'approve');
            await db.prepare('UPDATE connect_approvals SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), a.id);
            const b = await ask({ resume: true });
            assert.notStrictEqual(b.id, a.id, 'an expired approval is not reused');
            // The policy is now 60 s; b was made 10 minutes ago under the old 15 minutes and its own expiry is still ahead.
            await db.prepare('UPDATE connect_approvals SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 600000).toISOString(), b.id);
            const c = await ask({ resume: true, ttlMs: 60000 });
            assert.notStrictEqual(c.id, b.id, 'the current, shorter TTL wins');
            assert.ok(Date.parse(c.expires_at) - Date.now() <= 60000, 'the new ask has the current TTL');
        });

        await check('through the gateway: a retry after the approval runs once, and only once', async () => {
            await clear();
            const caller = await callers.ensurePersonCaller(db, owner, 'The owner');
            await vault.store(db, owner, 'mail', 'default', 'the-token', { config });
            await callers.setGrant(db, caller.id, 'mail', 'write', owner);
            const def = mailDef();
            const gateway = createGateway({ db, config, defs: [def], approvalWaitMs: 100, approvalResume: true, defaultRequestOptions: app.options });
            const call = () => gateway.call({ subject: owner, callerId: caller.id, callerName: 'The owner', actionName: 'mail.send', input: { to: 'ann' } });
            const refused = async () => { try { await call(); } catch (e) { return e.code; } return null; };
            assert.strictEqual(await refused(), 'connect.approval_required', 'the first call waits and gives up');
            const [first] = await approvals.list(db, owner, { state: 'pending' });
            assert.strictEqual(await refused(), 'connect.approval_required', 'a retry before the answer');
            assert.strictEqual(await pendingCount(), 1, 'the retry did not ask again');
            await approvals.decide(db, owner, first.id, 'approve');
            const out = await call();
            assert.strictEqual(out.status, 200, 'the retry runs on the earlier approval');
            assert.strictEqual(sent.length, 1);
            assert.strictEqual(await refused(), 'connect.approval_required', 'the next identical call asks again');
            assert.strictEqual(sent.length, 1, 'one approval sent one message');
            assert.strictEqual(await pendingCount(), 1);
        });

        await check('two identical calls at once on one approval: one runs, the other is told it already ran', async () => {
            await clear();
            sent.length = 0;
            const caller = await callers.ensurePersonCaller(db, owner, 'The owner');
            const gateway = createGateway({ db, config, defs: [mailDef()], approvalWaitMs: 100, approvalResume: true, defaultRequestOptions: app.options });
            const call = () => gateway.call({ subject: owner, callerId: caller.id, callerName: 'The owner', actionName: 'mail.send', input: { to: 'ann' } })
                .then((out) => out.status, (e) => `${e.status} ${e.code}`);
            assert.strictEqual(await call(), '403 connect.approval_required');
            const [first] = await approvals.list(db, owner, { state: 'pending' });
            await approvals.decide(db, owner, first.id, 'approve');
            const both = await Promise.all([call(), call()]);
            assert.strictEqual(sent.length, 1, 'one approval sent one message');
            assert.deepStrictEqual(both.slice().sort(), [200, '409 connect.approval_used'].sort(),
                'the call that lost is not told "not approved", which a caller would retry into a second send');
        });

        await check('an approval decided before this release started (it may have run there) is not resumed', async () => {
            await clear();
            sent.length = 0;
            const caller = await callers.ensurePersonCaller(db, owner, 'The owner');
            // The previous release asked, the person approved, and that release ran it: it never wrote used_at.
            const earlier = await approvals.request(db, { subject: owner, callerId: caller.id, app: 'mail', action: 'mail.send', summary: 'Send', input: { to: 'ann' } });
            await approvals.decide(db, owner, earlier.id, 'approve');
            const before = new Date(Date.now() - 10 * 60000).toISOString();
            await db.prepare('UPDATE connect_approvals SET created_at = ?, decided_at = ? WHERE id = ?').run(before, before, earlier.id);
            const gateway = createGateway({ db, config, defs: [mailDef()], approvalWaitMs: 100, approvalResume: true, defaultRequestOptions: app.options });
            let code = null;
            try { await gateway.call({ subject: owner, callerId: caller.id, callerName: 'The owner', actionName: 'mail.send', input: { to: 'ann' } }); } catch (e) { code = e.code; }
            assert.strictEqual(code, 'connect.approval_required', 'the retry asks the person again');
            assert.strictEqual(sent.length, 0, 'nothing is sent a second time');
            assert.strictEqual(await pendingCount(), 1);
        });

        await check('first party: two identical asks at once on one approval, the second is told it already ran', async () => {
            await clear();
            const fp = createFirstParty({ db, approvals, approvalWaitMs: 100, approvalResume: true });
            const who = { subject: owner, caller: { id: 'cal_fp', name: 'Agent' } };
            assert.strictEqual((await fp.ask(who, 'design', 'delete', { id: 'd1' })).ok, false);
            const [first] = await approvals.list(db, owner, { state: 'pending' });
            await approvals.decide(db, owner, first.id, 'approve');
            const both = await Promise.all([fp.ask(who, 'design', 'delete', { id: 'd1' }), fp.ask(who, 'design', 'delete', { id: 'd1' })]);
            assert.strictEqual(both.filter((x) => x.ok).length, 1, 'one approval, one run');
            const lost = both.find((x) => !x.ok);
            assert.strictEqual(lost.used, true);
            assert.ok(/already ran/.test(lost.error), lost.error);
        });
    } finally {
        await app.stop();
        console.log = quiet;
    }
    console.log(failures ? `\n${failures} failed` : '\nconnect approval resume: all checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
