'use strict';
// A followers item and a block (audit 12-24): a block ends the friendship but not the follow, so a follower the author
// blocked (or who blocked the author) stays on the follow list. Their feed, wall, Following, search and the menu's feed
// leave the author's followers items out while the block stands; another follower still sees them, and so does the author.
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const blocks = require('../server/identity/blocks');
const { createFeedApi } = require('../server/feed/api');
const { createFrameService } = require('../server/frame/service');

(async () => {
    const db = getDb();
    const at = (min) => new Date(Date.now() - min * 60000).toISOString();
    const AUTHOR = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6VA0', BLOCKED = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6VA1', OTHER = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6VA2';
    const person = async (name, subject) => (await db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING id').get(name, 'x', subject)).id;
    const ids = { [AUTHOR]: await person('fbauthor', AUTHOR), [BLOCKED]: await person('fbblocked', BLOCKED), [OTHER]: await person('fbother', OTHER) };
    for (const follower of [BLOCKED, OTHER]) {
        await db.prepare("INSERT INTO user_follows (follower_subject, target_type, target_id, active) VALUES (?, 'channel', ?, 1)").run(follower, AUTHOR);
    }
    await store.upsertItem(db, { source_service: 'community', source_type: 'thread', source_id: 'fb1', kind: 'post', title: 'Quiet words for followers',
        text: 'only my followers', url: 'https://openvibe.community/forum/status/fb1', site: 'community', site_name: 'Community',
        actor_subject: AUTHOR, visibility: 'followers', counts: {}, occurred_at: at(5), origin: 'user' });

    const key = crypto.randomBytes(32).toString('hex');
    const config = { jwt: { issuer: 'network.test' } };
    const tokenOf = (subject) => jwt.sign({ sub: String(ids[subject]) }, key, { issuer: config.jwt.issuer, expiresIn: '1h' });
    const feed = createFeedApi({ db, config, publicKey: key, startCollectors: false });
    const app = express();
    app.use('/api/v1/feed', feed.router);
    app.use('/api/frame', (await createFrameService(db, { services: {} }, null, { feed })).router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const PATHS = ['/api/v1/feed?', '/api/v1/feed/wall?', '/api/v1/feed?following=1&', '/api/v1/feed/wall?following=1&',
        '/api/v1/feed/search?q=quiet&', '/api/v1/feed/search?q=quiet&following=1&', '/api/frame/feed?', '/api/frame/feed?following=1&'];
    const sees = async (subject, path) => {
        const r = await fetch(`${base}${path}limit=20`, { headers: { Authorization: `Bearer ${tokenOf(subject)}` } });
        assert.strictEqual(r.status, 200, `${path} answers`);
        return ((await r.json()).items || []).some((x) => x.title === 'Quiet words for followers');
    };
    const everywhere = async (subject, want, why) => {
        for (const path of PATHS) assert.strictEqual(await sees(subject, path), want, `${path}: ${why}`);
    };
    try {
        await everywhere(BLOCKED, true, 'a follower sees a followers item before any block');

        // The author blocks a follower. A block ends the follow (follows.test.js); a pair blocked before that rule still has
        // one, so it is put back here: even then the item leaves that person's answers.
        const oldFollow = () => db.prepare('UPDATE user_follows SET active = 1 WHERE follower_subject = ? AND target_id = ?').run(BLOCKED, AUTHOR);
        await blocks.setBlock(db, AUTHOR, BLOCKED, true);
        assert.strictEqual((await oldFollow()).changes, 1, 'an older follow stands beside the block');
        await everywhere(BLOCKED, false, 'a follower the author blocked does not see it');
        await everywhere(OTHER, true, 'another follower still sees it');
        for (const path of ['/api/v1/feed?', '/api/v1/feed/wall?', '/api/v1/feed/search?q=quiet&']) {
            assert.strictEqual(await sees(AUTHOR, path), true, `${path}: the author still sees their own item`);
        }
        const read = await store.listItems(db, { viewerSubject: BLOCKED, followed: await store.followedSubjects(db, BLOCKED), limit: 20 });
        assert.ok(!read.rows.some((r) => r.source_id === 'fb1'), 'listItems itself leaves it out');

        // Unblocked, that follow counts again.
        await blocks.setBlock(db, AUTHOR, BLOCKED, false);
        await everywhere(BLOCKED, true, 'after the unblock the follower sees it again');

        // The other way round: the follower blocks the author.
        await blocks.setBlock(db, BLOCKED, AUTHOR, true);
        await oldFollow();
        await everywhere(BLOCKED, false, 'a follower who blocked the author does not see it');
        await everywhere(OTHER, true, 'another follower still sees it');
    } finally {
        server.close();
    }
    console.log('feed-followers-blocks: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
