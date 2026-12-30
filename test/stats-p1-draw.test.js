'use strict';
// The /stats page drawing the new source (server/stats/open.js): the P1 rollups win the days they counted, the
// navbar beacon answers the days they do not, and one rule hides a count of one to four everywhere - as a dash, as a
// gap in the series, and as an empty cell in the CSV.
const assert = require('assert');
const express = require('express');
const { getDb, initDb } = require('../server/db/database');
const { createOpenStats } = require('../server/stats/open');
const { SITES } = require('../server/frame/sites');

(async () => {
    const db = await getDb();
    await initDb();
    const NOW = Date.parse('2026-12-19T12:00:00Z');
    const day = (back) => new Date(NOW - back * 86400000).toISOString().slice(0, 10);
    // The old source: the navbar beacon. Tools today and three days ago, Blog with a count too small to say.
    const hit = db.prepare('INSERT INTO frame_hits (day, host, hits) VALUES (?, ?, ?)');
    await hit.run(day(0), 'openvibe.tools', 40);
    await hit.run(day(3), 'yt.openvibe.tools', 20);
    await hit.run(day(0), 'openvibe.blog', 3);
    // The old source's history for Tools: the days the new source does not cover yet.
    await hit.run(day(1), 'openvibe.tools', 100);
    await hit.run(day(2), 'openvibe.tools', 50);
    // The old source counts Rent too: the new source wins the day it counted, even when it may not say the count.
    await hit.run(day(0), 'openvibe.rent', 99);
    // A tool the catalog lists, with a count too small to say.
    await hit.run(day(0), 'openvibe.design', 3);
    // The new source: the P1 rollups. Games today and in the window before, Rent with a count too small to say.
    const roll = db.prepare(`INSERT INTO analytics_p1_rollups
        (day, site, hour, bot, requests, anonymous_requests, page_views, visitors) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    await roll.run(day(0), 'openvibe.games', -1, false, 14, 2, 12, 5);
    await roll.run(day(8), 'openvibe.games', -1, false, 8, 1, 6, 3);
    await roll.run(day(0), 'openvibe.rent', -1, false, 3, 0, 3, 2);
    // The new source only just started counting Tools: the old source's history is still the history.
    await roll.run(day(0), 'openvibe.tools', -1, false, 14, 2, 10, 4);
    // Live counts itself: the new source has its days now.
    await roll.run(day(0), 'openvibe.live', -1, false, 40, 5, 30, 9);
    // A site the page does not publish: its counts are not published either.
    await roll.run(day(0), 'openvibe.wiki', -1, false, 7, 0, 7, 2);
    // The visitors are people, not traffic: three of them are published as three, not hidden by the traffic rule.
    await db.prepare('INSERT INTO frame_visitor_days (day, host, visitors) VALUES (?, ?, ?)').run(day(0), 'openvibe.tools', 3);
    // The visitor counter ran every day of the window (Blog had visitors on the other days), so the window has a total.
    for (let back = 1; back < 7; back++) await db.prepare('INSERT INTO frame_visitor_days (day, host, visitors) VALUES (?, ?, ?)').run(day(back), 'openvibe.blog', 2);

    const stats = createOpenStats({
        db, selfToken: () => null, statusRows: () => [], now: () => NOW,
        // The deployment has approved publishing the P1 rollups (the public cutover), so the page reads them.
        p1Public: true,
        // The scope the deployment configured for the P1 store: the sites the store is approved for.
        p1Sites: new Set(SITES.map((s) => s.host).filter(Boolean)),
        // The fetch is stubbed: this test is about the page's own numbers, not about a service that happens to
        // run on this machine.
        fetchImpl: async () => ({ ok: false, json: async () => ({}), text: async () => '' }),
        // The publication gate: the page publishes every site but one.
        sites: SITES.filter((s) => s.id !== 'wiki'),
        toolsOf: () => ({ tools: [
            { id: 'tools', name: 'Tools', hosts: { canonical: 'openvibe.tools' } },
            { id: 'design', name: 'Design', hosts: { canonical: 'openvibe.design' } },
        ] }),
    });
    const d = await stats.collect(7);
    const site = (id) => d.sites.find((s) => s.id === id);
    const point = (s, day) => s.daily.find((p) => p.day === day);
    const tool = (id) => d.tools.find((t) => t.id === id);

    // One day, one source: the new source wins the day it counted, the old source answers the days before it.
    assert.strictEqual(site('tools').pageviews, 180, "the old source's history survives the new source's first day");
    assert.strictEqual(point(site('tools'), day(0)).n, 10, "the new source's number for the day it counted");
    assert.strictEqual(point(site('tools'), day(1)).n, 100, "the old source's day the new source does not cover");
    assert.strictEqual(point(site('tools'), day(3)).n, 20);
    assert.strictEqual(site('games').pageviews, 12, 'the P1 rollups count Games');
    assert.strictEqual(site('games').pageviews_prev, 6, 'and the window before');
    assert.strictEqual(site('games').change_pct, null, 'six page views in the prior period is too few for a percentage');
    assert.strictEqual(point(site('games'), day(0)).n, 12);
    assert.strictEqual(point(site('games'), day(1)).n, null, 'a day no source reported is unknown, not a zero');
    // One rule for both sources: a count of one to four is hidden, never the number and never a zero.
    assert.strictEqual(site('blog').pageviews, null, "the beacon's small count is hidden too");
    assert.strictEqual(point(site('blog'), day(0)).n, null);
    assert.strictEqual(site('rent').pageviews, null, "the new source's small count is hidden");
    assert.strictEqual(point(site('rent'), day(0)).n, null);
    // A site no source counts has no number: unknown, never a zero.
    assert.strictEqual(site('vision').pageviews, null, 'a site no source counts is unknown');
    assert.strictEqual(site('vision').daily, null, 'and it has no days either');
    // The publication gate: a site the page does not publish is not counted either.
    assert.strictEqual(site('wiki'), undefined, 'the site is not published');
    // Live is counted like every other site now that the new source has its days.
    // One reported day of seven is not Live's week: with no own total either, the window is unknown, not that day.
    assert.strictEqual(site('live').pageviews, null, "Live's one covered day is not published as its week");
    assert.strictEqual(point(site('live'), day(0)).n, 30);
    assert.strictEqual(point(site('live'), day(1)).n, null, 'Live days outside the reported day stay unknown, not zero');
    // A count of people keeps today's behaviour: the rule for the small counts is about traffic, not about people.
    assert.strictEqual(site('tools').unique_visitors, 3, "the visitors keep their own number");
    // The totals are the rows: the sum of what the page shows. A site that may not say its count is not in the
    // total either - otherwise the difference between the two would say the count the rule hides.
    assert.strictEqual(d.totals.pageviews, 192);
    assert.strictEqual(d.totals.pageviews, d.sites.reduce((a, s) => a + (s.pageviews || 0), 0), 'the total is the rows');
    assert.strictEqual(d.pageviews_daily.find((p) => p.day === day(0)).n, 52, 'the day is the rows of that day');
    assert.ok(d.note.includes('the P1 rollups') && d.note.includes("the shared navbar's anonymous counter"), 'the note names the sources');
    // The tools' opens are traffic too: one rule for every count in the JSON.
    assert.strictEqual(tool('tools').opens_24h, 40);
    assert.strictEqual(tool('design').opens_24h, null, "a tool's small count is hidden like a site's");

    // Every source that supplied days is credited: a site that uses both is credited with both.
    const onlyTools = await createOpenStats({
        db, selfToken: () => null, statusRows: () => [], now: () => NOW,
        p1Public: true, p1Sites: new Set(SITES.map((s) => s.host).filter(Boolean)),
        sites: SITES.filter((s) => s.id === 'tools'),
        toolsOf: () => ({ tools: [] }),
        fetchImpl: async () => ({ ok: false, json: async () => ({}), text: async () => '' }),
    }).collect(7);
    assert.ok(onlyTools.note.includes('the P1 rollups'), 'the new source is credited');
    assert.ok(onlyTools.note.includes("the shared navbar's anonymous counter"), 'and the old source that supplied days too');

    // The CSV: an empty cell for a count the page may not say, never a zero.
    const app = express();
    app.use(stats.router);
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
        const base = `http://127.0.0.1:${server.address().port}`;
        const csv = await (await fetch(`${base}/api/v1/stats/pageviews.csv?days=7`)).text();
        assert.ok(csv.startsWith('day,site,pageviews\n'), 'the CSV keeps its header');
        assert.ok(csv.includes(`${day(0)},openvibe.tools,10`), 'the new source wins the day it counted');
        assert.ok(csv.includes(`${day(0)},openvibe.games,12`), 'a published count from the new source');
        assert.ok(csv.includes(`${day(0)},openvibe.live,30`), 'and Live in the same formats');
        assert.ok(csv.includes(`${day(1)},openvibe.live,`), 'an uncovered day is an empty CSV cell, not zero');
        assert.ok(!csv.includes(`${day(1)},openvibe.live,0`), 'an uncovered day is never a zero');
        // 30-day view: the previous seven days are inside the current window, so opens_prev_7d is read from daily.
        const month = await stats.collect(30);
        const games30 = month.sites.find((s) => s.id === 'games');
        assert.strictEqual(games30.opens_7d, 12, 'the latest seven days are the P1 days they count');
        assert.strictEqual(games30.opens_prev_7d, 6, 'the seven before them come from the current window on a 30-day view');
        const quarter = await stats.collect(90);
        const games90 = quarter.sites.find((s) => s.id === 'games');
        assert.strictEqual(games90.opens_7d, 12, '90-day view keeps the latest seven days');
        assert.strictEqual(games90.opens_prev_7d, 6, 'and the seven before them from the current window');
        assert.ok(csv.includes(`${day(0)},openvibe.rent,\n`), 'a hidden count is an empty cell, never a zero');
        assert.ok(csv.includes(`${day(0)},openvibe.blog,\n`), 'and the same for the old source');
        assert.ok(!csv.includes('openvibe.rent,99'), "the old source's number for that day is not published");
        assert.ok(!csv.includes('openvibe.wiki'), 'a site the page does not publish is not in the CSV');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await globalThis.__ovNetworkTestDbClose?.();
    }
    console.log('stats P1 draw: one source a day, the history kept, the small counts hidden everywhere');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
