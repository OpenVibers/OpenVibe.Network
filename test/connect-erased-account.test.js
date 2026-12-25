'use strict';
// An erased account keeps nothing in Connect (audit 12-24). After a person's account is erased, POST /mcp with a key
// they made answers 401, and the sealed app logins, callers and keys, grants, approvals, standing rules, call log and
// daily counters hold no row for them; another person's are untouched. A call that was already under way writes no row
// back, a service acting for them is refused, a key of a banned or merged account answers 401 too, and an account
// erased before this rule is refused at once and cleaned by migrations/0141_connect_erased_accounts.sql.
//   node test/connect-erased-account.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const { newUserSubjectId } = require('../server/identity/subjects');
const accounts = require('../server/identity/account-data');
const vault = require('../server/connect/vault');
const callers = require('../server/connect/callers');
const approvals = require('../server/connect/approvals');
const { createLimiter } = require('../server/connect/limits');
const { createGateway } = require('../server/connect/gateway');
const { createMcpHandler } = require('../server/connect/mcp');
const { resolveCaller } = require('../server/connect/auth');
const { startApp } = require('./helpers/connect-app');

const TABLES = ['connect_credentials', 'connect_callers', 'connect_approvals', 'connect_rules', 'connect_log', 'connect_usage_daily'];

