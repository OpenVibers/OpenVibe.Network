'use strict';
// The preload migrates a disposable schema. Only the PostgreSQL lane can
// exercise a waiter on an independent connection; PGlite serializes callbacks.
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { newUserSubjectId } = require('../server/identity/subjects');

const db = globalThis.__ovNetworkTestDb;
// Synthetic writer only: production policy is never read or changed here.
const reuse = t => t.exec("SELECT set_config('openvibe.username_reuse', pg_current_xact_id()::text, true)");
const add = (t, name, subject = newUserSubjectId()) => t.one(`INSERT INTO users (username, subject_id, password_hash)
    VALUES ($1, $2, 'test-only') RETURNING id, subject_id`, [name, subject]);
const marker = (name) => db.value(`SELECT continuous FROM username_legacy_links
    WHERE name_hash = sha256(convert_to($1, 'UTF8'))`, [name]);
const reserve = (name, owner, expiresAt = 1) => db.query(`INSERT INTO username_registry
    (canonical, user_id, state, reserved_at, expires_at) VALUES ($1, $2, 'reserved', 0, $3)`, [name, owner, expiresAt]);

async function signupWaitsBeforeUniqueEntry() {
    const actor = await add(db, 'lock_origin');
    const former = await add(db, 'lock_former');
    await reserve('lock_target', former.id);
    const keys = ['lock_target', 'lock_origin'];

    // The rename holds its complete registry write set; let a signup reach
    // its trigger before finishing the registry swap and the user update.
    const ready = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const rename = db.tx(async (t) => {
        await reuse(t);
        await t.one('SELECT id FROM users WHERE id = $1 ORDER BY id FOR UPDATE', [actor.id]);
        await t.value('SELECT username_lock_names($1::text[])', [keys]);
        await t.many(`SELECT canonical FROM username_registry WHERE canonical = ANY($1::text[])
            ORDER BY canonical FOR UPDATE`, [keys]);
        await t.value('SELECT username_lock_legacy_names($1::text[])', [keys]);
        ready.resolve();
        await finish.promise;
        await t.query(`UPDATE username_registry SET state = 'reserved', reserved_at = 1, expires_at = 9999999999999
            WHERE canonical = 'lock_origin'`);
        await t.query(`UPDATE username_registry SET state = 'active', reserved_at = NULL, expires_at = NULL, user_id = $1
            WHERE canonical = 'lock_target'`, [actor.id]);
        await t.query("UPDATE users SET username = 'lock_target' WHERE id = $1", [actor.id]);
    }, { retries: 0 }).catch((err) => { ready.reject(err); return err; });
    await ready.promise;
    const pid = Promise.withResolvers();
    const signup = db.tx(async (t) => {
        await reuse(t);
        pid.resolve(await t.value('SELECT pg_backend_pid()'));
        return add(t, 'Lock_Target');
    }, { retries: 0 }).catch((err) => { pid.reject(err); return err; });

    try {
        const backend = await pid.promise;
        let event;
        const deadline = Date.now() + 5000;
        do {
            event = await db.value('SELECT wait_event FROM pg_stat_activity WHERE pid = $1', [backend]);
            if (event === 'advisory') break;
            await sleep(25);
        } while (Date.now() < deadline);
        assert.equal(event, 'advisory', 'signup waits before creating a conflicting unique users row');
        assert.deepEqual(await db.tx(t => t.value('SELECT username_lock_names($1::text[], false)',
            [['LOCK_TARGET', 'independent', 'independent']])), ['independent']);
    } finally {
        finish.resolve();
        await Promise.all([rename, signup]);
    }
    assert.equal(await rename, undefined);
    assert.equal((await signup).code, '23505', 'the loser is a normal uniqueness conflict, not a deadlock');
    assert.equal(await db.value("SELECT id FROM users WHERE lower(username) = 'lock_target'"), actor.id);
    assert.equal(await db.value("SELECT user_id FROM username_registry WHERE canonical = 'lock_target'"), actor.id);
    assert.equal(await marker('lock_target'), false, 'no legacy link may cross the ownership change');
}

