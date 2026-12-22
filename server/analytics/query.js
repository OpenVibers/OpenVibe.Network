'use strict';
/**
 * The cross-site analytics query engine over the P1 rollups (plan-analytics-1219.md, module 7: "Query API (typed in
 * Contracts, a client in the SDK)"; the request is the published contract network.analytics-query-request@1
 * (Contracts #548), the answer is the published network.analytics-query-result@1 (#550)).
 *
 *   const engine = createQueryEngine({ db });
 *   const answer = await engine.run({ metrics: ['views'], dimensions: ['site'],
 *       range: { from: '2026-12-13', to: '2026-12-19', granularity: 'day' } });
 *
 * What it answers: the counts of the people, grouped by site and by the period, over a range, at a granularity.
 * What it refuses: everything the rollups do not carry - the route, the status, the country, the errors, the bytes -
 * because a measure the store does not have is never made up as a zero.
 *
 * The rules: the people only (the rollups keep the bots apart); a count under five is not published (a zero too),
 * and the totals are the sum of the published rows, never the raw sum; only the periods that are finished are in
 * the answer, and in_progress names the one that is still running (the plan draws it on pace, never as finished);
 * nothing about a person - a row is a site and a period.
 *
 * The compared period is the same number of buckets right before the range, and its rows are read on the page they
 * stand in; a cursor belongs to one query (only the limit may change from page to page).
 *
 * The request is held to the published contract before it is read: what the contract refuses is refused here, so
 * the engine never answers a request the contract does not have. The contract leaves some checks to the service -
 * that the range does not start after it ends, that the platform knows the zone, that a period is compared with a
 * period - and those are made here too. A request the contract allows may still be refused, with a code that says
 * why: the store has no such measure or grouping, it keeps UTC, it makes no such comparison.
 */
const crypto = require('crypto');
const { siteForHost } = require('../frame/sites');

const SUPPRESS_BELOW = 5;
const MEASURES = { events: 'requests', views: 'page_views', visitors: 'visitors' };
const DIMENSIONS = new Set(['site', 'day', 'hour']);
const OPS = new Set(['eq', 'neq', 'in', 'not_in']);
const LIST_OPS = new Set(['in', 'not_in']);
const PERIOD_OPS = new Set(['gt', 'gte', 'lt', 'lte']);
const MAX_DAYS = 366;
const MAX_HOUR_DAYS = 31;
const MAX_FILTERS = 20;              // a service limit: the contract does not bound the list, and every filter is read against every row
const MAX_FILTER_VALUES = 50;        // the contract's ceiling for one list
const MAX_FILTER_CHARS = 300;        // the contract's ceiling for one value
const MAX_CURSOR_CHARS = 300;        // the contract's ceiling for a cursor
const REQUEST_FIELDS = new Set(['metrics', 'dimensions', 'filters', 'range', 'compare', 'timezone', 'limit', 'cursor']);
const RANGE_FIELDS = new Set(['from', 'to', 'granularity']);
const FILTER_FIELDS = new Set(['field', 'op', 'value']);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const HOUR_KEY = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/;
const ZONE = /^(UTC|[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*)$/;
const DAY_MS = 86400000;
const HOUR_MS = 3600000;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayOfRow = (v) => (v instanceof Date ? dayOf(v.getTime()) : String(v).slice(0, 10));
const hourKey = (day, hour) => `${day}T${String(hour).padStart(2, '0')}:00:00Z`;

function refuse(code, detail) {
    const err = new Error(detail);
    err.code = code;
    err.detail = detail;
    return err;
}

/** How many characters a text has: the contract counts characters, not UTF-16 code units. */
const chars = (text) => Array.from(text).length;

/** Where a row stands in the answer's order: its period, then its site. */
const positionOf = (bucket) => ({ period: bucket.key.day || bucket.key.hour || '', site: bucket.key.site || '' });

/**
 * The cursor is the last row of the page before this one - where that row stood in the order, never a count - so a
 * row that arrives or leaves in the part already read cannot push a row behind it out of the pages or into two of
 * them. A row that arrives behind it is simply read; one that arrives before it is not, as if it had not been
 * there when the first page was asked for.
 *
 * A cursor belongs to one query: it carries a digest of everything the request says but the limit, so a cursor
 * asked with another grouping, range, filter, measure or comparison is refused instead of silently skipping the
 * rows that stand before it. A page may be asked with another limit.
 */
const encodeCursor = (position, query) => Buffer.from(JSON.stringify({ p: position.period, s: position.site, q: query }), 'utf8').toString('base64url');
function decodeCursor(cursor) {
    try {
        const o = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
        if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).length !== 3
            || typeof o.p !== 'string' || !o.p || typeof o.s !== 'string' || typeof o.q !== 'string' || !o.q) throw new Error('bad cursor');
        return { period: o.p, site: o.s, query: o.q };
    } catch {
        throw refuse('analytics.invalid_cursor', 'the cursor is not one of ours');
    }
}

