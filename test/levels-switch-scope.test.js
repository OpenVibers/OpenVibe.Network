'use strict';
// W3-RIGHTS-03: what the Levels leaderboard switch hides, read warm (just before the change) and cold (after it).
// Off hides the person from both boards, their rank, and the level on their card and feed posts. The public page,
// levels/people and levels/batch still show the level: broadening that waits on a product decision, so this test pins
// today's scope, and checks that the setting's text in /my and the README say the same.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { getDb } = require('../server/db/database');
const levels = require('../server/levels/store');
const { publicRouter, settingsRouter } = require('../server/levels/routes');
const { createPublicProfiles } = require('../server/profile/public');
const { createUserCards } = require('../server/profile/card');
const { actorsFor } = require('../server/feed/api');
const { newUserSubjectId } = require('../server/identity/subjects');

(async () => {
    const db = await getDb();
    const person = async (username, extra = '') => {
        const subject = newUserSubjectId();
        const row = await db.prepare(`INSERT INTO users(username, password_hash, display_name, subject_id${extra ? ', is_test' : ''})
            VALUES (?, 'unused', ?, ?${extra ? ', 1' : ''}) RETURNING id`).get(username, username, subject);
        return { id: Number(row.id), username, subject };
    };
    const alpha = await person('scope_alpha');
    const beta = await person('scope_beta');
    const probe = await person('scope_probe', 'test');
    const earn = (who, amount, key) => levels.award(db, 'quest', { subject: who.subject, reason: 'quest.completed', amount, idempotency_key: key });
    await earn(alpha, 500, 'scope-a');
    await earn(beta, 200, 'scope-b');
    await earn(probe, 900, 'scope-p');
    const alphaLevel = (await levels.total(db, alpha.id)).level;

    const tokens = { 'Bearer alpha': alpha, 'Bearer beta': beta };
    const auth = (req, res, next) => { const u = tokens[req.headers.authorization]; if (!u) return res.sendStatus(401); req.user = { id: u.id }; next(); };
    const app = express(); app.use(express.json());
    app.use('/api/v1/levels', publicRouter({ db, requireAuth: auth }));
    app.use('/api/v1/me/levels', settingsRouter({ db, requireAuth: auth }));
    const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (p, token) => (await fetch(base + p, token ? { headers: { Authorization: token } } : {})).json();
    const setBoard = async (on) => {
        const r = await fetch(base + '/api/v1/me/levels', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer alpha' }, body: JSON.stringify({ leaderboard: on }) });
        assert.equal(r.status, 200);
    };

    // The card: Quest and Live are down (absent, never guessed); the clock stands still, so a second read is a cache hit
    // unless the policy changed.
    const profiles = createPublicProfiles({ db });
    const cards = createUserCards({ db, profiles, fetchImpl: async () => { throw new Error('down'); }, now: () => 1_000_000 });
    const card = () => cards.read(alpha.username);
    const feedLevel = async () => (await actorsFor(db, [{ actor_subject: alpha.subject }])).get(alpha.subject).level;
    const names = board => JSON.stringify(board);

    try {
        // Warm: on the board, ranked, with a level everywhere. The test account is kept off the public board.
        let board = await get('/api/v1/levels/board');
        for (const period of ['all_time', 'week']) {
            assert.deepEqual(board[period].top.map(r => r.username), ['scope_alpha', 'scope_beta'], period);
            assert.deepEqual(Object.keys(board[period].top[0]).sort(), ['display_name', 'level', 'rank', 'subject', 'username', 'xp']);
        }
        assert.equal(board.week.top[0].xp, 500);
        assert.equal((await get('/api/v1/levels/board', 'Bearer alpha')).all_time.me.rank, 1);
        // The person's own rank is the board's: the hidden test account ahead of them is not counted.
        assert.equal((await get('/api/v1/levels/people/scope_alpha')).rank, 1);
        assert.equal((await get('/api/v1/levels/people/scope_beta')).rank, 2);
        assert.equal((await card()).level, alphaLevel);
        assert.equal(await feedLevel(), alphaLevel);
        assert.equal((await get('/api/v1/me/levels', 'Bearer alpha')).leaderboard, true, 'on by default');

        await setBoard(false);
        assert.equal((await get('/api/v1/me/levels', 'Bearer alpha')).leaderboard, false);

        // Cold: off both boards, in nobody's view of them, no rank, no level on the card (not the warm cached copy) or posts.
        board = await get('/api/v1/levels/board');
        assert.ok(!names(board).includes(alpha.subject) && !names(board).includes('scope_alpha'), 'nothing of alpha on the public board');
        for (const period of ['all_time', 'week']) assert.deepEqual(board[period].top.map(r => [r.username, r.rank]), [['scope_beta', 1]], period);
        const own = await get('/api/v1/levels/board', 'Bearer alpha');
        for (const period of ['all_time', 'week']) { assert.equal(own[period].me, null); assert.deepEqual(own[period].around, []); }
        const theirs = await get('/api/v1/levels/board', 'Bearer beta');
        assert.ok(!names(theirs).includes(alpha.subject), "not in another person's around");
        assert.equal(theirs.all_time.me.rank, 1);
        const profile = await get('/api/v1/levels/people/scope_alpha');
        assert.equal(profile.rank, null);
        assert.equal('level' in (await card()), false, 'the card drops the level at once');
        assert.equal(await feedLevel(), null);

        // Still shown, by today's scope (a product decision would change this): the level and experience on the
        // Levels profile read and the batch read other sites use next to a name.
        assert.equal(profile.xp, 500);
        assert.equal(profile.level, alphaLevel);
        assert.deepEqual(await get(`/api/v1/levels/batch?subjects=${alpha.subject}`), { levels: { [alpha.subject]: alphaLevel } });

        // Back on: the same progress, the same place, nothing lost or counted twice.
        await setBoard(true);
        board = await get('/api/v1/levels/board');
        for (const period of ['all_time', 'week']) assert.deepEqual(board[period].top.map(r => [r.username, r.xp]), [['scope_alpha', 500], ['scope_beta', 200]], period);
        assert.equal((await card()).level, alphaLevel);

        // The words people read say the same scope.
        const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'my.html'), 'utf8');
        const text = (html.match(/<small id="levels-board-scope">([^<]*)<\/small>/) || [])[1] || '';
        for (const word of ['leaderboards', 'your card', 'your posts', 'public page', 'chat']) assert.ok(text.includes(word), `the setting says "${word}"`);
        const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
        assert.match(readme, /### What the leaderboard switch hides[\s\S]*product decision that has\s+not been made/);
        console.log('levels switch scope: warm/cold board, rank, card and feed level hidden; profile/batch level kept; text matches');
    } finally { server.close(); }
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
