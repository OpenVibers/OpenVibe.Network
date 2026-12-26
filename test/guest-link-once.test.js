'use strict';
// A guest joins one account, once (POST /api/auth/anon/:token/link), against the real server:
//   - two accounts holding the same guest token link it at the same moment: one wins, the other is refused with
//     auth.guest_already_linked, and only the winner gets the guest's number and preferences;
//   - the winner asking again is answered as done and merges nothing a second time;
//   - a guest linked by the previous release (no linked_user_id, its number on an account) is that account's: another
//     account is refused, the holder is not;
//   - a deleted account holds no guest (whichever release linked it), the erasure clears the guest's link, and an
//     account erased while its link waited takes neither the guest's number nor its preferences.
//   node test/guest-link-once.test.js
const assert = require('assert');
const { bootServer } = require('./helpers/boot-server');

(async () => {
    const srv = await bootServer({ timeoutMs: 300000 });
    const db = srv.app.locals.db;
    const modules = require('../server/identity/modules');
    try {
        await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('registration_open', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
        const json = async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) });
        const register = async (username) => {
            const r = await json(await fetch(srv.base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ username, password: 'fixture-password' }) }));
            assert.strictEqual(r.status, 201, JSON.stringify(r.body));
            return r.body;
        };
        const guest = async () => {
            const r = await json(await fetch(srv.base + '/api/auth/anon-session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
            assert.strictEqual(r.status, 200, JSON.stringify(r.body));
            return { ...r.body, row: await db.prepare('SELECT * FROM anon_users WHERE session_token = ?').get(r.body.token) };
        };
        const link = async (guestToken, account) => json(await fetch(srv.base + '/api/auth/anon/' + encodeURIComponent(guestToken) + '/link',
            { method: 'POST', headers: { authorization: 'Bearer ' + account.token } }));
        const anonNumberOf = async (account) => (await db.prepare('SELECT anon_number FROM users WHERE id = ?').get(account.user.id)).anon_number;
        const merges = async () => Number((await db.prepare("SELECT COUNT(*) AS n FROM network_event_outbox WHERE CAST(envelope AS TEXT) LIKE '%subject_merged%'").get()).n);

        const ann = await register('GuestLinkAnn');
        const bob = await register('GuestLinkBob');
        const g = await guest();
        await modules.write(db, g.row.subject_id, 'chat.tts_defaults', { volume: 15 }, { writer: { type: 'user' }, expectedRevision: 0 });

        // Two accounts, one guest token, at the same moment.
        const [a, b] = await Promise.all([link(g.token, ann), link(g.token, bob)]);
        const statuses = [a.status, b.status].sort();
        assert.deepStrictEqual(statuses, [200, 409], `one link wins, the other is refused: ${JSON.stringify([a, b])}`);
        const [won, lost, winner, loser] = a.status === 200 ? [a, b, ann, bob] : [b, a, bob, ann];
        assert.strictEqual(lost.body.code, 'auth.guest_already_linked');
        assert.ok(!JSON.stringify(lost.body).includes(winner.user.username), 'the refusal does not name the other account');
        assert.strictEqual(won.body.anon_number, g.user.anon_number);
        assert.strictEqual(Number(await anonNumberOf(winner)), Number(g.user.anon_number), 'the winner carries the guest number');
        assert.strictEqual(await anonNumberOf(loser), null, 'the refused account does not');
        assert.deepStrictEqual((await modules.read(db, winner.user.subject_id, 'chat.tts_defaults')).data, { volume: 15 }, 'the guest preferences moved to the winner');
        assert.strictEqual(await modules.read(db, loser.user.subject_id, 'chat.tts_defaults'), null, 'and not to the refused account');
        assert.strictEqual(Number((await db.prepare('SELECT linked_user_id FROM anon_users WHERE id = ?').get(g.row.id)).linked_user_id), Number(winner.user.id));

        // The guest keeps using its token after joining, then the winner links again: done, nothing merged twice.
        await modules.write(db, g.row.subject_id, 'chat.preferences', { compact: true }, { writer: { type: 'user' }, expectedRevision: 0 });
        const before = await merges();
        const again = await link(g.token, winner);
        assert.strictEqual(again.status, 200, JSON.stringify(again.body));
        assert.strictEqual(again.body.already_linked, true);
        assert.strictEqual(await merges(), before, 'a repeated link merges nothing');
        assert.strictEqual(await modules.read(db, winner.user.subject_id, 'chat.preferences'), null);
        assert.strictEqual((await link(g.token, loser)).status, 409, 'the other account asking later is still refused');

        // Born before: a guest the previous release linked carries no linked_user_id; its number is on an account.
        const cat = await register('GuestLinkCat');
        const old = await guest();
        await db.prepare('UPDATE users SET anon_number = ? WHERE id = ?').run(old.user.anon_number, cat.user.id);
        assert.strictEqual((await db.prepare('SELECT linked_user_id FROM anon_users WHERE id = ?').get(old.row.id)).linked_user_id, null);
        const taken = await link(old.token, bob);
        assert.strictEqual(taken.status, 409, 'an account linked by the previous release keeps its guest: ' + JSON.stringify(taken.body));
        assert.strictEqual(await anonNumberOf(bob), null);
        const holder = await link(old.token, cat);
        assert.strictEqual(holder.status, 200, JSON.stringify(holder.body));
        assert.strictEqual(Number((await db.prepare('SELECT linked_user_id FROM anon_users WHERE id = ?').get(old.row.id)).linked_user_id), Number(cat.user.id));

        // A deleted account no longer holds its guest: the person deletes the account, keeps browsing as the guest and
        // signs up again; the new account can link the guest, and the erasure leaves no link to the deleted account.
        const accounts = require('../server/identity/account-data');
        const eraseAccount = async (account) => {
            const u = await db.prepare('SELECT * FROM users WHERE id = ?').get(account.user.id);
            const s = await accounts.scheduleDeletion(db, u, { auth_time: Math.floor(Date.now() / 1000) }, u.username);
            const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(s.body.deletion_id);
            assert.ok(await accounts.erase(db, work, { now: Date.parse(work.delete_after) }), 'the account is erased');
        };
        const dan = await register('GuestLinkDan');
        const kept = await guest();
        assert.strictEqual((await link(kept.token, dan)).status, 200);
        await eraseAccount(dan);
        const dan2 = await register('GuestLinkDanAgain');
        const relinked = await link(kept.token, dan2);
        assert.strictEqual(relinked.status, 200, 'a guest whose account was deleted can join a new account: ' + JSON.stringify(relinked.body));
        assert.strictEqual(Number(await anonNumberOf(dan2)), Number(kept.user.anon_number));

        // Born before and deleted since: the previous release linked the guest (its number on the account, no
        // linked_user_id) and the account was erased; the tombstone keeps the number but holds no guest.
        const eve = await register('GuestLinkEve');
        const orphan = await guest();
        await db.prepare('UPDATE users SET anon_number = ? WHERE id = ?').run(orphan.user.anon_number, eve.user.id);
        await eraseAccount(eve);
        const fred = await register('GuestLinkFred');
        const adopted = await link(orphan.token, fred);
        assert.strictEqual(adopted.status, 200, 'a deleted account linked by the previous release does not hold the guest: ' + JSON.stringify(adopted.body));

        // The erasure itself removes the guest's link to the deleted account (the field this change added).
        const gil = await register('GuestLinkGil');
        const gone = await guest();
        assert.strictEqual((await link(gone.token, gil)).status, 200);
        await eraseAccount(gil);
        const goneRow = await db.prepare('SELECT linked_user_id, linked_at FROM anon_users WHERE id = ?').get(gone.row.id);
        assert.deepStrictEqual([goneRow.linked_user_id, goneRow.linked_at], [null, null], 'the erasure removes the guest link to the deleted account');

        // Changed while it waited: the account is erased after the request was signed in but before the guest is
        // joined. Nothing is written to the deleted account: no guest number, no guest preferences, no link.
        const subjects = require('../server/identity/subjects');
        const hal = await register('GuestLinkHal');
        const late = await guest();
        await modules.write(db, late.row.subject_id, 'chat.tts_defaults', { volume: 40 }, { writer: { type: 'user' }, expectedRevision: 0 });
        const ensure = subjects.ensureUserSubject;
        subjects.ensureUserSubject = async (...args) => { subjects.ensureUserSubject = ensure; await eraseAccount(hal); return ensure(...args); };
        let lateLink;
        try { lateLink = await link(late.token, hal); } finally { subjects.ensureUserSubject = ensure; }
        assert.strictEqual(lateLink.status, 401, 'a link for an account erased meanwhile is refused: ' + JSON.stringify(lateLink.body));
        assert.strictEqual(await anonNumberOf(hal), null, 'the deleted account takes no guest number');
        assert.strictEqual((await db.prepare('SELECT linked_user_id FROM anon_users WHERE id = ?').get(late.row.id)).linked_user_id, null);
        assert.strictEqual(await modules.read(db, hal.user.subject_id, 'chat.tts_defaults'), null, 'the guest preferences do not move into the deleted account');
        assert.deepStrictEqual((await modules.read(db, late.row.subject_id, 'chat.tts_defaults')).data, { volume: 40 }, 'the guest keeps them');

        // A signed-out caller links nothing.
        const anonymous = await json(await fetch(srv.base + '/api/auth/anon/' + encodeURIComponent(gone.token) + '/link', { method: 'POST' }));
        assert.strictEqual(anonymous.status, 401);

        assert.strictEqual((await link('no-such-guest-token-0000', ann)).status, 404);
        console.log('guest link: one account, once; a second account is refused; a repeat merges nothing; earlier links hold');
    } finally { await srv.stop(); }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
