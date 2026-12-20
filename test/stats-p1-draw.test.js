'use strict';
// The /stats page drawing the new source (server/stats/open.js): the P1 rollups win where a service reports, the
// navbar beacon answers every other site, and one rule hides a count of one to four everywhere - as a dash, as a
// gap in the series, and as an empty cell in the CSV.
const assert = require('assert');
const express = require('express');
const { getDb, initDb } = require('../server/db/database');
const { createOpenStats } = require('../server/stats/open');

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
    // The new source: the P1 rollups. Games today and in the window before, Rent with a count too small to say.
    const roll = db.prepare(`INSERT INTO analytics_p1_rollups
        (day, site, hour, bot, requests, anonymous_requests, page_views, visitors) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    await roll.run(day(0), 'openvibe.games', -1, false, 14, 2, 12, 5);
    await roll.run(day(8), 'openvibe.games', -1, false, 8, 1, 6, 3);
    await roll.run(day(0), 'openvibe.rent', -1, false, 3, 0, 3, 2);
    // The old source counts Rent too: the new source wins where it has the site, even when it may not say the count.
    await hit.run(day(0), 'openvibe.rent', 99);
    // The visitors are people, not traffic: three of them are published as three, not hidden by the traffic rule.
    await db.prepare('INSERT INTO frame_visitor_days (day, host, visitors) VALUES (?, ?, ?)').run(day(0), 'openvibe.tools', 3);

    const stats = createOpenStats({ db, selfToken: () => null, statusRows: () => [], now: () => NOW });
    const d = await stats.collect(7);
    const site = (id) => d.sites.find((s) => s.id === id);
    const point = (s, day) => s.daily.find((p) => p.day === day);

    // The new source answers where it has the site.
    assert.strictEqual(site('games').pageviews, 12, 'the P1 rollups count Games');
    assert.strictEqual(site('games').pageviews_prev, 6, 'and the window before');
    assert.strictEqual(site('games').change_pct, 100);
    assert.strictEqual(point(site('games'), day(0)).n, 12);
    assert.strictEqual(point(site('games'), day(1)).n, 0, 'a day with no traffic is a zero');
    // The old source answers the sites the new one does not count.
    assert.strictEqual(site('tools').pageviews, 60, 'the beacon counts the other sites');
    assert.strictEqual(point(site('tools'), day(3)).n, 20);
    // One rule for both sources: a count of one to four is hidden, never the number and never a zero.
    assert.strictEqual(site('blog').pageviews, null, "the beacon's small count is hidden too");
    assert.strictEqual(point(site('blog'), day(0)).n, null);
    assert.strictEqual(site('rent').pageviews, null, "the new source's small count is hidden");
    assert.strictEqual(point(site('rent'), day(0)).n, null);
    // A count of people keeps today's behaviour: the rule for the small counts is about traffic, not about people.
    assert.strictEqual(site('tools').unique_visitors, 3, "the visitors keep their own number");
    // The totals are the rows: the sum of what the page shows. A site that may not say its count is not in the
    // total either - otherwise the difference between the two would say the count the rule hides.
    assert.strictEqual(d.totals.pageviews, 72);
    assert.strictEqual(d.totals.pageviews, d.sites.reduce((a, s) => a + (s.pageviews || 0), 0), 'the total is the rows');
    assert.strictEqual(d.pageviews_daily.find((p) => p.day === day(0)).n, 52);
    assert.ok(d.note.includes('the P1 rollups') && d.note.includes("the shared navbar's anonymous counter"), 'the note names the sources');

    // The CSV: an empty cell for a count the page may not say, never a zero.
    const app = express();
    app.use(stats.router);
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
        const base = `http://127.0.0.1:${server.address().port}`;
        const csv = await (await fetch(`${base}/api/v1/stats/pageviews.csv?days=7`)).text();
        assert.ok(csv.startsWith('day,site,pageviews\n'), 'the CSV keeps its header');
        assert.ok(csv.includes(`${day(0)},openvibe.tools,40`), 'a published count');
        assert.ok(csv.includes(`${day(0)},openvibe.games,12`), 'a published count from the new source');
        assert.ok(csv.includes(`${day(0)},openvibe.rent,\n`), 'a hidden count is an empty cell, never a zero');
        assert.ok(csv.includes(`${day(0)},openvibe.blog,\n`), 'and the same for the old source');
        assert.ok(!csv.includes('openvibe.rent,99'), "the old source's number for that site is not published");
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await globalThis.__ovNetworkTestDbClose?.();
    }
    console.log('stats P1 draw: the new source wins, the old source answers, the small counts are hidden everywhere');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