(async () => {
    const quiet = console.log;
    console.log = () => {};
    const db = await getDb();
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const config = { secrets: { key: crypto.randomBytes(32).toString('base64') }, jwt: { issuer: 'https://openvibe.network' } };
    const now = Date.now();

    const person = async (username, extra = {}) => {
        const subject = newUserSubjectId();
        const cols = ['username', 'password_hash', 'role', 'subject_id', ...Object.keys(extra)];
        const row = await db.prepare(`INSERT INTO users (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING *`)
            .get(username, 'x', 'user', subject, ...Object.values(extra));
        return row;
    };
    const rowsOf = async (subject) => {
        const out = {};
        for (const t of TABLES) out[t] = Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE subject = ?`).get(subject)).n);
        return out;
    };
    const none = Object.fromEntries(TABLES.map((t) => [t, 0]));

    const upstream = await startApp((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"login":"octocat"}'); });
    const def = {
        key: 'testapp', name: 'Test App', apiHost: upstream.host,
        auth: { kind: 'token', fields: [{ name: 'default', label: 'Token', where: 'header', header: 'Authorization', scheme: 'Bearer' }] },
        test: { method: 'GET', path: '/read' },
        actions: [{ name: 'testapp.read', title: 'Read', risk: 'read', description: 'read a thing', input: { type: 'object', properties: {}, required: [], additionalProperties: false }, request: { method: 'GET', path: '/read' } }],
    };
    const limiter = createLimiter();
    const gateway = createGateway({ db, config, defs: [def], limiter, defaultRequestOptions: upstream.options });
    const app = express();
    app.use(express.json());
    app.post('/mcp', createMcpHandler({ db, config, gateway, publicPage: async () => ({ value: {}, noTraining: false }), myTrust: async () => ({}) }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const mcp = async (key, method, params = {}) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
            method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        return { status: res.status, body: await res.text() };
    };
    const serviceToken = (subject) => {
        const t = Math.floor(Date.now() / 1000);
        return serviceAuth.signServiceToken({ iss: config.jwt.issuer, sub: 'svc:codes', actor_type: 'service', aud: ['openvibe.network'], cap: ['network.connect.act'],
            ns: [], on_behalf_of: subject, iat: t, exp: t + 300, jti: `tok_${crypto.randomBytes(12).toString('hex')}` }, keys.privateKey);
    };
    const asService = (subject) => resolveCaller(db, { headers: { authorization: `Bearer ${serviceToken(subject)}` } }, { config, publicKey: keys.publicKey });

    // One person with everything Connect keeps: a login, a key with a grant, a service caller, a rule, an approval, a
    // logged call and its daily counter.
    const connected = async (user) => {
        const subject = user.subject_id;
        await vault.store(db, subject, 'testapp', 'default', `secret-of-${user.username}`, { config });
        const made = await callers.createKeyCaller(db, subject, 'Claude Code');
        await callers.setGrant(db, made.caller.id, 'testapp', 'read', subject);
        assert.ok((await asService(subject)).ok, `${user.username}: a named service acts for an open account`);
        await approvals.setRule(db, subject, 'testapp', 'testapp.send');
        await approvals.request(db, { subject, callerId: made.caller.id, app: 'testapp', action: 'testapp.send', summary: 'send', input: {} });
        const called = await mcp(made.key, 'tools/call', { name: 'testapp.read', arguments: {} });
        assert.strictEqual(called.status, 200, called.body);
        assert.ok(called.body.includes('octocat'), `${user.username}: the granted action runs: ${called.body}`);
        const counts = await rowsOf(subject);
        for (const t of TABLES) assert.ok(counts[t] > 0, `${user.username}: ${t} holds a row before erasure`);
        return { subject, key: made.key, callerId: made.caller.id };
    };

    let failures = 0;
    const check = async (name, fn) => { try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); } };

    try {
        const aliceRow = await person('alice');
        const bobRow = await person('bob');
        const alice = await connected(aliceRow);
        const bob = await connected(bobRow);

        await check('the key lists the granted action while the account is open', async () => {
            const listed = await mcp(alice.key, 'tools/list');
            assert.strictEqual(listed.status, 200);
            assert.ok(listed.body.includes('testapp.read'), listed.body);
        });

        const scheduled = await accounts.scheduleDeletion(db, aliceRow, { auth_time: Math.floor(now / 1000) }, 'alice');
        const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(scheduled.body.deletion_id);
        const erased = await accounts.erase(db, work, { now: Date.parse(work.delete_after) });

        await check('after erasure the old key answers 401 and every Connect row of the person is gone', async () => {
            assert.ok(erased, 'erased');
            assert.ok(erased.connect_credentials >= 1 && erased.connect_callers >= 1 && erased.connect_log >= 1, JSON.stringify(erased));
            for (const method of ['tools/list', 'tools/call']) {
                const res = await mcp(alice.key, method, method === 'tools/call' ? { name: 'testapp.read', arguments: {} } : {});
                assert.strictEqual(res.status, 401, `${method}: ${res.body}`);
            }
            assert.deepStrictEqual(await rowsOf(alice.subject), none);
            const grants = await db.prepare('SELECT COUNT(*) AS n FROM connect_grants WHERE caller_id = ?').get(alice.callerId);
            assert.strictEqual(Number(grants.n), 0, 'the grants went with the caller');
        });

        await check("another person's Connect is untouched", async () => {
            for (const [t, n] of Object.entries(await rowsOf(bob.subject))) assert.ok(n > 0, `bob keeps ${t}`);
            assert.strictEqual((await mcp(bob.key, 'tools/list')).status, 200);
        });

        await check('a call already under way writes nothing back, and no service acts for the erased person', async () => {
            await gateway.writeLog({ subject: alice.subject, callerId: alice.callerId, callerName: 'Claude Code', app: 'testapp', action: 'testapp.read', risk: 'read', ok: true, status: 200 });
            await limiter.record(db, alice.subject, 'testapp');
            await assert.rejects(approvals.request(db, { subject: alice.subject, callerId: alice.callerId, app: 'testapp', action: 'testapp.send', summary: 'send', input: {} }), (e) => e.status === 401);
            assert.strictEqual(await callers.ensureServiceCaller(db, alice.subject, 'codes', 'codes'), null);
            assert.strictEqual(await callers.ensurePersonCaller(db, alice.subject, 'Alice'), null);
            const svc = await asService(alice.subject);
            assert.deepStrictEqual([svc.ok, svc.status], [false, 401]);
            assert.deepStrictEqual(await rowsOf(alice.subject), none);
        });

        await check('a key of a banned or merged account answers 401', async () => {
            const carolRow = await person('carol');
            const daveRow = await person('dave');
            const carol = await connected(carolRow);
            const dave = await connected(daveRow);
            await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(carolRow.id);
            await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(bobRow.id, daveRow.id);
            assert.strictEqual((await mcp(carol.key, 'tools/list')).status, 401);
            assert.strictEqual((await mcp(dave.key, 'tools/list')).status, 401);
            assert.strictEqual((await asService(carol.subject)).status, 401);
            assert.strictEqual((await mcp(bob.key, 'tools/list')).status, 200, 'the account it was merged into keeps its own key');
        });

        await check('an account erased before this rule is refused at once and cleaned by the migration', async () => {
            // Erased by the release before this one: the tombstone is written, and the Connect rows it kept are written
            // here straight to the tables, as that release left them.
            const earlyRow = await person('deleted-early', { deleted_at: new Date(now).toISOString() });
            const subject = earlyRow.subject_id;
            const at = new Date(now).toISOString();
            await vault.store(db, subject, 'testapp', 'default', 'kept-secret', { config });
            const made = await callers.createKeyCaller(db, subject, 'Claude Code');
            await db.prepare("INSERT INTO connect_grants (caller_id, app, level, created_at, updated_at) VALUES (?, 'testapp', 'read', ?, ?)").run(made.caller.id, at, at);
            await approvals.setRule(db, subject, 'testapp', 'testapp.send');
            await db.prepare(`INSERT INTO connect_approvals (id, subject, caller_id, app, action, summary, input_digest, state, created_at, expires_at)
                VALUES ('cap_early', ?, ?, 'testapp', 'testapp.send', 'send', 'x', 'pending', ?, ?)`).run(subject, made.caller.id, at, at);
            await db.prepare(`INSERT INTO connect_log (id, subject, caller_id, caller_name, app, action, risk, ok, created_at)
                VALUES ('clg_early', ?, ?, 'Claude Code', 'testapp', 'testapp.read', 'read', 1, ?)`).run(subject, made.caller.id, at);
            await db.prepare("INSERT INTO connect_usage_daily (subject, app, day, calls) VALUES (?, 'testapp', ?, 3)").run(subject, at.slice(0, 10));
            for (const [t, n] of Object.entries(await rowsOf(subject))) assert.ok(n > 0, `the earlier erasure kept ${t}`);
            const early = { subject, key: made.key };
            assert.strictEqual((await mcp(early.key, 'tools/list')).status, 401);
            await db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0141_connect_erased_accounts.sql'), 'utf8'));
            assert.deepStrictEqual(await rowsOf(early.subject), none);
            for (const [t, n] of Object.entries(await rowsOf(bob.subject))) assert.ok(n > 0, `bob keeps ${t} after the migration`);
        });
    } finally {
        server.close();
        await upstream.stop?.();
    }
    console.log = quiet;
    if (failures) { console.log(`connect erased account: ${failures} failed`); process.exit(1); }
    console.log('connect erased account: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
