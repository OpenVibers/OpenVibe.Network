'use strict';
const assert = require('node:assert/strict');
const { local } = require('./read-only');
const { createHash, randomUUID } = require('node:crypto');
const { inventory, reconcile } = require('../username-legacy-attestation');

module.exports = async function network(load) {
    const db = globalThis.__ovNetworkTestDb;
    assert.ok(db, 'a migrated in-process test database is mandatory');
    const u = load('./server/identity/usernames');
    const subjects = load('./server/identity/subjects');
    const { createPublicProfiles } = load('./server/profile/public');
    const profiles = () => createPublicProfiles({ db, fetchImpl: async () => new Response(null, { status: 503 }) });
    // The entire synthetic issuance ledger is known before either registration.
    // Do not build an inventory from whichever claims the guard happens to see.
    const issued = ['ProofFirst', 'ProofSecond'].map(name => ({ name, subject: subjects.newUserSubjectId() }));
    const add = ({ name, subject }) => db.prepare(`INSERT INTO users (username, display_name, password_hash, subject_id, is_test, profile_public)
        VALUES (?, ?, 'fixture', ?, 1, 1) RETURNING id, subject_id`).get(name, name, subject);
    const a = await add(issued[0]), b = await add(issued[1]);
    const account = async user => {
        const { subject, username, display_name, identity_version } = await subjects.projection(db, user.subject_id);
        assert.equal(subject.id, user.subject_id);
        return { subject: subject.id, network_id: user.id, username, display_name, identity_version };
    };
    const snapshot = async () => ({ a: await account(a), b: await account(b) });
    const before = await snapshot(), old = before.a.username;
    assert.notEqual(before.a.subject, before.b.subject);
    // Policies are values in this disposable process. No service settings change.
    const off = u.policy({}), p = u.policy({ NETWORK_USERNAME_ENABLED: '1' });
    const initial = await u.resolveLegacyLink(db, old, off);
    assert.equal(initial.subject_id, a.subject_id, 'existing links survive the dark deployment');
    assert.equal(await u.resolveLegacyLink(db, old, p), null, 'opening reuse requires attested history');
    const hash = v => createHash('sha256').update(v).digest('hex');
    const bytes = Buffer.from('openvibe-legacy-links-v1\n' +
        issued.map(({ name, subject }) => hash(name.toLowerCase()) + '\t' + hash(subject) + '\n').join(''));
    await reconcile(db, inventory(bytes, hash(bytes)), true);
    const legacy = { before: await u.resolveLegacyLink(db, old, p) };
    assert.deepEqual(legacy.before, initial);
    assert.deepEqual(legacy.before, { network_id: a.id, subject_id: a.subject_id, current: old, renamed: false, legacy_link: true });
    const request = (user, name) => ({
        actorId: user.id, p, claims: { auth_time: Math.floor(Date.now() / 1000) },
        body: { username: name, subject_id: user.subject_id, identity_version: 1, confirm: true, idempotency_key: randomUUID() },
    });
    const first = request(a, 'ProofChanged');
    await assert.rejects(u.change(db, a.id, { ...first, p: off }), { code: 'username.disabled' });
    const hit = async (svc, who, expected) => {
        let redirect;
        const res = {
            set(key, value) { assert.equal(key, 'Cache-Control'); assert.equal(value, 'no-store'); this.fresh = true; return this; },
            redirect(status, url) { assert.ok(this.fresh); redirect = [status, url]; },
        };
        await svc.subjectHandler({ params: { subject_id: who.subject }, query: {} }, res, err => { throw err || Error('lost subject'); });
        assert.deepEqual(redirect, [302, '/@' + expected]);
        assert.equal((await svc.find(expected)).user.subject_id, who.subject);
    };
    const warm = profiles();
    await hit(warm, before.a, old);
    await u.change(db, a.id, first);
    assert.equal((await u.change(db, a.id, first)).replayed, true);
    const held = await snapshot();
    assert.equal(held.a.username, 'proofchanged');
    assert.equal((await u.lookup(db, old)).renamed, true);
    assert.equal((await u.lookup(db, old)).subject_id, a.subject_id);
    legacy.held = await u.resolveLegacyLink(db, old, p);
    assert.deepEqual(legacy.held, { ...legacy.before, current: held.a.username, renamed: true });
    assert.equal(await subjects.resolveUsername(db, old), null);
    await assert.rejects(u.change(db, b.id, request(b, 'ProofFirst')), { code: 'username.unavailable' });
    await hit(warm, before.a, held.a.username);
    // Simulate passage of the reservation window only in this disposable DB.
    const expired = await db.prepare(`UPDATE username_registry SET expires_at = floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint
        WHERE canonical = ? AND state = 'reserved' AND user_id = ? AND expires_at IS NOT NULL`).run(old, a.id);
    assert.equal(expired.changes, 1);
    assert.equal(await u.lookup(db, old, { p }), null);
    assert.equal(await u.resolveLegacyLink(db, old, p), null);
    assert.equal((await u.resolveLegacyLink(db, old, off)).subject_id, a.subject_id, 'off retains a continuous alias');
    assert.equal((await u.maintenance(db, off)).expired, 0);
    assert.ok(await u.problemWith(db, old, null, off), 'off does not make an elapsed hold available');
    await u.change(db, b.id, request(b, 'ProofFirst'));
    assert.equal((await u.maintenance(db, p)).sent, 1);
    const after = await snapshot();
    assert.equal(after.b.username, old);
    assert.equal(after.a.username, held.a.username);
    assert.ok(after.a.identity_version > held.a.identity_version);
    assert.equal((await subjects.resolveUsername(db, old)).subject.id, b.subject_id);
    legacy.after = await u.resolveLegacyLink(db, old, p);
    assert.equal(legacy.after, null, 'a saved bare link may never select B');
    assert.equal(await u.resolveLegacyLink(db, old, off), null, 'rollback must not resurrect the old link');
    assert.equal((await u.resolveLegacyLink(db, after.a.username, p)).subject_id, a.subject_id);
    for (const svc of [warm, profiles()]) {
        await hit(svc, before.a, after.a.username);
        await hit(svc, before.b, old);
    }
    await local('Network', db, { before, after });
    return { before, held, after, legacy };
};
