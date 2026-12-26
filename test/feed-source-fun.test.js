'use strict';
// Plan card 31 (SRC-01), Fun: what OpenVibe.Fun really serves at /api/v1/feed/public (Fun #359, #376), read by
// Network's site-feeds beyond its 50-row page. Nothing here is a model of Fun: test/fixtures/fun-feed holds Fun's own
// producer byte for byte at the commit in its PIN.json (server/feed-source.js with its handler and SQL, server/store.js
// and its quests/safety.js, server/sharing.js, server/db.js and every migration), checked by git blob sha below. It
// runs on a database of its own (Fun's, as in production), behind Express on a loopback port, and Network's real
// reader and database read it. Quests and plans are synthetic, written with Fun's own store and sharing; only their
// publication times are set by hand, so the page edge falls where the test says.
//
// Network has no other Fun reader (no Events topic, no hand-written API reader): site-feeds is the only path, and it
// sends no X-Feed-Ack, so Fun keeps its receipt-on-send path for it.
//
// Checked: both reader orders (a reader at limit=100 before Network's first read, and after it), the page edge cut
// through plans of one time, newer rows pushing older ones past the edge, a withdrawal below and inside the page, a
// plan switched to "Anyone with the link", decided while away and shown again at its original time with its current
// fields, a status change inside the page, two reads at once, an unchanged 304, an outage (503) that keeps the
// validator, a change during the outage, a failed write rolled back then retried without the validator (with a row
// hidden while the retry waited), the last item, the empty list, and another site's rows left alone.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { createTestDb } = require('openvibe-sdk/testing');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const feedStore = require('../server/feed/store');
const { SITES } = require('../server/frame/sites');

const FUN = path.join(__dirname, 'fixtures', 'fun-feed');
const PIN = JSON.parse(fs.readFileSync(path.join(FUN, 'PIN.json'), 'utf8'));
const blobSha = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const funDb = require(path.join(FUN, 'server', 'db.js'));
const funStores = require(path.join(FUN, 'server', 'store.js'));
const { createSharing } = require(path.join(FUN, 'server', 'sharing.js'));
const funFeed = require(path.join(FUN, 'server', 'feed-source.js'));

const BASE = Date.parse('2026-12-01T00:00:00.000Z');
const OWNER = 'usr_01KS00000000000000000000FN';
const VOTER = 'usr_01KS00000000000000000000VT';
// Fun opens a board at its database's clock and takes plans that start within a year, so its clock starts now.
const START_MS = Math.ceil(Date.now() / 60_000) * 60_000;
const STARTS = new Date(START_MS + 20 * 86_400_000).toISOString();
const WINNER_STARTS = new Date(START_MS + 22 * 86_400_000).toISOString();
// Every fourth row is a quest, the rest are group plans. Plans 8, 9 and 10 were made in the same instant: Fun orders a
// tie by id, so its 50-row page edge (at 10) cuts through rows that share one `at`.
const isQuest = (n) => n % 4 === 3;
const atOf = (n) => new Date(BASE + (n >= 8 && n <= 10 ? 10 : n) * 60_000).toISOString();

