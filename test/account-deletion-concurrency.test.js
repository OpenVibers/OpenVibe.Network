'use strict';
// Rename, scheduling, cancellation and the due sweep share a users-row lock. A
// queued work item is never authority to delete. Use the real migrated store.
const assert = require('node:assert/strict');
const { getDb } = require('../server/db/database');
const accounts = require('../server/identity/account-data');
const usernames = require('../server/identity/usernames');
const { newUserSubjectId } = require('../server/identity/subjects');

(async () => {
    const db = await getDb();
    const person = await db.prepare("INSERT INTO users (username, password_hash, subject_id) VALUES ('oldname', 'x', ?) RETURNING *").get(newUserSubjectId());
    const request = id => db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(id);
    const current = () => db.prepare('SELECT * FROM users WHERE id = ?').get(person.id);
    const claims = { auth_time: Math.floor(Date.now() / 1000) };
    const schedule = (name = 'oldname') => accounts.scheduleDeletion(db, person, claims, name);
    const rename = () => usernames.change(db, person.id, { actorId: person.id, claims,
        p: usernames.policy({ NETWORK_USERNAME_ENABLED: '1' }),
        body: { username: 'NewName', subject_id: person.subject_id, identity_version: person.identity_version,
            idempotency_key: 'rename-while-deleting', confirm: true },
    });

    await assert.rejects(() => schedule('oldname '), err => err.code === 'deletion.confirm_username');
    const first = await Promise.all([schedule(), schedule()]);
    assert.deepEqual(first.map(r => r.status).sort(), [200, 201]);
    assert.equal(first[0].body.deletion_id, first[1].body.deletion_id);
    const work = await request(first[0].body.deletion_id);
    const due = Date.parse(work.delete_after);
    assert.equal(await accounts.erase(db, work, { now: due - 1 }), null);
    await assert.rejects(rename, err => err.code === 'username.disabled');
    assert.equal((await current()).username, 'oldname');
    assert.equal((await accounts.cancelDeletion(db, person.id)).status, 'cancelled');
    assert.equal(await accounts.erase(db, work, { now: due }), null, 'a worker cannot erase a cancelled request');
    assert.equal((await current()).deleted_at, null);

    await rename();
    await assert.rejects(() => schedule('oldname'), err => err.code === 'deletion.confirm_username',
        'a stale session row cannot confirm the old handle');
    const next = await schedule('NEWNAME');
    const accepted = await request(next.body.deletion_id);
    assert.notEqual(accepted.id, work.id);
    assert.equal(await accounts.cancelDeletion(db, person.id, { requestId: work.id }), null);
    assert.equal(await accounts.erase(db, work, { now: due + 60000 }), null);
    assert.equal((await request(accepted.id)).status, 'scheduled');

    const staff = await db.prepare("INSERT INTO users (username, password_hash, subject_id, role) VALUES ('moderatorcase', 'x', ?, 'admin') RETURNING *").get(newUserSubjectId());
    await db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(staff.id);
    await assert.rejects(() => accounts.cancelDeletion(db, person.id, {
        requestId: accepted.id, operator: staff, reason: 'Request cancelled by support',
    }), err => err.code === 'forbidden', 'a prior admin session does not retain a revoked grant');
    assert.equal((await request(accepted.id)).status, 'scheduled');

    const at = Date.parse(accepted.delete_after);
    const formerPin = process.env.OWNER_SUBJECT;
    process.env.OWNER_SUBJECT = person.subject_id;
    try {
        await assert.rejects(() => accounts.erase(db, accepted, { now: at }), err => err.code === 'deletion.owner');
        assert.equal((await current()).deleted_at, null);
    } finally {
        if (formerPin === undefined) delete process.env.OWNER_SUBJECT;
        else process.env.OWNER_SUBJECT = formerPin;
    }
    const outcomes = await Promise.all([
        accounts.erase(db, accepted, { now: at }),
        accounts.erase(db, accepted, { now: at }),
    ]);
    assert.equal(outcomes.filter(Boolean).length, 1, 'only one worker commits the erasure');
    assert.equal((await request(accepted.id)).status, 'deleted');
    assert.equal(await accounts.cancelDeletion(db, person.id), null);
    for (const name of ['oldname', 'newname']) {
        assert.equal(await usernames.lookup(db, name), null);
        const row = await db.prepare('SELECT user_id, state, suppress_redirect FROM username_registry WHERE canonical = ?').get(name);
        assert.deepEqual(row, { user_id: null, state: 'reserved', suppress_redirect: true });
    }
    const notices = await db.prepare("SELECT envelope FROM network_event_outbox WHERE envelope->>'event_type' = 'network.account.deleted'").all();
    assert.equal(notices.filter(r => r.envelope.subject.id === person.subject_id).length, 1);
    await globalThis.__ovNetworkTestDbClose?.();
    console.log('account deletion concurrency: all checks passed');
})().catch(err => { console.error(err); process.exit(1); });
