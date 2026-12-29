'use strict';
// The /stats page's new source (server/stats/p1-source.js): the P1 rollups, counted the same way for every site.
// It reads the counts as they are - the page is the publisher and hides the small ones - and it answers nothing
// when the P1 store is not here, so the caller keeps the old source.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createP1Source } = require('../server/stats/p1-source');

(async () => {
    const db = await getDb();
    const NOW = Date.parse('2026-12-19T12:00:00Z');
    const day = (back) => new Date(NOW - back * 86400000).toISOString().slice(0, 10);
    const roll = db.prepare(`INSERT INTO analytics_p1_rollups
        (day, site, hour, bot, requests, anonymous_requests, page_views, visitors) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

    // Chat: 40 page views today, 10 in the window before.
    await roll.run(day(0), 'openvibe.chat', -1, false, 44, 4, 40, 12);
    await roll.run(day(8), 'openvibe.chat', -1, false, 12, 2, 10, 5);
    // A subdomain counts for its site.
    await roll.run(day(0), 'yt.openvibe.tools', -1, false, 9, 1, 8, 3);
    // Bots are counted apart: they never reach a site's page views.
    await roll.run(day(0), 'openvibe.chat', -1, true, 900, 0, 900, 2);
    // A small count is the page's business, not the reader's.
    await roll.run(day(0), 'openvibe.blog', -1, false, 3, 0, 3, 2);
    await roll.run(day(0), 'openvibe.wiki', -1, false, 7, 0, 0, 0);
    // The same day again, hour by hour: the daily rollup is not counted twice.
    await roll.run(day(0), 'openvibe.chat', 13, false, 44, 4, 40, 12);
    // A site the P1 store counted a while ago but does not count now.
    await roll.run(day(9), 'openvibe.rent', -1, false, 15, 1, 12, 4);
    // Not one of our sites.
    await roll.run(day(0), 'evil.example', -1, false, 999, 0, 999, 9);
    // A site the deployment did not approve for the P1 store: the scope decides, not the site catalog.
    await roll.run(day(0), 'openvibe.live', -1, false, 70, 3, 70, 4);

    // The scope the deployment configured: the sites the P1 store is approved for. Live is not one of them.
    const scope = ['openvibe.chat', 'openvibe.tools', 'yt.openvibe.tools', 'openvibe.blog', 'openvibe.wiki', 'openvibe.rent', 'openvibe.games'];
    const p1 = createP1Source({ db, now: () => NOW, scope });
    const pv = await p1.pageviews(7);
    assert.ok(pv, 'the P1 store answers');
    assert.deepStrictEqual([...pv.keys()].sort(), ['blog', 'chat', 'rent', 'tools', 'wiki'], 'the sites the store counts, in either window');
    assert.ok(!pv.has('live'), 'a rollup for a site outside the configured scope is not counted');

    const chat = pv.get('chat');
    assert.strictEqual(chat.total, 40, 'the page views of the window');
    assert.strictEqual(chat.prev, 10, 'the window before');
    assert.strictEqual(chat.daily.get(day(0)), 40, 'a day with page views');
    assert.ok(!chat.daily.has(day(1)), 'a day the store did not count is the old source to answer');
    assert.strictEqual(chat.daily.size, 1, 'the days the store counted, and only those');
    assert.strictEqual(chat.prevDaily.get(day(8)), 10, 'the window before, day by day');
    assert.strictEqual(chat.prevDaily.size, 1, 'the days the store counted before');
    assert.strictEqual(pv.get('tools').total, 8, 'an approved subdomain counts for its site');
    assert.strictEqual(pv.get('blog').total, null, 'a small host count is hidden, not published raw');
    assert.ok(pv.get('blog').hiddenNow.has(day(0)), 'the hidden day is still covered');
    assert.ok(!pv.get('blog').daily.has(day(0)), 'no number is exposed for the hidden day');
    assert.strictEqual(pv.get('wiki').total, 0, 'a zero is a zero');

    // Exact-host scope: approving only openvibe.tools does not publish yt.openvibe.tools rows under it.
    const exactOnly = createP1Source({ db, now: () => NOW, scope: ['openvibe.tools', 'openvibe.chat'] });
    const exactPv = await exactOnly.pageviews(7);
    assert.ok(exactPv && exactPv.get('chat'), 'the other approved sites still answer');
    assert.strictEqual(exactPv.get('tools'), undefined, 'an unapproved subdomain host is not grouped into the site');

    // Per-host suppression before grouping: two approved hosts 10 and 3 on the same site publish 10, not 13.
    await roll.run(day(1), 'openvibe.blog', -1, false, 14, 1, 10, 3);
    await roll.run(day(1), 'www.openvibe.blog', -1, false, 5, 1, 3, 2);
    const multi = createP1Source({ db, now: () => NOW, scope: ['openvibe.blog', 'www.openvibe.blog'] });
    const multiPv = await multi.pageviews(7);
    assert.strictEqual(multiPv.get('blog').total, 10, 'the hidden host count is not added to the visible host count');
    assert.strictEqual(multiPv.get('blog').daily.get(day(1)), 10, 'the visible host number stands alone');
    assert.ok(multiPv.get('blog').hiddenNow.has(day(0)), 'a day with only hidden host counts stays covered-hidden');
    // The windows are independent: a site the store counted only in the window before still has that window's
    // number, and no number for the window now (the old source answers that).
    const rent = pv.get('rent');
    assert.strictEqual(rent.total, null, 'no number for the window now');
    assert.strictEqual(rent.prev, 12, 'the window before keeps its number');
    assert.strictEqual(rent.daily.size, 0, 'and no days of the window now');
    assert.strictEqual(rent.prevDaily.get(day(9)), 12, 'the days it counted before');
    assert.ok(![...pv.values()].some((e) => e.total === 900), 'the bots are not in the page views');

    // A site with no rows in the window before has no number for it, not a zero.
    await roll.run(day(0), 'openvibe.games', -1, false, 6, 0, 6, 2);
    const withGames = await p1.pageviews(7);
    assert.strictEqual(withGames.get('games').total, 6);
    assert.strictEqual(withGames.get('games').prev, null, 'no rows in the window before: unknown, not zero');
    assert.ok(!withGames.get('games').prevDaily.has(day(8)), 'and its days are unknown too');
    // A row dated later is not this window's business: it may not claim the window before either.
    await roll.run(day(-1), 'openvibe.wiki', -1, false, 9, 0, 9, 3);
    const withFuture = await p1.pageviews(7);
    assert.strictEqual(withFuture.get('wiki').prev, null, 'a row dated later may not claim the window before');

    // No configured scope, nothing counted: the scope is what says a rollup may be published.
    const unscoped = createP1Source({ db, now: () => NOW });
    assert.strictEqual(await unscoped.pageviews(7), null, 'without a configured scope nothing is counted');

    // The P1 store is not on this deployment: the answer is null, so the caller keeps the old source.
    const broken = createP1Source({ db: { prepare() { throw new Error('relation does not exist'); } }, now: () => NOW });
    assert.strictEqual(await broken.pageviews(7), null, 'no P1 store here');
    const empty = createP1Source({ db: { prepare() { return { all: async () => [] }; } }, now: () => NOW });
    assert.strictEqual(await empty.pageviews(7), null, 'a P1 store with nothing in the window');

    console.log('stats P1 source: the rollups, the counts as they are, the bots and the fallback pass');
    await globalThis.__ovNetworkTestDbClose?.();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
