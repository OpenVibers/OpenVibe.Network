'use strict';
// Only the person a Connect caller belongs to can revoke it or change its grants (server/connect/callers.js,
// routes.js). Anyone else gets 404 connect.not_found on DELETE /callers/:id and on PUT /callers/:id/grants with any
// level, and the owner's caller row and grants stay exactly as they were. The owner's own calls on the same ids work.
//   node test/connect-caller-owner.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
require('../server/async-routes');   // as server/index.js: an async route's throw reaches the error handler
const express = require('express');
const { getDb } = require('../server/db/database');
const vault = require('../server/connect/vault');
const callers = require('../server/connect/callers');
const { createConnectRoutes } = require('../server/connect/routes');

(async () => {
    const db = getDb();
    const config = { baseUrl: 'https://openvibe.network', secrets: { key: crypto.randomBytes(32).toString('base64') } };
    const A = 'usr_01JAB2C3D4E5F6G7H8J9K0OWNA';
    const B = 'usr_01JAB2C3D4E5F6G7H8J9K0OWNB';

    const api = express();
    api.use(express.json());
    // The session: the test names the person in a header.
    api.use('/api/v1/connect', createConnectRoutes({ db, config, requireAuth: (req, _res, next) => { req.user = { subject_id: req.headers['x-as'] }; next(); }, gateway: { test: async () => ({ ok: true }) } }));
    const server = http.createServer(api);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${server.address().port}/api/v1/connect`;
    const call = async (as, method, path, body) => {
        const res = await fetch(at + path, { method, headers: { 'x-as': as, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, body: await res.json() };
    };

    try {
        // Both have the same app connected; A has three callers: themself, Codes acting for them, and a key.
        await vault.store(db, A, 'linear', 'default', 'lin_api_a', { config });
        await vault.store(db, B, 'linear', 'default', 'lin_api_b', { config });
        const person = await callers.ensurePersonCaller(db, A);
        const codes = await callers.ensureServiceCaller(db, A, 'codes', 'OpenVibe.Codes');
        const made = await call(A, 'POST', '/callers', { name: 'laptop' });
        assert.strictEqual(made.status, 200);
        const key = made.body.caller;
        assert.strictEqual((await call(A, 'PUT', `/callers/${encodeURIComponent(key.id)}/grants`, { app: 'linear', level: 'read' })).status, 200);
        assert.strictEqual((await call(A, 'PUT', `/callers/${encodeURIComponent(person.id)}/grants`, { app: 'linear', level: 'read' })).status, 200);
        const ids = [person.id, codes.id, key.id];

        const snapshot = async () => ({
            callers: await db.prepare('SELECT id, subject, kind, name, token_hash FROM connect_callers WHERE subject = ? ORDER BY id').all(A),
            grants: await db.prepare('SELECT caller_id, app, level, updated_at FROM connect_grants WHERE caller_id IN (?, ?, ?) ORDER BY caller_id, app').all(...ids),
        });
        const before = await snapshot();
        assert.strictEqual(before.callers.length, 3);
        assert.strictEqual(before.grants.length, 2);

        // B, on every one of A's caller ids: revoke, and every level of grant, one at a time and all at once.
        for (const id of ids) {
            const path = `/callers/${encodeURIComponent(id)}`;
            for (const level of ['', null, 'read', 'write', 'admin']) {
                const r = await call(B, 'PUT', `${path}/grants`, { app: 'linear', level });
                assert.deepStrictEqual([r.status, r.body.error], [404, 'connect.not_found'], `B's PUT ${JSON.stringify(level)} on ${id}`);
            }
            const r = await call(B, 'DELETE', path);
            assert.deepStrictEqual([r.status, r.body.error], [404, 'connect.not_found'], `B's DELETE on ${id}`);
            const twice = await Promise.all([call(B, 'DELETE', path), call(B, 'PUT', `${path}/grants`, { app: 'linear', level: 'write' }), call(B, 'DELETE', path)]);
            assert.deepStrictEqual(twice.map((t) => t.status), [404, 404, 404], `B's calls at once on ${id}`);
        }
        // A caller id that names nobody's caller is the same 404.
        assert.strictEqual((await call(B, 'DELETE', '/callers/per_00000000000000000000000000000000')).status, 404);
        assert.deepStrictEqual(await snapshot(), before, "A's callers and grants are unchanged");
        assert.deepStrictEqual((await call(B, 'GET', '/callers')).body.callers, [], 'B made nothing of their own along the way');

        // A's own calls on the same ids still work.
        const w = await call(A, 'PUT', `/callers/${encodeURIComponent(codes.id)}/grants`, { app: 'linear', level: 'write' });
        assert.deepStrictEqual([w.status, w.body.grants], [200, { linear: 'write' }]);
        const off = await call(A, 'PUT', `/callers/${encodeURIComponent(key.id)}/grants`, { app: 'linear', level: '' });
        assert.deepStrictEqual([off.status, off.body.grants], [200, {}]);
        const gone = await Promise.all([call(A, 'DELETE', `/callers/${encodeURIComponent(person.id)}`), call(A, 'DELETE', `/callers/${encodeURIComponent(person.id)}`)]);
        assert.deepStrictEqual(gone.map((g) => g.status).sort(), [200, 404], 'one revoke, sent twice at once, revokes once');
        assert.ok(!(await db.prepare('SELECT 1 AS ok FROM connect_callers WHERE id = ?').get(person.id)), "A's caller is gone");
        assert.ok(!(await db.prepare('SELECT 1 AS ok FROM connect_grants WHERE caller_id = ?').get(person.id)), 'and its grants with it');

        // A caller taken away between the owner check and the write: the write changes nothing and answers 404.
        const late = (await call(A, 'POST', '/callers', { name: 'late' })).body.caller;
        const racing = {
            prepare(sql) {
                const stmt = db.prepare(sql);
                if (!/FROM connect_credentials/.test(sql)) return stmt;
                return { get: async (...args) => { await callers.revokeCaller(db, late.id, A); return stmt.get(...args); } };
            },
        };
        await assert.rejects(callers.setGrant(racing, late.id, 'linear', 'write', A), (e) => e.status === 404 && e.code === 'connect.not_found');
        assert.ok(!(await db.prepare('SELECT 1 AS ok FROM connect_grants WHERE caller_id = ?').get(late.id)), 'no grant for a caller that is gone');
        // No person behind the call is nobody's owner.
        await assert.rejects(callers.revokeCaller(db, key.id, ''), (e) => e.status === 404);
        await assert.rejects(callers.setGrant(db, key.id, 'linear', null, undefined), (e) => e.status === 404);
        assert.ok(await db.prepare('SELECT 1 AS ok FROM connect_callers WHERE id = ?').get(key.id), "A's key is still there");
    } finally { server.close(); }
    console.log("connect callers: only their owner revokes them or changes their grants; anyone else gets 404 and changes nothing");
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
