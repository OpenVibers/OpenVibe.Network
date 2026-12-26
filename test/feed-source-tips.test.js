'use strict';
// Plan card 31 (SRC-01), Tips: what OpenVibe.Tips really serves at /api/v1/feed/public (its creators' public goals),
// read by Network's site-feeds beyond its 50-row page. Nothing here is a model of Tips: test/fixtures/tips-feed holds
// Tips' own producer byte for byte at the commit in its PIN.json (server/feed-source.js with its SQL, the Vibes scale,
// the profiles and goals code that writes the rows, and the migrations behind tip_goals, creator_tip_profiles and
// tip_feed_publications), checked by git blob sha below. It runs on a database of its own (Tips', as in production),
// behind Express on a loopback port, and Network's real reader and database read it. Creators and goals are synthetic
// and written with Tips' own profiles and goals functions. Two stand-ins only: the goal events and overlay pushes a
// goal change sends elsewhere (not read by the feed), and Network's account lookup (each creator a real, non-test
// account unless the test says otherwise).
//
// Checked: both reader orders (a reader at limit=100 before Network's first read, and after it), the restored goals
// below the page, the page edge cut through goals of one time, newest and oldest, a changed target and description
// below and inside the page, a closed goal, amounts hidden and shown again, a page switched off and on again (back at
// the original times), a banned creator and their return, an unchanged 304, an account lookup outage (503) that keeps
// the validator and answers 304 after it, a change during the outage that arrives after it, a failed write rolled
// back then retried without the validator, the last goal, the empty list, and another site's rows left alone.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { createTestDb } = require('openvibe-sdk/testing');
const { sql } = require('openvibe-sdk/db');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const feedStore = require('../server/feed/store');
const { SITES } = require('../server/frame/sites');

const TIPS = path.join(__dirname, 'fixtures', 'tips-feed');
const PIN = JSON.parse(fs.readFileSync(path.join(TIPS, 'PIN.json'), 'utf8'));
const blobSha = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const tipsDbFiles = require(path.join(TIPS, 'server', 'db.js'));
const tipsFeed = require(path.join(TIPS, 'server', 'feed-source.js'));
const { createProfiles } = require(path.join(TIPS, 'server', 'domain', 'profiles.js'));
const { createGoals } = require(path.join(TIPS, 'server', 'domain', 'goals.js'));
const { createVibesScale } = require(path.join(TIPS, 'server', 'vibes-scale.js'));

const BASE = Date.parse('2026-12-01T00:00:00.000Z');
const CREATORS = [0, 1, 2, 3, 4].map((k) => `usr_01KS${'0'.repeat(20)}T${k}`);
// Goal n belongs to creator n % 4, except the newest of the first sixty, 59, the only goal of creator 4.
const creatorOf = (n) => (n === 59 ? CREATORS[4] : CREATORS[n % 4]);
const goalsOf = (k, upTo = 60) => Array.from({ length: upTo + 1 }, (_, n) => n).filter((n) => creatorOf(n) === CREATORS[k]);
// Goals 8, 9 and 10 were set up in the same instant: Tips orders by time then id, so its 50-row page edge cuts
// through goals that share one `at`.
const atOf = (n) => new Date(BASE + (n >= 8 && n <= 10 ? 10 : n) * 60_000).toISOString();
const nums = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const targetOf = (n) => 5000 + n * 100;   // Vibes units: 5000 reads 50.00 at par
const descOf = (n) => `For new stream gear, goal ${n}.`;
const textOf = (target, description, { hidden = false, closed = false } = {}) =>
    [hidden ? '0% funded' : `0.00 of ${(target / 100).toFixed(2)} Vibes (0%)`, closed ? 'closed' : null, description].filter(Boolean).join(' · ');

