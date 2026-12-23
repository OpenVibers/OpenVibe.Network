'use strict';
/**
 * Checks that Network's own hourly and daily analytics rollups (analytics_hourly, analytics_daily, written by
 * openvibe-shared's AnalyticsTrackerPg) match the raw requests they are counted from, and counts a closed hour or
 * day again when they do not (Ask 19, 12-21: no empty or half days in the admin panel).
 *
 * Why: the tracker counts a day again from its raw rows only while that day is "yesterday", and older days only
 * through a recount pointer that starts over at "two days ago" on every restart (Network restarts many times a
 * day). A day whose next day had no successful pass (the service down, the database away, a failed pass), or a
 * request saved after that day's last pass (a flush retried late), stayed wrong for good, and its hours too.
 *
 * What it does, every hour and on demand (scripts/analytics-rollups.js):
 *   - from the closed hours and closed days of the last WINDOW_DAYS days (UTC), counts page views, API calls
 *     and bot hits in the raw rows, the same rules the tracker uses, and reads the rollup rows;
 *   - an hour or day whose rollup is missing or shows other counts is counted again with the tracker's own
 *     _aggregateHour / _aggregateDay. Those write the counts from the raw rows (they replace, never add), so a
 *     second run, or two at once, cannot count anything twice;
 *   - it remembers the last result for the admin panel and logs one line when a period was incomplete.
 *
 * WINDOW_DAYS stays inside the 7 days raw bot rows are kept (server/analytics/network.js RETENTION.botDays): a
 * day older than that would be counted again without its bot rows. Distinct visitors cannot be counted again
 * once the day's private hashes are deleted (ADR-021): a rebuilt day that had no row shows 0 visitors, and the
 * result lists it under visitors_unknown so the panel can say so.
 */

const DAY = 86400000;
const HOUR = 3600000;
const WINDOW_DAYS = require('./network').RETENTION.botDays - 1;
const FIELDS = ['pageviews', 'api_calls', 'bot_hits'];

const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const dayStart = (ms) => Math.floor(ms / DAY) * DAY;
const counts = (r) => (r ? Object.fromEntries(FIELDS.map((f) => [f, Number(r[f]) || 0])) : null);
const same = (a, b) => !!a && !!b && FIELDS.every((f) => a[f] === b[f]);

/** The raw counts and the rollup rows of every closed hour and day in the window, keyed by hour / date. */
async function readPeriods(tracker, now) {
    const db = tracker.db;
    const svc = tracker.service;
    const from = dayStart(now) - WINDOW_DAYS * DAY;
    const hourEnd = Math.floor(now / HOUR) * HOUR;            // the current hour is still being counted
    const dayEnd = dayStart(now);                             // so is today
    const [lo, hiHour, hiDay] = [sqlTime(from), sqlTime(hourEnd), sqlTime(dayEnd)];
    // Rollups first: a request saved between the two reads makes the raw side larger, which only causes a rebuild.
    const hourly = await db.many(`SELECT hour, pageviews, api_calls, bot_hits FROM analytics_hourly
        WHERE service = $1 AND hour >= $2 AND hour < $3`, [svc, lo, hiHour]);
    const daily = await db.many(`SELECT date, pageviews, api_calls, bot_hits FROM analytics_daily
        WHERE service = $1 AND date >= $2 AND date < $3`, [svc, lo.slice(0, 10), hiDay.slice(0, 10)]);
    // The tracker's rules: page views are people's only; API calls include bots; bot API calls counted at ingest
    // (analytics_bot_api_*) have no raw row and are added to API calls and bot hits.
    const raw = await db.many(`SELECT substr(created_at, 1, 13) || ':00:00' AS hour,
            COUNT(*) FILTER (WHERE event_type = 'pageview' AND is_bot = 0) AS pageviews,
            COUNT(*) FILTER (WHERE event_type = 'api_call') AS api_calls, COUNT(*) FILTER (WHERE is_bot = 1) AS bot_hits
        FROM analytics_events WHERE service = $1 AND created_at >= $2 AND created_at < $3 GROUP BY 1`, [svc, lo, hiHour]);
    const botApi = await db.many(`SELECT hour, SUM(hits)::bigint AS hits FROM analytics_bot_api_hourly
        WHERE service = $1 AND hour >= $2 AND hour < $3 GROUP BY 1`, [svc, lo, hiHour]);
    const botApiDaily = await db.many(`SELECT date, SUM(hits)::bigint AS hits FROM analytics_bot_api_daily
        WHERE service = $1 AND date >= $2 AND date < $3 GROUP BY 1`, [svc, lo.slice(0, 10), hiDay.slice(0, 10)]);

    const hours = new Map();
    const days = new Map();
    const slot = (map, key) => { if (!map.has(key)) map.set(key, { raw: { pageviews: 0, api_calls: 0, bot_hits: 0 }, botApi: 0, rollup: null }); return map.get(key); };
    for (const r of raw) {
        const c = counts(r);
        const h = slot(hours, r.hour).raw;
        for (const f of FIELDS) h[f] += c[f];
        if (r.hour < hiDay) { const d = slot(days, r.hour.slice(0, 10)).raw; for (const f of FIELDS) d[f] += c[f]; }
    }
    for (const r of botApi) slot(hours, r.hour).botApi += Number(r.hits) || 0;
    for (const r of botApiDaily) slot(days, String(r.date)).botApi += Number(r.hits) || 0;
    for (const r of hourly) slot(hours, r.hour).rollup = counts(r);
    for (const r of daily) slot(days, String(r.date)).rollup = counts(r);
    return { hours, days, from: lo.slice(0, 10), to: sqlTime(dayEnd - DAY).slice(0, 10) };
}