/** A cursor's period one window earlier: the row of the previous period that the compared page continues after. */
function shiftPeriod(period, shift, granularity) {
    const ms = Date.parse(granularity === 'hour' ? period : `${period}T00:00:00.000Z`) - shift;
    return granularity === 'hour' ? `${new Date(ms).toISOString().slice(0, 13)}:00:00Z` : new Date(ms).toISOString().slice(0, 10);
}

/**
 * How far back the compared window lies: as many buckets as the range touches, the ones right before the first of
 * them. A day answer compares with the same days one window earlier; an hour answer with the hours before its
 * first hour (a range of 10:00-12:00 with 07:00-09:00, not with 10:00-12:00 the day before).
 */
function shiftOf(q) {
    if (q.granularity === 'day') return q.days * DAY_MS;
    const first = Math.floor(q.fromMs / HOUR_MS) * HOUR_MS;
    const last = Math.floor(q.toMs / HOUR_MS) * HOUR_MS;
    return ((last - first) / HOUR_MS + 1) * HOUR_MS;
}

/** Whether a row stands after the row a cursor names, in the order the rows are sorted in. */
function after(position, last) {
    const byPeriod = position.period.localeCompare(last.period);
    return byPeriod !== 0 ? byPeriod > 0 : position.site.localeCompare(last.site) > 0;
}

