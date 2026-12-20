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
 * the answer (the plan draws the current one on pace, and a row has no field that says so yet); nothing about a
 * person - a row is a site and a period.
 */
const { siteForHost } = require('../frame/sites');

const SUPPRESS_BELOW = 5;
const MEASURES = { events: 'requests', views: 'page_views', visitors: 'visitors' };
const DIMENSIONS = new Set(['site', 'day', 'hour']);
const OPS = new Set(['eq', 'neq', 'in', 'not_in']);
const PERIOD_OPS = new Set(['gt', 'gte', 'lt', 'lte']);
const MAX_DAYS = 366;
const MAX_HOUR_DAYS = 31;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayOfRow = (v) => (v instanceof Date ? dayOf(v.getTime()) : String(v).slice(0, 10));
const hourKey = (day, hour) => `${day}T${String(hour).padStart(2, '0')}:00:00Z`;

function refuse(code, detail) {
    const err = new Error(detail);
    err.code = code;
    err.detail = detail;
    return err;
}

const encodeCursor = (offset) => Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
function decodeCursor(cursor) {
    try {
        const o = Number(JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'))?.o);
        if (!Number.isInteger(o) || o < 0) throw new Error('bad cursor');
        return o;
    } catch {
        throw refuse('analytics.invalid_cursor', 'the cursor is not one of ours');
    }
}

/** The request as the engine reads it: what it counts, by what, over which range. */
function parseRequest(request) {
    const req = request && typeof request === 'object' ? request : {};
    const metrics = Array.isArray(req.metrics) ? req.metrics.map(String) : [];
    if (!metrics.length) throw refuse('analytics.no_metrics', 'the query counts nothing');
    for (const m of metrics) {
        if (!Object.hasOwn(MEASURES, m)) throw refuse('analytics.unsupported_metric', `the store has no measure "${m}"`);
    }
    const dimensions = Array.isArray(req.dimensions) ? req.dimensions.map(String) : [];
    if (dimensions.length > 4) throw refuse('analytics.too_many_dimensions', 'at most four dimensions');
    for (const d of dimensions) {
        if (!DIMENSIONS.has(d)) throw refuse('analytics.unsupported_dimension', `the store cannot group by "${d}"`);
    }
    const range = req.range && typeof req.range === 'object' ? req.range : {};
    const granularity = String(range.granularity || '');
    if (granularity !== 'day' && granularity !== 'hour') {
        throw refuse('analytics.unsupported_granularity', `"${granularity}" is not a bucket the answer can carry yet`);
    }
    const from = String(range.from || '').slice(0, 10);
    const to = String(range.to || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        throw refuse('analytics.invalid_range', 'the range needs a from and a to');
    }
    if (from > to) throw refuse('analytics.invalid_range', 'the range is backwards');
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    const maxDays = granularity === 'hour' ? MAX_HOUR_DAYS : MAX_DAYS;
    if (days > maxDays) throw refuse('analytics.range_too_wide', `a ${granularity} query covers at most ${maxDays} days`);
    if (req.timezone && String(req.timezone) !== 'UTC') {
        throw refuse('analytics.unsupported_timezone', 'the store keeps UTC days and hours');
    }
    const filters = (Array.isArray(req.filters) ? req.filters : []).map((f) => {
        const field = String(f?.field || ''), op = String(f?.op || '');
        if (!DIMENSIONS.has(field)) throw refuse('analytics.unsupported_filter', `the store cannot filter by "${field}"`);
        if (!OPS.has(op) && !(field !== 'site' && PERIOD_OPS.has(op))) {
            throw refuse('analytics.unsupported_filter', `"${op}" is not a comparison the answer makes`);
        }
        if (field === 'hour' && granularity !== 'hour') {
            throw refuse('analytics.unsupported_filter', 'the day rows have no hour to filter');
        }
        const raw = (Array.isArray(f.value) ? f.value : [f.value]).filter((v) => v !== null && v !== undefined);
        const values = raw.map(String).filter((v) => v !== '');
        if (!values.length) throw refuse('analytics.invalid_filter', 'a filter needs a value');
        return { field, op, values };
    });
    const compare = req.compare ? String(req.compare) : 'none';
    if (compare !== 'none' && compare !== 'previous_period') {
        throw refuse('analytics.unsupported_compare', `"${compare}" is not a comparison the answer makes`);
    }
    const limit = req.limit === undefined ? 1000 : Number(req.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
        throw refuse('analytics.invalid_limit', 'the limit is between 1 and 1000');
    }
    return { metrics, dimensions, granularity, from, to, days, limit, filters, compare,
        offset: req.cursor ? decodeCursor(req.cursor) : 0 };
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
    async function rows(q, at, from, to) {
        const hourly = q.granularity === 'hour';
        const found = await db.prepare(`SELECT day, site, hour, requests, page_views, visitors FROM analytics_p1_rollups
            WHERE bot = false AND day BETWEEN ?::date AND ?::date AND ${hourly ? 'hour BETWEEN 0 AND 23' : 'hour = -1'}
            ORDER BY day, site`).all(from, to);
        const out = [];
        for (const r of found) {
            const site = siteForHost(r.site);
            if (!site) continue;                                   // not one of our sites
            const day = dayOfRow(r.day);
            const startsAt = Date.parse(hourly ? hourKey(day, r.hour) : `${day}T00:00:00.000Z`);
            out.push({ site: site.id, day, hour: hourly ? hourKey(day, r.hour) : null,
                events: Number(r.requests) || 0, views: Number(r.page_views) || 0, visitors: Number(r.visitors) || 0,
                endsAt: startsAt + (hourly ? 3600000 : 86400000) });
        }
        // The current day and the current hour are not in the answer: only the periods that are over.
        return out.filter((r) => r.endsAt <= at && matches(r, q.filters));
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

    /** The answer to one query. */
    async function run(request) {
        const q = parseRequest(request);
        const at = now();
        const current = publish(q, group(q, await rows(q, at, q.from, q.to)));
        const page = current.list.slice(q.offset, q.offset + q.limit);
        const answer = { buckets: page, totals: current.totals, generated_at: new Date(at).toISOString() };
        if (q.offset + page.length < current.list.length) {
            answer.truncated = true;
            answer.next_cursor = encodeCursor(q.offset + page.length);
        }
        if (q.compare === 'previous_period') {
            const from = dayOf(Date.parse(q.from) - q.days * 86400000);
            const to = dayOf(Date.parse(q.to) - q.days * 86400000);
            const previous = publish(q, group(q, await rows(q, at, from, to)));
            answer.compare = { totals: previous.totals, buckets: previous.list.slice(q.offset, q.offset + q.limit) };
        }
        return answer;
    }

    return { run };
}

module.exports = { createQueryEngine, SUPPRESS_BELOW, MEASURES };
