'use strict';
// The /stats page's publication rules (server/stats/open.js, server/stats/p1-source.js): the P1 rollups are read only
// where the deployment has approved publishing them, a published total is the sum of the rows the page shows (a
// hidden count is never in a total that would say it), each window is answered on its own, and the days and their
// bounds come from one as-of moment.   node --import ./test/helpers/pg-preload.mjs test/stats-publish-rule.test.js
const assert = require('assert');
const { getDb, initDb } = require('../server/db/database');
const { createOpenStats } = require('../server/stats/open');
const { SITES } = require('../server/frame/sites');
const { liveSummaryProducer } = require('./helpers/live-analytics-summary');

(async () => {
    const db = await getDb();
    await initDb();
    const NOW = Date.parse('2026-12-19T12:00:00Z');
    const DAY = 86400000;
    const day = (back) => new Date(NOW - back * DAY).toISOString().slice(0, 10);
    const tomorrow = new Date(NOW + DAY).toISOString().slice(0, 10);

    // The old source: the navbar beacon. Games today and yesterday (yesterday's count is too small to say), Blog
    // with a count too small to say, and Rent with a row from tomorrow. Nothing else counts Live: only Live's own
    // analytics has its window before.
    const hit = db.prepare('INSERT INTO frame_hits (day, host, hits) VALUES (?, ?, ?)');
    await hit.run(day(0), 'openvibe.games', 40);
    await hit.run(day(1), 'openvibe.games', 3);
    await hit.run(day(0), 'openvibe.blog', 3);
    // A tool with a count today: the tool series has days of its own.
    await hit.run(day(0), 'openvibe.tools', 40);
    await hit.run(day(0), 'openvibe.live', 44);   // a lone Live beacon must not displace Live's own total with P1 off
    // Two days ago every site that is counted has a count too small to say: the day itself is unknown.
    await hit.run(day(2), 'openvibe.blog', 3);
    await hit.run(day(2), 'openvibe.games', 2);
    await hit.run(tomorrow, 'openvibe.rent', 500);
    // The new source: the P1 rollups. Games today (the new source wins the day it counted), Live today, and a site
    // the new source counted only in the window before.
    const roll = db.prepare('INSERT INTO analytics_p1_rollups (day, site, hour, bot, requests, anonymous_requests, page_views, visitors) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    await roll.run(day(0), 'openvibe.games', -1, false, 14, 2, 12, 5);
    await roll.run(day(0), 'openvibe.live', -1, false, 40, 5, 3, 2);
    await roll.run(day(-3), 'openvibe.live', -1, false, 40, 5, 30, 9);
    await roll.run(day(2), 'openvibe.live', -1, false, 1, 0, 1, 1);
    await roll.run(day(8), 'openvibe.vision', -1, false, 9, 1, 9, 2);

    const sites = SITES.filter((s) => s.id !== 'wiki');
    // Live's own analytics, as its endpoint answers on its own clock: 100 views a day, so it has the window before this one.
    const liveAnswer = (at) => {
        const rows = new Map();
        for (let back = 0; back < 40; back++) rows.set(new Date(at - back * DAY).toISOString().slice(0, 10), { pageviews: 100, unique_visitors: 3, unique_users: 1 });
        const summary = liveSummaryProducer(rows, { now: () => at });
        return async (url) => (String(url).includes('/internal/analytics-summary') ? summary(url) : { ok: false, json: async () => ({}) });
    };
    const stats = (over) => createOpenStats(Object.assign({
        db, selfToken: () => 'tok', statusRows: () => [], now: () => NOW, fetchImpl: liveAnswer(NOW),
        p1Public: true, sites,
        // The scope the deployment configured for the P1 store: the sites the store is approved for.
        p1Sites: new Set(sites.map((s) => s.host).filter(Boolean)),
        toolsOf: () => ({ tools: [{ id: 'tools', name: 'Tools', hosts: { canonical: 'openvibe.tools' } }] }),
    }, over || {}));

    const approved = await stats().collect(7);
    const site = (d, id) => d.sites.find((s) => s.id === id);
    const point = (s, dayStr) => s.daily.find((p) => p.day === dayStr);

    // The new source wins the day it counted.
    assert.strictEqual(point(site(approved, 'games'), day(0)).n, 12, 'the P1 rollups answer the day they counted');
    // A hidden count is not in a total that would say it: the total is the sum of the rows the page shows.
    assert.strictEqual(site(approved, 'games').pageviews, 12, 'the hidden day is not in the total');
    assert.strictEqual(point(site(approved, 'games'), day(1)).n, null, "the old source's small count is hidden");
    assert.strictEqual(site(approved, 'blog').pageviews, null, 'a site with nothing but a hidden count has no number');
    // A day every site may not say is unknown, not a measured zero.
    assert.strictEqual(approved.pageviews_daily.find((p) => p.day === day(2)).n, null, 'a wholly hidden day is unknown');
    assert.strictEqual(site(approved, 'games').pageviews, 12, 'the hidden days are not in the total either');

    // The windows are independent: a site the new source counted only in the window before still has that number.
    assert.strictEqual(site(approved, 'vision').pageviews, null, 'the site has no number for the window now');
    assert.strictEqual(site(approved, 'vision').pageviews_prev, 9, "the window before keeps the new source's number");
    // Live: the new source has only a couple of days, so the week is partial coverage. Uncovered days stay unknown
    // and Live's own analytics keeps the full window totals instead of P1's partial days.
    assert.strictEqual(site(approved, 'live').pageviews, 700, "a partial P1 window preserves Live's own window total");
    assert.strictEqual(point(site(approved, 'live'), day(0)).n, null, 'and hidden P1 days stay hidden');
    assert.strictEqual(site(approved, 'live').pageviews_prev, 700, "Live's own analytics keeps the window before");
    assert.strictEqual(site(approved, 'live').opens_7d, 700, "the window's seven days stay Live's own total");
    assert.strictEqual(site(approved, 'live').opens_prev_7d, 700, "the seven days before them are Live's own");
    assert.strictEqual(site(approved, 'live').growth_7d_pct, 0, 'equal Live totals have zero growth');
    // A row from the future is not the history of the window before.
    assert.strictEqual(site(approved, 'rent').pageviews_prev, null, "tomorrow's row is not the window before");

    // The canary: the ingest is on (the rows are there) but the deployment has not approved publishing them.
    const canary = await stats({ p1Public: false }).collect(7);
    assert.strictEqual(point(site(canary, 'games'), day(0)).n, 40, "without the approved cutover the old source answers");
    assert.strictEqual(site(canary, 'vision').pageviews_prev, null, 'and the new source is not read at all');
    assert.strictEqual(site(canary, 'live').pageviews, 700, "Live counts itself either way");

    // One as-of moment: a clock that crosses midnight between the reads must not label the days it queried with
    // the next window.
    let clock = NOW;
    const crossing = await stats({ now: () => { const v = clock; clock = NOW + DAY; return v; } }).collect(7);
    assert.strictEqual(point(site(crossing, 'games'), day(0)).n, 12, 'the days keep the window they were read for');
    const crossingTool = crossing.tools.find((t) => t.id === 'tools');
    assert.ok(crossingTool.daily.some((p) => p.day === day(0)), 'the tool series keeps the day it was read for');
    assert.ok(!crossingTool.daily.some((p) => p.day === tomorrow), 'and never adds a day the query did not read');

    // Three days later the new source has a count the page may say: it wins the window it counts.
    const later = await stats({ now: () => NOW + 3 * DAY, fetchImpl: liveAnswer(NOW + 3 * DAY) }).collect(7);
    assert.strictEqual(site(later, 'live').pageviews, 700, "one reported P1 day does not displace Live's full week total");

    // A previous window no site knows is unknown, never a measured zero.
    const one = await stats({ sites: SITES.filter((s) => s.id === 'blog') }).collect(7);
    assert.strictEqual(one.totals.pageviews_prev, null, 'an unknown previous window is unknown');

    console.log('stats publish rule: the approved cutover, the totals as the rows, the windows on their own, one as-of');
    await globalThis.__ovNetworkTestDbClose?.();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
