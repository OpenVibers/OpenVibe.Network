'use strict';
// The analytics query engine over the P1 rollups (server/analytics/query.js): the people only, the counts under the
// hiding rule, the totals that are the rows, the finished periods only, and a refusal for everything the rollups
// do not carry - held to the published request and answer contracts (network.analytics-query-request@1 and
// network.analytics-query-result@1), so the engine never answers a request the contract refuses and never gives
// an answer the contract does not have.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createQueryEngine } = require('../server/analytics/query');

const NOW = Date.parse('2026-12-19T12:00:00Z');
const day = (back) => new Date(NOW - back * 86400000).toISOString().slice(0, 10);
const EMOJI = String.fromCodePoint(0x1F600);   // one character that is two UTF-16 code units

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

    // The cursor is the last row of the page before, not a count: a row that arrives or leaves in the part already
    // read cannot push a row behind it out of the pages or into two of them.
    const keyOf = (b) => `${b.key.day} ${b.key.site}`;
    const page = (cursor) => engine.run({ metrics: ['views'], dimensions: ['site'], range, limit: 2, ...(cursor ? { cursor } : {}) });
    const ins = db.prepare(`INSERT INTO analytics_p1_rollups
        (day, site, hour, bot, requests, anonymous_requests, page_views, visitors) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const del = db.prepare('DELETE FROM analytics_p1_rollups WHERE day = ? AND site = ? AND hour = ? AND bot = false');
    const firstPage = await page();
    assert.deepStrictEqual(firstPage.buckets.map(keyOf), [`${day(2)} blog`, `${day(2)} chat`], 'the first page is the first two rows');
    await ins.run(day(2), 'openvibe.actor', -1, false, 10, 1, 10, 5);        // a row in the part already read
    const withNewRow = await engine.run({ metrics: ['views'], dimensions: ['site'], range, limit: 10 });
    assert.ok(withNewRow.buckets.some((b) => keyOf(b) === `${day(2)} actor`), 'the row that arrived is in the answer');
    const afterInsert = await page(firstPage.next_cursor);
    assert.deepStrictEqual(afterInsert.buckets.map(keyOf), [`${day(2)} tools`, `${day(1)} blog`],
        'a row that arrives before the cursor is not read twice and pushes no row out');
    const lastAfterInsert = await page(afterInsert.next_cursor);
    assert.deepStrictEqual(lastAfterInsert.buckets.map(keyOf), [`${day(1)} chat`], 'and the last page is what is left');
    assert.equal(lastAfterInsert.truncated, undefined, 'which is not short');
    await del.run(day(2), 'openvibe.actor', -1);
    const again = await page();
    await del.run(day(2), 'openvibe.chat', -1);                               // the cursor's own row leaves
    const afterRemoval = await page(again.next_cursor);
    assert.deepStrictEqual(afterRemoval.buckets.map(keyOf), [`${day(2)} tools`, `${day(1)} blog`],
        'a row that leaves before the cursor skips nothing behind it');
    await ins.run(day(2), 'openvibe.chat', -1, false, 22, 2, 20, 6);

    // The compared page is the previous window after the same position, so a row that sits before it over there
    // is not read again on the second page.
    await ins.run(day(4), 'openvibe.actor', -1, false, 10, 1, 10, 5);        // the previous window: a row before the position...
    await ins.run(day(3), 'openvibe.blog', -1, false, 12, 1, 11, 6);         // ...and one after it
    const secondCompared = await engine.run({ metrics: ['views'], dimensions: ['site'], range, limit: 2,
        compare: 'previous_period', cursor: firstPage.next_cursor });
    assert.deepStrictEqual(secondCompared.buckets.map(keyOf), [`${day(2)} tools`, `${day(1)} blog`], 'the second page is the rows after the cursor');
    assert.deepStrictEqual(secondCompared.compare.buckets.map(keyOf), [`${day(3)} blog`],
        'and the compared page is the previous window after the same position');
    await del.run(day(4), 'openvibe.actor', -1);
    await del.run(day(3), 'openvibe.blog', -1);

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
    await refuses({ metrics: ['views'], dimensions: [], range, cursor: 'eyJvIjoxfQ' }, 'analytics.invalid_cursor');   // a count is not a row
    await ins.run(day(1), 'openvibe.blog', 10, false, 8, 0, 8, 3);            // a second hour row, so an hour answer has a next page
    const hourCursor = (await engine.run({ metrics: ['views'], dimensions: ['site'],
        range: { from: day(1), to: day(1), granularity: 'hour' }, limit: 1 })).next_cursor;
    await del.run(day(1), 'openvibe.blog', 10);
    assert.ok(hourCursor, 'an hour answer has a next page');
    await refuses({ metrics: ['views'], dimensions: [], range, cursor: hourCursor }, 'analytics.invalid_cursor');      // an hour cursor in a day answer
    await refuses({ metrics: ['views'], dimensions: [], range: { from: day(1), to: day(2), granularity: 'day' } },
        'analytics.invalid_range');

    // ---- The published contract, as this test reads it (network.analytics-query-request@1, Contracts #548
    // c9fbe157; network.analytics-query-result@1, Contracts #550 06728731). The engine is the service behind it. It
    // may refuse a request the contract allows, with a code that says why (the store has no such measure or
    // grouping, it keeps UTC, it makes no such comparison, it reads a bounded number of filters); it must never
    // answer a request the contract refuses, and never give an answer the contract does not have.
    const METRICS = new Set(['events', 'views', 'visitors', 'sessions', 'errors', 'bytes', 'duration_ms']);
    const ALL_DIMENSIONS = new Set(['site', 'route', 'method', 'status', 'kind', 'client', 'device', 'referrer', 'utm', 'country', 'day', 'hour']);
    const LIST_OPS = new Set(['in', 'not_in']);
    const SCALAR_OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with']);
    const ZONE = /^(UTC|[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*)$/;
    const isDay = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
        && Number.isFinite(Date.parse(`${v}T00:00:00Z`)) && new Date(Date.parse(`${v}T00:00:00Z`)).toISOString().slice(0, 10) === v;
    const isMoment = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v)
        && Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString().slice(0, 19) === v.slice(0, 19);
    const inKeys = (o, names) => Object.keys(o).every((k) => names.has(k));
    const isText = (v, max) => typeof v === 'string' && Array.from(v).length <= max;   // the contract counts characters
    function filterFits(f) {
        if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
        if (!inKeys(f, new Set(['field', 'op', 'value'])) || !ALL_DIMENSIONS.has(f.field)) return false;
        if (LIST_OPS.has(f.op)) return Array.isArray(f.value) && f.value.length >= 1 && f.value.length <= 50
            && f.value.every((v) => isText(v, 300));
        return SCALAR_OPS.has(f.op) && isText(f.value, 300);
    }
    function contractAccepts(r) {
        if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
        if (!inKeys(r, new Set(['metrics', 'dimensions', 'filters', 'range', 'compare', 'timezone', 'limit', 'cursor']))) return false;
        if (!Array.isArray(r.metrics) || !r.metrics.length || new Set(r.metrics).size !== r.metrics.length
            || !r.metrics.every((m) => METRICS.has(m))) return false;
        if (!Array.isArray(r.dimensions) || r.dimensions.length > 4 || new Set(r.dimensions).size !== r.dimensions.length
            || !r.dimensions.every((d) => ALL_DIMENSIONS.has(d))) return false;
        if (r.filters !== undefined && (!Array.isArray(r.filters) || !r.filters.every(filterFits))) return false;
        const range = r.range;
        if (!range || typeof range !== 'object' || Array.isArray(range) || !inKeys(range, new Set(['from', 'to', 'granularity']))
            || !['hour', 'day'].includes(range.granularity) || !(isDay(range.from) || isMoment(range.from))
            || !(isDay(range.to) || isMoment(range.to))) return false;
        if (r.compare !== undefined && !['none', 'previous_period', 'previous_year'].includes(r.compare)) return false;
        if (r.timezone !== undefined && !(typeof r.timezone === 'string' && ZONE.test(r.timezone))) return false;
        if (r.limit !== undefined && !(Number.isInteger(r.limit) && r.limit >= 1 && r.limit <= 1000)) return false;
        if (r.cursor !== undefined && !(isText(r.cursor, 300) && r.cursor.length >= 1)) return false;
        return true;
    }
    const count = (v) => v === null || (Number.isInteger(v) && v >= 5);
    const measures = (o) => !!o && typeof o === 'object' && !Array.isArray(o) && inKeys(o, METRICS) && Object.values(o).every(count);
    const KEY_RULES = {
        day: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v),
        hour: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v),
        site: (v) => typeof v === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(v),
    };
    const bucket = (b) => !!b && typeof b === 'object' && !Array.isArray(b) && inKeys(b, new Set(['key', 'values']))
        && !!b.key && typeof b.key === 'object' && !Array.isArray(b.key) && inKeys(b.key, new Set(Object.keys(KEY_RULES)))
        && Object.entries(b.key).every(([k, v]) => KEY_RULES[k](v)) && measures(b.values);
    const rows = (list) => Array.isArray(list) && list.length <= 1000 && list.every(bucket);
    function answerFits(a) {                 // the first thing about an answer that the contract does not have, or null
        if (!a || typeof a !== 'object' || Array.isArray(a)) return 'the answer is not an object';
        if (!inKeys(a, new Set(['buckets', 'totals', 'compare', 'in_progress', 'next_cursor', 'truncated', 'generated_at']))) return 'an unknown field';
        if (!rows(a.buckets)) return 'the buckets';
        if (!measures(a.totals)) return 'the totals';
        if (a.compare !== undefined && (!a.compare || typeof a.compare !== 'object' || Array.isArray(a.compare)
            || !inKeys(a.compare, new Set(['totals', 'buckets'])) || !measures(a.compare.totals) || !rows(a.compare.buckets))) return 'the compared period';
        if (a.in_progress !== undefined && !['day', 'hour'].includes(a.in_progress)) return 'the running period';
        if (a.next_cursor !== undefined && !isText(a.next_cursor, 300)) return 'the cursor';
        if (a.truncated !== undefined && typeof a.truncated !== 'boolean') return 'truncated';
        if (a.generated_at !== undefined && !isMoment(a.generated_at)) return 'generated_at';
        return null;
    }
    for (const [name, reply] of [['the plain answer', answer], ['the short answer', short], ['the compared answer', compared],
        ['the hour answer', hourly], ['the next page', second]]) {
        assert.equal(answerFits(reply), null, `${name} fits the answer contract (${answerFits(reply)})`);
    }
    // The cases written by hand: what the contract says of the request, and what the engine does with it.
    const base = { metrics: ['views'], dimensions: ['site'], range: { from: day(2), to: day(1), granularity: 'day' } };
    const probes = [
        ['the plain query', base, true, 'answer'],
        ['the same measure twice', { ...base, metrics: ['views', 'views'] }, false, 'refuse'],
        ['the same grouping twice', { ...base, dimensions: ['site', 'site'] }, false, 'refuse'],
        ['no dimensions at all', { metrics: ['views'], range: base.range }, false, 'refuse'],
        ['a list for one value', { ...base, filters: [{ field: 'site', op: 'eq', value: ['chat'] }] }, false, 'refuse'],
        ['one value for a list', { ...base, filters: [{ field: 'site', op: 'in', value: 'chat' }] }, false, 'refuse'],
        ['an empty list', { ...base, filters: [{ field: 'site', op: 'in', value: [] }] }, false, 'refuse'],
        ['a value that is not text', { ...base, filters: [{ field: 'site', op: 'eq', value: 7 }] }, false, 'refuse'],
        ['a filter with an unknown key', { ...base, filters: [{ field: 'site', op: 'eq', value: 'chat', extra: 1 }] }, false, 'refuse'],
        ['a filter that is not an object', { ...base, filters: ['site'] }, false, 'refuse'],
        ['filters that are not a list', { ...base, filters: { field: 'site' } }, false, 'refuse'],
        ['an unknown key in the query', { ...base, funnel: [] }, false, 'refuse'],
        ['an unknown key in the range', { ...base, range: { ...base.range, week: 1 } }, false, 'refuse'],
        ['a day that does not exist', { ...base, range: { ...base.range, from: '2026-02-30' } }, false, 'refuse'],
        ['an hour of 24', { ...base, range: { ...base.range, to: `${day(1)}T24:00:00Z` } }, false, 'refuse'],
        ['a moment with an offset', { ...base, range: { ...base.range, to: `${day(1)}T10:00:00+01:00` } }, false, 'refuse'],
        ['a zone that is not text', { ...base, timezone: 5 }, false, 'refuse'],
        ['a zone name that starts with a digit', { ...base, timezone: '5Europe' }, false, 'refuse'],
        ['a limit that is not a whole number', { ...base, limit: '5' }, false, 'refuse'],
        ['a limit that is a boolean', { ...base, limit: true }, false, 'refuse'],
        ['an empty cursor', { ...base, cursor: '' }, false, 'refuse'],
        ['a cursor that is not text', { ...base, cursor: 5 }, false, 'refuse'],
        ['a cursor that is too long', { ...base, cursor: 'x'.repeat(301) }, false, 'refuse'],
        ['a filter value of 301 emoji', { ...base, filters: [{ field: 'site', op: 'eq', value: EMOJI.repeat(301) }] }, false, 'refuse'],
        ['a cursor of 301 emoji', { ...base, cursor: EMOJI.repeat(301) }, false, 'refuse'],
        ['a comparison that is not one', { ...base, compare: '' }, false, 'refuse'],
        // the contract takes these; the service does not, and says why
        ['a range that is backwards', { ...base, range: { from: day(1), to: day(2), granularity: 'day' } }, true, 'refuse'],
        ['a measure the store does not have', { ...base, metrics: ['errors'] }, true, 'refuse'],
        ['a grouping the store does not have', { ...base, dimensions: ['route'] }, true, 'refuse'],
        ['a real zone the store cannot answer for', { ...base, timezone: 'Europe/Berlin' }, true, 'refuse'],
        ['a real zone of three names', { ...base, timezone: 'America/Indiana/Indianapolis' }, true, 'refuse'],
        ['a zone name that is no zone', { ...base, timezone: 'Europe/Berlin/Berlin' }, true, 'refuse'],
        ['a comparison with the year before', { ...base, compare: 'previous_year' }, true, 'refuse'],
        ['a comparison the store does not make', { ...base, filters: [{ field: 'site', op: 'contains', value: 'cha' }] }, true, 'refuse'],
        ['a day grouping in an hour answer', { ...base, dimensions: ['day'], range: { ...base.range, granularity: 'hour' } }, true, 'refuse'],
        ['an hour grouping in a day answer', { ...base, dimensions: ['hour'] }, true, 'refuse'],
        ['an empty value', { ...base, filters: [{ field: 'site', op: 'eq', value: '' }] }, true, 'refuse'],
        ['a day that is not a day', { ...base, filters: [{ field: 'day', op: 'eq', value: '2026-12-1' }] }, true, 'refuse'],
        ['more filters than the service reads', { ...base, filters: Array.from({ length: 21 }, () => ({ field: 'site', op: 'eq', value: 'chat' })) }, true, 'refuse'],
        ['a cursor of 300 emoji', { ...base, cursor: EMOJI.repeat(300) }, true, 'refuse'],
        // the contract takes these and so does the service
        ['UTC', { ...base, timezone: 'UTC' }, true, 'answer'],
        ['a limit', { ...base, limit: 2 }, true, 'answer'],
        ['a list of values', { ...base, filters: [{ field: 'site', op: 'in', value: ['chat', 'blog'] }] }, true, 'answer'],
        ['moments for the range', { ...base, range: { from: `${day(2)}T00:00:00Z`, to: `${day(1)}T23:59:59.999Z`, granularity: 'day' } }, true, 'answer'],
        ['a comparison', { ...base, compare: 'previous_period' }, true, 'answer'],
        ['a filter value of 300 emoji', { ...base, filters: [{ field: 'site', op: 'eq', value: EMOJI.repeat(300) }] }, true, 'answer'],
    ];
    for (const [name, request, contract, expected] of probes) {
        assert.equal(contractAccepts(request), contract, `${name}: the contract's own verdict`);
        let outcome = 'answer', reply = null;
        try { reply = await engine.run(request); } catch (err) {
            if (!err.code) throw err;
            outcome = 'refuse';
            assert.match(err.code, /^analytics\.[a-z_]+$/, `${name}: the refusal names itself`);
        }
        assert.equal(outcome, expected, `${name}: the engine's answer`);
        if (reply) assert.equal(answerFits(reply), null, `${name}: the answer fits the contract (${answerFits(reply)})`);
    }
    // The period that is still running is named, never drawn as finished (network.analytics-query-result@1).
    const runningDay = await engine.run({ metrics: ['views'], dimensions: ['site'], range: { from: day(1), to: day(0), granularity: 'day' } });
    assert.equal(runningDay.in_progress, 'day', 'a range that reaches into today names the day that is still running');
    assert.ok(!runningDay.buckets.some((b) => b.key.day === day(0)), 'and today is not in the rows');
    const runningHour = await engine.run({ metrics: ['views'], dimensions: ['site'], range: { from: day(0), to: day(0), granularity: 'hour' } });
    assert.equal(runningHour.in_progress, 'hour', 'the same for the hour that is running');
    assert.equal(runningHour.buckets.length, 0, 'and the hours that are over are the only rows');
    assert.equal(answer.in_progress, undefined, 'a range that is over names nothing');
    assert.equal(answerFits(runningDay), null, 'the running answer fits the contract');

    // A range written as moments is the same range: the buckets it touches are the ones that answer.
    const asMoments = await engine.run({ metrics: ['views', 'visitors', 'events'], dimensions: ['site'],
        range: { from: `${day(2)}T00:00:00Z`, to: `${day(1)}T23:59:59.999Z`, granularity: 'day' } });
    assert.deepStrictEqual(asMoments, answer, 'the same range written as moments is the same answer');
    const touched = await engine.run({ metrics: ['views'], dimensions: ['site'],
        range: { from: `${day(1)}T09:30:00Z`, to: `${day(1)}T09:30:00Z`, granularity: 'hour' } });
    assert.equal(touched.buckets.length, 1, 'the hour a moment falls in is in the range');
    assert.equal(touched.buckets[0].values.views, 12, 'and it carries its own count');
    const untouched = await engine.run({ metrics: ['views'], dimensions: ['site'],
        range: { from: `${day(1)}T10:00:00Z`, to: `${day(1)}T23:00:00Z`, granularity: 'hour' } });
    assert.equal(untouched.buckets.length, 0, 'the hour after it is not');

    // The compared period has no cursor of its own: a page that cannot carry its rows is refused, never cut.
    await refuses({ metrics: ['views'], dimensions: ['site'], range, limit: 1, compare: 'previous_period' }, 'analytics.compare_not_pageable');
    const whole = await engine.run({ metrics: ['views'], dimensions: ['site'], range, limit: 2, compare: 'previous_period' });
    assert.equal(whole.compare.buckets.length, 2, 'a page that carries the compared rows answers');

    // Not only the cases written by hand: a thousand broken requests, each one a small change to a query the
    // contract takes. Whatever the contract refuses, the engine refuses; whatever the engine answers fits the
    // answer contract. The sequence is fixed, so a failure can be read again.
    let seed = 20261221;
    const pick = (list) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return list[seed % list.length]; };
    const JUNK = [null, 5, 'x', '', [], {}, true, ['views'], { from: day(1) }];
    const BAD_DAYS = ['2026-02-30', '2026-13-01', `${day(1)}T24:00:00Z`, `${day(1)}T10:00:00+01:00`, `${day(1)} 00:00:00`,
        'yesterday', '', day(1).slice(0, 9)];
    const seedCursor = (await engine.run({ metrics: ['views'], dimensions: ['site'],
        range: { from: day(2), to: day(1), granularity: 'day' }, limit: 1 })).next_cursor;
    const good = () => ({ metrics: ['views'], dimensions: ['site'], range: { from: day(2), to: day(1), granularity: 'day' },
        filters: [{ field: 'site', op: 'in', value: ['chat'] }], compare: 'none', timezone: 'UTC', limit: 10, cursor: seedCursor });
    let refused = 0, answered = 0;
    for (let i = 0; i < 1000; i++) {
        const r = good();
        const where = pick(['top', 'metrics', 'dimensions', 'filters', 'range', 'filter', 'compare', 'timezone', 'limit', 'cursor', 'unknown']);
        if (where === 'top') delete r[pick(Object.keys(r))];
        else if (where === 'unknown') r[pick(['funnel', 'site', 'Ranges'])] = pick(JUNK);
        else if (where === 'metrics' || where === 'dimensions' || where === 'filters') {
            r[where] = pick([pick(JUNK), [...r[where], ...r[where]], [...r[where], pick(JUNK)], [pick(JUNK)]]);
        } else if (where === 'filter') {
            const f = r.filters[0];
            r.filters = [pick([{ ...f, value: pick(JUNK) }, { ...f, op: pick(['in', 'eq', 'like', '']) },
                { ...f, field: pick(JUNK) }, { ...f, extra: 1 }, pick(JUNK)])];
        } else if (where === 'range') {
            r.range = pick([{ ...r.range, from: pick(BAD_DAYS) }, { ...r.range, to: pick(BAD_DAYS) },
                { ...r.range, granularity: pick(['week', 'month', '', 5]) }, { ...r.range, extra: 1 }, pick(JUNK)]);
        } else r[where] = pick(JUNK);
        const ok = contractAccepts(r);
        let reply = null, code = null;
        try { reply = await engine.run(r); } catch (err) { code = err.code || err.message; }
        assert.ok(ok || code, `the engine answered a request the contract refuses: ${JSON.stringify(r)}`);
        if (reply) { answered++; assert.equal(answerFits(reply), null, `the answer fits the contract: ${JSON.stringify(r)}`); }
        else { refused++; assert.match(String(code), /^analytics\.[a-z_]+$/, `the refusal names itself: ${JSON.stringify(r)}`); }
    }
    assert.ok(refused > 500 && answered > 10, `the broken requests are mostly refused (${refused} refused, ${answered} answered)`);
    console.log(`analytics query: ${probes.length} written cases and 1000 broken requests (${refused} refused, ${answered} answered) against the contract`);
    console.log('analytics query: the people, the hidden counts, the totals that are the rows and the refusals pass');
    await globalThis.__ovNetworkTestDbClose?.();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
