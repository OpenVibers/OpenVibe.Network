'use strict';
// Sharing and the person's own data (ADR-033; plan new 8, "recipient export/deletion"): Network's sharing index
// (share_grants, share_transfers, share_name_checks) is in the person's export and goes with their erasure,
// for them and every account folded into theirs.
//   - export: sharing.json holds what was shared with them (a folded account's too), what they shared, the
//     transfers either way and their own @name checks; nothing of an unrelated person's;
//   - erasure: those rows go, so another person's "Shared with me", pending transfers and picker suggestions no
//     longer show the erased account; other people's rows stay;
//   - late or replayed share events naming an erased account write nothing back, also when the event and the
//     erasure run at the same time;
//   - an @name check whose request was signed in before the erasure committed is neither kept nor answered;
//   - accounts erased before this release: migrations/0162 removes the rows they left.
//   node test/sharing-account-data.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ids } = require('openvibe-contracts');
const { initDb } = require('../server/db/database');
const accounts = require('../server/identity/account-data');
const store = require('../server/sharing/store');
const { applyShareEvent } = require('../server/sharing/events');
const { createSharingApi } = require('../server/sharing/routes');
const express = require('express');
const http = require('node:http');

(async () => {
    const db = await initDb();
    let n = 0;
    const mk = async (name) => db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING *')
        .get(`${name}_${++n}`, 'x', ids.newId('user'));
    const fold = (from, into) => db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(into.id, from.id);
    const ctx = { db };
    const typed = (u) => ({ type: 'user', id: u.subject_id });
    let clock = Date.parse('2026-12-22T01:00:00.000Z');
    const tick = () => new Date(clock += 1000).toISOString();
    const event = (type, payload) => applyShareEvent(ctx, {
        event_id: ids.newId('event'), event_type: type, version: 1, source: 'wiki', timestamp: payload.occurred_at,
        subject: { type: 'page', id: payload.ref.id }, payload,
    });
    const share = (owner, to, page) => event('share.granted', {
        ref: { service: 'wiki', kind: 'page', id: page }, actor: typed(owner), owner_subject: typed(owner), audience: 'people',
        subject: typed(to), role: 'viewer', reason: 'member_added', occurred_at: tick(),
    });
    const transfer = (type, from, to, page, id, state, keep = false) => event(type, {
        ref: { service: 'wiki', kind: 'page', id: page }, actor: typed(from), owner_subject: typed(from), audience: 'people',
        subject: typed(to), occurred_at: tick(),
        transfer: { id, from: typed(from), to: typed(to), keep_access: keep, requested_at: tick(), expires_at: '2027-01-30T00:00:00.000Z', state },
    });
    const count = async (sql, args) => Number((await db.prepare(sql).get(...args)).n);
    const rowsAbout = async (subjects) => {
        const inS = `(${subjects.map(() => '?').join(',')})`;
        return await count(`SELECT (SELECT count(*) FROM share_grants WHERE recipient_subject IN ${inS} OR owner_subject IN ${inS})
            + (SELECT count(*) FROM share_transfers WHERE from_subject IN ${inS} OR to_subject IN ${inS}) AS n`, [...subjects, ...subjects, ...subjects, ...subjects]);
    };
    const eraseNow = async (u) => {
        const sched = await accounts.scheduleDeletion(db, u, { auth_time: Math.floor(Date.now() / 1000) }, u.username);
        const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(sched.body.deletion_id);
        return () => accounts.erase(db, work, { now: Date.parse(work.delete_after) });
    };

    const ana = await mk('ana'); const anaOld = await mk('ana_old');
    const bob = await mk('bob'); const cara = await mk('cara'); const eve = await mk('eve');

    // Ana shares with Bob; Bob shares with Ana and with her old account; transfers go both ways; Cara and Bob share
    // between themselves only. Then Ana's old account is folded into hers.
    assert.equal((await share(ana, bob, 'a1')).outcome, 'indexed');
    assert.equal((await share(bob, ana, 'b1')).outcome, 'indexed');
    assert.equal((await share(bob, anaOld, 'b2')).outcome, 'indexed');
    assert.equal((await transfer('share.transfer.requested', ana, bob, 'a2', 'tr_a2', 'pending')).outcome, 'indexed');
    assert.equal((await transfer('share.transfer.requested', cara, ana, 'c1', 'tr_c1', 'pending')).outcome, 'indexed');
    assert.equal((await share(cara, bob, 'c2')).outcome, 'indexed');
    // A name she looked up from her old account before folding it into hers (review of 60b597f3, point 2).
    await store.recordNameCheck(db, anaOld.id, 'cara');
    await fold(anaOld, ana);
    await store.recordNameCheck(db, ana.id, 'bob');
    await store.recordNameCheck(db, eve.id, 'ana');

    // Export: her sharing, the folded account's included, and nobody else's.
    const part = await accounts.networkPart(db, ana.id);
    const file = part.files.find((f) => f.name === 'sharing.json');
    assert.ok(file, 'the export has sharing.json');
    const s = file.content;
    assert.deepEqual(s.shared_with_me.map((g) => g.item_id).sort(), ['b1', 'b2'], 'what was shared with her and with her folded account');
    assert.deepEqual(s.shared_by_me.map((g) => [g.item_id, g.recipient_subject]), [['a1', bob.subject_id]], 'what she shared, and with whom');
    assert.deepEqual(s.transfers.map((t) => t.id).sort(), ['tr_a2', 'tr_c1'], 'the transfers she offered and was offered');
    assert.deepEqual(s.name_checks.map((c) => c.name).sort(), ['bob', 'cara'], "her own @name checks and her folded account's, nobody else's");
    assert.ok(!JSON.stringify(s).includes('"c2"'), "nothing from Cara and Bob's own sharing");
    assert.ok(!part.truncated.includes('sharing.json'));

    // Before erasure Bob sees her item and her offer, and she is one of his picker's suggestions.
    assert.ok((await store.listGrants(db, bob.subject_id)).some((g) => g.item_id === 'a1'));
    assert.ok((await store.listTransfers(db, bob.subject_id)).some((t) => t.id === 'tr_a2'));
    assert.ok((await store.listSuggestions(db, bob.subject_id)).some((p) => p.subject === ana.subject_id));

    // Erasure: every sharing row about her or her folded account goes, other people's stay.
    const erased = await (await eraseNow(ana))();
    assert.ok(erased, 'the account is erased');
    assert.equal(erased.share_grants, 3, 'a1 she shared, b1 and b2 shared with her');
    assert.equal(erased.share_transfers, 2);
    assert.equal(erased.share_name_checks, 2, 'her check and the one her folded account made: the ones her export held');
    assert.equal(await rowsAbout([ana.subject_id, anaOld.subject_id]), 0, 'nothing about her or her folded account is left');
    assert.ok(!(await store.listGrants(db, bob.subject_id)).some((g) => g.item_id === 'a1'), "her item left Bob's list");
    assert.ok(!(await store.listTransfers(db, bob.subject_id)).some((t) => t.id === 'tr_a2'), "her offer no longer waits in Bob's list");
    assert.ok(!(await store.listSuggestions(db, bob.subject_id)).some((p) => p.subject === ana.subject_id), 'the erased account is no suggestion');
    assert.ok((await store.listGrants(db, bob.subject_id)).some((g) => g.item_id === 'c2'), "Cara's share with Bob stays");
    assert.equal(await count('SELECT count(*)::int AS n FROM share_name_checks WHERE user_id = ?', [eve.id]), 1, "Eve's check stays");

    // Late or replayed events naming her, or her folded account, write nothing back.
    assert.equal((await share(ana, bob, 'a1')).outcome, 'ignored:erased', 'a late grant from her');
    assert.equal((await share(bob, ana, 'b1')).outcome, 'ignored:erased', 'a late grant to her');
    assert.equal((await share(bob, anaOld, 'b2')).outcome, 'ignored:erased', 'a late grant to her folded account');
    assert.equal((await transfer('share.transfer.requested', cara, ana, 'c1', 'tr_c1', 'pending')).outcome, 'ignored:erased');
    assert.equal((await transfer('share.transfer.accepted', ana, bob, 'a2', 'tr_a2', 'accepted', true)).outcome, 'ignored:erased',
        'a late acceptance neither moves the item nor gives her viewer access back');
    assert.equal((await transfer('share.transfer.declined', cara, ana, 'c1', 'tr_c1', 'declined')).outcome, 'ignored:erased');
    assert.equal(await rowsAbout([ana.subject_id, anaOld.subject_id]), 0, 'still nothing about her');
    // A live person's events still index.
    assert.equal((await share(cara, eve, 'c3')).outcome, 'indexed');

    // An erasure and a grant to the same person at the same time: whichever runs first, nothing is left.
    const dan = await mk('dan');
    const eraseDan = await eraseNow(dan);
    const [danErased] = await Promise.all([eraseDan(), share(bob, dan, 'race')]);
    assert.ok(danErased, 'Dan is erased');
    assert.equal(await rowsAbout([dan.subject_id]), 0, 'the racing grant did not survive the erasure');

    // An @name check whose request was signed in before the erasure committed (it waited on the erasure's lock):
    // the check is not kept and not answered, and a live person's checks still count.
    const gil = await mk('gil');
    const stale = { ...gil };                      // req.user as the request's sign-in read it, before the erasure
    const app = express();
    app.use('/api/v1', createSharingApi({ db, requireAuth: (req, res, next) => { req.user = stale; next(); } }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const nameCheck = async () => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/share/name-check?name=${bob.username}`);
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    assert.equal((await nameCheck()).status, 200, 'a live account checks a name');
    assert.ok(await (await eraseNow(gil))(), 'Gil is erased');
    assert.equal(await count('SELECT count(*)::int AS n FROM share_name_checks WHERE user_id = ?', [gil.id]), 0, 'erasure took his check');
    const late = await nameCheck();
    assert.equal(late.status, 401, 'the late check is refused');
    assert.ok(!JSON.stringify(late.body).includes(bob.subject_id), 'and names nobody');
    assert.equal(await count('SELECT count(*)::int AS n FROM share_name_checks WHERE user_id = ?', [gil.id]), 0, 'no check of his comes back');
    assert.equal(await store.recordNameCheck(db, gil.id, 'bob'), false, 'the store writes none for an erased account');
    assert.equal(await store.recordNameCheck(db, eve.id, 'bob'), true, "a live person's check is kept");
    await new Promise((r) => server.close(r));

    // Born before this release: an account erased by the old code kept its sharing rows (written here straight into
    // the index, as the old erasure left them); the migration removes them.
    const fay = await mk('fay');
    assert.ok(await (await eraseNow(fay))(), 'Fay is erased');
    const at = tick();
    const row = { service: 'wiki', kind: 'page', role: 'viewer', grantedAt: at };
    await store.recordGrant(db, { ...row, recipient: fay.subject_id, owner: bob.subject_id, itemId: 'old1' });
    await store.recordGrant(db, { ...row, recipient: eve.subject_id, owner: fay.subject_id, itemId: 'old2' });
    await store.recordTransfer(db, { id: 'tr_old3', service: 'wiki', kind: 'page', itemId: 'old3', from: fay.subject_id, to: eve.subject_id, state: 'pending', requestedAt: at });
    // Straight into the table, as the old release kept it: store.recordNameCheck refuses an erased account, so seeding
    // through it would leave nothing for the migration to remove (review of 60b597f3, point 4).
    await db.prepare('INSERT INTO share_name_checks (user_id, name, checked_at) VALUES (?, ?, ?)').run(fay.id, 'eve', at);
    assert.equal(await count('SELECT count(*)::int AS n FROM share_name_checks WHERE user_id = ?', [fay.id]), 1, 'the legacy check is there');
    const liveChecks = await count('SELECT count(*)::int AS n FROM share_name_checks WHERE user_id <> ?', [fay.id]);
    assert.ok(liveChecks > 0);
    assert.equal(await rowsAbout([fay.subject_id]), 3);
    const before = await rowsAbout([eve.subject_id, bob.subject_id]);
    await db.prepare(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0162_sharing_erased_accounts.sql'), 'utf8')).run();
    assert.equal(await rowsAbout([fay.subject_id]), 0, 'rows an earlier erasure left are gone');
    assert.equal(await count('SELECT count(*)::int AS n FROM share_name_checks WHERE user_id = ?', [fay.id]), 0, 'her legacy check is gone');
    assert.equal(await count('SELECT count(*)::int AS n FROM share_name_checks WHERE user_id <> ?', [fay.id]), liveChecks, "live people's checks stay");
    assert.equal(await rowsAbout([eve.subject_id, bob.subject_id]), before - 3, "only Fay's rows went");
    assert.ok((await store.listGrants(db, eve.subject_id)).some((g) => g.item_id === 'c3'), "Eve's own share stays");

    console.log('sharing-account-data: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