(async () => {
    // The fixture is Tips' code at the pinned commit, unchanged: every file's git blob sha is the one Tips' tree has.
    assert.match(PIN.commit, /^[0-9a-f]{40}$/);
    assert.strictEqual(PIN.repo, 'OpenVibers/OpenVibe.Tips');
    for (const [file, sha] of Object.entries(PIN.files)) {
        assert.strictEqual(blobSha(fs.readFileSync(path.join(TIPS, file))), sha, `${file} is Tips' file at ${PIN.commit.slice(0, 8)}`);
    }
    assert.deepStrictEqual(fs.readdirSync(path.join(TIPS, 'migrations')).sort(), Object.keys(PIN.files).filter((f) => f.startsWith('migrations/')).map((f) => f.slice(11)).sort());

    const db = getDb();
    const tips = SITES.find((s) => s.id === 'tips');
    assert.ok(tips && tips.status === 'open', 'Tips is an open site, so site-feeds reads it');
    const siteUrl = tips.url && /^https:\/\//.test(tips.url) ? new URL(tips.url).origin : `https://${tips.host}`;
    assert.strictEqual(siteUrl, tipsFeed.ORIGIN, 'Network reads Tips where Tips links its goals');

    // Tips' own database with Tips' own migrations, and Tips' clock.
    const tipsTest = await createTestDb({ migrations: tipsDbFiles.MIGRATIONS, store: 'pglite', service: 'tips', max: 2 });
    const tdb = tipsTest.db;
    let tipsNow = Date.parse('2026-12-22T00:00:00.000Z');
    // The transaction and lock wiring of Tips' domain context (server/domain/index.js), with the goal events and
    // overlay pushes stood in.
    const ctx = { db: tdb, now: () => tipsNow, log: null, accounts: null, indexnow: null,
        config: { baseUrl: tipsFeed.ORIGIN, limits: { goalTitleChars: 120, maxBits: 100_000_000, ttsHardCap: 500 } },
        outbox: { emitIn: async () => {} }, overlays: { addGoalDelivery: async () => {} } };
    ctx.tx = (fn, opts) => tdb.tx(async (t) => { t.after = () => {}; return fn(t); }, opts);
    ctx.lockCreator = (t, subject) => t.maybe(sql`SELECT creator_subject FROM creator_tip_profiles WHERE creator_subject = ${subject} FOR UPDATE`);
    const profiles = createProfiles(ctx);
    const goals = createGoals(ctx);

    // Network's account lookup: every creator a real account; a banned one, or an outage, when the test says so.
    const banned = new Set();
    let accountsDown = false;
    const accounts = { many: async (subjects) => {
        if (accountsDown) throw new Error('connection refused');
        return Object.fromEntries(subjects.filter((s) => CREATORS.includes(s)).map((s) => [s, { is_test: false, banned: banned.has(s) }]));
    } };
    const vibes = createVibesScale({ billing: { rates: async () => ({ vibes_scale: 2 }) }, now: () => tipsNow, log: null });
    const feed = tipsFeed.createTipsFeed({ db: tdb, vibes, accounts, log: null, now: () => tipsNow });
    const app = express();
    app.get(tipsFeed.FEED_PATH, feed.handler);
    const server = await new Promise((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    const local = `http://127.0.0.1:${server.address().port}`;
    assert.strictEqual(tipsFeed.FEED_PATH, '/api/v1/feed/public');

    const asked = [];
    let lastTag = null;
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        assert.strictEqual(`${u.origin}${u.pathname}`, `${tipsFeed.ORIGIN}/api/v1/feed/public`, 'Network asks Tips\' own address');
        asked.push((opts.headers && opts.headers['If-None-Match']) || null);
        const res = await fetch(`${local}${u.pathname}${u.search}`, opts);
        if (res.status === 200) lastTag = res.headers.get('etag');
        return res;
    };
    // Another reader of the same list (the site's own page, an agent at limit=100): a plain GET, no validator.
    const reader = async (limit) => { const res = await fetch(`${local}${tipsFeed.FEED_PATH}?limit=${limit}`); assert.strictEqual(res.status, 200); return await res.json(); };
    const peek = async () => await reader(50);   // what Network's page holds now (Tips records the same 50 again)

    const goal = [];   // n → Tips' goal id
    const add = async (n) => {
        const was = tipsNow;
        tipsNow = Date.parse(atOf(n));
        try {
            goal[n] = (await goals.create(creatorOf(n), { title: `Goal ${n}`, description: descOf(n), target_amount: targetOf(n) })).id;
        } finally { tipsNow = was; }
    };
    const page = async (k, patch) => { tipsNow += 1000; await profiles.update(CREATORS[k], patch); };
    const edit = async (n, input) => { tipsNow += 1000; await goals.update(await goals.get(tdb, goal[n]), input); };
    // Tips' order, newest first and then id: the order its page is cut in.
    const byFeed = (ns) => ns.slice().sort((a, b) => Date.parse(atOf(b)) - Date.parse(atOf(a)) || (goal[a] < goal[b] ? 1 : -1));
    const idsOf = (ns) => ns.map((n) => goal[n]).sort();
    const without = (ns, gone) => ns.filter((n) => !gone.includes(n));
    let t = Date.parse('2026-12-22T00:00:00.000Z');
    let feeds = null;
    // A fresh start: Tips' tables and Network's Tips rows emptied, and a reader with no validator yet.
    const fresh = async () => {
        await tdb.exec('DELETE FROM tip_feed_publications');
        await tdb.exec('DELETE FROM tip_goals');
        await tdb.exec('DELETE FROM creator_tip_profiles');
        banned.clear();
        await db.prepare("DELETE FROM feed_items WHERE source_service IN ('tips', 'tools')").run();
        await feedStore.upsertItem(db, { source_service: 'tools', source_type: 'tool', source_id: 'tool_keep', kind: 'update', title: 'Another site',
            url: 'https://openvibe.tools/keep', site: 'tools', site_name: 'Tools', origin: 'system', visibility: 'public', occurred_at: atOf(0) });
        feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'tips', name: tips.name, url: siteUrl }] });
        for (let k = 0; k < CREATORS.length; k++) {
            await profiles.ensure(CREATORS[k], { username: `creator${k}`, displayName: `Creator ${k}` });
            await page(k, { page_enabled: true });
        }
        for (let n = 0; n < 60; n++) await add(n);
    };
    const poll = async () => { t += 5 * 60_000; tipsNow += 60_000; asked.length = 0; return await feeds.run(); };
    const rows = async () => await db.prepare("SELECT source_type, source_id, title, text, url, occurred_at FROM feed_items WHERE source_service = 'tips' ORDER BY source_id").all();
    const ids = async () => (await rows()).map((r) => r.source_id);
    const row = async (n) => (await rows()).find((r) => r.source_id === goal[n]);
    const atRow = async (n) => new Date((await row(n)).occurred_at).toISOString();
    const toolsLeft = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'tools'").all()).map((r) => r.source_id);
    const all = nums(0, 59);

    // Reader order 1: a reader at limit=100 reads before Network's first read. All sixty are then recorded as served,
    // so Tips' 50-row answer carries the ten below the page in `restored`, and Network takes all sixty at their times.
    await fresh();
    assert.strictEqual((await reader(100)).items.length, 60);
    let body = await peek();
    assert.deepStrictEqual(body.items.map((i) => i.id), byFeed(all).slice(0, 50).map((n) => goal[n]), 'Tips\' page: the newest 50');
    assert.deepStrictEqual(body.restored.map((i) => i.id), byFeed(all).slice(50).map((n) => goal[n]), 'the ten below the page come back in restored');
    assert.deepStrictEqual(body.withdrawn, []);
    let r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 60, [null]], 'the first read has no validator and takes all sixty');
    assert.deepStrictEqual(await ids(), idsOf(all));
    assert.strictEqual(await atRow(0), atOf(0), 'a restored goal keeps the time it was set up');
    assert.strictEqual((await row(7)).text, textOf(targetOf(7), descOf(7)));

    // Reader order 2, from a fresh start: Network reads first and gets the newest 50, nothing older.
    await fresh();
    const tie = byFeed([8, 9, 10]);
    const onPage = byFeed(all).slice(0, 50);
    assert.ok(onPage.includes(tie[0]) && !onPage.includes(tie[1]) && !onPage.includes(tie[2]), 'the edge cuts through goals of one time');
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 50, [null]]);
    assert.deepStrictEqual(await ids(), idsOf(onPage), 'newest 59 down to the page edge');
    const first = await row(59);
    assert.strictEqual(first.url, `${tipsFeed.ORIGIN}/u/${CREATORS[4]}/goals`);
    assert.strictEqual(first.source_type, 'goal');
    assert.strictEqual(first.title, 'Goal 59');
    assert.strictEqual(first.text, textOf(targetOf(59), descOf(59)), 'Tips\' own card line: progress in Vibes, then the description');
    assert.strictEqual(new Date(first.occurred_at).toISOString(), atOf(59), 'a goal keeps the time it was set up');
    assert.strictEqual(await atRow(tie[0]), atOf(8), 'the edge goal shares its instant with the two below it');

    // Nothing changed: the next read sends the validator and Tips answers 304.
    const tag1 = lastTag;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag1]], 'unchanged answers 304');
    assert.deepStrictEqual(await ids(), idsOf(onPage));

    // Then the reader at limit=100: the ten below Network's page are served once, so Tips' next answer to Network
    // differs (they are in `restored`) and Network takes them.
    assert.strictEqual((await reader(100)).items.length, 60);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 10, [tag1]], 'the old validator no longer matches');
    assert.deepStrictEqual(await ids(), idsOf(all), 'all sixty, both edge goals below the page too');
    assert.strictEqual(await atRow(0), atOf(0), 'the oldest keeps its place');

    // A newer goal pushes the edge goal past the page: Tips replays it in restored, and it stays at its own time.
    await add(60);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created], [1, 1]);
    assert.ok((await peek()).restored.some((i) => i.id === goal[tie[0]]), 'the edge goal is below the page now');
    assert.deepStrictEqual(await ids(), idsOf(nums(0, 60)), 'newest added, nothing past the edge lost');
    assert.strictEqual(await atRow(tie[0]), atOf(10));

    // A changed target and description below the page reach the card through restored; it keeps its place.
    await edit(5, { target_amount: 12000, description: 'Now for a better microphone.' });
    r = await poll();
    assert.strictEqual(r.changed, 1);
    assert.strictEqual((await row(5)).text, textOf(12000, 'Now for a better microphone.'));
    assert.strictEqual((await row(5)).title, 'Goal 5');
    assert.strictEqual(await atRow(5), atOf(5));
    // And inside the page, through items.
    await edit(55, { title: 'Goal 55, a new camera' });
    await poll();
    assert.strictEqual((await row(55)).title, 'Goal 55, a new camera');
    assert.strictEqual(await atRow(55), atOf(55));
    // A closed goal below the page stays public and says so.
    tipsNow += 1000;
    await goals.close(await goals.get(tdb, goal[2]));
    await poll();
    assert.strictEqual((await row(2)).text, textOf(targetOf(2), descOf(2), { closed: true }));
    assert.strictEqual(await atRow(2), atOf(2));

    // Creator 3 hides goal amounts: every one of their goals, below the page and on it, shows the percentage only.
    await page(3, { page: { goal_amounts: false } });
    await poll();
    assert.strictEqual((await row(3)).text, textOf(targetOf(3), descOf(3), { hidden: true }));
    assert.strictEqual((await row(51)).text, textOf(targetOf(51), descOf(51), { hidden: true }));
    await page(3, { page: { goal_amounts: true } });
    await poll();
    assert.strictEqual((await row(3)).text, textOf(targetOf(3), descOf(3)), 'shown again');

    // Creator 1 switches their page off: Tips withdraws their goals and only those leave.
    await page(1, { page_enabled: false });
    body = await peek();
    assert.deepStrictEqual(body.withdrawn, idsOf(goalsOf(1)).map((id) => ({ id, type: 'goal' })));
    await poll();
    assert.deepStrictEqual(await ids(), idsOf(without(nums(0, 60), goalsOf(1))), 'the page\'s goals leave; the rest of the history stays');
    // Switched on again: they come back at their original times, the ones below the page through restored.
    await page(1, { page_enabled: true });
    body = await peek();
    assert.deepStrictEqual([body.withdrawn, body.restored.some((i) => i.id === goal[1])], [[], true]);
    await poll();
    assert.deepStrictEqual(await ids(), idsOf(nums(0, 60)));
    assert.deepStrictEqual([await atRow(1), await atRow(57)], [atOf(1), atOf(57)], 'republished at the original times, not as new posts');
    assert.strictEqual((await row(5)).text, textOf(12000, 'Now for a better microphone.'), 'with the fields as they are now');

    // A banned creator's goals leave; lifted, they return the same way.
    banned.add(CREATORS[2]);
    await poll();
    assert.deepStrictEqual(await ids(), idsOf(without(nums(0, 60), goalsOf(2))));
    banned.delete(CREATORS[2]);
    await poll();
    assert.deepStrictEqual(await ids(), idsOf(nums(0, 60)));
    assert.strictEqual(await atRow(6), atOf(6));

    // Network's account lookup is down: Tips answers 503, nothing changes, and the next read still sends the old
    // validator, which Tips answers with 304 once the lookup is back.
    const tag2 = lastTag;
    accountsDown = true;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]]);
    const outage = await fetch(`${local}${tipsFeed.FEED_PATH}?limit=50`);
    assert.deepStrictEqual([outage.status, outage.headers.get('cache-control'), (await outage.json()).code], [503, 'no-store', 'feed.unavailable']);
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]], 'a second failed read keeps the validator too');
    accountsDown = false;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]], 'back up and unchanged: 304 on the old validator');
    assert.deepStrictEqual(await ids(), idsOf(nums(0, 60)));
    // A change made during an outage arrives after it: the old validator no longer matches.
    accountsDown = true;
    await edit(7, { description: 'Changed while the list was down.' });
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]]);
    assert.strictEqual((await row(7)).text, textOf(targetOf(7), descOf(7)), 'nothing applied during the outage');
    accountsDown = false;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [1, [tag2]]);
    assert.strictEqual((await row(7)).text, textOf(targetOf(7), 'Changed while the list was down.'));
    assert.notStrictEqual(lastTag, tag2);

    // A write fails partway through Tips' answer: the whole answer rolls back, and the next read asks without a
    // validator, so the change is applied rather than skipped behind a 304. Creator 0's goals are the oldest (0) and
    // the newest (60).
    await page(0, { page_enabled: false });
    await edit(1, { title: 'Goal 1, now a desk' });
    const upsert = feedStore.upsertItem;
    let calls = 0;
    feedStore.upsertItem = async (...a) => { if (++calls === 3) throw new Error('write failed'); return await upsert(...a); };
    try { r = await poll(); } finally { feedStore.upsertItem = upsert; }
    assert.strictEqual(r.changed, 0);
    assert.deepStrictEqual(await ids(), idsOf(nums(0, 60)), 'rolled back: the withdrawal did not half apply');
    assert.strictEqual((await row(1)).title, 'Goal 1');
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [1, [null]], 'the retry has no validator');
    assert.deepStrictEqual(await ids(), idsOf(without(nums(0, 60), goalsOf(0))), 'oldest and newest withdrawn, the rest kept');
    assert.strictEqual((await row(1)).title, 'Goal 1, now a desk');

    // Pages 1, 2 and 3 off too: the last public goal stays, the rest leave.
    for (const k of [1, 2, 3]) await page(k, { page_enabled: false });
    body = await peek();
    assert.deepStrictEqual([body.items.map((i) => i.id), body.restored, body.withdrawn.length], [[goal[59]], [], 60]);
    await poll();
    assert.deepStrictEqual(await ids(), [goal[59]], 'only the last public goal is left');
    // The last page goes off too: an empty list empties Tips' rows and nothing else.
    await page(4, { page_enabled: false });
    r = await poll();
    assert.strictEqual(r.changed, 1);
    assert.deepStrictEqual(await ids(), [], 'the empty list removes the last goal');
    assert.deepStrictEqual(await toolsLeft(), ['tool_keep'], 'another site\'s rows are untouched');
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [lastTag]], 'the empty list answers 304 too');
    assert.deepStrictEqual(await ids(), []);

    await new Promise((resolve) => server.close(resolve));
    await tipsTest.close();
    console.log(`feed-source-tips: Tips' own producer (${PIN.commit.slice(0, 8)}) reads right past the page edge, in both reader orders, on 304, an outage, rollback, the last goal and the empty list`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
