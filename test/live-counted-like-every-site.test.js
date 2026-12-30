'use strict';
// Every site's page views come from one counter, OpenVibe.Live's too: the browsers that opened the page. Live's own
// analytics counts what its server answered (files and programs with a browser's name included), so it stands in only
// for a window the browsers' counter does not cover, and is never compared with it.
const assert = require('assert');
const { getDb, initDb } = require('../server/db/database');
const { createOpenStats } = require('../server/stats/open');
const { liveSummaryProducer } = require('./helpers/live-analytics-summary');

(async () => {
    const db = await getDb();
    await initDb();
    // Clear of the December 26, 2026 counter gap (test/stats-counter-gap.test.js), which withholds any comparison spanning it.
    const NOW = Date.parse('2027-01-27T12:00:00Z');
    const day = (back) => new Date(NOW - back * 86400000).toISOString().slice(0, 10);
    const hit = db.prepare('INSERT INTO frame_hits (day, host, hits) VALUES (?, ?, ?)');
    for (let back = 0; back < 7; back++) await hit.run(day(back), 'openvibe.live', 100 + back);
    await hit.run(day(0), 'openvibe.tools', 40);
    const seen = db.prepare('INSERT INTO frame_visitor_days (day, host, visitors) VALUES (?, ?, ?)');
    await seen.run(day(1), 'openvibe.live', 30);
    await seen.run(day(2), 'openvibe.live', 25);
    // The visitor counter ran every day of the week (Tools had visitors on the other days).
    for (const back of [0, 3, 4, 5, 6]) await seen.run(day(back), 'openvibe.tools', 4);
    // Live's own analytics as its endpoint answers (test/helpers/live-analytics-summary.js): 9,000 requests a day,
    // and the window's 20,000 visitors and 30 signed-in people all counted today.
    const rows = new Map();
    for (let back = 0; back < 60; back++) rows.set(day(back), { pageviews: 9000, unique_visitors: back ? 0 : 20000, unique_users: back ? 0 : 30 });
    const summary = liveSummaryProducer(rows, { now: () => NOW });
    const fetchImpl = async (url) => (String(url).includes('/internal/analytics-summary') ? summary(url) : { ok: false, json: async () => ({}) });
    const collect = (days) => createOpenStats({ db, selfToken: () => 'tok', liveUrl: 'http://live.test', prometheusUrl: 'http://prom.test', fetchImpl, now: () => NOW }).collect(days);

    const week = await collect(7);
    const live = week.sites.find((s) => s.id === 'live');
    assert.deepStrictEqual([live.pageviews, live.opens_7d, live.unique_visitors, live.signed_in_people], [721, 721, 55, 30], 'the browsers\' counter answers a window it covers');
    assert.strictEqual(week.totals.pageviews, 761, 'the total adds one kind of count');
    assert.deepStrictEqual([live.live_analytics.visits, live.live_analytics.source], [63000, 'OpenVibe.Live own analytics'], 'Live\'s own visits stay in their labelled field, not in the page views');
    assert.strictEqual(live.pageviews_prev, null, 'a week the counter did not see is unknown, not the other counter\'s number');
    assert.strictEqual(live.change_pct, null, 'two counters are never compared');
    assert.deepStrictEqual([week.totals.pageviews_prev, week.totals.change_pct], [null, null], 'nor is the network without Live compared with the network with it');
    assert.ok(!/own analytics/.test(week.note), 'the note names the counter that answered');

    const month = await collect(30);
    const before = month.sites.find((s) => s.id === 'live');
    assert.deepStrictEqual([before.pageviews, before.unique_visitors], [270000, 20000], 'a window the counter does not cover keeps Live\'s own total');
    assert.ok(/own analytics/.test(month.note));

    for (let back = 7; back < 10; back++) await hit.run(day(back), 'openvibe.live', 50);
    const part = (await collect(7)).sites.find((s) => s.id === 'live');
    assert.deepStrictEqual([part.pageviews_prev, part.opens_prev_7d, part.growth_7d_pct ?? null], [null, undefined, null], 'three days of the week before are not that week');
    for (let back = 10; back < 14; back++) await hit.run(day(back), 'openvibe.live', 50);
    const both = (await collect(7)).sites.find((s) => s.id === 'live');
    assert.deepStrictEqual([both.pageviews, both.pageviews_prev, both.change_pct], [721, 350, 106], 'both weeks from the same counter: compared');
    // Just after midnight nobody has opened a page today yet: the week still comes from the same counter.
    await db.prepare('DELETE FROM frame_hits WHERE day = ? AND host = ?').run(day(0), 'openvibe.live');
    const early = (await collect(7)).sites.find((s) => s.id === 'live');
    assert.strictEqual(early.pageviews, 621, 'an empty today does not bring the other counter back');
    console.log('live counted like every site: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
