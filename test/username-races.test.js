'use strict';
// Exercise actual writes, not a mocked repository. PGlite serializes the transactions;
// NETWORK_TEST_STORE=pg exercises them over multiple pool connections.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { getDb } = require('../server/db/database');
const { newUserSubjectId } = require('../server/identity/subjects');
const u = require('../server/identity/usernames');

(async () => {
    const db = await getDb();
    await db.exec('INSERT INTO username_legacy_coverage VALUES (true)'); // only this synthetic installation
    const p = u.policy({ NETWORK_USERNAME_ENABLED: '1' });
    const add = (name, role = 'user') => db.prepare(`INSERT INTO users (username, subject_id, display_name, password_hash, role)
        VALUES (?, ?, ?, 'x', ?) RETURNING *`).get(name.toLowerCase(), newUserSubjectId(), name, role);
    const claims = { iat: Math.floor(Date.now() / 1000), auth_time: Math.floor(Date.now() / 1000) };
    const change = (user, name, { actorId = user.id, mode = 'self', ...extra } = {}) => u.change(db, user.id, {
        actorId, mode, claims, p,
        body: { username: name, subject_id: user.subject_id, identity_version: user.identity_version,
            confirm: true, idempotency_key: randomUUID(), ...extra },
    });
    const race = async (...operations) => {
        const results = await Promise.allSettled(operations);
        const success = results.filter(r => r.status === 'fulfilled');
        const failure = results.filter(r => r.status === 'rejected');
        assert.equal(success.length, 1, JSON.stringify(results.map(r => r.reason?.code || r.status)));
        for (const f of failure) {
            assert.ok(['23505', 'username.unavailable', 'username.stale', 'username.recovery_expired'].includes(f.reason.code), String(f.reason));
        }
        return success[0].value;
    };
    const count = name => db.prepare('SELECT count(*) FROM users WHERE lower(username) = ?').pluck().get(name);

    const a = await add('name_racer_a');
    const b = await add('name_racer_b');
    const winner = await race(change(a, 'RaceDest'), change(b, 'raCedEst'));
    assert.equal(await count('racedest'), 1);
    assert.equal((await u.lookup(db, 'RaceDest')).subject_id, winner.subject_id);
    assert.equal((await u.resolveLegacyLink(db, 'RaceDest', p)).subject_id, winner.subject_id);
    const loser = a.subject_id === winner.subject_id ? b : a;
    assert.equal((await u.status(db, loser.id, { p })).can_change, true);
    assert.equal((await u.historyOf(db, loser.id)).length, 0);
    await race(change(loser, 'SignupRace'), add('signuprace'));
    assert.equal(await count('signuprace'), 1);

    const twoDevices = await add('FirstDevice');
    const current = await race(change(twoDevices, 'OtherDevice'), change(twoDevices, 'ThirdDevice'));
    assert.equal((await u.historyOf(db, twoDevices.id)).length, 1);
    const atVersion = { ...twoDevices, identity_version: current.identity_version };
    await race(change(atVersion, undefined, { mode: 'recover' }), change(atVersion, undefined, { mode: 'recover' }));
    const recovered = await u.status(db, twoDevices.id, { p });
    assert.equal(recovered.username, 'firstdevice');
    assert.equal(recovered.next_change_at, current.next_change_at);

    const retry = await add('RetryDevice');
    const values = await Promise.all([1, 2, 3].map(() => change(retry, 'RetryOnce', { idempotency_key: 'device-retry-key' })));
    assert.equal(values.filter(r => r.replayed).length, 2);
    assert.equal((await u.historyOf(db, retry.id)).length, 1);
    assert.equal(await db.prepare('SELECT count(*) FROM notifications WHERE user_id = ?').pluck().get(retry.id), 1);

    // A moderator may suppress the old redirect while a device attempts recovery.
    // The account lock and version guard require exactly one of the original requests to win.
    const admin = await add('ReviewAdmin', 'admin');
    process.env.OWNER_SUBJECT = admin.subject_id;
    const adminTarget = { ...retry, identity_version: 2 };
    await race(change(adminTarget, undefined, { mode: 'recover' }), change(adminTarget, 'retrydevice', {
        mode: 'protection', actorId: admin.id, protection: 'MODERATION_RESTRICTED',
        reason: 'Requested privacy suppression', suppress_redirect: true,
    }));
    const lock = await u.status(db, retry.id, { p });
    assert.equal(lock.identity_version, 3);
    assert.equal(lock.recovery, null);
    if (lock.username === 'retryonce') assert.equal(await u.lookup(db, 'retrydevice'), null);

    const first = await add('PublicRelease');
    await change(first, 'PostRelease');
    await db.prepare("UPDATE username_registry SET expires_at = 1 WHERE canonical = 'publicrelease'").run();
    await rejectRecovery();
    async function rejectRecovery() {
        await assert.rejects(change({ ...first, identity_version: 2 }, undefined, { mode: 'recover' }), { code: 'username.recovery_expired' });
    }
    const claim = await add('SecondClaim');
    const [won] = await Promise.all([race(change(claim, 'PublicRelease'), add('publicrelease')), u.maintenance(db)]);
    assert.equal((await u.lookup(db, 'publicrelease')).subject_id, won.subject_id);
    assert.equal(await u.resolveLegacyLink(db, 'publicrelease', p), null, 'signup, rename and sweeper race never reset the marker');
    assert.equal(await count('publicrelease'), 1);

    const registered = await add('NameToModerate');
    await race(change(registered, 'NewBrandName'), u.restrict(db, 'newbrandname', {
        actorId: admin.id, claims, body: { identity_version: 1, reason: 'Reserve new brand name', protection: 'SYSTEM_RESERVED', idempotency_key: randomUUID() },
    }));
    assert.equal(await db.prepare(`SELECT count(*) FROM users t LEFT JOIN username_registry r
        ON lower(t.username) = r.canonical AND r.user_id = t.id AND r.state = 'active'
        WHERE t.deleted_at IS NULL AND r.user_id IS NULL`).pluck().get(), 0);
    assert.equal(await db.prepare(`SELECT count(*) FROM username_registry r LEFT JOIN users t
        ON t.id = r.user_id AND lower(t.username) = r.canonical WHERE r.state = 'active' AND t.id IS NULL`).pluck().get(), 0);
    console.log('username-races: registration, retries, recovery, moderation and maintenance preserve one active claim');
    process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