(async () => {
    const kept = await add(db, 'kept_user');
    assert.equal(await marker('kept_user'), true, 'the winning signup creates its continuity marker');
    const skipped = await db.maybe(`INSERT INTO users (username, subject_id, password_hash) VALUES
        ('never_claimed', $1, 'test-only') ON CONFLICT DO NOTHING RETURNING id`, [kept.subject_id]);
    assert.ok(!skipped);
    assert.equal(await db.value("SELECT count(*) FROM username_registry WHERE canonical = 'never_claimed'"), 0);
    assert.equal(await marker('never_claimed'), null, 'a users conflict must not burn or reserve another spelling');
    assert.deepEqual((await db.value('SELECT username_lock_names($1::text[], false)',
        [['KEPT_USER', null, 'kept_user', 'absent']])).sort(), ['absent', 'kept_user']);

    const other = await add(db, 'other_user');
    await reserve('dark_expired', kept.id);
    // Legacy/raw writers do not opt in. A nonowner can't take the held
    // spelling, edit its ownership in place, or free it through the sweeper.
    await assert.rejects(add(db, 'Dark_Expired'), { code: '23505' });
    await assert.rejects(db.query("UPDATE username_registry SET user_id = $1 WHERE canonical = 'dark_expired'",
        [other.id]), { code: '23505' });
    await assert.rejects(db.query("UPDATE username_registry SET canonical = 'dark_detached' WHERE canonical = 'dark_expired'"),
        { code: '23505' });
    assert.equal(await db.exec("DELETE FROM username_registry WHERE canonical = 'dark_expired'"), 0);
    assert.deepEqual(await db.one("SELECT state, user_id, expires_at FROM username_registry WHERE canonical = 'dark_expired'"),
        { state: 'reserved', user_id: kept.id, expires_at: 1 });
    await add(db, 'dark_fresh'); // signup for a never-issued name stays open

    // Explicit ON in one synthetic transaction can expire a hold. An old
    // negative marker still keeps the now-vacant name unclaimable when OFF.
    const [backend, oldOptIn] = await db.tx(async t => {
        await reuse(t);
        assert.equal(await t.value('SELECT username_reuse_allowed()'), true);
        assert.equal(await t.exec("DELETE FROM username_registry WHERE canonical = 'dark_expired'"), 1);
        return [await t.value('SELECT pg_backend_pid()'), await t.value('SELECT pg_current_xact_id()::text')];
    });
    await db.tx(async t => {
        assert.equal(await t.value('SELECT pg_backend_pid()'), backend, 'same backend after commit');
        assert.equal(await t.value('SELECT username_reuse_allowed()'), false);
        assert.notEqual(await t.value('SELECT pg_current_xact_id()::text'), oldOptIn);
        await t.value("SELECT set_config('openvibe.username_reuse', $1, true)", [oldOptIn]);
        assert.equal(await t.value('SELECT username_reuse_allowed()'), false, 'stale opt-in cannot leak across transactions');
    });
    await assert.rejects(add(db, 'Dark_Expired'), { code: '23505' });
    await assert.rejects(reserve('dark_expired', other.id), { code: '23505' });
    assert.equal(await db.value("SELECT count(*) FROM users WHERE lower(username) = 'dark_expired'"), 0);
    await assert.rejects(db.tx(async t => {
        await reuse(t);
        await add(t, 'dark_expired');
        throw new Error('fixture rollback');
    }), /fixture rollback/);
    assert.equal(await db.value('SELECT username_reuse_allowed()'), false);
    await assert.rejects(add(db, 'dark_expired'), { code: '23505' });
    await db.tx(async t => { await reuse(t); await add(t, 'dark_expired'); });
    assert.equal(await marker('dark_expired'), false, 'allowed reuse still cannot retarget an old link');
    await reserve('kept_expiry_one', kept.id);
    await reserve('kept_expiry_two', kept.id);
    await reserve('other_expiry', other.id);
    await reserve('not_expired', other.id, 9999999999999);
    const names = ['other_expiry', 'kept_expiry_two', 'kept_expiry_one'];
    await db.tx(async (t) => {
        await reuse(t);
        await t.value('SELECT username_lock_names($1::text[])', [names]);
        await t.many(`SELECT canonical FROM username_registry WHERE canonical = ANY($1::text[])
            ORDER BY canonical FOR UPDATE`, [names]);
        await t.value('SELECT username_lock_legacy_names($1::text[])', [names]);
        await t.query('DELETE FROM username_registry WHERE canonical = ANY($1::text[])', [names]);
    });
    assert.deepEqual(await db.many("SELECT user_id FROM username_pending WHERE kind = 'reservation_expired' ORDER BY user_id"),
        [{ user_id: kept.id }, { user_id: other.id }]);
    assert.equal(await marker('kept_expiry_one'), false);
    assert.equal(await marker('kept_expiry_two'), false);
    assert.equal(await marker('other_expiry'), false);

    await reserve('kept_old', kept.id, 9999999999999);
    await db.query('DELETE FROM users WHERE id = $1', [kept.id]);
    for (const canonical of ['kept_user', 'kept_old']) {
        assert.deepEqual(await db.one(`SELECT user_id, state, protection, suppress_redirect FROM username_registry
            WHERE canonical = $1`, [canonical]), { user_id: null, state: 'restricted', protection: 'MODERATION_RESTRICTED', suppress_redirect: true });
        assert.equal(await marker(canonical), false, 'erasure never restores continuity');
        await assert.rejects(add(db, canonical), { code: '23505' });
    }
    assert.equal(await db.value('SELECT count(*) FROM username_pending WHERE user_id = $1', [kept.id]), 0);
    assert.equal(await db.value("SELECT count(*) FROM username_registry WHERE canonical = 'not_expired'"), 1);
    if (process.env.NETWORK_TEST_STORE === 'pg') await signupWaitsBeforeUniqueEntry();
    console.log('username-lock-order: claim ordering, OFF hold protection, local ON/reset, and sticky denial');
    process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
