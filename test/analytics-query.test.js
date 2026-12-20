'use strict';
// The analytics query engine over the P1 rollups (server/analytics/query.js): the people only, the counts under the
// hiding rule, the totals that are the rows, the finished periods only, and a refusal for everything the rollups
// do not carry.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createQueryEngine } = require('../server/analytics/query');

const NOW = Date.parse('2026-12-19T12:00:00Z');
const day = (back) => new Date(NOW - back * 86400000).toISOString().slice(0, 10);

(async () => {
    const db = await getDb();
    // The rows of an earlier run are not this test's.
    await db.prepare('DELETE FROM analytics_p1_rollups').run();
    const roll = db.prepare(`INSERT INTO analytics_p1_rollups
        (day, site, hour, bot, requests, anonymous_requests, page_views, visitors) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    await roll.run(day(2), 'openvibe.chat', -1, false, 22, 2, 20, 6);
    await roll.run(day(1), 'openvibe.chat', -1, false, 33, 3, 30, 9);
    await roll.run(day(4), 'openvibe.chat', -1, false, 16, 1, 15, 4);
    await roll.run(day(4), 'openvibe.blog', -1, false, 27, 2, 25, 8);
    await roll.run(day(2), 'openvibe.blog', -1, false, 27, 2, 25, 8);
    await roll.run(day(1), 'openvibe.blog', -1, false, 4, 0, 3, 2);      // every count under five
    await roll.run(day(2), 'yt.openvibe.tools', -1, false, 9, 1, 8, 3);  // a subdomain counts for its site
    await roll.run(day(2), 'openvibe.chat', -1, true, 900, 0, 900, 2);  // the bots are counted apart
    await roll.run(day(1), 'openvibe.chat', 9, false, 12, 0, 12, 2);    // the hour row of the same day
    await roll.run(day(0), 'openvibe.chat', -1, false, 44, 4, 40, 12);   // today is not over

    const engine = createQueryEngine({ db, now: () => NOW });
    const answer = await engine.run({
        metrics: ['views', 'visitors', 'events'], dimensions: ['site'],
        range: { from: day(2), to: day(1), granularity: 'day' },
    });
    assert.equal(answer.buckets.length, 5, 'one row per site and day');
    const by = Object.fromEntries(answer.buckets.map((b) => [`${b.key.site} ${b.key.day}`, b.values]));
    assert.deepStrictEqual(by[`chat ${day(1)}`], { views: 30, visitors: 9, events: 33 }, 'a site on a day');
    assert.deepStrictEqual(by[`chat ${day(2)}`], { views: 20, visitors: 6, events: 22 }, 'the same site on another day');
    assert.deepStrictEqual(by[`blog ${day(2)}`], { views: 25, visitors: 8, events: 27 }, 'another site');
    assert.deepStrictEqual(by[`tools ${day(2)}`], { views: 8, visitors: null, events: 9 }, 'a subdomain is its site');
    assert.deepStrictEqual(by[`blog ${day(1)}`], { views: null, visitors: null, events: null },
        'a count under five is not published');
    assert.deepStrictEqual(answer.totals, { views: 83, visitors: 23, events: 91 },
        'the totals are the rows that are published, never the raw sum');
    assert.ok(!answer.buckets.some((b) => JSON.stringify(b.values).includes('900')), 'the bots are not in the answer');
    assert.ok(!answer.buckets.some((b) => b.key.day === day(0)), 'today is not over, so it is not in the answer');

    // The hour rows and the day rows are never both in the answer.
    const hourly = await engine.run({
        metrics: ['views'], dimensions: ['site'], range: { from: day(1), to: day(1), granularity: 'hour' },
    });
    assert.equal(hourly.buckets.length, 1, 'one hour row');
    assert.equal(hourly.buckets[0].key.hour, `${day(1)}T09:00:00Z`, 'the hour is the key');
    assert.equal(hourly.buckets[0].values.views, 12, 'the hour row counts');
    assert.equal(hourly.totals.views, 12, 'the day row is not counted twice');

    // A day that is not over answers nothing.
    const today = await engine.run({ metrics: ['views'], dimensions: [], range: { from: day(0), to: day(0), granularity: 'day' } });
    assert.equal(today.buckets.length, 0, 'today is not in the answer');
    assert.equal(today.totals.views, null, 'and the total of nothing published is not a zero');

    // The limit keeps the answer short and says that it is short.
    const short = await engine.run({
        metrics: ['views'], dimensions: ['site'], range: { from: day(2), to: day(1), granularity: 'day' }, limit: 2,
    });
    assert.equal(short.buckets.length, 2, 'the limit is the limit');
    assert.equal(short.truncated, true, 'and the answer says it is short');

    // A filter on the site: only that site answers.
    const only = await engine.run({
        metrics: ['views'], dimensions: ['site'], range: { from: day(2), to: day(1), granularity: 'day' },
        filters: [{ field: 'site', op: 'eq', value: 'chat' }],
    });
    assert.equal(only.buckets.length, 2, 'only the rows of that site');
    assert.ok(only.buckets.every((b) => b.key.site === 'chat'), 'and they are all that site');
    assert.equal(only.totals.views, 50, 'the totals are the rows that are published');

    // A filter on the period, and one with a list.
    const days = await engine.run({
        metrics: ['views'], dimensions: ['site'], range: { from: day(2), to: day(1), granularity: 'day' },
        filters: [{ field: 'day', op: 'lte', value: day(2) }],
    });
    assert.equal(days.buckets.length, 3, 'only the rows of that day');
    assert.ok(days.buckets.every((b) => b.key.day === day(2)), 'and they are all that day');
    const list = await engine.run({
        metrics: ['views'], dimensions: ['site'], range: { from: day(2), to: day(1), granularity: 'day' },
        filters: [{ field: 'site', op: 'in', value: ['blog'] }],
    });
    assert.equal(list.buckets.length, 2, 'both rows of that site, the small one among them');
    assert.ok(list.buckets.every((b) => b.key.site === 'blog'), 'and they are all that site');
    const not = await engine.run({
        metrics: ['views'], dimensions: ['site'], range: { from: day(2), to: day(1), granularity: 'day' },
        filters: [{ field: 'site', op: 'not_in', value: ['blog'] }],
    });
    assert.ok(not.buckets.every((b) => b.key.site !== 'blog'), 'the site that was named is not there');

    // The comparison with the previous period: the same window, one window earlier.
    const compared = await engine.run({
        metrics: ['views'], dimensions: ['site'], range: { from: day(2), to: day(1), granularity: 'day' },
        compare: 'previous_period',
    });
    assert.ok(compared.compare, 'the answer carries the comparison');
    assert.equal(compared.compare.totals.views, 40, 'the two days before the range');
    assert.equal(compared.compare.buckets.length, 2, 'one row per site and day over there too');
    assert.equal(compared.totals.views, 83, 'and the range itself is unchanged');

    // The paging: the limit, the cursor and the rest of the answer.
    const range = { from: day(2), to: day(1), granularity: 'day' };
    const first = await engine.run({ metrics: ['views'], dimensions: ['site'], range, limit: 1 });
    assert.equal(first.buckets.length, 1, 'the limit is the limit');
    assert.equal(first.truncated, true, 'the answer says it is short');
    assert.ok(first.next_cursor, 'and it carries the cursor');
    const second = await engine.run({ metrics: ['views'], dimensions: ['site'], range, limit: 1, cursor: first.next_cursor });
    assert.equal(second.buckets.length, 1, 'the next page has the next row');
    assert.notDeepStrictEqual(second.buckets[0].key, first.buckets[0].key, 'and it is not the same row');
    assert.equal(second.truncated, true, 'there is more behind it');
    const last = await engine.run({ metrics: ['views'], dimensions: ['site'], range, limit: 10, cursor: second.next_cursor });
    assert.equal(last.truncated, undefined, 'the last page is not short');
    assert.equal(last.buckets.length, 3, 'and it has what is left');

    // What the store does not carry is refused, never made up.
    const refuses = async (request, code) => {
        let thrown = null;
        try { await engine.run(request); } catch (err) { thrown = err; }
        assert.ok(thrown, `${code}: the query was refused`);
        assert.equal(thrown.code, code, `${code}: the refusal says why`);
    };
    await refuses({ metrics: ['errors'], dimensions: [], range }, 'analytics.unsupported_metric');
    await refuses({ metrics: ['views'], dimensions: ['route'], range }, 'analytics.unsupported_dimension');
    await refuses({ metrics: ['views'], dimensions: [], range: { ...range, granularity: 'week' } }, 'analytics.unsupported_granularity');
    await refuses({ metrics: ['views'], dimensions: [], range, timezone: 'Europe/Berlin' }, 'analytics.unsupported_timezone');
    await refuses({ metrics: ['views'], dimensions: [], range, filters: [{ field: 'route', op: 'eq', value: '/x' }] },
        'analytics.unsupported_filter');
    await refuses({ metrics: ['views'], dimensions: [], range, filters: [{ field: 'site', op: 'contains', value: 'cha' }] },
        'analytics.unsupported_filter');
    await refuses({ metrics: ['views'], dimensions: [], range, filters: [{ field: 'site', op: 'eq', value: '' }] },
        'analytics.invalid_filter');
    await refuses({ metrics: ['views'], dimensions: [], range, filters: [{ field: 'site', op: 'eq', value: null }] },
        'analytics.invalid_filter');
    await refuses({ metrics: ['views'], dimensions: [], range, filters: [{ field: 'site', op: 'eq' }] },
        'analytics.invalid_filter');
    await refuses({ metrics: ['views'], dimensions: [], range, filters: [{ field: 'hour', op: 'eq', value: '2026-12-18T09:00:00Z' }] },
        'analytics.unsupported_filter');
    await refuses({ metrics: ['views'], dimensions: [], range, compare: 'previous_year' }, 'analytics.unsupported_compare');
    await refuses({ metrics: ['views'], dimensions: [], range, cursor: 'not-a-cursor' }, 'analytics.invalid_cursor');
    await refuses({ metrics: ['views'], dimensions: [], range: { from: day(1), to: day(2), granularity: 'day' } },
        'analytics.invalid_range');

    console.log('analytics query: the people, the hidden counts, the totals that are the rows and the refusals pass');
    await globalThis.__ovNetworkTestDbClose?.();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
