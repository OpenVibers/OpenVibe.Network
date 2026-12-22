'use strict';
// W3-RIGHTS-03: one owner fence for Levels. Awards, coin earns, backfill and the leaderboard switch lock the users
// row (users before wallets, as erasure does), so nothing writes Levels rows for an erased account in either order.
const assert = require('node:assert/strict');
const express = require('express');
const { getDb } = require('../server/db/database');
const accounts = require('../server/identity/account-data');
const levels = require('../server/levels/store');
const wallet = require('../server/coins/wallet');
const { settingsRouter } = require('../server/levels/routes');
const { backfill } = require('../scripts/backfill-levels');
const { newUserSubjectId } = require('../server/identity/subjects');

(async () => {
    const db = await getDb();
    const mk = name => db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING *').get(name, 'x', newUserSubjectId());
    const rows = async (table, id) => Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(id)).n);
    const quest = (u, key) => wallet.credit(db, { user_id: u.id, app_id: 'quest', amount: 10, reason: 'quest:first-follow', idempotency_key: key });
    const award = (u, key) => levels.award(db, 'quest', { subject: u.subject_id, reason: 'quest.completed', amount: 25, idempotency_key: key });
    const claims = { auth_time: Math.floor(Date.now() / 1000) };
    const eraseNow = async (u) => {
        const s = await accounts.scheduleDeletion(db, u, claims, u.username);
        const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(s.body.deletion_id);
        assert.ok(await accounts.erase(db, work, { now: Date.parse(work.delete_after) }), 'erased');
    };

    // The lock order: a quest earn takes the users row before the wallet row; an award before person_levels.
    const seen = []; const prepare = db.prepare.bind(db);
    db.prepare = sql => { seen.push(sql); return prepare(sql); };
    const ana = await mk('fence_ana');
    await quest(ana, 'fence:ana:1');
    const fence = seen.findIndex(q => /FROM users u WHERE u\.id = \? AND .* FOR SHARE/.test(q));
    assert.ok(fence >= 0 && fence < seen.findIndex(q => /UPDATE wallets/.test(q)), 'users locked before the wallet');
    seen.length = 0;
    await award(ana, 'fence:ana:award');
    const locked = seen.findIndex(q => /FROM users u WHERE u\.id = \? AND .* FOR SHARE/.test(q));
    assert.ok(locked >= 0 && locked < seen.findIndex(q => /INSERT INTO person_levels/.test(q)), 'users locked before person_levels');
    db.prepare = prepare;
    assert.equal((await levels.person(db, ana.id)).xp, 35, 'an ordinary person still earns');
    await assert.rejects(award(ana, 'fence:ana:award'), e => e.code === 'levels.duplicate');
    await quest(ana, 'fence:ana:1');
    assert.equal((await levels.person(db, ana.id)).xp, 35, 'repeats never double count');

    // A cancelled deletion leaves a live person who keeps earning.
    const cy = await mk('fence_cy');
    await accounts.scheduleDeletion(db, cy, claims, 'fence_cy');
    assert.equal((await accounts.cancelDeletion(db, cy.id)).status, 'cancelled');
    await award(cy, 'fence:cy:1');
    assert.equal((await levels.person(db, cy.id)).xp, 25);

    // The leaderboard switch over HTTP, with the session row a request already holds.
    let who = null;
    const app = express(); app.use(express.json());
    app.use('/me/levels', settingsRouter({ db, requireAuth: (req, _res, next) => { req.user = who; next(); } }));
    const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
    const put = async (u, on) => { who = u; return fetch(`http://127.0.0.1:${server.address().port}/me/levels`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ leaderboard: on }) }); };
    try {
        const ban = await mk('fence_banned');
        await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(ban.id);
        assert.equal((await put(ban, false)).status, 200, 'a ban still lets the person hide from the board');

        // Deletion first, then every late writer: no Levels row comes back and no rank shows.
        const dee = await mk('fence_dee');
        await award(dee, 'fence:dee:before');
        assert.equal((await put(dee, false)).status, 200);
        await db.prepare("INSERT INTO coin_transactions (user_id, app_id, delta, reason, idempotency_key) VALUES (?, 'quest', 40, 'quest:first-follow', 'fence:dee:old')").run(dee.id);
        await eraseNow(dee);
        assert.equal(await rows('person_levels', dee.id) + await rows('experience_events', dee.id), 0, 'award then erase leaves nothing');
        const r = await put(dee, true);
        assert.equal(r.status, 404); assert.equal((await r.json()).code, 'levels.person_not_found');
        await assert.rejects(award(dee, 'fence:dee:after'), e => e.code === 'levels.person_not_found');
        await assert.rejects(quest(dee, 'fence:dee:quest'), e => e.code === 'levels.person_not_found');
        assert.equal((await backfill(db, { apply: true })).awarded, 0, 'backfill never revives an erased owner');
        assert.equal(await rows('person_levels', dee.id) + await rows('experience_events', dee.id), 0, 'no prefs or progress after deletion');
        assert.equal((await levels.person(db, dee.id)).rank, null, 'no visible rank');
        assert.ok(!(await levels.board(db, null)).all_time.top.some(x => x.subject === dee.subject_id));
        assert.equal((await levels.person(db, ana.id)).xp, 35, 'the unrelated person is untouched');
    } finally { server.close(); }
    await globalThis.__ovNetworkTestDbClose?.();
    console.log('levels erasure fence: lock order, idempotent earns, cancelled deletion, ban opt-out and post-delete writers passed');
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
