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

        await check('a yes after the expiry is refused, through the API too, and nothing runs on it', async () => {
            await clear();
            const a = await ask();
            const late = new Date(Date.now() - 1000).toISOString();
            await db.prepare('UPDATE connect_approvals SET expires_at = ? WHERE id = ?').run(late, a.id);
            let code = null;
            try { await approvals.decide(db, owner, a.id, 'approve'); } catch (e) { code = `${e.status} ${e.code}`; }
            assert.strictEqual(code, '409 connect.approval_expired', 'the owner cannot approve an expired ask');
            const row = await db.prepare('SELECT state, decided_at FROM connect_approvals WHERE id = ?').get(a.id);
            assert.deepStrictEqual({ ...row }, { state: 'expired', decided_at: null }, 'the ask is expired, not approved');
            assert.deepStrictEqual(await approvals.wait(db, a.id, { timeoutMs: 0 }), { state: 'expired' });
            // The same through POST /api/v1/connect/approvals/:id, what the Apps page and any API caller send.
            const b = await ask();
            await db.prepare('UPDATE connect_approvals SET expires_at = ? WHERE id = ?').run(late, b.id);
            require('../server/async-routes');   // as server/index.js: a rejected handler reaches the error handler
            const express = require('express');
            const http = require('http');
            const { createConnectRoutes } = require('../server/connect/routes');
            const api = express();
            api.use(express.json());
            api.use('/api/v1/connect', createConnectRoutes({ db, config, requireAuth: (req, _res, next) => { req.user = { subject_id: owner }; next(); }, gateway: {} }));
            const s = http.createServer(api);
            await new Promise((r) => s.listen(0, '127.0.0.1', r));
            try {
                const res = await fetch(`http://127.0.0.1:${s.address().port}/api/v1/connect/approvals/${b.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) });
                assert.strictEqual(res.status, 409);
                assert.strictEqual((await res.json()).error, 'connect.approval_expired');
            } finally { await new Promise((r) => s.close(r)); }
            assert.deepStrictEqual(await approvals.wait(db, b.id, { timeoutMs: 0 }), { state: 'expired' });
        });

        await check('an approval written or waited on after its expiry is expired, not run, and stays unspent', async () => {
            await clear();
            // An older release's decide never looked at the expiry: its late yes is in the table as approved.
            const a = await ask();
            const late = new Date(Date.now() - 1000).toISOString();
            await db.prepare("UPDATE connect_approvals SET state = 'approved', expires_at = ?, decided_at = ? WHERE id = ?").run(new Date(Date.now() - 5000).toISOString(), late, a.id);
            assert.deepStrictEqual(await approvals.wait(db, a.id, { timeoutMs: 0 }), { state: 'expired' });
            // A yes in time, but the clock moved on past the expiry before the wait saw it.
            const b = await ask();
            await approvals.decide(db, owner, b.id, 'approve');
            await db.prepare('UPDATE connect_approvals SET expires_at = ? WHERE id = ?').run(late, b.id);
            assert.deepStrictEqual(await approvals.wait(db, b.id, { timeoutMs: 0 }), { state: 'expired' });
            const rows = await db.prepare('SELECT used_at FROM connect_approvals WHERE id IN (?, ?)').all(a.id, b.id);
            assert.deepStrictEqual(rows.map((r) => r.used_at), [null, null], 'neither was spent');
        });

        await check('an erased account resumes nothing and asks nothing: 401, and no line is written', async () => {
            await clear();
            // The account is erased (its tombstone), and an approval it gave, not yet used, was left behind: a call
            // still running when the erasure committed asks again with the same input.
            const at = new Date().toISOString();
            const gone = (await db.prepare(`INSERT INTO users (id, username, password_hash, role, subject_id, deleted_at)
                VALUES (11, 'gone', 'x', 'user', ?, ?) RETURNING subject_id`).get(subjects.newUserSubjectId(), at)).subject_id;
            const first = { id: 'cap_left' };
            await db.prepare(`INSERT INTO connect_approvals (id, subject, caller_id, app, action, summary, input_digest, state, created_at, expires_at, decided_at)
                VALUES ('cap_left', ?, 'cal_a', 'mail', 'mail.send', 'Send to Ann', ?, 'approved', ?, ?, ?)`)
                .run(gone, crypto.createHash('sha256').update(JSON.stringify({ to: 'ann' })).digest('hex'), at, new Date(Date.now() + 600000).toISOString(), at);
            for (const resume of [true, false]) {
                await assert.rejects(ask({ subject: gone, resume }), (e) => e.status === 401 && e.code === 'connect.unauthenticated', `resume ${resume}: refused`);
            }
            const fresh = await db.prepare('SELECT COUNT(*) AS n FROM connect_approvals WHERE subject = ? AND id <> ?').get(gone, first.id);
            assert.strictEqual(Number(fresh.n), 0, 'no new line for an erased account');
            await db.prepare('DELETE FROM connect_approvals WHERE subject = ?').run(gone);
            const again = await ask({ resume: true, input: { to: 'gone-check' } });
            assert.strictEqual(again.resumed, false, 'an open account still asks');
        });

        await check('the used_at migration comes after every migration main has, and reaches a database main already migrated', async () => {
            const fs = require('fs');
            const os = require('os');
            const path = require('path');
            const { createTestDb } = require('openvibe-sdk/testing');
            const { createDb } = require('openvibe-sdk/db');
            const MIGRATIONS = path.join(__dirname, '..', 'migrations');
            const silent = { log() {}, warn() {}, error() {} };
            const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f));
            const own = files.filter((f) => /_connect_approval_used\.sql$/.test(f));
            assert.strictEqual(own.length, 1, 'one migration adds used_at');
            const id = own[0].slice(0, 4);
            // The SDK runner stops the boot on two files with one number, or a pending file below an applied one:
            // main had 0142 when this was merged.
            assert.deepStrictEqual(files.filter((f) => f.slice(0, 4) === id), own, 'no other migration has its number');
            assert.ok(id > '0142', `${own[0]} comes after main's newest migration, 0142_connect_erased_accounts.sql`);
            const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-connect-approval-used-'));
            for (const f of files) if (f.slice(0, 4) < id) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
            const t = await createTestDb({ migrations: before, store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: silent });
            const asOwner = async (fn) => {
                if (!t.directUrl) return fn(t.db);
                const o = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: silent });
                try { return await fn(o); } finally { await o.close(); }
            };
            try {
                // Rows the release before this one wrote: an approval it already ran, and one still waiting.
                const at = new Date().toISOString();
                const later = new Date(Date.now() + 600000).toISOString();
                const ins = `INSERT INTO connect_approvals (id, subject, caller_id, app, action, summary, input_digest, state, created_at, expires_at, decided_at)
                             VALUES (?, 'usr_x', 'cal_x', 'mail', 'mail.send', 'Send', 'd', ?, ?, ?, ?)`;
                await t.db.prepare(ins).run('cap_ran', 'approved', at, later, at);
                await t.db.prepare(ins).run('cap_wait', 'pending', at, later, null);
                const up = await asOwner((d) => d.migrate({ dir: MIGRATIONS, log: silent }));
                assert.ok(up.applied.some((m) => m.id === id && m.name === 'connect_approval_used'), 'the upgrade applies it');
                const rows = await t.db.prepare('SELECT id, used_at FROM connect_approvals ORDER BY id').all();
                assert.deepStrictEqual(rows.map((r) => [r.id, r.used_at]), [['cap_ran', at], ['cap_wait', null]], 'an approval from before counts as spent');
                assert.deepStrictEqual((await asOwner((d) => d.migrate({ dir: MIGRATIONS, log: silent }))).applied, [], 'once');
            } finally { await t.close(); fs.rmSync(before, { recursive: true, force: true }); }
        });
    } finally {
        await app.stop();
        console.log = quiet;
    }
    console.log(failures ? `\n${failures} failed` : '\nconnect approval resume: all checks passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
