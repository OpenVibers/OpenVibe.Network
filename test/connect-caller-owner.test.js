'use strict';
// A person's Connect callers answer only to that person (audit 12-24, server/connect/callers.js):
// - DELETE /api/v1/connect/callers/:id and PUT /callers/:id/grants with someone else's caller id (their per_ person
//   caller or their svc_ service caller, both derived from the subject) answer 404, and that person's connect_callers
//   and connect_grants rows stay exactly as they were, also for OpenVibe's own apps and for an app both have connected;
// - the same calls by the owner still set, clear and revoke;
// - a call without a subject, or a grant and a revoke of the same caller at once, never writes a grant to a caller
//   that is not there.
//   node test/connect-caller-owner.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
require('../server/async-routes');   // as server/index.js: a route's thrown error reaches the router's error handler
const { getDb } = require('../server/db/database');
const callers = require('../server/connect/callers');
const vault = require('../server/connect/vault');
const { createConnectRoutes } = require('../server/connect/routes');

(async () => {
    const db = getDb();
    const config = { jwt: { issuer: 'https://openvibe.network' }, secrets: { key: crypto.randomBytes(32).toString('base64') } };
    const A = 'usr_01JAB2C3D4E5F6G7H8J9K0OWNA';
    const B = 'usr_01JAB2C3D4E5F6G7H8J9K0OWNB';

    // Both have GitHub connected: B's own credential must not open A's callers.
    await vault.store(db, A, 'github', 'default', 'ghp_owner_a_token', { config });
    await vault.store(db, B, 'github', 'default', 'ghp_owner_b_token', { config });
    const personA = await callers.ensurePersonCaller(db, A);
    const codesA = await callers.ensureServiceCaller(db, A, 'codes', 'OpenVibe Codes');
    const actorA = await callers.ensureServiceCaller(db, A, 'actor', 'OpenVibe Actor');
    assert.match(personA.id, /^per_/);
    assert.match(codesA.id, /^svc_codes_/);
    await callers.setGrant(db, personA.id, 'github', 'read', A);
    await callers.setGrant(db, codesA.id, 'design', 'read', A);
    await callers.setGrant(db, codesA.id, 'github', 'read', A);
    await callers.setGrant(db, actorA.id, 'design', 'read', A);

    const rowsOf = async (subject) => ({
        callers: await db.prepare('SELECT id, subject, kind, name, created_at, revoked_at FROM connect_callers WHERE subject = ? ORDER BY id').all(subject),
        grants: await db.prepare(`SELECT g.caller_id, g.app, g.level, g.created_at, g.updated_at FROM connect_grants g
                                   JOIN connect_callers c ON c.id = g.caller_id WHERE c.subject = ? ORDER BY g.caller_id, g.app`).all(subject),
    });

    // The real routes; the session names whoever the x-test-subject header says.
    const api = express();
    api.use(express.json());
    api.use('/api/v1/connect', createConnectRoutes({
        db, config, gateway: { test: async () => ({ ok: true }) },
        requireAuth: (req, _res, next) => { req.user = { subject_id: req.headers['x-test-subject'] }; next(); },
    }));
    const server = http.createServer(api);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${server.address().port}/api/v1/connect`;
    const call = async (who, method, path, body) => {
        const res = await fetch(at + path, { method, headers: { 'content-type': 'application/json', 'x-test-subject': who }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json() };
    };

    let failures = 0;
    const check = async (name, fn) => { try { await fn(); console.log('  ✓', name); } catch (e) { failures++; console.log('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 6).join('\n      ')); } };

    try {
        await check("someone else's caller ids answer 404, and nothing of the owner's changes", async () => {
            const before = await rowsOf(A);
            assert.strictEqual(before.callers.length, 3);
            assert.strictEqual(before.grants.length, 4);
            for (const id of [personA.id, codesA.id, actorA.id]) {
                const tries = [
                    ['PUT', `/callers/${encodeURIComponent(id)}/grants`, { app: 'github', level: 'write' }],
                    ['PUT', `/callers/${encodeURIComponent(id)}/grants`, { app: 'design', level: 'write' }],
                    ['PUT', `/callers/${encodeURIComponent(id)}/grants`, { app: 'vision', level: 'read' }],
                    ['PUT', `/callers/${encodeURIComponent(id)}/grants`, { app: 'github', level: null }],
                    ['PUT', `/callers/${encodeURIComponent(id)}/grants`, { app: 'design', level: '' }],
                    ['DELETE', `/callers/${encodeURIComponent(id)}`],
                ];
                for (const [method, path, body] of tries) {
                    const out = await call(B, method, path, body);
                    assert.deepStrictEqual([out.status, out.body.error], [404, 'connect.not_found'], `${method} ${path} ${JSON.stringify(body || {})} by B`);
                }
            }
            assert.deepStrictEqual(await rowsOf(A), before, "A's callers and grants are exactly as they were");
            assert.deepStrictEqual((await call(B, 'GET', '/callers')).body.callers, [], 'B has no callers of its own');
        });

        await check('a caller id that is no one\'s answers 404 too, and no grant row appears', async () => {
            const out = await call(A, 'PUT', '/callers/per_nobody/grants', { app: 'design', level: 'read' });
            assert.strictEqual(out.status, 404);
            assert.strictEqual((await call(A, 'DELETE', '/callers/per_nobody')).status, 404);
            assert.strictEqual(await db.prepare("SELECT 1 AS ok FROM connect_grants WHERE caller_id = 'per_nobody'").get() || null, null);
        });

        await check('no subject is no one: the module refuses before any write', async () => {
            const before = await rowsOf(A);
            await assert.rejects(callers.setGrant(db, codesA.id, 'design', 'write'), (e) => e.status === 404);
            await assert.rejects(callers.setGrant(db, codesA.id, 'design', null, ''), (e) => e.status === 404);
            await assert.rejects(callers.revokeCaller(db, codesA.id), (e) => e.status === 404);
            assert.deepStrictEqual(await rowsOf(A), before);
        });

        await check('the owner still sets, clears and revokes', async () => {
            let out = await call(A, 'PUT', `/callers/${codesA.id}/grants`, { app: 'design', level: 'write' });
            assert.deepStrictEqual([out.status, out.body.grants], [200, { design: 'write', github: 'read' }]);
            out = await call(A, 'PUT', `/callers/${codesA.id}/grants`, { app: 'github', level: null });
            assert.deepStrictEqual([out.status, out.body.grants], [200, {}]);
            assert.strictEqual(await callers.grantOf(db, codesA.id, 'github'), null);
            out = await call(A, 'PUT', `/callers/${personA.id}/grants`, { app: 'github', level: 'write' });
            assert.deepStrictEqual([out.status, out.body.grants], [200, { github: 'write' }]);
            out = await call(A, 'DELETE', `/callers/${codesA.id}`);
            assert.deepStrictEqual([out.status, out.body], [200, { revoked: true }]);
            assert.strictEqual(await db.prepare('SELECT 1 AS ok FROM connect_callers WHERE id = ?').get(codesA.id) || null, null);
            assert.deepStrictEqual(await callers.grantsOf(db, codesA.id), {}, 'its grants went with it');
            assert.strictEqual((await call(A, 'DELETE', `/callers/${codesA.id}`)).status, 404, 'a second revoke finds nothing');
        });

        await check('a grant and a revoke of the same caller at once leave no grant behind', async () => {
            const key = await callers.createKeyCaller(db, A, 'laptop');
            const id = key.caller.id;
            const [put, del] = await Promise.all([
                call(A, 'PUT', `/callers/${id}/grants`, { app: 'design', level: 'write' }),
                call(A, 'DELETE', `/callers/${id}`),
            ]);
            assert.strictEqual(del.status, 200);
            assert.ok([200, 404].includes(put.status), `the grant answers 200 or 404, not ${put.status}`);
            assert.deepStrictEqual(await callers.grantsOf(db, id), {});
            const late = await call(A, 'PUT', `/callers/${id}/grants`, { app: 'design', level: 'write' });
            assert.strictEqual(late.status, 404, 'a grant after the revoke finds nothing');
            assert.deepStrictEqual(await callers.grantsOf(db, id), {});
        });
    } finally {
        server.close();
    }
    if (failures) { console.log(`connect-caller-owner: ${failures} failed`); process.exit(1); }
    console.log("connect-caller-owner: a caller and its grants change only for their own person");
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
