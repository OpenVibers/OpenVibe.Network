'use strict';
// W3-RIGHTS-03: what the Levels leaderboard switch hides, read warm (just before the change) and cold (after it).
// Off hides the person from both boards, their rank, and the level on their card and feed posts. The public page,
// levels/people and levels/batch still show the level: broadening that waits on a product decision, so this test pins
// today's scope, and checks that the setting's text in /my and the README say the same.
// Review of #1625 on e72f79dd (C1): the README's claims were checked by hand only. Each one is now read from the real
// routes: the Cache-Control of every surface it names (the README must quote the header the route sends), the level the
// public page and profile@1 still show, and the rank levels/people gives (the board's own, for every kind of account).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { getDb } = require('../server/db/database');
const levels = require('../server/levels/store');
const { publicRouter, settingsRouter } = require('../server/levels/routes');
const { createPublicProfiles } = require('../server/profile/public');
const { createUserCards } = require('../server/profile/card');
const { actorsFor, createFeedApi } = require('../server/feed/api');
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

    const tokens = { 'Bearer alpha': alpha, 'Bearer beta': beta, 'Bearer probe': probe };
    const auth = (req, res, next) => { const u = tokens[req.headers.authorization]; if (!u) return res.sendStatus(401); req.user = { id: u.id }; next(); };
    const app = express(); app.use(express.json());
    app.use('/api/v1/levels', publicRouter({ db, requireAuth: auth }));
    app.use('/api/v1/me/levels', settingsRouter({ db, requireAuth: auth }));
    // The card, the public page, profile@1 and the feed, as server/index.js mounts them (other services down).
    const down = async () => { throw new Error('down'); };
    await db.prepare("UPDATE site_settings SET value='true' WHERE key='user_card_enabled'").run();
    const pageProfiles = createPublicProfiles({ db, fetchImpl: down, log: { warn() {} } });
    const liveCards = createUserCards({ db, profiles: pageProfiles, fetchImpl: down });
    app.get('/api/v1/people/:username/card', liveCards.api);
    app.use('/api/v1/profiles', pageProfiles.api);
    app.get('/@:username', pageProfiles.pageHandler);
    app.use('/api/v1/feed', createFeedApi({ db, fetchImpl: down, startCollectors: false, log: { warn() {}, error() {}, log() {} } }).router);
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
        // The public page and profile@1 too, as the README and /my say.
        assert.equal((await get('/api/v1/profiles/scope_alpha')).profile.level.level, alphaLevel, 'profile@1 keeps the level');
        const pageHtml = await (await fetch(base + '/@scope_alpha')).text();
        assert.ok(pageHtml.includes(`>Level ${alphaLevel}</a>`), 'the public page keeps the level');
        assert.equal((await (await fetch(base + '/api/v1/people/scope_alpha/card')).json()).level, undefined, 'the mounted card hides it');

        // The delay the README states is the Cache-Control each route sends; the README quotes exactly those headers.
        const header = async (p, token) => (await fetch(base + p, token ? { headers: { Authorization: token } } : {})).headers.get('cache-control');
        const cc = {
            board: await header('/api/v1/levels/board'),
            boardSignedIn: await header('/api/v1/levels/board', 'Bearer alpha'),
            people: await header('/api/v1/levels/people/scope_alpha'),
            card: await header('/api/v1/people/scope_alpha/card'),
            feed: await header('/api/v1/feed?limit=1'),
            feedSignedIn: await header('/api/v1/feed?limit=1', 'Bearer alpha'),
            setting: await header('/api/v1/me/levels', 'Bearer alpha'),
        };
        assert.deepEqual(cc, { board: 'public, max-age=30', boardSignedIn: 'private, max-age=30', people: 'public, max-age=30', card: 'no-store',
            feed: 'public, max-age=30', feedSignedIn: 'private, no-store', setting: 'private, no-store' }, 'nothing outlives the switch by more than 30 seconds');
        const readmeText = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
        const section = readmeText.slice(readmeText.indexOf('### What the leaderboard switch hides'), readmeText.indexOf('\n## ', readmeText.indexOf('### What the leaderboard switch hides'))).replace(/\s+/g, ' ');
        for (const claim of [
            'The delay after a change is HTTP caching only, at most 30 seconds',
            `the board's anonymous copy and \`GET /api/v1/levels/people/:username\` (the \`rank\`) are \`Cache-Control: ${cc.people}\``,
            `a signed-in board read is \`${cc.boardSignedIn}\``,
            `The card (\`${cc.card}\`) and a signed-in feed (\`${cc.feedSignedIn}\`) change at once`,
            `the anonymous feed is \`${cc.feed}\` like the board`,
        ]) assert.ok(section.includes(claim), `the README says: ${claim}`);
        assert.equal(cc.board, cc.people, 'the anonymous board and the rank share one header, as the README says');

        // Back on: the same progress, the same place, nothing lost or counted twice.
        await setBoard(true);
        board = await get('/api/v1/levels/board');
        for (const period of ['all_time', 'week']) assert.deepEqual(board[period].top.map(r => [r.username, r.xp]), [['scope_alpha', 500], ['scope_beta', 200]], period);
        assert.equal((await card()).level, alphaLevel);

        // The rank levels/people gives is the board's own, for every kind of account the board leaves out: banned,
        // deleted, folded, without a subject, hidden, and a test account (counted only in its own view).
        const extra = async (username, xp, set) => {
            const who = await person(username);
            await earn(who, xp, `scope-${username}`);
            if (set) await db.prepare(`UPDATE users SET ${set} WHERE id = ?`).run(who.id);
            return who;
        };
        await extra('scope_banned', 3000, 'is_banned = 1');
        const gone = await extra('scope_gone', 2900);
        await require('../server/identity/usernames').retire(db, { id: gone.id }, Date.now());
        await db.prepare('UPDATE users SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?').run(gone.id);
        await extra('scope_folded', 2800, `merged_into = ${beta.id}`);
        await extra('scope_nosubject', 2700, 'subject_id = NULL');
        const hidden = await extra('scope_hidden', 2600);
        await db.prepare('UPDATE person_levels SET leaderboard = false WHERE user_id = ?').run(hidden.id);
        await extra('scope_tie', 500);
        for (const [who, token] of [[alpha, 'Bearer alpha'], [beta, 'Bearer beta'], [probe, 'Bearer probe']]) {
            const seen = await get('/api/v1/levels/board', token);
            const rank = (await get(`/api/v1/levels/people/${who.username}`)).rank;
            assert.equal(rank, seen.all_time.me.rank, `${who.username}: levels/people gives the board's rank`);
        }
        assert.deepEqual((await get('/api/v1/levels/board')).all_time.top.map(r => [r.username, r.rank]),
            [['scope_alpha', 1], ['scope_tie', 2], ['scope_beta', 3]], 'the board leaves them out; a tie goes to the older account');
        assert.equal((await get('/api/v1/levels/people/scope_hidden')).rank, null);
        assert.equal((await get('/api/v1/levels/people/scope_probe')).rank, 1, 'a test account counts itself only');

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
