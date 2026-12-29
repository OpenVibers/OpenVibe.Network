'use strict';
// A deleted account keeps no email address (audit 12-24). Erasure removes the account's addresses and the apps they
// were shared with; the verified-address check answers false for the erased subject; the person can sign up again
// with a provider using the same address, or verify it on another account. An account erased before this rule is
// answered false at once and cleaned by migrations/0177_erased_account_emails.sql.
//   node test/erased-account-emails.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { getDb } = require('../server/db/database');
const { newUserSubjectId } = require('../server/identity/subjects');
const accounts = require('../server/identity/account-data');
const emails = require('../server/identity/emails');
const providers = require('../server/auth/providers/routes');

(async () => {
    const quiet = console.log;
    console.log = () => {};
    const db = await getDb();
    const now = Date.now();
    const tag = crypto.randomBytes(4).toString('hex');
    const person = async (username, email) => db.prepare(`INSERT INTO users (username, email, password_hash, role, subject_id, email_verified)
        VALUES (?, ?, 'x', 'user', ?, ?) RETURNING *`).get(username, email, newUserSubjectId(), email ? 1 : 0);
    const address = async (user, email, primary) => {
        const id = crypto.randomUUID();
        await db.prepare('INSERT INTO account_emails (id, user_id, email, verified, verified_at, is_primary) VALUES (?, ?, ?, 1, ov_now(), ?)')
            .run(id, user.id, email, primary ? 1 : 0);
        return id;
    };
    const rows = async (user) => ({
        emails: Number((await db.prepare('SELECT COUNT(*) AS n FROM account_emails WHERE user_id = ?').get(user.id)).n),
        grants: Number((await db.prepare('SELECT COUNT(*) AS n FROM account_email_grants WHERE user_id = ?').get(user.id)).n),
    });

    const app = express();
    app.use(express.json());
    app.locals.db = db;
    app.use('/check', emails.verifiedCheckRouter({ guard() { return (_req, _res, next) => next(); } }, { capabilityAvailable: true }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const check = async (subject, email) => (await (await fetch(`http://127.0.0.1:${server.address().port}/check`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subject, email }),
    })).json()).verified;

    const run = async (label, fn) => { await fn(); quiet(`${label} passed`); };
    try {
        const main = `alice-${tag}@example.test`, second = `alice-work-${tag}@example.test`;
        const alice = await person(`alice_${tag}`, main);
        await address(alice, main, true);
        const workId = await address(alice, second, false);
        await db.prepare('INSERT INTO account_email_grants (user_id, client_id, account_email_id) VALUES (?, ?, ?)').run(alice.id, 'sample-app', workId);
        assert.equal(await check(alice.subject_id, second), true);

        const scheduled = await accounts.scheduleDeletion(db, alice, { auth_time: Math.floor(now / 1000) }, alice.username);
        const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(scheduled.body.deletion_id);
        const erased = await accounts.erase(db, work, { now: Date.parse(work.delete_after) });
        assert.ok(erased, 'erased');

        await run('a deleted account keeps no email address and no app it shared one with', async () => {
            assert.deepEqual(await rows(alice), { emails: 0, grants: 0 });
            assert.equal(erased.account_emails, 2, JSON.stringify(erased));
            assert.equal(await check(alice.subject_id, main), false);
            assert.equal(await check(alice.subject_id, second), false);
        });

        await run('the same address signs up again with a provider, and is verified on another account', async () => {
            const fresh = await providers.createAccount(db, 'github', { email: main, email_verified: true, name: `alice again ${tag}`, provider_user_id: `gh-${tag}` });
            assert.equal(fresh.email, main);
            assert.equal(await check(fresh.subject_id, main), true);
            const bob = await person(`bob_${tag}`, null);
            await address(bob, second, false);
            assert.equal(await check(bob.subject_id, second), true);
        });

        await run('an account erased before this rule is answered false, and the migration frees its address', async () => {
            const old = `carol-${tag}@example.test`;
            const carol = await person(`carol_${tag}`, old);
            const carolId = await address(carol, old, true);
            await db.prepare('INSERT INTO account_email_grants (user_id, client_id, account_email_id) VALUES (?, ?, ?)').run(carol.id, 'sample-app', carolId);
            // What an older release's erasure left: the tombstone, with the address rows still there.
            await db.tx(async () => {
                const locked = await db.prepare('SELECT * FROM users WHERE id = ? FOR UPDATE').all(carol.id);
                await require('../server/identity/usernames').retire(db, locked, now);
                await db.prepare("UPDATE users SET username = ?, email = NULL, email_verified = 0, deleted_at = ? WHERE id = ?")
                    .run(`deleted-${tag}`, new Date(now).toISOString(), carol.id);
            });
            const keeper = await person(`keeper_${tag}`, null);
            const kept = `keeper-${tag}@example.test`;
            await address(keeper, kept, true);
            assert.equal(await check(carol.subject_id, old), false);

            await db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0177_erased_account_emails.sql'), 'utf8'));
            assert.deepEqual(await rows(carol), { emails: 0, grants: 0 });
            assert.equal(await check(keeper.subject_id, kept), true, "a live account's address stays");
            const dave = await person(`dave_${tag}`, null);
            await address(dave, old, true);
            assert.equal(await check(dave.subject_id, old), true);
        });
        await run('a tombstone a rolled-back release left after the migration ran blocks no sign-up and no verify link', async () => {
            // A release without the erasure step (rolled back to after 0177 ran) erases three people and keeps their
            // verified rows; the migration has run already and will not run again.
            const tombstone = async (name, email) => {
                const u = await person(`${name}_${tag}`, email);
                await address(u, email, true);
                await db.tx(async () => {
                    const locked = await db.prepare('SELECT * FROM users WHERE id = ? FOR UPDATE').all(u.id);
                    await require('../server/identity/usernames').retire(db, locked, now);
                    await db.prepare('UPDATE users SET username = ?, email = NULL, email_verified = 0, deleted_at = ? WHERE id = ?')
                        .run(`deleted-${name}-${tag}`, new Date(now).toISOString(), u.id);
                });
                return u;
            };
            const linkFor = async (user, email, accountEmailId) => {
                const raw = crypto.randomBytes(16).toString('hex');
                await db.prepare(`INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at, account_email_id) VALUES (?, ?, ?, datetime('now', '+60 minutes'), ?)`)
                    .run(crypto.createHash('sha256').update(raw).digest('hex'), user.id, email, accountEmailId);
                return raw;
            };
            const { consumeToken } = require('../server/auth/email-verify');

            // A provider sign-up with the address.
            const gone1 = `erin-${tag}@example.test`;
            const erin = await tombstone('erin', gone1);
            const back = await db.tx(() => providers.createAccount(db, 'github', { email: gone1, email_verified: true, name: `erin again ${tag}`, provider_user_id: `gh-erin-${tag}` }));
            assert.equal(await check(back.subject_id, gone1), true);
            assert.equal((await rows(erin)).emails, 0);

            // The verify link of an address added on the Email addresses card.
            const gone2 = `frank-${tag}@example.test`;
            await tombstone('frank', gone2);
            const gina = await person(`gina_${tag}`, null);
            const ginaRow = crypto.randomUUID();
            await db.prepare('INSERT INTO account_emails (id, user_id, email) VALUES (?, ?, ?)').run(ginaRow, gina.id, gone2);
            const added = await consumeToken(db, await linkFor(gina, gone2, ginaRow));
            assert.equal(added.state, 'verified', JSON.stringify(added));
            assert.equal(await check(gina.subject_id, gone2), true);

            // The verify link of a main address.
            const gone3 = `hank-${tag}@example.test`;
            await tombstone('hank', gone3);
            const ivy = await person(`ivy_${tag}`, null);
            await db.prepare('UPDATE users SET email = ?, email_verified = 0 WHERE id = ?').run(gone3, ivy.id);
            await db.prepare('INSERT INTO account_emails (id, user_id, email, verified, is_primary) VALUES (?, ?, ?, 0, 1)').run(crypto.randomUUID(), ivy.id, gone3);
            const main = await consumeToken(db, await linkFor(ivy, gone3, null));
            assert.equal(main.state, 'verified', JSON.stringify(main));
            assert.equal(await check(ivy.subject_id, gone3), true);
        });
        quiet('erased account emails passed');
    } finally {
        server.close();
        console.log = quiet;
    }
})().catch((e) => { console.error(e); process.exit(1); });
