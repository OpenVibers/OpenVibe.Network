'use strict';
// PUT /api/admin/users/:id/ban (server/admin/routes.js): any admin bans a member, and that ends their tokens; only the
// owner lifts a network-wide ban or bans an admin (the owner, 2026-11-13; the same rule as the role route and Live's
// site-wide unban). The owner is read again inside the locked transaction, so an owner demoted while the request
// waited is refused.
//   node test/admin-ban-owner.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;

    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    process.env.OWNER_SUBJECT = OWNER;
    const sub = (c) => `usr_01JAB2C3D4E5F6G7H8J9K0MNP${c}`;
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, role) VALUES (1, 'alex', 'x', ?, 'admin')").run(OWNER);
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, role) VALUES (2, 'sam', 'x', ?, 'admin')").run(sub('B'));
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, role) VALUES (3, 'rob', 'x', ?, 'user')").run(sub('C'));
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, role) VALUES (4, 'kim', 'x', ?, 'admin')").run(sub('D'));
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, role) VALUES (5, 'lee', 'x', ?, 'user')").run(sub('E'));

    const notified = [];
    const notifications = { create: async (n) => { notified.push(n); return { id: notified.length }; } };
    const createAdminRoutes = require('../server/admin/routes');
    let actor = null;   // the users row the request runs as
    const app = express();
    app.use(express.json());
    app.use('/api/admin', createAdminRoutes(db, notifications, {}, (req, res, next) => { req.user = actor; next(); }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/admin`;
    const as = async (id) => { actor = await db.prepare('SELECT * FROM users WHERE id = ?').get(id); };
    const ban = (id, body) => fetch(`${base}/users/${id}/ban`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
        .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
    const row = (id) => db.prepare('SELECT is_banned, ban_reason, token_valid_after FROM users WHERE id = ?').get(id);

    let failures = 0;
    const check = async (name, fn) => { try { await fn(); log('  ✓', name); } catch (e) { failures++; log('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 6).join('\n      ')); } };

    try {
        await check('an admin bans a member, and the member\'s tokens end', async () => {
            await as(2);
            const r = await ban(3, { banned: true, reason: 'spam' });
            assert.strictEqual(r.status, 200, JSON.stringify(r.body));
            const u = await row(3);
            assert.strictEqual(Number(u.is_banned), 1);
            assert.ok(u.token_valid_after, 'token_valid_after is set');
            assert.strictEqual(notified.length, 1);
        });
        await check('only the owner lifts a network-wide ban', async () => {
            await as(2);
            const r = await ban(3, { banned: false });
            assert.strictEqual(r.status, 403, JSON.stringify(r.body));
            assert.strictEqual(r.body.code, 'owner_only');
            assert.strictEqual(Number((await row(3)).is_banned), 1, 'the ban stays');
            const audit = await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user_unban'").get();
            assert.strictEqual(Number(audit.n), 0, 'nothing is recorded as lifted');
        });
        await check('only the owner bans an admin, and the admin stays signed in', async () => {
            await as(2);
            const before = await row(4);
            const r = await ban(4, { banned: true, reason: 'x' });
            assert.strictEqual(r.status, 403, JSON.stringify(r.body));
            const after = await row(4);
            assert.strictEqual(Number(after.is_banned), 0);
            assert.deepStrictEqual(after.token_valid_after, before.token_valid_after, 'their tokens are untouched');
            assert.strictEqual(notified.length, 1, 'no ban notice is sent');
        });
        await check('an owner demoted while the request waited is refused', async () => {
            await as(1);   // the request carries the owner as they were
            await db.prepare("UPDATE users SET role = 'user' WHERE id = 1").run();
            try {
                assert.strictEqual((await ban(3, { banned: false })).status, 403);
                assert.strictEqual(Number((await row(3)).is_banned), 1);
            } finally {
                await db.prepare("UPDATE users SET role = 'admin' WHERE id = 1").run();
            }
        });
        await check('the owner lifts a ban and bans an admin', async () => {
            await as(1);
            let r = await ban(3, { banned: false });
            assert.strictEqual(r.status, 200, JSON.stringify(r.body));
            assert.strictEqual(Number((await row(3)).is_banned), 0);
            r = await ban(4, { banned: true, reason: 'x' });
            assert.strictEqual(r.status, 200, JSON.stringify(r.body));
            assert.strictEqual(Number((await row(4)).is_banned), 1);
            assert.ok((await row(4)).token_valid_after);
        });
        await check('the owner\'s own account is still not banned, and an unknown id is 404', async () => {
            await as(2);
            assert.strictEqual((await ban(1, { banned: true })).status, 403);
            assert.strictEqual((await ban(999, { banned: true })).status, 404);
            await as(1);
            assert.strictEqual((await ban(999, { banned: false })).status, 404);
        });
    } finally {
        server.close();
    }
    if (failures) { console.error(`admin ban owner: ${failures} failed`); process.exit(1); }
    console.log('admin ban owner: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
