'use strict';
// An erased account leaves the network feed (audit 12-24). A streamer's Live card says "<name> went live: <title>" with
// the stream's first frame; after their account is erased, /api/v1/feed, /wall, /search and ?site=live name neither
// their subject nor their old name, and feed_items holds no row for them. A collector's late write stores nothing, and
// a row from an account erased before this rule (or written before the erasure committed) is left out of every read
// and removed by migrations/0140_feed_erased_accounts.sql.
//   node test/feed-erased-account.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');
const { newUserSubjectId } = require('../server/identity/subjects');
const store = require('../server/feed/store');
const { createFeedApi } = require('../server/feed/api');
const accounts = require('../server/identity/account-data');

(async () => {
    const log = console.log; console.log = () => {};
    const db = await getDb();
    console.log = log;
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const STREAMER = newUserSubjectId();
    const BYSTANDER = newUserSubjectId();
    const EARLIER = newUserSubjectId();   // erased before this rule; their row is still stored
    const streamer = await db.prepare("INSERT INTO users (username, display_name, password_hash, subject_id) VALUES ('nightowl', 'Zebulon Quill', 'x', ?) RETURNING *").get(STREAMER);
    await db.prepare("INSERT INTO users (username, display_name, password_hash, subject_id) VALUES ('bystander', 'Bea Stander', 'x', ?)").run(BYSTANDER);
    await db.prepare("INSERT INTO users (username, display_name, password_hash, subject_id, deleted_at) VALUES ('deleted-earlier', NULL, '!deleted', ?, ?)").run(EARLIER, iso(now - 86400000));

    const liveCard = (id, subject, name, at) => ({ source_service: 'live', source_type: 'stream', source_id: String(id), kind: 'live',
        title: `${name} went live: Night run`, url: `https://openvibe.live/@${id}`, site: 'live', site_name: 'Live',
        actor_name: name, actor_subject: subject, origin: 'user', occurred_at: iso(at), live_now: false,
        picture_url: `https://openvibe.live/api/thumbnails/first-${id}.jpg` });
    assert.ok((await store.upsertLiveItem(db, liveCard(101, STREAMER, 'Zebulon Quill', now - 60000))).created);
    await store.upsertItem(db, { source_service: 'community', source_type: 'paste', source_id: 'zq-1', kind: 'post',
        title: 'Zebulon Quill shared a Night run note', url: 'https://openvibe.community/p/zq-1', site: 'community', site_name: 'Community',
        actor_subject: STREAMER, counts: {}, occurred_at: iso(now - 90000) });
    assert.ok((await store.upsertLiveItem(db, liveCard(102, BYSTANDER, 'Bea Stander', now - 120000))).created);
    // A row written straight to the table (no fence), as one from before this change was.
    await db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name, actor_subject, actor_name, picture_url, occurred_at)
        VALUES ('live', 'stream', '103', 'live', 'Yolanda Earlier went live: Night run', 'https://openvibe.live/@103', 'live', 'Live', ?, 'Yolanda Earlier', 'https://openvibe.live/api/thumbnails/first-103.jpg', ?)`)
        .run(EARLIER, iso(now - 30000));
    await db.prepare("INSERT INTO feed_channel_people (handle, subject_id) VALUES ('nightowl', ?)").run(STREAMER);

    const feed = createFeedApi({ db, config: {}, publicKey: '', startCollectors: false, now: () => now });
    const app = express();
    app.use('/api/v1/feed', feed.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const get = async (p) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`);
        assert.strictEqual(res.status, 200, `${p} answers`);
        return JSON.stringify(await res.json());
    };
    const ANSWERS = ['/api/v1/feed?limit=40', '/api/v1/feed/wall?limit=40', '/api/v1/feed/search?q=Night%20run&limit=40', '/api/v1/feed?site=live&limit=40'];
    const read = async () => Object.fromEntries(await Promise.all(ANSWERS.map(async (p) => [p, await get(p)])));

    let answers = await read();
    for (const [p, body] of Object.entries(answers)) {
        assert.ok(body.includes('Zebulon Quill went live'), `${p}: the streamer's card shows while the account exists`);
        assert.ok(body.includes('Bea Stander went live'), `${p}: a bystander's card shows`);
        assert.ok(!body.includes('Yolanda Earlier') && !body.includes(EARLIER), `${p}: an account erased earlier shows nothing`);
    }

    // The erasure.
    const scheduled = await accounts.scheduleDeletion(db, streamer, { auth_time: Math.floor(now / 1000) }, 'nightowl');
    const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(scheduled.body.deletion_id);
    const erased = await accounts.erase(db, work, { now: Date.parse(work.delete_after) });
    assert.ok(erased, 'erased');
    assert.strictEqual(erased.feed_items, 2, 'the erasure counts the two cards it removed');
    assert.strictEqual(Number((await db.prepare('SELECT count(*) AS n FROM feed_items WHERE actor_subject = ?').get(STREAMER)).n), 0, 'feed_items holds no row for them');
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM feed_items WHERE title LIKE '%Zebulon Quill%'").get(), undefined, 'nor one with their old name');
    assert.strictEqual(await db.prepare('SELECT 1 AS x FROM feed_channel_people WHERE subject_id = ?').get(STREAMER), undefined, 'no handle names them');

    // A Live poll that read the stream list before the erasure writes after it: nothing is stored.
    const late = await store.upsertLiveItem(db, liveCard(104, STREAMER, 'Zebulon Quill', now - 10000));
    assert.deepStrictEqual([late.item, late.created], [null, false], 'a late Live card for an erased account is not stored');
    assert.strictEqual((await store.upsertItem(db, { ...liveCard(105, STREAMER, 'Zebulon Quill', now - 5000), source_type: 'recording', kind: 'video' })).item, null, 'nor any other late card');
    assert.strictEqual(Number((await db.prepare('SELECT count(*) AS n FROM feed_items WHERE actor_subject = ?').get(STREAMER)).n), 0, 'still no row');

    answers = await read();
    for (const [p, body] of Object.entries(answers)) {
        assert.ok(!body.includes(STREAMER), `${p}: no card names the erased subject`);
        assert.ok(!body.includes('Zebulon Quill'), `${p}: nor their old name`);
        assert.ok(!body.includes('first-101'), `${p}: nor shows the stream's first frame`);
        assert.ok(!body.includes('Yolanda Earlier') && !body.includes(EARLIER), `${p}: the earlier erased account still shows nothing`);
        assert.ok(body.includes('Bea Stander went live'), `${p}: the bystander's card stays`);
    }
    // The signed-in path filters the same way (the viewer's own subject is never a way back for an erased one).
    assert.strictEqual((await store.listItems(db, { viewerSubject: EARLIER, limit: 40 })).rows.some((r) => r.actor_subject === EARLIER), false, 'not even to its own subject');

    // Accounts erased before this release: the migration removes what they left.
    await db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0140_feed_erased_accounts.sql'), 'utf8'));
    assert.strictEqual(Number((await db.prepare('SELECT count(*) AS n FROM feed_items WHERE actor_subject = ?').get(EARLIER)).n), 0, 'the migration removes an earlier erased account\'s rows');
    assert.strictEqual(Number((await db.prepare('SELECT count(*) AS n FROM feed_items WHERE actor_subject = ?').get(BYSTANDER)).n), 1, 'and keeps everyone else\'s');

    server.close();
    console.log('feed-erased-account: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