/** Whether the text is a day that exists: the day that parses has to be the day that was written. */
function isDay(text) {
    if (typeof text !== 'string' || !DAY.test(text)) return false;
    const ms = Date.parse(`${text}T00:00:00.000Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === text;
}

/** Whether the text is a UTC moment that exists (an hour of 24, or a 30 February, parses to another moment). */
function isMoment(text) {
    if (typeof text !== 'string' || !MOMENT.test(text)) return false;
    const ms = Date.parse(text);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === text.slice(0, 19);
}

/** Whether the platform knows the zone by that name. */
function isZone(zone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}

/** One end of the range as an instant: a day is its first millisecond, or its last one when it ends the range. */
function bound(text, end) {
    if (typeof text !== 'string') throw refuse('analytics.invalid_range', 'the range needs a from and a to');
    if (isDay(text)) return Date.parse(`${text}T${end ? '23:59:59.999' : '00:00:00.000'}Z`);
    if (isMoment(text)) return Date.parse(text);
    throw refuse('analytics.invalid_range', `"${text}" is not a day or a UTC moment`);
}

/** Whether the range touches the period that is still running: the answer carries the periods that are over. */
function running(granularity, at, fromMs, toMs) {
    const length = granularity === 'hour' ? HOUR_MS : DAY_MS;
    const startsAt = Math.floor(at / length) * length;
    return startsAt <= toMs && startsAt + length > fromMs;
}

/** No key outside the contract's own: an unknown key is refused, never ignored. */
function onlyKeys(object, allowed, what) {
    for (const key of Object.keys(object)) {
        if (!allowed.has(key)) throw refuse('analytics.unknown_field', `${what} carries an unknown key "${key}"`);
    }
}

/**
 * The query a cursor belongs to, as a short digest: everything the request says but the limit, in one canonical
 * order, so that the same query written another way (the measures or the filters in another order, a range written
 * as days or as moments) has the same digest and another query has not.
 */
function fingerprintOf(q) {
    const canonical = JSON.stringify({
        metrics: [...q.metrics].sort(),
        dimensions: [...q.dimensions].sort(),
        filters: q.filters.map((f) => ({ field: f.field, op: f.op, values: LIST_OPS.has(f.op) ? [...f.values].sort() : f.values }))
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        granularity: q.granularity,
        from: q.fromMs,
        to: q.toMs,
        compare: q.compare,
        timezone: 'UTC',
    });
    return crypto.createHash('sha256').update(canonical).digest('base64url').slice(0, 22);
}

/** The request as the engine reads it: what it counts, by what, over which range. */
function parseRequest(request) {
    const req = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
    onlyKeys(req, REQUEST_FIELDS, 'the query');
    const metrics = Array.isArray(req.metrics) ? req.metrics : [];
    if (!metrics.length) throw refuse('analytics.no_metrics', 'the query counts nothing');
    for (const m of metrics) {
        if (typeof m !== 'string' || !Object.hasOwn(MEASURES, m)) throw refuse('analytics.unsupported_metric', `the store has no measure "${m}"`);
    }
    if (new Set(metrics).size !== metrics.length) throw refuse('analytics.duplicate_metric', 'the same measure twice is one measure, not two');
    const range = req.range && typeof req.range === 'object' && !Array.isArray(req.range) ? req.range : {};
    onlyKeys(range, RANGE_FIELDS, 'the range');
    const granularity = range.granularity;
    if (granularity !== 'day' && granularity !== 'hour') {
        throw refuse('analytics.unsupported_granularity', `"${granularity}" is not a bucket the answer can carry yet`);
    }
    const fromMs = bound(range.from, false);
    const toMs = bound(range.to, true);
    if (fromMs > toMs) throw refuse('analytics.invalid_range', 'the range is backwards');
    const from = dayOf(fromMs), to = dayOf(toMs);
    const days = Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / DAY_MS) + 1;
    const maxDays = granularity === 'hour' ? MAX_HOUR_DAYS : MAX_DAYS;
    if (days > maxDays) throw refuse('analytics.range_too_wide', `a ${granularity} query covers at most ${maxDays} days`);
    if (!Array.isArray(req.dimensions)) throw refuse('analytics.invalid_dimensions', 'the dimensions are a list');
    const dimensions = req.dimensions;
    if (dimensions.length > 4) throw refuse('analytics.too_many_dimensions', 'at most four dimensions');
    for (const d of dimensions) {
        if (typeof d !== 'string' || !DIMENSIONS.has(d)) throw refuse('analytics.unsupported_dimension', `the store cannot group by "${d}"`);
        if ((d === 'day' && granularity !== 'day') || (d === 'hour' && granularity !== 'hour')) {
            throw refuse('analytics.unsupported_dimension', `a ${granularity} answer has no "${d}" to group by`);
        }
    }
    if (new Set(dimensions).size !== dimensions.length) throw refuse('analytics.duplicate_dimension', 'the same grouping twice is one grouping');
    if (req.timezone !== undefined) {
        const zone = req.timezone;
        if (typeof zone !== 'string' || !ZONE.test(zone) || !isZone(zone)) throw refuse('analytics.invalid_timezone', `"${zone}" is not a zone`);
        if (zone !== 'UTC') throw refuse('analytics.unsupported_timezone', 'the store keeps UTC days and hours');
    }
    if (req.filters !== undefined && !Array.isArray(req.filters)) throw refuse('analytics.invalid_filter', 'the filters are a list');
    const asked = req.filters || [];
    if (asked.length > MAX_FILTERS) throw refuse('analytics.too_many_filters', `at most ${MAX_FILTERS} filters`);
    const filters = asked.map((f) => {
        if (!f || typeof f !== 'object' || Array.isArray(f)) throw refuse('analytics.invalid_filter', 'a filter is an object');
        onlyKeys(f, FILTER_FIELDS, 'a filter');
        const field = f.field, op = f.op;
        if (typeof field !== 'string' || !DIMENSIONS.has(field)) throw refuse('analytics.unsupported_filter', `the store cannot filter by "${field}"`);
        if (typeof op !== 'string' || (!OPS.has(op) && !(field !== 'site' && PERIOD_OPS.has(op)))) {
            throw refuse('analytics.unsupported_filter', `"${op}" is not a comparison the answer makes`);
        }
        if (field === 'hour' && granularity !== 'hour') {
            throw refuse('analytics.unsupported_filter', 'the day rows have no hour to filter');
        }
        // in and not_in compare with a list, every other comparison with one value: the contract's own shapes.
        const list = LIST_OPS.has(op);
        if (list && (!Array.isArray(f.value) || !f.value.length || f.value.length > MAX_FILTER_VALUES)) {
            throw refuse('analytics.invalid_filter', `"${op}" compares with a list of one to ${MAX_FILTER_VALUES} values`);
        }
        const values = (list ? f.value : [f.value]).map((v) => {
            if (typeof v !== 'string' || !v || chars(v) > MAX_FILTER_CHARS) throw refuse('analytics.invalid_filter', 'a filter needs a value');
            if (field === 'day' && !isDay(v)) throw refuse('analytics.invalid_filter', `"${v}" is not a day to compare with`);
            if (field === 'hour' && !(HOUR_KEY.test(v) && isMoment(v))) throw refuse('analytics.invalid_filter', `"${v}" is not an hour to compare with`);
            return v;
        });
        return { field, op, values };
    });
    const compare = req.compare === undefined ? 'none' : req.compare;
    if (compare !== 'none' && compare !== 'previous_period') {
        throw refuse('analytics.unsupported_compare', `"${compare}" is not a comparison the answer makes`);
    }
    if (req.limit !== undefined && (!Number.isInteger(req.limit) || req.limit < 1 || req.limit > 1000)) {
        throw refuse('analytics.invalid_limit', 'the limit is between 1 and 1000');
    }
    let cursor = null;
    if (req.cursor !== undefined) {
        if (typeof req.cursor !== 'string' || !req.cursor.length || chars(req.cursor) > MAX_CURSOR_CHARS) {
            throw refuse('analytics.invalid_cursor', 'the cursor is not one of ours');
        }
        cursor = decodeCursor(req.cursor);
        // A cursor names a row of an answer of this size, and a row that exists: a day cursor belongs to a day
        // answer and an hour cursor to an hour answer, and a cursor of anything else is not one of ours.
        if (!(granularity === 'day' ? isDay(cursor.period) : HOUR_KEY.test(cursor.period) && isMoment(cursor.period))) {
            throw refuse('analytics.invalid_cursor', 'the cursor is not one of ours');
        }
    }
    const q = { metrics, dimensions, granularity, from, to, fromMs, toMs, days, limit: req.limit ?? 1000, filters, compare, cursor };
    q.fingerprint = fingerprintOf(q);
    // A cursor is the last row of a page of this query: one asked with another grouping, range, filter, measure or
    // comparison is refused, because the rows before it are not the rows this answer would have read.
    if (cursor && cursor.query !== q.fingerprint) throw refuse('analytics.invalid_cursor', 'the cursor belongs to another query');
    return q;
}

/** Whether the row answers the query's filters. */
function matches(row, filters) {
    return filters.every((f) => {
        const value = row[f.field];
        if (value === null || value === undefined) return false;
        const op = f.op;
        if (op === 'eq' || op === 'in') return f.values.includes(value);
        if (op === 'neq' || op === 'not_in') return !f.values.includes(value);
        if (op === 'gt') return value > f.values[0];
        if (op === 'gte') return value >= f.values[0];
        if (op === 'lt') return value < f.values[0];
        return value <= f.values[0];                                  // lte
    });
}

function createQueryEngine({ db, now = () => Date.now() }) {
    /** The rollup rows of the people over a range: the day rows, or the hour rows, never both. */
    async function rows(q, at, fromMs, toMs) {
        const hourly = q.granularity === 'hour';
        const found = await db.prepare(`SELECT day, site, hour, requests, page_views, visitors FROM analytics_p1_rollups
            WHERE bot = false AND day BETWEEN ?::date AND ?::date AND ${hourly ? 'hour BETWEEN 0 AND 23' : 'hour = -1'}
            ORDER BY day, site`).all(dayOf(fromMs), dayOf(toMs));
        const out = [];
        for (const r of found) {
            const site = siteForHost(r.site);
            if (!site) continue;                                   // not one of our sites
            const day = dayOfRow(r.day);
            const hour = hourly ? hourKey(day, r.hour) : null;
            const startsAt = Date.parse(hourly ? hour : `${day}T00:00:00.000Z`);
            const endsAt = startsAt + (hourly ? HOUR_MS : DAY_MS);
            // The range touches the bucket, and the bucket is over: the current day and hour are not in the answer.
            if (startsAt > toMs || endsAt <= fromMs || endsAt > at) continue;
            const row = { site: site.id, day, hour, events: Number(r.requests) || 0,
                views: Number(r.page_views) || 0, visitors: Number(r.visitors) || 0 };
            if (matches(row, q.filters)) out.push(row);
        }
        return out;
    }

    /** The rows of the answer: one per group of the query's dimensions and period. */
    function group(q, list) {
        const map = new Map();
        for (const row of list) {
            const key = {};
            if (q.dimensions.includes('site')) key.site = row.site;
            if (q.granularity === 'day') key.day = row.day; else key.hour = row.hour;
            const k = JSON.stringify(key);
            let bucket = map.get(k);
            if (!bucket) { bucket = { key, values: {} }; map.set(k, bucket); }
            for (const m of q.metrics) bucket.values[m] = (bucket.values[m] || 0) + row[m];
        }
        return [...map.values()].sort((a, b) => {
            const pa = a.key.day || a.key.hour || '', pb = b.key.day || b.key.hour || '';
            return pa === pb ? String(a.key.site || '').localeCompare(String(b.key.site || '')) : pa.localeCompare(pb);
        });
    }

    /** What may be published: a count under five is null, and the totals are the rows that are published. */
    function publish(q, buckets) {
        const list = buckets.map((b) => {
            const values = {};
            for (const m of q.metrics) {
                const n = b.values[m] || 0;
                values[m] = n >= SUPPRESS_BELOW ? n : null;
            }
            return { key: b.key, values };
        });
        const totals = {};
        for (const m of q.metrics) {
            let sum = 0;
            for (const row of list) if (row.values[m] !== null) sum += row.values[m];
            totals[m] = sum >= SUPPRESS_BELOW ? sum : null;
        }
        return { list, totals };
    }

    /** Where a page starts: the first row after the cursor's row, or the first row when there is no cursor. */
    function startOf(list, cursor) {
        if (!cursor) return 0;
        const at = list.findIndex((bucket) => after(positionOf(bucket), cursor));
        return at === -1 ? list.length : at;
    }

    /** The answer to one query. */
    async function run(request) {
        const q = parseRequest(request);
        const at = now();
        const current = publish(q, group(q, await rows(q, at, q.fromMs, q.toMs)));
        const from = startOf(current.list, q.cursor);
        const page = current.list.slice(from, from + q.limit);
        const answer = { buckets: page, totals: current.totals, generated_at: new Date(at).toISOString() };
        if (running(q.granularity, at, q.fromMs, q.toMs)) answer.in_progress = q.granularity;
        if (from + page.length < current.list.length) {
            answer.truncated = true;
            answer.next_cursor = encodeCursor(positionOf(page[page.length - 1]), q.fingerprint);
        }
        if (q.compare === 'previous_period') {
            const shift = shiftOf(q);
            const previous = publish(q, group(q, await rows(q, at, q.fromMs - shift, q.toMs - shift)));
            // The compared rows have no cursor of their own, so a page that cannot carry them all is refused, never cut.
            // The compared page is the previous window's rows that stand where this page stands: after the cursor's
            // row, one window earlier, and not after this page's last row, one window earlier. Every compared row is
            // read on exactly one page then - the page of the row that stands where it stands - and the last page
            // takes what is left, so a row is never read twice and never dropped, however unequal the two windows are.
            const earlier = (position) => ({ period: shiftPeriod(position.period, shift, q.granularity), site: position.site });
            const first = startOf(previous.list, q.cursor && earlier(q.cursor));
            const last = page[page.length - 1];
            const end = last && answer.truncated ? startOf(previous.list, earlier(positionOf(last))) : previous.list.length;
            if (end - first > q.limit) {
                throw refuse('analytics.compare_not_pageable', 'the compared period has more rows than the page carries');
            }
            answer.compare = { totals: previous.totals, buckets: previous.list.slice(first, end) };
            if (running(q.granularity, at, q.fromMs - shift, q.toMs - shift)) answer.in_progress = q.granularity;
        }
        return answer;
    }

    return { run };
}

module.exports = { createQueryEngine, SUPPRESS_BELOW, MEASURES };
