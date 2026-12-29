'use strict';
// OpenVibe.Live's GET /internal/analytics-summary as Live answers it (OpenVibe.Live server/analytics/summary-cache.js,
// rollupSummary and createSummaryHandler, 015277e2 of 12-26, in production since): a stub upstream for Network's
// tests, over synthetic rollup rows, never Live's records.
//   - days = min(parseInt(days) || 7, 90): 0 and a missing value read as 7, more than 90 reads as 90;
//   - the totals are SUM over analytics_daily rows WHERE date >= the UTC day of (now - days × 24 h): days + 1 UTC days
//     through today (and any later row); SUM over no rows is NULL, and a bigint comes back as a string;
//   - daily=1 adds { day, pageviews } for every row it summed and a zero for each day from the first day through today.
// `rows` maps a UTC day ('YYYY-MM-DD') to { pageviews, unique_visitors, unique_users }. `daily: false` is a Live from
// before the series (it ignores daily=1). Answers a Response-like object for fetchImpl.
const DAY_MS = 24 * 60 * 60 * 1000;

function liveSummaryProducer(rows, { now = () => Date.now(), daily: supportsDaily = true } = {}) {
    return function answer(url) {
        const u = new URL(url);
        const days = Math.min(parseInt(u.searchParams.get('days'), 10) || 7, 90);
        const t = now();
        const since = new Date(t - days * DAY_MS).toISOString().slice(0, 10);
        const summed = [...rows].filter(([day]) => day >= since);
        const sum = (k) => (summed.length ? String(summed.reduce((a, [, r]) => a + (Number(r[k]) || 0), 0)) : null);
        const summary = { total_pageviews: sum('pageviews'), total_unique_visitors: sum('unique_visitors'), total_unique_users: sum('unique_users') };
        const body = { ok: true, summary };
        if (supportsDaily && u.searchParams.get('daily') === '1') {
            const byDay = new Map(summed.map(([day, r]) => [day, Number(r.pageviews) || 0]));
            const today = Date.parse(new Date(t).toISOString().slice(0, 10));
            for (let at = Date.parse(since); at <= today; at += DAY_MS) {
                const day = new Date(at).toISOString().slice(0, 10);
                if (!byDay.has(day)) byDay.set(day, 0);
            }
            body.daily = [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([day, pageviews]) => ({ day, pageviews }));
        }
        return { ok: true, status: 200, json: async () => body };
    };
}

module.exports = { liveSummaryProducer };