(async () => {
    // The fixture is Fun's code at the pinned commit, unchanged: every file's git blob sha is the one Fun's tree has.
    assert.match(PIN.commit, /^[0-9a-f]{40}$/);
    assert.strictEqual(PIN.repo, 'OpenVibers/OpenVibe.Fun');
    for (const [file, sha] of Object.entries(PIN.files)) {
        assert.strictEqual(blobSha(fs.readFileSync(path.join(FUN, file))), sha, `${file} is Fun's file at ${PIN.commit.slice(0, 8)}`);
    }
    assert.deepStrictEqual(fs.readdirSync(path.join(FUN, 'migrations')).sort(), Object.keys(PIN.files).filter((f) => f.startsWith('migrations/')).map((f) => f.slice(11)).sort());

    const db = getDb();
    const fun = SITES.find((s) => s.id === 'fun');
    assert.ok(fun && fun.status === 'open', 'Fun is an open site, so site-feeds reads it');
    const siteUrl = fun.url && /^https:\/\//.test(fun.url) ? new URL(fun.url).origin : `https://${fun.host}`;
    assert.strictEqual(siteUrl, funFeed.ORIGIN, 'Network reads Fun where Fun links its quests and plans');

    // Fun's own database with Fun's own migrations, and Fun's clock (one millisecond a write, so ids sort as made).
    const funTest = await createTestDb({ migrations: funDb.MIGRATIONS, store: 'pglite', service: 'fun', max: 2 });
    let funNow = START_MS;
    let down = false;
    // An outage at Fun's database for the feed: every transaction fails, so Fun's handler answers its own 503.
    const flaky = new Proxy(funTest.db, { get(target, key) {
        if (key === 'tx' && down) return async () => { throw new Error('connection refused'); };
        const v = target[key];
        return typeof v === 'function' ? v.bind(target) : v;
    } });
    const s = funDb.createStore(funTest.db, { now: () => { funNow += 1; return funNow; } });
    const sharing = createSharing({ db: funTest.db, config: { baseUrl: funFeed.ORIGIN }, log: { warn() {} } });
    const store = funStores.createStore(s, { sharing });
    const app = express();
    app.get(funFeed.FEED_PATH, funFeed.createFunFeedHandler({ db: flaky, origin: funFeed.ORIGIN, log: null, now: () => funNow }));
    const server = await new Promise((resolve) => { const srv = app.listen(0, '127.0.0.1', () => resolve(srv)); });
    const local = `http://127.0.0.1:${server.address().port}`;
    assert.strictEqual(funFeed.FEED_PATH, '/api/v1/feed/public');

    const asked = [];
    let lastTag = null;
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        assert.strictEqual(`${u.origin}${u.pathname}`, `${funFeed.ORIGIN}/api/v1/feed/public`, 'Network asks Fun\'s own address');
        assert.strictEqual(opts.headers && opts.headers['X-Feed-Ack'], undefined, 'Network reads without acknowledgement');
        asked.push((opts.headers && opts.headers['If-None-Match']) || null);
        const res = await fetch(`${local}${u.pathname}${u.search}`, opts);
        if (res.status === 200) lastTag = res.headers.get('etag');
        return res;
    };
    // Another reader of the same list (Fun's own pages, an agent at limit=100): a plain GET, no validator.
    const reader = async (limit) => { const res = await fetch(`${local}${funFeed.FEED_PATH}?limit=${limit}`); assert.strictEqual(res.status, 200); return await res.json(); };

    // Row n: a plan, or a quest on a board of its own, accepted (a quest becomes public only when its streamer
    // accepts it). Plan 10 has two options, so it can be voted on and decided.
    const made = new Map();   // n → { type, id, slug }
    const add = async (n) => {
        if (isQuest(n)) {
            const b = await store.createBoard({ streamerSubject: OWNER, title: `Board ${n}`, liveUsername: 'funstreamer', chatUsername: 'funstreamer', city: 'Lisbon' });
            const q = await store.createSuggestion({ boardId: b.board.id, subject: VOTER, title: `Quest ${n}`, brief: `Find the blue door, number ${n}.` });
            assert.ok(q.ok, `quest ${n}`);
            assert.ok((await store.acceptQuest({ slug: q.quest.slug, subject: OWNER })).ok);
            await funTest.db.exec('UPDATE fun_quests SET accepted_at = $2 WHERE id = $1', [q.quest.id, atOf(n)]);
            made.set(n, { type: 'quest', id: q.quest.id, slug: q.quest.slug });
        } else {
            const p = await store.createPlan({ ownerSubject: OWNER, title: `Plan ${n}`, summary: `Dinner by the river, number ${n}.`, city: 'Lisbon',
                startsAt: STARTS, visibility: 'public', options: n === 10 ? [{ title: 'Early' }, { title: 'Late', starts_at: WINNER_STARTS }] : [] });
            assert.ok(p.ok, `plan ${n}`);
            await funTest.db.exec('UPDATE fun_plans SET created_at = $2 WHERE id = $1', [p.plan.id, atOf(n)]);
            made.set(n, { type: 'plan', id: p.plan.id, slug: p.plan.slug });
        }
    };
    const key = (n) => `${made.get(n).type}:${made.get(n).id}`;
    const keys = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => key(a + i)).sort();
    const hide = async (n) => {
        const r = made.get(n);
        assert.ok((r.type === 'quest' ? await store.hideQuest({ slug: r.slug, staff: true }) : await store.hidePlan({ slug: r.slug, subject: OWNER })).ok);
    };
    const audience = async (n, to) => await sharing.shares.setAudience({ subject: { type: 'user', id: OWNER }, staff: false },
        { service: 'fun', kind: made.get(n).type, id: made.get(n).slug }, to);

    let t = Date.parse('2026-12-22T00:00:00.000Z');
    let feeds = null;
    // A fresh start: Fun's tables and Network's Fun rows emptied, and a reader with no validator yet.
    const fresh = async () => {
        for (const table of ['fun_feed_pending_publications', 'fun_feed_deliveries', 'fun_feed_publications', 'fun_plan_votes', 'fun_plan_options', 'fun_plans', 'fun_quests', 'fun_quest_boards', 'shares']) {
            await funTest.db.exec(`DELETE FROM ${table}`);
        }
        await db.prepare("DELETE FROM feed_items WHERE source_service IN ('fun', 'tools')").run();
        await feedStore.upsertItem(db, { source_service: 'tools', source_type: 'tool', source_id: 'tool_keep', kind: 'update', title: 'Another site',
            url: 'https://openvibe.tools/keep', site: 'tools', site_name: 'Tools', origin: 'system', visibility: 'public', occurred_at: atOf(0) });
        feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'fun', name: fun.name, url: siteUrl }] });
        made.clear();
        for (let n = 0; n < 60; n++) await add(n);
    };
    const poll = async () => { t += 5 * 60_000; asked.length = 0; return await feeds.run(); };
    const rows = async () => await db.prepare("SELECT source_type, source_id, kind, title, text, url, occurred_at FROM feed_items WHERE source_service = 'fun' ORDER BY source_type, source_id").all();
    const ids = async () => (await rows()).map((r) => `${r.source_type}:${r.source_id}`).sort();
    const row = async (n) => (await rows()).find((r) => `${r.source_type}:${r.source_id}` === key(n));
    const atRow = async (n) => new Date((await row(n)).occurred_at).toISOString();
    const toolsLeft = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'tools'").all()).map((r) => r.source_id);

    // Reader order 1: a reader at limit=100 reads before Network's first read. Fun records all sixty as served, but it
    // replays only rows that were withdrawn and came back, so Network's first read takes the newest 50, as in order 2.
    await fresh();
    assert.strictEqual((await reader(100)).items.length, 60);
    let body = await reader(50);
    assert.deepStrictEqual(body.items.map((i) => `${i.type}:${i.id}`).sort(), keys(10, 59), 'Fun\'s page: the newest 50, cut at 10');
    assert.deepStrictEqual([body.withdrawn, body.restored], [[], []], 'still-public rows below the page are not replayed');
    let r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 50, [null]], 'the first read has no validator and takes fifty');
    assert.deepStrictEqual(await ids(), keys(10, 59));

    // Reader order 2, from a fresh start: Network reads first. The same fifty, the same edge.
    await fresh();
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created, asked], [1, 50, [null]]);
    assert.deepStrictEqual(await ids(), keys(10, 59), 'newest 59 down to the page edge, 10');
    const plan = await row(58);
    assert.deepStrictEqual([plan.source_type, plan.kind, plan.title, plan.url], ['plan', 'event', 'Plan 58', `${funFeed.ORIGIN}/plans/${made.get(58).slug}`]);
    assert.strictEqual(plan.text, `Dinner by the river, number 58. · Lisbon · voting · Starts ${STARTS}`, 'Fun\'s own card line');
    const quest = await row(59);
    assert.deepStrictEqual([quest.source_type, quest.kind, quest.title, quest.url], ['quest', 'quest', 'Quest 59', `${funFeed.ORIGIN}/q/${made.get(59).slug}`]);
    assert.strictEqual(quest.text, 'Find the blue door, number 59. · Lisbon · near_me · accepted');
    assert.strictEqual(await atRow(59), atOf(59), 'a quest keeps the time it was accepted');
    assert.strictEqual(await atRow(10), atOf(8), 'the edge row shares its instant with 8 and 9');

    // Nothing changed: the next read sends the validator and Fun answers 304. A reader at limit=100 after Network's
    // read changes nothing Network sees either.
    const tag1 = lastTag;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag1]], 'unchanged answers 304');
    assert.strictEqual((await reader(100)).items.length, 60);
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag1]], 'the wider reader does not change Network\'s answer');

    // Plan 50 is removed: the page reaches one row further, into the tie, and Network takes 9.
    const without = (list, ...ns) => list.filter((k) => !ns.map(key).includes(k));
    await hide(50);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created], [1, 1]);
    assert.deepStrictEqual(await ids(), without(keys(9, 59), 50));
    // A newer plan pushes 9 back below the edge, while 10, made in the same instant, stays on the page. Fun's answer
    // carries `withdrawn`, so Network removes nothing by silence, on this read or the next.
    await add(60);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created], [1, 1]);
    assert.ok(!(await reader(50)).items.some((i) => i.id === made.get(9).id), '9 is below the page again');
    r = await poll();
    assert.strictEqual(r.changed, 0, 'unchanged: 304');
    assert.deepStrictEqual(await ids(), without(keys(9, 60), 50), 'the tied row past the edge stays');
    assert.strictEqual(await atRow(9), atOf(9));

    // Four newer rows push 10 to 13 past the page edge: they stay, at their own times.
    for (let n = 61; n < 65; n++) await add(n);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created], [1, 4]);
    assert.ok(!(await reader(50)).items.some((i) => i.id === made.get(13).id), '13 is below the page now');
    assert.deepStrictEqual(await ids(), without(keys(9, 64), 50), 'newest added, nothing past the edge lost');
    assert.strictEqual(await atRow(12), atOf(12));

    // A plan below the page is removed by its owner, and a quest inside the page is hidden by staff: only those leave.
    await hide(12);
    await hide(63);
    body = await reader(50);
    assert.deepStrictEqual(body.withdrawn.map((w) => `${w.type}:${w.id}`).sort(), [key(12), key(50), key(63)].sort());
    await poll();
    assert.deepStrictEqual(await ids(), without(keys(9, 64), 12, 50, 63), 'the rest of the history stays');

    // Plan 10, below the page, is switched to "Anyone with the link": it leaves. While away it is voted on and decided
    // (a later start). Switched back to Everyone, it returns in `restored` at its original time with its current fields.
    await audience(10, 'link');
    await poll();
    assert.strictEqual(await row(10), undefined, 'a link-only plan is not in the feed');
    const options = await funTest.db.many('SELECT id, title FROM fun_plan_options WHERE plan_id = $1 ORDER BY position', [made.get(10).id]);
    assert.ok((await store.castPlanVote({ slug: made.get(10).slug, subject: VOTER, optionId: options[1].id })).ok);
    assert.ok((await store.decidePlan({ slug: made.get(10).slug, subject: OWNER })).ok);
    await audience(10, 'public');
    body = await reader(50);
    assert.deepStrictEqual([body.items.some((i) => i.id === made.get(10).id), body.restored.map((i) => i.id)], [false, [made.get(10).id]]);
    r = await poll();
    assert.deepStrictEqual([r.changed, r.created], [1, 1]);
    assert.strictEqual(await atRow(10), atOf(10), 'republished at its original time');
    assert.strictEqual((await row(10)).text, `Dinner by the river, number 10. · Lisbon · decided · Starts ${WINNER_STARTS}`, 'with the fields it has now');

    // A quest inside the page goes live: its card says so, in the same place.
    assert.ok((await store.setQuestStatus({ slug: made.get(59).slug, subject: OWNER, to: 'live' })).ok);
    await poll();
    assert.strictEqual((await row(59)).text, 'Find the blue door, number 59. · Lisbon · near_me · live');
    assert.strictEqual(await atRow(59), atOf(59));

    // Two reads at once (Network and a reader at limit=100) while a plan is hidden: both see one answer, and Network
    // removes the plan.
    await hide(40);
    const [both] = await Promise.all([poll(), reader(100)]);
    assert.strictEqual(both.changed, 1);
    assert.strictEqual(await row(40), undefined);

    // Fun's database is down: Fun answers 503, nothing changes, and the next read still sends the old validator, which
    // Fun answers with 304 once it is back.
    const tag2 = lastTag;
    down = true;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]]);
    const outage = await fetch(`${local}${funFeed.FEED_PATH}?limit=50`);
    assert.deepStrictEqual([outage.status, outage.headers.get('cache-control'), (await outage.json()).code], [503, 'no-store', 'feed.unavailable']);
    down = false;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]], 'back up and unchanged: 304 on the old validator');
    // A change made during an outage arrives after it: the old validator no longer matches.
    down = true;
    await hide(41);
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [tag2]]);
    assert.ok(await row(41), 'nothing applied during the outage');
    down = false;
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [1, [tag2]]);
    assert.strictEqual(await row(41), undefined);

    // A write fails partway through Fun's answer (a withdrawal and two new plans): the whole answer rolls back. Fun has
    // already counted the two as served; one of them is removed before the retry. The retry asks without a validator,
    // applies the withdrawal and the plan still public, and never shows the removed one.
    const before = await ids();
    await hide(42);
    await add(65);
    await add(66);
    const upsert = feedStore.upsertItem;
    let calls = 0;
    feedStore.upsertItem = async (...a) => { if (++calls === 2) throw new Error('write failed'); return await upsert(...a); };
    try { r = await poll(); } finally { feedStore.upsertItem = upsert; }
    assert.strictEqual(r.changed, 0);
    assert.deepStrictEqual(await ids(), before, 'rolled back: the withdrawal did not half apply');
    await hide(66);
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [1, [null]], 'the retry has no validator');
    assert.ok(await row(65), 'the plan still public arrives');
    assert.deepStrictEqual([await row(42), await row(66)], [undefined, undefined], 'the withdrawal applied; the removed plan never shown');
    assert.strictEqual(await atRow(65), atOf(65));

    // Everything but the newest is removed: the last row stays. Then it goes too: the empty list removes it, and
    // Fun's rows only.
    for (const n of made.keys()) if (n !== 65) await hide(n).catch(() => {});
    body = await reader(50);
    assert.deepStrictEqual([body.items.map((i) => i.id), body.restored], [[made.get(65).id], []]);
    await poll();
    assert.deepStrictEqual(await ids(), [key(65)], 'only the last public plan is left');
    await hide(65);
    r = await poll();
    assert.strictEqual(r.changed, 1);
    assert.deepStrictEqual(await ids(), [], 'the empty list removes the last item');
    assert.deepStrictEqual(await toolsLeft(), ['tool_keep'], 'another site\'s rows are untouched');
    r = await poll();
    assert.deepStrictEqual([r.changed, asked], [0, [lastTag]], 'the empty list answers 304 too');
    assert.deepStrictEqual(await ids(), []);

    await new Promise((resolve) => server.close(resolve));
    await funTest.close();
    console.log(`feed-source-fun: Fun's own producer (${PIN.commit.slice(0, 8)}) reads right past the page edge, in both reader orders, on 304, an outage, rollback, the last item and the empty list`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
