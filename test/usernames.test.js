'use strict';
// Real migrated tables / outboxes on PGlite and PostgreSQL. No mocked clock or authoritative state.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { getDb } = require('../server/db/database');
const u = require('../server/identity/usernames');
const policy = require('../server/identity/username-policy');
const subjects = require('../server/identity/subjects');
const { writerFor } = require('../server/developer/event-relay');

(async () => {
    const db = await getDb();
    const p = u.policy({ NETWORK_USERNAME_ENABLED: '1' });
    const add = (name, role = 'user', display = name) => db.prepare(`INSERT INTO users
        (username, display_name, subject_id, password_hash, role)
        VALUES (?, ?, ?, 'x', ?) RETURNING *`).get(name, display, subjects.newUserSubjectId(), role);
    const reuse = fn => db.tx(async () => { await u.setReuse(db, p); return fn(); });
    const fresh = () => ({ auth_time: Math.floor(Date.now() / 1000), iat: Math.floor(Date.now() / 1000) });
    const get = (user, opts) => u.status(db, user.id, { p, ...opts });
    const submit = (user, version, name, options = {}) => u.change(db, user.id, {
        actorId: user.id, mode: 'self', p, claims: fresh(), ...options,
        body: { username: name, subject_id: user.subject_id, identity_version: version,
            confirm: true, idempotency_key: crypto.randomUUID(), ...options.body },
    });
    const reject = (operation, why) => assert.rejects(operation, { code: 'username.' + why });
    const events = async () => (await db.prepare("SELECT envelope FROM network_event_outbox WHERE envelope->>'event_type' = 'network.username.changed' ORDER BY id").all()).map(r => r.envelope);
    const count = (table, userId) => db.prepare('SELECT COUNT(*) FROM ' + table + ' WHERE user_id = ?').pluck().get(userId);
    const setDue = (user) => db.prepare('UPDATE username_eligibility SET next_change_at = floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint WHERE user_id = ?').run(user.id);
    const expire = (name) => db.prepare("UPDATE username_registry SET expires_at = floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint WHERE state = 'reserved' AND canonical = ?").run(name);
    const DAY = 86400000;

    assert.deepEqual(u.publicFields, { min_length: 3, max_length: 24, cooldown_days: 30, recovery_days: 14, reservation_days: 90 });
    assert.equal(u.canonical('New_Name3'), 'new_name3');
    for (const bad of [undefined, null, 123, ['abc'], {}, '', 'xy', 'a'.repeat(25), 'xx yy', ' hi', 'foo\n', 'abc\0',
        'A\u200bBc', 'Ａbc', 'ßeta', 'Karl', 'Αlex', 'b.c', 'foo-bar', '..', '%61bc']) assert.equal(u.canonical(bad), null);
    for (const bad of ['System', 'anon999', 'Administrator', 'OPEN_VIBE', '0pEnv1be', 'api', 'SUpPort', 'login']) {
        assert.ok(await u.problemWith(db, bad));
    }
    for (const guest of ['Guest_7Q4KM', 'guest_abcde', 'GUEST_00000']) {
        assert.ok(await u.problemWith(db, guest), `looks like a guest label: ${guest}`);
    }
    assert.equal(await u.problemWith(db, 'guesthouse'), null, 'ordinary names starting with guest stay available');
    assert.throws(() => u.policy({ NETWORK_USERNAME_MIN_LENGTH: '2' }));
    assert.throws(() => u.policy({ NETWORK_USERNAME_MAX_LENGTH: '25' }));
    assert.throws(() => u.policy({ NETWORK_USERNAME_RESERVATION_DAYS: '10' }));
    assert.equal(policy.deadline('INDEFINITE_RESERVATION', 1, p), null);
    assert.equal(policy.deadline('EXTENDED_RESERVATION', 1, p), 1 + p.extended_days * DAY);
    const ann = await add('Ann_old', 'user', 'Ann_Old');
    const legacy = name => u.resolveLegacyLink(db, name, p);
    const dark = name => u.resolveLegacyLink(db, name, u.policy({}));
    assert.equal((await dark('Ann_old')).subject_id, ann.subject_id, 'intact links work before enablement');
    assert.equal(await legacy('Ann_old'), null, 'reuse without attestation denies the same link');
    await db.exec('INSERT INTO username_legacy_coverage VALUES (true)'); // synthetic history only
    assert.equal((await legacy('Ann_old')).subject_id, ann.subject_id);
    const bob = await add('bob', 'user', 'Someone else');
    assert.equal(bob.display_name, 'bob', 'legacy imports cannot supply an unrelated public name');
    await assert.rejects(add('ANN_OLD'), { code: '23505' });
    await assert.rejects(db.prepare("UPDATE users SET username = 'foo', display_name = 'foo' WHERE id = ?").run(ann.id), { code: '23514' });
    await assert.rejects(db.prepare("UPDATE users SET display_name = 'somebodyelse' WHERE id = ?").run(ann.id), { code: '23514' });
    assert.equal((await get(ann)).can_change, true);
    assert.equal((await get(ann, { p: u.policy({}) })).enabled, false);
    await reject(submit(ann, 1, 'helloann', { p: u.policy({}) }), 'disabled');
    await reject(submit(ann, 1, 'helloann', { p: { ...p, blocked: new Set([ann.subject_id]) } }), 'disabled');
    await reject(submit(ann, 1, 'helloann', { claims: {} }), 'reauth_required');
    await reject(submit(ann, 1, 'helloann', { claims: { auth_time: 1 } }), 'reauth_required');
    await reject(submit(ann, 1, 'helloann', { body: { confirm: false } }), 'confirmation_required');
    await reject(submit(ann, 2, 'helloann'), 'stale');
    await reject(submit(ann, 1, 'helloann', { body: { subject_id: bob.subject_id } }), 'account_mismatch');
    await reject(submit(ann, 1, 'helloann', { actorId: bob.id }), 'forbidden');
    await reject(submit(ann, 1, 'helloann', { body: { idempotency_key: 'short' } }), 'key_required');
    await reject(submit(ann, 1, 'admin'), 'invalid');
    await reject(submit(ann, 1, 'ovqa_robot'), 'invalid');
    await reject(submit(ann, 1, 'bob'), 'unavailable');
    await reject(submit(ann, 1, 'helloann', { mode: 'legacy' }), 'invalid');
    assert.equal((await get(ann)).next_change_at, null);
    assert.equal(await count('username_receipts', ann.id), 0);
    assert.equal((await submit(ann, 1, 'Ann_Old', { claims: {} })).identity_version, 1);
    assert.deepEqual(await u.availability(db, ann, 'ann_OLD'), { available: true, kind: 'capitalization' });

    const caseOnly = await submit(ann, 1, 'aNN_OLD', { claims: {}, body: { confirm: false }, p: u.policy({}) });
    assert.equal(caseOnly.display_name, 'aNN_OLD');
    assert.equal(caseOnly.username, 'ann_old');
    assert.equal(caseOnly.identity_version, 2);
    assert.equal(caseOnly.next_change_at, null);
    assert.deepEqual(caseOnly.reservations, []);
    assert.equal(await count('username_history', ann.id), 0);
    assert.equal(await count('notifications', ann.id), 0);
    await reject(submit(ann, 2, 'ANN_OLD', { p: { ...p, case_per_minute: 1 } }), 'capitalization_limit');
    await reject(submit(ann, 2, 'ANN_OLD', { p: { ...p, case_per_day: 1 } }), 'capitalization_limit');

    // An outbox failure rolls back the registry, account, history, eligibility, audit and receipt.
    const writer = writerFor(db);
    const enqueue = writer.enqueue;
    writer.enqueue = async () => { throw new Error('outbox not writable'); };
    const idempotent = { body: { idempotency_key: 'rename-once' } };
    try { await assert.rejects(submit(ann, 2, 'Ann_New', idempotent), /outbox not writable/); }
    finally { writer.enqueue = enqueue; }
    assert.equal(await u.lookup(db, 'Ann_New'), null);
    assert.equal((await legacy('Ann_old')).subject_id, ann.subject_id, 'failed rename rolled back the marker too');
    assert.equal((await get(ann)).identity_version, 2);
    assert.equal(await count('username_history', ann.id), 0);
    assert.equal(await count('username_eligibility', ann.id), 0);
    assert.equal(await count('audit_log', ann.id), 0);

    await db.prepare('INSERT INTO follows (follower_id, followed_id) VALUES (?, ?)').run(bob.id, ann.id);
    const renamed = await submit(ann, 2, 'Ann_New', idempotent);
    const t0 = Date.parse((await u.historyOf(db, ann.id))[0].changed_at);
    assert.equal(renamed.username, 'ann_new');
    assert.equal(renamed.display_name, 'Ann_New');
    assert.equal(renamed.identity_version, 3);
    assert.equal(renamed.subject_id, ann.subject_id);
    assert.equal(renamed.can_change, false);
    assert.equal(Date.parse(renamed.next_change_at), t0 + 30 * DAY);
    assert.equal(Date.parse(renamed.recovery.expires_at), t0 + 14 * DAY);
    assert.equal(renamed.recovery.username, 'aNN_OLD');
    assert.equal(Date.parse(renamed.reservations[0].expires_at), t0 + 90 * DAY);
    assert.equal((await submit(ann, 2, 'Ann_New', idempotent)).replayed, true);
    await reject(submit(ann, 2, 'different', idempotent), 'key_conflict');
    assert.equal(await count('username_history', ann.id), 1);
    assert.equal(await count('notifications', ann.id), 1);
    const alias = await u.lookup(db, 'ANN_old');
    assert.deepEqual(alias, { current: 'ann_new', display_name: 'Ann_New', network_id: ann.id,
        subject_id: ann.subject_id, renamed: true, identity_version: 3 });
    await db.exec("UPDATE username_registry SET suppress_redirect = true WHERE canonical = 'ann_new'");
    assert.equal(await legacy('Ann_Old'), null, 'an alias cannot bypass a suppressed current claim');
    await db.exec("UPDATE username_registry SET suppress_redirect = false WHERE canonical = 'ann_new'");
    assert.equal(await subjects.resolveUsername(db, '@ann_old'), null, 'new mentions never bind to a held name');
    assert.equal((await subjects.resolveUsername(db, '@ANN_new')).subject.id, ann.subject_id);
    assert.equal(await u.problemWith(db, 'ANN_old', ann.id), null);
    assert.ok(await u.problemWith(db, 'ann_old'));
    assert.ok(await u.problemWith(db, 'ann_old', bob.id));
    await reject(submit(bob, 1, 'Ann_old'), 'unavailable');
    await assert.rejects(add('Ann_old'), { code: '23505' });
    await reject(submit(ann, 3, 'Ann_old'), 'cooldown');
    await reject(submit(ann, 3, 'Ann_Third'), 'cooldown');

    const during = await submit(ann, 3, 'aNN_new', { claims: {} });
    assert.equal(during.next_change_at, renamed.next_change_at);
    assert.deepEqual(during.recovery, renamed.recovery);
    assert.deepEqual(during.reservations, renamed.reservations);
    const recovered = await submit(ann, 4, undefined, { mode: 'recover' });
    assert.equal(recovered.username, 'ann_old');
    assert.equal((await legacy('Ann_Old')).subject_id, ann.subject_id, 'recovery is the same owner');
    assert.equal((await legacy('Ann_New')).current, 'ann_old');
    assert.equal(recovered.display_name, 'aNN_OLD');
    assert.equal(recovered.next_change_at, renamed.next_change_at);
    assert.equal(recovered.recovery, null);
    assert.equal(recovered.reservations[0].username, 'ann_new');
    await reject(submit(ann, 5, undefined, { mode: 'recover' }), 'recovery_expired');
    await reject(submit(ann, 5, 'Ann_new'), 'cooldown');
    assert.equal(await count('notifications', ann.id), 2);
    assert.equal((await submit(ann, 2, 'Ann_New', idempotent)).username, 'ann_old', 'delayed receipt returns current state');
    const all = await events();
    assert.deepEqual(all.map(e => e.payload.kind), ['capitalization', 'rename', 'capitalization', 'recovery']);
    assert.deepEqual(all.map(e => e.subject.revision), [2, 3, 4, 5]);
    for (const event of all) {
        assert.deepEqual(Object.keys(event.payload).sort(), ['display_name', 'identity_version', 'kind', 'subject_id', 'username']);
        assert.equal(event.payload.display_name.toLowerCase(), event.payload.username);
        assert.equal(event.visibility, 'internal');
        assert.equal(event.subject.id, ann.subject_id);
        assert.equal(event.subject.revision, event.payload.identity_version);
    }
    await setDue(ann);
    assert.equal((await get(ann)).can_change, true);
    await submit(ann, 5, 'Ann_Third');
    assert.equal((await u.lookup(db, 'Ann_new')).current, 'ann_third', 'no redirect chain');
    await db.prepare("UPDATE username_history SET recovery_expires_at = floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint WHERE user_id = ? AND change_type = 'rename'").run(ann.id);
    assert.equal((await get(ann)).recovery, null);
    await reject(submit(ann, 6, undefined, { mode: 'recover' }), 'recovery_expired');
    await setDue(ann);
    const reclaimed = await submit(ann, 6, 'Ann_Old');
    assert.equal(reclaimed.username, 'ann_old');
    assert.equal(reclaimed.can_change, false);
    await expire('ann_new');
    assert.equal(await u.lookup(db, 'ann_new', { p }), null, 'expires without sweeper when enabled');
    assert.equal(await u.problemWith(db, 'ann_new', null, p), null);
    const newOwner = await reuse(() => add('Ann_New'));
    assert.equal((await u.lookup(db, 'ann_new')).subject_id, newOwner.subject_id);
    assert.equal(await legacy('ann_new'), null, 'expired hold replaced via sign-up without a sweep');
    assert.equal(await dark('ann_new'), null, 'known reassignment stays refused on rollback');
    assert.equal((await subjects.projection(db, alias.subject_id)).username, 'ann_old', 'a durable original reference does not move');
    assert.equal((await db.prepare('SELECT followed_id FROM follows WHERE follower_id = ?').get(bob.id)).followed_id, ann.id);
    const swept = await u.maintenance(db, p);
    assert.equal(swept.sent, 1, 'replacement of an expired reservation invalidates its former owner');
    assert.equal((await get(ann)).identity_version, 8);
    assert.equal((await events()).at(-1).payload.kind, 'reservation_expired');
    assert.equal((await u.maintenance(db, p)).sent, 0);
    assert.equal((await u.lookup(db, 'ann_new')).network_id, newOwner.id);
    await expire('ann_third');
    assert.deepEqual(await u.maintenance(db, p), { sent: 1, expired: 1, receipts: 0 });
    assert.equal((await u.lookup(db, 'ann_third')), null);
    await reuse(() => add('Ann_third'));
    assert.equal(await legacy('ann_third'), null, 'recreation after maintenance stays ambiguous');

    const owner = await add('operator123', 'admin');
    const staff = await add('moderator123', 'admin');
    process.env.OWNER_SUBJECT = owner.subject_id;
    const options = { actorId: staff.id, mode: 'admin', body: { reason: 'Investigate disputed registered account' } };
    await reject(submit(owner, 1, 'newowner', options), 'forbidden');
    await reject(submit(bob, 1, 'newbob', { mode: 'admin' }), 'forbidden');
    await reject(submit(bob, 1, 'newbob', { ...options, body: { reason: ' ' } }), 'reason_required');
    const corrected = await submit(bob, 1, 'newbob', options);
    assert.equal(corrected.history[0].change_type, 'admin');
    assert.equal(corrected.recovery, null);
    const control = { actorId: staff.id, mode: 'protection', body: { reason: 'Do not link unsafe past handle', suppress_redirect: true, protection: 'INDEFINITE_RESERVATION' } };
    const held = await submit(bob, 2, 'bob', control);
    assert.equal(held.reservations[0].expires_at, null);
    assert.equal(await u.lookup(db, 'bob'), null);
    assert.equal(await legacy('bob'), null);
    assert.ok(await u.problemWith(db, 'bob'));
    await reject(submit(bob, 3, 'newbob', { ...control, body: { ...control.body, release: true } }), 'active');
    const blocked = await submit(bob, 3, 'newbob', { ...control, body: { ...control.body, protection: 'MODERATION_RESTRICTED' } });
    assert.equal(blocked.enabled, false);
    await reject(submit(bob, 4, 'anotherBob'), 'disabled');
    const inspected = await u.inspect(db, bob.id, { actorId: staff.id, claims: fresh(), reason: 'Look into an impersonation report' });
    assert.equal(inspected.history.length, 1);
    await submit(bob, 4, 'bob', { ...control, body: { ...control.body, release: true } });
    assert.equal(await u.problemWith(db, 'bob', null, p), null);
    const action = { actorId: owner.id, claims: fresh(), p, body: { identity_version: 1, protection: 'SYSTEM_RESERVED',
        reason: 'Hold upcoming product username', idempotency_key: 'future-brand' } };
    await u.restrict(db, 'futurebrand', action);
    assert.equal((await u.restrict(db, 'futurebrand', action)).replayed, true);
    await assert.rejects(add('futurebrand'), { code: '23505' });
    await reject(u.restrict(db, 'ann_new', { ...action, body: { ...action.body, idempotency_key: 'occupied-brand' } }), 'unavailable');
    await u.restrict(db, 'futurebrand', { ...action, body: { ...action.body, idempotency_key: 'release-brand', release: true } });
    assert.equal(await u.problemWith(db, 'futurebrand', null, p), null);
    assert.ok(await u.problemWith(db, 'futurebrand'), 'a marked vacant spelling remains blocked off');
    assert.ok(await count('audit_log', staff.id) >= 5);

    const secure = await add('secure_person');
    await db.prepare("INSERT INTO user_mfa (user_id, secret_ciphertext, generation) VALUES (?, 'fixture', 'test')").run(secure.id);
    await reject(submit(secure, 1, 'secure_person2'), 'reauth_required');
    const claims = fresh();
    claims.mfa_time = claims.auth_time;
    await submit(secure, 1, 'secure_person2', { claims });
    await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(secure.id);
    assert.equal(await u.lookup(db, 'secure_person2'), null);
    assert.equal(await legacy('secure_person2'), null);
    await reject(submit(secure, 2, 'SECURE_PERSON2'), 'forbidden');
    const gone = await add('HardDelete');
    await db.prepare('DELETE FROM users WHERE id = ?').run(gone.id);
    await reuse(() => db.exec("DELETE FROM username_registry WHERE canonical = 'harddelete'"));
    await assert.rejects(add('HardDelete'), { code: '23505' });
    await reuse(() => add('HardDelete'));
    assert.equal(await legacy('HardDelete'), null, 'deletion cannot clear old-link ambiguity');
    const retired = await add('Erased');
    await submit(retired, 1, 'ErasedNew');
    await u.retire(db, retired, Date.now(), p);
    await db.prepare('DELETE FROM username_history WHERE user_id = ?').run(retired.id);
    await db.prepare("UPDATE users SET username = ?, display_name = NULL, deleted_at = ov_now() WHERE id = ?")
        .run('tombstone' + retired.id, retired.id);
    for (const name of ['erased', 'erasednew']) {
        await expire(name);
        const replacement = await reuse(() => add(name));
        assert.equal((await u.lookup(db, name)).subject_id, replacement.subject_id);
        assert.equal(await legacy(name), null, 'erasure of a hold or active owner cannot resurrect a link');
    }
    console.log('usernames: registration, identity, holds, UTC windows, one-shot recovery, privacy, durable events, outbox rollback, privilege and anti-abuse passed');
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
