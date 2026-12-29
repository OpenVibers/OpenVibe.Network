'use strict';

// A verified address can be released only with fresh sign-in and a one-use mailed proof.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const accountData = require('../server/identity/account-data');
const subjects = require('../server/identity/subjects');
const { uniqueResetHolder } = require('../server/auth/routes');

(async () => {
    const db = getDb();
    const primary = 'restart-owner@example.test';
    const first = await db.prepare(`INSERT INTO users (username, email, email_verified, password_hash, subject_id)
        VALUES (?, ?, 1, ?, ?) RETURNING *`).get('restart_owner', primary, 'test-hash', subjects.newUserSubjectId());
    const second = await db.prepare(`INSERT INTO users (username, email, password_hash, subject_id)
        VALUES (?, ?, ?, ?) RETURNING *`).get('restart_other', 'restart-other@example.test', 'test-hash', subjects.newUserSubjectId());
    await db.prepare('INSERT INTO account_emails (id, user_id, email, verified) VALUES (?, ?, ?, 1)')
        .run('restart_case_variant', first.id, primary.toUpperCase());
    assert.strictEqual((await uniqueResetHolder(db, primary))?.id, first.id,
        'primary and additional case variants count as one account for password recovery');
    await db.prepare(`INSERT INTO account_deletions (id, user_id, subject, requested_at, delete_after)
        VALUES (?, ?, ?, ?, ?)`).run('del_' + ids.ulid(), first.id, first.subject_id,
            new Date().toISOString(), new Date(Date.now() + accountData.GRACE_MS).toISOString());
    let link;
    const emailService = { sendAccountRestartEmail: async ({ url }) => { link = url; return true; } };
    await assert.rejects(accountData.requestRestart(db, first, { auth_time: 1 }, emailService,
        'https://openvibe.network'), { code: 'deletion.sign_in_again' });
    await accountData.requestRestart(db, first, { auth_time: Math.floor(Date.now() / 1000) }, emailService,
        'https://openvibe.network');
    const proof = new URL(link).searchParams.get('restart');
    assert.ok(proof);
    assert.strictEqual(await accountData.finishRestart(db, proof), true);
    assert.strictEqual(await accountData.finishRestart(db, proof), false);
    const released = await db.prepare('SELECT email FROM users WHERE id = ?').get(first.id);
    assert.strictEqual(released.email, null);
    assert.strictEqual(await uniqueResetHolder(db, primary), null, 'released address no longer recovers the old account');
    await assert.rejects(accountData.cancelDeletion(db, first.id), { code: 'deletion.restart_in_progress' });
    const scheduled = await db.prepare("SELECT status FROM account_deletions WHERE user_id = ?").get(first.id);
    assert.strictEqual(scheduled.status, 'scheduled');
    await db.prepare('UPDATE users SET email = ? WHERE id = ?').run(primary, second.id);
    await assert.rejects(db.prepare(`INSERT INTO account_emails (id, user_id, email, verified)
        VALUES (?, ?, ?, 1)`).run('restart_duplicate', first.id, primary), { code: '23505' });
    await globalThis.__ovNetworkTestDbClose();
    process.stdout.write('account restart and address exclusivity passed\n');
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