/** The closed periods whose rollup does not match the raw rows: [{ kind, period, raw, rollup }]. */
function gapsOf({ hours, days }) {
    const out = [];
    for (const [kind, map] of [['hour', hours], ['day', days]]) {
        for (const [period, p] of map) {
            const want = { pageviews: p.raw.pageviews, api_calls: p.raw.api_calls + p.botApi, bot_hits: p.raw.bot_hits + p.botApi };
            // The tracker keeps no row for a period with no page view, API call or counted bot API call.
            if (!want.pageviews && !want.api_calls) continue;
            if (!same(want, p.rollup)) out.push({ kind, period, raw: want, rollup: p.rollup });
        }
    }
    return out.sort((a, b) => a.period.localeCompare(b.period) || a.kind.localeCompare(b.kind));
}

const describe = (g) => `${g.period} (${g.kind}) had ${g.rollup ? `${g.rollup.pageviews} page views and ${g.rollup.api_calls} API calls` : 'no row'}, `
    + `the raw requests ${g.raw.pageviews} and ${g.raw.api_calls}`;

/**
 * The checker. check({ repair }) reads, rebuilds what differs (repair, the default) and reads again; state() is
 * the last result: { checked_at, from, to, complete (true | false | null when it could not be checked), rebuilt,
 * incomplete, visitors_unknown, error }.
 */
function createRollupCheck(tracker, { now = Date.now, log = console } = {}) {
    if (typeof tracker?._aggregateHour !== 'function' || typeof tracker?._aggregateDay !== 'function') {
        throw new TypeError('createRollupCheck: the openvibe-shared tracker with _aggregateHour/_aggregateDay is required');
    }
    let last = null;
    let running = null;

    async function run(repair) {
        const at = now();
        const result = { checked_at: new Date(at).toISOString(), from: null, to: null, complete: null, rebuilt: [], incomplete: [], visitors_unknown: [], error: null };
        try {
            const before = await readPeriods(tracker, at);
            Object.assign(result, { from: before.from, to: before.to });
            const gaps = gapsOf(before);
            if (repair && gaps.length) {
                for (const g of gaps) {
                    if (g.kind === 'day' && !g.rollup) {
                        const v = await tracker.db.maybe('SELECT COUNT(*) AS n FROM analytics_visitor_days WHERE service = $1 AND day = $2', [tracker.service, g.period]);
                        if (!Number(v?.n)) result.visitors_unknown.push(g.period);
                    }
                    await (g.kind === 'hour' ? tracker._aggregateHour(g.period) : tracker._aggregateDay(g.period));
                }
                const still = new Set(gapsOf(await readPeriods(tracker, at)).map((g) => `${g.kind}|${g.period}`));
                for (const g of gaps) (still.has(`${g.kind}|${g.period}`) ? result.incomplete : result.rebuilt).push(g);
            } else {
                result.incomplete = gaps;
            }
            result.complete = result.incomplete.length === 0;
            if (result.rebuilt.length) log.log(`[Analytics] rollups: ${result.rebuilt.length} incomplete period(s) counted again from the raw requests: ${result.rebuilt.map(describe).join('; ')}`
                + (result.visitors_unknown.length ? `; visitors not known for ${result.visitors_unknown.join(', ')}` : ''));
            if (result.incomplete.length) log.warn(`[Analytics] rollups still incomplete: ${result.incomplete.map(describe).join('; ')}`);
        } catch (err) {
            // A failed check is "not checked", never "complete".
            result.complete = null;
            result.error = err.message;
            log.warn(`[Analytics] rollup check failed: ${err.message}`);
        }
        last = result;
        return result;
    }

    return {
        /** One check at a time: a second call while one runs gets the same promise. */
        check({ repair = true } = {}) {
            if (!running) running = run(repair).finally(() => { running = null; });
            return running;
        },
        state: () => last,
    };
}

module.exports = { WINDOW_DAYS, createRollupCheck, readPeriods, gapsOf };
