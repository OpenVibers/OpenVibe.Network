'use strict';
// One-time confirmations (12-12; openvibe-shared ov-gate.js): GET/PUT/DELETE /api/v1/me/confirmations[/:kind].
// 18+ is the account's own flag (the one OpenVibe.AI reads), anonymous accounts cannot set it; every other kind is a row;
// kinds are checked; a person keeps at most 200; export carries them and account deletion erases them.
//   node --import ./test/helpers/pg-preload.mjs test/me-confirmations.test.js
const assert = require('assert');
const express = require('express');
const { getDb } = require('../server/db/database');
const confirmations = require('../server/identity/confirmations');
const adult = require('../server/identity/adult');

(async () => {
    const db = getDb();
    const quiet = console.log;
    console.log = () => {};
    await db.prepare("INSERT INTO users (id, username, password_hash, email_verified, subject_id) VALUES (81, 'gated', 'x', 1, 'usr_01JGATED000000000000000000'), (82, 'anong', 'x', 1, 'usr_01JGANON000000000000000000')").run();
    console.log = quiet;
    let user = 81;
    const app = express();
    app.locals.db = db;
    app.use(express.json());
    app.use('/api/v1/me/confirmations', confirmations.router({ requireAuth: (req, _res, next) => { req.user = { id: user, is_anon: user === 82 ? 1 : 0 }; next(); } }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, body) => {
        const res = await fetch(base + '/api/v1/me/confirmations' + path, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json() };
    };
    try {
        assert.deepStrictEqual((await call('GET', '')).body, { confirmations: {} });
        assert.strictEqual((await call('PUT', '/flashing', {})).status, 400, 'confirm: true is required');
        assert.strictEqual((await call('PUT', '/Bad Kind', { confirm: true })).status, 400, 'kinds are checked');

        // 18+: the account's own flag, the one AI reads.
        const a = await call('PUT', '/adult', { confirm: true, site: 'openvibe.live' });
        assert.strictEqual(a.status, 200);
        assert.strictEqual((await adult.readByUser(db, 81)).adult, true, 'the same flag as /api/v1/me/adult');
        assert.ok(await db.prepare("SELECT 1 FROM audit_log WHERE user_id = 81 AND action = 'adult.confirmed'").get(), 'audited');

        // Any other kind: a row.
        assert.strictEqual((await call('PUT', '/flashing', { confirm: true, site: 'openvibe.video' })).status, 200);
        assert.strictEqual((await call('PUT', '/quest.rules', { confirm: true, version: 2 })).status, 200);
        const all = (await call('GET', '')).body.confirmations;
        assert.deepStrictEqual(Object.keys(all).sort(), ['adult', 'flashing', 'quest.rules']);
        assert.strictEqual(all['quest.rules'].version, 2);
        assert.ok(Date.parse(all.flashing.confirmed_at) > 0);

        // Withdrawn.
        assert.deepStrictEqual((await call('DELETE', '/flashing')).body, { kind: 'flashing', confirmed: false });
        assert.deepStrictEqual((await call('DELETE', '/adult')).body, { kind: 'adult', confirmed: false });
        assert.deepStrictEqual(Object.keys((await call('GET', '')).body.confirmations), ['quest.rules']);
        assert.strictEqual((await adult.readByUser(db, 81)).adult, false);

        // An anonymous account cannot confirm an age (other kinds are fine).
        user = 82;
        assert.strictEqual((await call('PUT', '/adult', { confirm: true })).status, 403);
        assert.strictEqual((await call('PUT', '/spoilers', { confirm: true })).status, 200);

        // At most 200 kinds a person.
        user = 81;
        for (let i = 0; i < confirmations.MAX_KINDS - 1; i += 1) await db.prepare('INSERT INTO person_confirmations (user_id, kind) VALUES (?, ?)').run(81, `k${i}`);
        assert.strictEqual((await call('PUT', '/one-more', { confirm: true })).status, 409);
        assert.strictEqual((await call('PUT', '/quest.rules', { confirm: true })).status, 200, 'an existing kind can always be confirmed again');
        await db.prepare("DELETE FROM person_confirmations WHERE user_id = 81 AND kind LIKE 'k%'").run();

        // Account data: exported, then erased.
        const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server/identity/account-data.js'), 'utf8');
        // The limited read marks the file cut when it hits the row limit (W3-RIGHTS-02, #1674).
        assert.match(src, /add\('confirmations\.json', \(await rowsFor\('confirmations\.json', 'person_confirmations', 'user_id = \?', \[u\.id\]\)\)\.rows\);/);
        assert.match(src, /await del\('person_confirmations', `user_id IN \$\{inU\}`, userIds, 'confirmations'\);/);
        console.log('me-confirmations: 18+ is the account flag (audited, not for anonymous accounts), other kinds are rows, checked kinds, at most 200, withdrawn, exported and erased');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
