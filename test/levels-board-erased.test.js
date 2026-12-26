'use strict';
// W3-RIGHTS-03: a person who opted out, was folded into another account, or was erased (a root account with direct
// and nested folded accounts) never shows on either leaderboard, in anyone's view of it, in the card's cached copy or
// in the Levels reads, and nothing private of theirs (subject, username, display name, level) is left behind.
// Each step reads warm (just before the change, so the card's copy is cached) and cold (just after it). Bystanders keep
// their own progress and place, and late writes after the erasure bring no progress or preference back.
const assert = require('node:assert/strict');
const express = require('express');
const { getDb } = require('../server/db/database');
const levels = require('../server/levels/store');
const accounts = require('../server/identity/account-data');
const { publicRouter, settingsRouter } = require('../server/levels/routes');
const { createPublicProfiles } = require('../server/profile/public');
const { createUserCards } = require('../server/profile/card');
const { actorsFor } = require('../server/feed/api');
const { newUserSubjectId } = require('../server/identity/subjects');

(async () => {
    const db = await getDb();
    const mk = async (username, display) => {
        const row = await db.prepare(`INSERT INTO users(username, password_hash, display_name, subject_id)
            VALUES (?, 'unused', ?, ?) RETURNING *`).get(username, display, newUserSubjectId());
        return { ...row, id: Number(row.id), display };
    };
    const carl = await mk('board_carl', 'Carl Control');
    const erin = await mk('board_erin', 'Erin Secretroot');
    const erinOld = await mk('board_erin_old', 'Erin Secretdirect');
    const erinOlder = await mk('board_erin_older', 'Erin Secretnested');
    const mia = await mk('board_mia', 'Mia Secretfolded');
    const max = await mk('board_max', 'Max Keeper');
    const oscar = await mk('board_oscar', 'Oscar Secretoptout');
    const xp = new Map([[erin, 900], [erinOld, 800], [erinOlder, 700], [mia, 600], [oscar, 400], [carl, 300], [max, 100]]);
    for (const [who, amount] of xp) await levels.award(db, 'quest', { subject: who.subject_id, reason: 'quest.completed', amount, idempotency_key: `board-${who.username}` });

    const byToken = new Map([carl, erin, erinOld, mia, max, oscar].map(u => [`Bearer ${u.username}`, u]));
    const auth = (req, res, next) => { const u = byToken.get(req.headers.authorization); if (!u) return res.sendStatus(401); req.user = { id: u.id }; next(); };
    const app = express(); app.use(express.json());
    app.use('/api/v1/levels', publicRouter({ db, requireAuth: auth }));
    app.use('/api/v1/me/levels', settingsRouter({ db, requireAuth: auth }));
    const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const req = async (p, who, method = 'GET', body) => {
        const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${who.username}` } : {}) }, body: body && JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };
    const board = async who => (await req('/api/v1/levels/board', who)).body;
    const rows = (b, period) => b[period].top.map(r => [r.username, r.xp, r.rank]);
    // The card's copy lives 30 seconds; the clock stands still, so a read is a cache hit unless the person changed.
    const profiles = createPublicProfiles({ db });
    const cards = createUserCards({ db, profiles, fetchImpl: async () => { throw new Error('down'); }, now: () => 1_000_000 });
    const feed = async who => (await actorsFor(db, [{ actor_subject: who.subject_id }])).get(who.subject_id);
    const levelRows = async list => {
        let n = 0;
        for (const t of ['person_levels', 'experience_events']) n += Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id IN (${list.map(() => '?').join(',')})`).get(...list.map(u => u.id))).n);
        return n;
    };
    // Nothing of these people anywhere in an answer: not their subject, their username or their display name.
    const traces = (answer, gone, label) => {
        const text = JSON.stringify(answer);
        for (const u of gone) for (const v of [u.subject_id, u.username, u.display]) assert.ok(!text.includes(v), `${label}: no ${v}`);
        assert.ok(!text.includes('deleted-'), `${label}: no tombstone`);
    };

    try {
        // Warm: everyone live is on both boards, by experience, with a card and a feed level.
        let anon = await board();
        const all = [...xp].map(([u, n], i) => [u.username, n, i + 1]);
        for (const period of ['all_time', 'week']) assert.deepEqual(rows(anon, period), all, period);
        for (const u of [erin, erinOld, mia, oscar]) {
            const level = (await levels.total(db, u.id)).level;
            assert.equal((await cards.read(u.username)).level, level, `${u.username}: card`);
            assert.equal((await feed(u)).level, level, `${u.username}: feed`);
        }

        // Oscar opts out; Erin's older accounts are folded into her (one directly, one through the other), Mia into Max.
        assert.equal((await req('/api/v1/me/levels', oscar, 'PUT', { leaderboard: false })).status, 200);
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(erinOld.id, erinOlder.id);
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(erin.id, erinOld.id);
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(max.id, mia.id);

        // Cold: the owners keep only their own progress (a fold moves no Levels row, so nothing counts twice), and the
        // folded and opted-out accounts are gone from every view of the board, the reads and the card's cached copy.
        const hidden = [erinOld, erinOlder, mia, oscar];
        anon = await board();
        for (const period of ['all_time', 'week']) {
            assert.deepEqual(rows(anon, period), [['board_erin', 900, 1], ['board_carl', 300, 2], ['board_max', 100, 3]], period);
        }
        traces(anon, hidden, 'anonymous board');
        for (const who of [carl, max, erin]) traces(await board(who), hidden, `${who.username}'s board`);
        for (const who of [mia, erinOld, oscar]) {
            const own = await board(who);
            for (const period of ['all_time', 'week']) { assert.equal(own[period].me, null, who.username); assert.deepEqual(own[period].around, [], who.username); }
        }
        for (const u of [erinOld, erinOlder, mia]) {
            assert.equal((await req(`/api/v1/levels/people/${u.username}`)).status, 404, `${u.username}: no Levels page`);
            assert.equal(await cards.read(u.username), null, `${u.username}: not the warm card`);
            assert.equal((await feed(u)).level, null, `${u.username}: no level on old posts`);
        }
        assert.equal((await req('/api/v1/levels/people/board_oscar')).body.rank, null, 'opted out: no rank');
        assert.equal('level' in (await cards.read('board_oscar')), false, 'opted out: the card drops the level');
        assert.equal((await feed(oscar)).level, null);
        assert.deepEqual((await req(`/api/v1/levels/batch?subjects=${[erinOld, erinOlder, mia, max].map(u => u.subject_id).join(',')}`)).body,
            { levels: { [max.subject_id]: (await levels.total(db, max.id)).level } }, 'batch names only the live owner');

        // Warm again, just before the erasures: Erin's card is cached with her level.
        assert.equal((await cards.read('board_erin')).level, (await levels.total(db, erin.id)).level);
        const erase = async u => {
            const s = await accounts.scheduleDeletion(db, u, { auth_time: Math.floor(Date.now() / 1000) }, u.username);
            const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(s.body.deletion_id);
            assert.ok(await accounts.erase(db, work, { now: Date.parse(work.delete_after) }), `${u.username}: erased`);
        };
        await erase(erin); // the root, with her direct and nested folded accounts
        await erase(oscar); // opted out first: erasure deletes the preference row too
        const erased = [erin, erinOld, erinOlder, oscar];
        const tombstones = (await db.prepare(`SELECT username FROM users WHERE id IN (${erased.map(() => '?').join(',')})`).pluck().all(...erased.map(u => u.id)));
        assert.ok(tombstones.every(n => n.startsWith('deleted-')), JSON.stringify(tombstones));

        // Cold: no Levels row is left for any of them; the bystanders keep theirs, and Mia's history stays with Max's
        // account (it was not erased).
        assert.equal(await levelRows(erased), 0, 'no Levels row after the erasure');
        assert.deepEqual([(await levels.total(db, carl.id)).xp, (await levels.total(db, max.id)).xp, (await levels.total(db, mia.id)).xp], [300, 100, 600]);
        anon = await board();
        for (const period of ['all_time', 'week']) assert.deepEqual(rows(anon, period), [['board_carl', 300, 1], ['board_max', 100, 2]], period);
        traces(anon, [...erased, mia], 'anonymous board after erasure');
        for (const who of [carl, max]) traces(await board(who), [...erased, mia], `${who.username}'s board after erasure`);
        const own = await levels.board(db, erin.id);
        for (const period of ['all_time', 'week']) { assert.equal(own[period].me, null); assert.deepEqual(own[period].around, []); }
        for (const name of ['board_erin', 'board_oscar', ...tombstones]) {
            assert.equal((await req(`/api/v1/levels/people/${name}`)).status, 404, `${name}: no Levels page`);
            assert.equal(await cards.read(name), null, `${name}: not the warm card`);
        }
        assert.deepEqual((await req(`/api/v1/levels/batch?subjects=${[...erased, carl].map(u => u.subject_id).join(',')}`)).body,
            { levels: { [carl.subject_id]: (await levels.total(db, carl.id)).level } }, 'batch names only the bystander');
        for (const u of erased) {
            const actor = await feed(u);
            assert.equal(actor.level, null, `${u.username}: a tombstone has no level on old posts`);
            assert.ok(!JSON.stringify(actor).includes(u.display) && !JSON.stringify(actor).includes(u.username), `${u.username}: no old name on old posts`);
        }

        // Late writes after the erasure: a pending switch save and awards to the root and a folded subject bring
        // nothing back (no row, no default-on place on the board).
        for (const u of [erin, oscar]) assert.equal((await req('/api/v1/me/levels', u, 'PUT', { leaderboard: true })).status, 404, `${u.username}: no preference back`);
        for (const u of [erin, erinOld]) {
            await assert.rejects(levels.award(db, 'quest', { subject: u.subject_id, reason: 'quest.completed', amount: 50, idempotency_key: `late-${u.username}` }), { status: 404 });
        }
        assert.equal(await levelRows(erased), 0, 'nothing after a late write');
        for (const period of ['all_time', 'week']) assert.deepEqual(rows(await board(), period), [['board_carl', 300, 1], ['board_max', 100, 2]], period);
        console.log('levels board erased: opted-out, folded (direct and nested) and erased people off both boards, the card copy, people/batch and feed levels; bystanders kept; late writes refused');
    } finally { server.close(); }
    await globalThis.__ovNetworkTestDbClose?.();
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
