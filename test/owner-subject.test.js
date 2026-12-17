'use strict';
// Bootstrap, owner eligibility and operator recipients are immutable-subject decisions.
// Every row, session and config value here belongs to this test database.
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const { ownerSubject, isOwner, protectedOwner } = require('../server/auth/owner-guard');
const { verifySession } = require('../server/auth/session');
const { staffClaims } = require('../server/auth/staff-claims');
const { allowed } = require('../server/auth/mfa');
const { operatorUserIds } = require('../server/operator/alerts');
const { createFirstAdmin, ensureAdminUser } = require('../server/setup/admin-account');
const setup = require('../server/setup/routes');
const cli = require('../server/grant-admin');

(async () => {
    const db = await getDb();
    const config = { nodeEnv: 'production', setupToken: 'test-setup-token', admin: { username: 'RIVER', password: 'new-test-password' } };
    const notices = [];
    const log = { log() {}, error() {}, warn: msg => notices.push(msg) };
    const original = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP1';
    const newHolder = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP2';
    delete process.env.OWNER_SUBJECT;
    process.env.OPERATOR_ALERT_USERNAMES = 'river';
    process.env.OWNER_USERNAME = 'oldowner';
    await db.prepare("INSERT INTO users (id, username, role, password_hash, subject_id) VALUES (1, 'river', 'user', 'keep-this', ?)").run(original);
    await ensureAdminUser(db, config, log);
    assert.deepEqual(await db.prepare('SELECT role, password_hash FROM users WHERE id = 1').get(),
        { role: 'user', password_hash: 'keep-this' }, 'startup must never promote or reset an existing account');
    assert.ok(notices.some(s => s.includes('OWNER_SUBJECT')));
    for (const bad of [' x', 'name ', 'anOn42', 'a\u200Bb', 'røot', 'Administrator', 'test\n', 'alice.example', '\u212Aey']) {
        assert.equal(await createFirstAdmin(db, bad, 'pass'), 'invalid');
    }
    process.env.NETWORK_USERNAME_MIN_LENGTH = '7';
    assert.equal(await createFirstAdmin(db, 'Admin', 'pass'), 'invalid');
    delete process.env.NETWORK_USERNAME_MIN_LENGTH;
    await db.prepare("INSERT INTO username_registry (canonical, user_id, state, reserved_at, expires_at) VALUES ('oldriver', 1, 'reserved', ?, ?)").run(Date.now(), Date.now() + 600000);
    assert.equal(await createFirstAdmin(db, 'OldRiver', 'pass'), 'name_unavailable');

    const app = express();
    app.use(express.json(), setup(db, config));
    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
        const call = (name, token = config.setupToken) => fetch('http://127.0.0.1:' + server.address().port + '/admin', {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-setup-token': token },
            body: JSON.stringify({ username: name, password: 'throwaway-test-password' }),
        }).then(r => r.status);
        assert.equal(await call('Admin', ''), 403, 'setup requires authentication before the first admin exists');
        assert.equal(await call('RIVER'), 409);
        assert.deepEqual((await Promise.all([call('Admin'), call('Starter')])).sort(), [200, 409]);
        assert.equal(await call('Another'), 409);
    } finally { server.close(); }
    const admins = await db.prepare("SELECT * FROM users WHERE role = 'admin'").all();
    assert.equal(admins.length, 1);
    const owner = admins[0];
    assert.equal(owner.username, owner.display_name.toLowerCase());
    assert.equal((await db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'bootstrap_admin'").get()).n, 1);
    assert.equal(isOwner(owner), false, 'creation alone does not confer owner access');
    assert.equal(protectedOwner(owner), true, 'fail closed while owner config is absent');
    for (const pin of ['oldowner', '1', 'usr_foo', 'gst_' + owner.subject_id.slice(4), owner.subject_id + ' ']) {
        assert.equal(ownerSubject({ OWNER_SUBJECT: pin }), null);
    }
    process.env.OWNER_SUBJECT = owner.subject_id;
    assert.equal(isOwner(owner), true);
    notices.length = 0;
    await ensureAdminUser(db, config, log);
    assert.deepEqual(notices, []);
    assert.equal((await db.prepare('SELECT password_hash FROM users WHERE id = ?').get(owner.id)).password_hash, owner.password_hash);
    for (const change of [{ is_banned: 1 }, { deleted_at: '2026-01-01' }, { merged_into: 1 }, { is_anon: 1 }, { role: 'user' }]) {
        assert.equal(isOwner({ ...owner, ...change }), false);
        assert.equal(protectedOwner({ ...owner, ...change }), true);
    }

    // Simulate a completed rename and reassignment. A session issued earlier is
    // still associated with the same immutable account, never its old handle.
    const cfg = { jwt: { issuer: 'network.test' } };
    const key = require('node:crypto').randomBytes(32).toString('hex');
    const token = jwt.sign({ sub: String(owner.id), username: owner.username }, key, { issuer: cfg.jwt.issuer, expiresIn: '1h' });
    await db.tx(async () => {
        await db.exec("SELECT set_config('openvibe.username_reuse', pg_current_xact_id()::text, true)"); // synthetic rename only
        await db.prepare("UPDATE username_registry SET canonical = 'freshname' WHERE user_id = ? AND state = 'active'").run(owner.id);
        await db.prepare("UPDATE users SET username = 'freshname', display_name = 'FreshName' WHERE id = ?").run(owner.id);
        await db.prepare("INSERT INTO users (id, username, role, password_hash, subject_id) VALUES (2, ?, 'admin', 'x', ?)").run(owner.username, newHolder);
    });
    const { user } = await verifySession(token, { db, publicKey: key, config: cfg });
    assert.equal(user.username, 'freshname');
    assert.equal(staffClaims(user).is_owner, true);
    const other = await db.prepare('SELECT * FROM users WHERE id = 2').get();
    process.env.OWNER_USERNAME = other.username;
    assert.equal(isOwner({ ...other, is_owner: true }), false);
    assert.equal(staffClaims(other).is_owner, undefined);
    assert.deepEqual(await operatorUserIds(db), [owner.id]);
    process.env.OPERATOR_ALERT_SUBJECTS = [original, original, 'river', 'missing'].join(',');
    assert.deepEqual(await operatorUserIds(db), [1, owner.id]);
    process.env.NETWORK_MFA_KEY = key;
    const pilot = { getSetting: async () => 'pilot' };
    assert.equal(await allowed(pilot, user), true);
    assert.equal(await allowed(pilot, other), false);
    process.env.NETWORK_MFA_PILOT_SUBJECTS = original;
    assert.equal(await allowed(pilot, { subject_id: original }), true);

    assert.equal(await cli.main(['--username', 'river'], { db, log }), 1);
    assert.equal(await cli.main(['--email', 'river@example.test'], { db, log }), 1);
    assert.equal(await cli.main(['--id', '1', '--subject', original], { db, log }), 1);
    await db.prepare('UPDATE users SET is_banned = 1 WHERE id = 1').run();
    assert.deepEqual(await operatorUserIds(db), [owner.id]);
    assert.equal(await cli.main(['--id', '1'], { db, log }), 3);
    await db.prepare('UPDATE users SET is_banned = 0 WHERE id = 1').run();
    const failAudit = { tx: db.tx.bind(db), prepare(sql) {
        if (sql.includes('INSERT INTO audit_log')) throw new Error('simulated audit failure');
        return db.prepare(sql);
    } };
    await assert.rejects(cli.main(['--subject', original], { db: failAudit, log }), /simulated audit failure/);
    assert.equal((await db.prepare('SELECT role FROM users WHERE id = 1').get()).role, 'user');
    assert.equal(await cli.main(['--subject', original], { db, log }), 0);
    assert.equal((await db.prepare('SELECT role FROM users WHERE id = 1').get()).role, 'admin');
    const audit = await db.prepare("SELECT details FROM audit_log WHERE action = 'grant_admin'").get();
    assert.equal(JSON.parse(audit.details).targetSubject, original);
    console.log('owner-subject: all checks passed');
})().catch(err => { console.error(err); process.exit(1); });
