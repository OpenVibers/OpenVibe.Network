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
    const add = (name, role = 'user', dbHandle = db) => dbHandle.prepare(`INSERT INTO users (username, subject_id, display_name, password_hash, role)
        VALUES (?, ?, ?, 'x', ?) RETURNING *`).get(name.toLowerCase(), newUserSubjectId(), name, role);
    const signup = name => db.tx(async t => {
        await u.setReuse(t, p);
        return add(name, 'user', t);
    }, { retries: 1 });
    const claims = { iat: Math.floor(Date.now() / 1000), auth_time: Math.floor(Date.now() / 1000) };
    const change = (user, name, { actorId = user.id, mode = 'self', policy = p, ...extra } = {}) => u.change(db, user.id, {
        actorId, mode, claims, p: policy,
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
    const [won] = await Promise.all([race(change(claim, 'PublicRelease'), signup('publicrelease')), u.maintenance(db, p)]);
    assert.equal((await u.lookup(db, 'publicrelease')).subject_id, won.subject_id);
    assert.equal(await u.resolveLegacyLink(db, 'publicrelease', p), null, 'signup, rename and sweeper race never reset the marker');
    assert.equal(await count('publicrelease'), 1);
    const off = u.policy({});
    assert.equal(await u.resolveLegacyLink(db, 'publicrelease', off), null, 'rollback never restores a reused link');

    // One disposable 20-way mix on the same expired claim, including the raw
    // signup trigger and the real rename transaction. Never tolerate a 40P01 or
    // a second winner. The retry budget is tested separately below.
    const earlier = await add('ParallelRelease');
    await change(earlier, 'ParallelFormer');
    await db.prepare('UPDATE username_registry SET expires_at = 1 WHERE canonical = ?').run('parallelrelease');
    assert.ok(await u.problemWith(db, 'ParallelRelease', null, off), 'an elapsed hold stays reserved while off');
    assert.equal(await u.problemWith(db, 'ParallelRelease', null, p), null, 'on releases elapsed holds');
    const contenders = [];
    for (let i = 0; i < 10; i++) contenders.push(await add('ParallelClaim' + i));
    const claimed = await race(...contenders.flatMap(person => [change(person, 'ParallelRelease'), signup('parallelrelease')]));
    assert.equal(await count('parallelrelease'), 1);
    assert.equal((await u.lookup(db, 'parallelrelease')).subject_id, claimed.subject_id);
    assert.equal(await u.resolveLegacyLink(db, 'parallelrelease', off), null);
    assert.equal(await u.resolveLegacyLink(db, 'parallelrelease', p), null);

    // OFF is enforced by the DB even for a raw/N-1 signup or sweeper.
    const once = await add('EarlierHold');
    await change(once, 'EarlierHolder');
    await db.prepare('UPDATE username_registry SET expires_at = 1 WHERE canonical = ?').run('earlierhold');
    assert.equal(await u.problemWith(db, 'EarlierHold', once.id, off), null, 'only its owner can still hold it');
    assert.equal((await u.resolveLegacyLink(db, 'earlierhold', off)).subject_id, once.subject_id);
    assert.equal(await u.resolveLegacyLink(db, 'earlierhold', p), null);
    assert.equal((await u.status(db, once.id, { p: off })).reservations[0].expires_at, null);
    assert.equal((await u.maintenance(db, off)).expired, 0);
    assert.equal((await db.prepare("DELETE FROM username_registry WHERE canonical = 'earlierhold'").run()).changes, 0);
    await assert.rejects(add('EarlierHold'), { code: '23505' });
    const another = await add('AnotherHolder');
    await assert.rejects(change(another, 'EarlierHold', {
        mode: 'admin', actorId: admin.id, policy: off, reason: 'Review existing username reservation',
    }), { code: 'username.unavailable' });
    const earlierNow = { ...once, identity_version: 2 };
    await assert.rejects(change(earlierNow, 'EarlierHold', {
        mode: 'protection', actorId: admin.id, policy: off, release: true, reason: 'Review existing username reservation',
    }), { code: 'username.disabled' });
    await assert.rejects(change(earlierNow, undefined, { mode: 'recover', policy: off }), { code: 'username.disabled' });
    await assert.rejects(change(earlierNow, undefined, { mode: 'recover' }), { code: 'username.recovery_expired' });
    await db.prepare("UPDATE username_registry SET suppress_redirect = true WHERE canonical = 'earlierhold'").run();
    assert.equal(await u.resolveLegacyLink(db, 'earlierhold', off), null, 'pause does not override privacy suppression');
    const newer = await signup('EarlierHold');
    assert.equal((await u.lookup(db, 'earlierhold')).subject_id, newer.subject_id);
    assert.equal(await u.resolveLegacyLink(db, 'earlierhold', off), null);
    assert.equal(await db.prepare('SELECT username_reuse_allowed()').pluck().get(), false, 'opt-in ended at commit');
    await assert.rejects(db.tx(async t => {
        await u.setReuse(t, p);
        assert.equal(await t.prepare('SELECT username_reuse_allowed()').pluck().get(), true);
        throw new Error('discard local opt-in');
    }), /discard local opt-in/);
    assert.equal(await db.prepare('SELECT username_reuse_allowed()').pluck().get(), false, 'opt-in ended at rollback');
    const staleOptIn = await db.tx(async t => {
        await u.setReuse(t, p);
        return t.prepare('SELECT pg_current_xact_id()::text').pluck().get();
    });
    await db.tx(async t => {
        await t.prepare("SELECT set_config('openvibe.username_reuse', ?, true)").get(staleOptIn);
        assert.equal(await t.prepare('SELECT username_reuse_allowed()').pluck().get(), false, 'a prior transaction ID cannot authorize this writer');
    });

    const registered = await add('NameToModerate');
    await race(change(registered, 'NewBrandName'), u.restrict(db, 'newbrandname', {
        actorId: admin.id, claims, body: { identity_version: 1, reason: 'Reserve new brand name', protection: 'SYSTEM_RESERVED', idempotency_key: randomUUID() },
    }));
    assert.equal(await db.prepare(`SELECT count(*) FROM users t LEFT JOIN username_registry r
        ON lower(t.username) = r.canonical AND r.user_id = t.id AND r.state = 'active'
        WHERE t.deleted_at IS NULL AND r.user_id IS NULL`).pluck().get(), 0);
    assert.equal(await db.prepare(`SELECT count(*) FROM username_registry r LEFT JOIN users t
        ON t.id = r.user_id AND lower(t.username) = r.canonical WHERE r.state = 'active' AND t.id IS NULL`).pluck().get(), 0);
    // Exercise the actual DB retry loop with a synthetic SQLSTATE after all
    // writes, including the receipt and post-commit callbacks, have been staged.
    await globalThis.__ovNetworkDdl(`CREATE FUNCTION fail_username_fixture(state_code text)
        RETURNS void LANGUAGE plpgsql AS $body$
        BEGIN RAISE EXCEPTION 'synthetic transaction retry' USING ERRCODE = state_code; END
        $body$`);
    const assertEffects = async (user, n) => {
        assert.equal((await u.historyOf(db, user.id)).length, n);
        assert.equal(await db.prepare('SELECT count(*) FROM username_receipts WHERE user_id = ?').pluck().get(user.id), n);
        assert.equal(await db.prepare('SELECT count(*) FROM notifications WHERE user_id = ?').pluck().get(user.id), n);
        assert.equal(await db.prepare(`SELECT count(*) FROM network_event_outbox
            WHERE envelope->>'event_type' = 'network.username.changed' AND envelope#>>'{subject,id}' = ?`)
            .pluck().get(user.subject_id), n);
        assert.equal(await db.prepare(`SELECT count(*) FROM audit_log WHERE user_id = ? AND action = 'username_rename'`)
            .pluck().get(user.id), n);
    };
    const inject = async (user, dest, failures, attemptsWanted, commitsWanted) => {
        const tx = db.tx;
        let attempts = 0, commits = 0;
        db.tx = (fn, opts) => {
            if (db.inTransaction()) return tx(fn, opts);
            assert.equal(opts?.retries, 1);
            return tx(async scope => {
                const n = attempts++;
                const result = await fn(scope);
                scope.afterCommit(() => { commits++; });
                if (failures[n]) await scope.prepare('SELECT fail_username_fixture(?)').get(failures[n]);
                return result;
            }, opts);
        };
        try {
            const operation = change(user, dest, { idempotency_key: 'bounded-fixture-' + dest });
            if (commitsWanted) await operation;
            else await assert.rejects(operation, { code: failures.at(-1) });
        } finally {
            db.tx = tx;
        }
        assert.equal(attempts, attemptsWanted);
        assert.equal(commits, commitsWanted);
        await assertEffects(user, commitsWanted);
        assert.equal((await u.status(db, user.id, { p })).identity_version, user.identity_version + commitsWanted);
    };
    const txn = await add('TxnBefore');
    await inject(txn, 'TxnRetried', ['40P01'], 2, 1);
    const replayed = await change(txn, 'TxnRetried', { idempotency_key: 'bounded-fixture-TxnRetried' });
    assert.equal(replayed.replayed, true);
    await assertEffects(txn, 1);
    const failed = await add('TxnStillBefore');
    await inject(failed, 'TxnFailed', ['40P01', '40P01'], 2, 0);
    await inject(failed, 'TxnNotRetryable', ['23514'], 1, 0);
    for (const name of ['txnfailed', 'txnnotretryable']) {
        assert.equal(await u.lookup(db, name), null);
        assert.equal(await db.prepare(`SELECT count(*) FROM username_legacy_links
            WHERE name_hash = sha256(convert_to(?, 'UTF8'))`).pluck().get(name), 0);
    }

    if (db.store === 'pg') {
        // Exercise the app sweeper's nonblocking path, not just the SQL helper.
        // An advisory-locked name and an N-1 tuple lock must not stall other expirations.
        const names = ['busyexpiry', 'rowlockedexpiry', 'freeexpiry'];
        for (const name of names) {
            const owner = await add(name);
            await change(owner, name + '_new');
            await db.prepare('UPDATE username_registry SET expires_at = 1 WHERE canonical = ?').run(name);
        }
        let ready, unblock;
        const locked = new Promise(resolve => { ready = resolve; });
        const release = new Promise(resolve => { unblock = resolve; });
        const hold = db.tx(async tx => {
            await tx.prepare("SELECT username_lock_names(ARRAY['busyexpiry'])").get();
            await tx.prepare("SELECT canonical FROM username_registry WHERE canonical = 'rowlockedexpiry' FOR UPDATE").get();
            ready();
            await release;
        });
        let timer;
        try {
            await Promise.race([locked, hold]);
            await Promise.race([u.maintenance(db, p), new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('sweeper waited for a busy claim')), 5000);
            })]);
            const remains = name => db.prepare('SELECT 1 FROM username_registry WHERE canonical = ?').get(name);
            assert.ok(await remains('busyexpiry'));
            assert.ok(await remains('rowlockedexpiry'));
            assert.equal(await remains('freeexpiry'), undefined);
        } finally {
            clearTimeout(timer);
            unblock();
            await hold;
        }
    }
    console.log('username-races: 20 competing claims, bounded transaction replay and nonblocking PostgreSQL maintenance preserve one active claim');
    process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
