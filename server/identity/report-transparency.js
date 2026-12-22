'use strict';
/**
 * Public transparency counts for user reports (plan 110). The user card's Report files into
 * user_reports and staff read that one queue (server/identity/user-reports.js); this route
 * publishes only how many reports came in each finished month, by reason and by where they
 * stand now. It never names a case: no id, no subject, no detail text, no day.
 *
 *   GET /api/v1/transparency/reports      { months: [{ month, received, by_reason, by_status }] }
 *
 * Off unless NETWORK_REPORT_TRANSPARENCY is on; off means the route is not mounted.
 *
 * Privacy rules:
 *   - only the last 12 finished UTC months; the month in progress is left out, so a count
 *     cannot be watched moving right after someone files
 *   - a count from 1 to MIN_COUNT - 1 is published as null ("a few"); 0 is published as 0
 *   - when a breakdown hides exactly one count, the smallest other non-zero count is hidden
 *     too, so no hidden count follows by subtraction from the total
 */
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const { http } = require('openvibe-contracts');
const { REASONS, STATUSES } = require('./user-reports');

const MIN_COUNT = 5;
const MONTHS = 12;

const isEnabled = (env = process.env) => /^(1|true|on|yes)$/i.test(String(env.NETWORK_REPORT_TRANSPARENCY || ''));

/** 'YYYY-MM' of the month `back` months before the one `now` is in (UTC). */
function monthKey(now, back) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    return d.toISOString().slice(0, 7);
}

const small = (n) => n > 0 && n < MIN_COUNT;

/**
 * Hide the small counts of one breakdown (a key → count map). When exactly one count is hidden,
 * the smallest other non-zero count is hidden with it, so the month's total minus the shown
 * counts does not give it away. (A lone hidden count with nothing else beside it equals the
 * total, which is then small and hidden already.)
 */
function suppress(cells) {
    const out = {};
    for (const [k, n] of Object.entries(cells)) out[k] = small(n) ? null : n;
    if (Object.values(out).filter((v) => v === null).length === 1) {
        const shown = Object.keys(cells).filter((k) => out[k] !== null && cells[k] > 0)
            .sort((a, b) => cells[a] - cells[b] || a.localeCompare(b));
        if (shown.length) out[shown[0]] = null;
    }
    return out;
}

/** The published months, oldest first. `now` is injectable for tests. */
async function monthlyCounts(db, { now = new Date() } = {}) {
    const from = monthKey(now, MONTHS);
    const until = monthKey(now, 0);
    const rows = await db.prepare(`SELECT substr(created_at, 1, 7) AS month, reason, status, count(*) AS n
        FROM user_reports WHERE created_at >= ? AND created_at < ?
        GROUP BY substr(created_at, 1, 7), reason, status`).all(from, until);
    const months = [];
    for (let back = MONTHS; back >= 1; back--) {
        const month = monthKey(now, back);
        const byReason = Object.fromEntries([...REASONS].map((r) => [r, 0]));
        const byStatus = Object.fromEntries([...STATUSES].map((s) => [s, 0]));
        let received = 0;
        for (const row of rows) {
            if (row.month !== month) continue;
            const n = Number(row.n) || 0;
            received += n;
            // A reason or status outside today's lists still counts in the total, under other.
            byReason[REASONS.has(row.reason) ? row.reason : 'other'] += n;
            if (STATUSES.has(row.status)) byStatus[row.status] += n;
        }
        months.push({ month, received: small(received) ? null : received, by_reason: suppress(byReason), by_status: suppress(byStatus) });
    }
    return months;
}

function router() {
    const r = express.Router();
    r.use(http.middleware());
    r.get('/', async (req, res) => {
        try {
            const months = await monthlyCounts(req.app.locals.db);
            res.set('Cache-Control', 'public, max-age=3600');
            res.json({
                about: 'Reports people filed about other people through Report on the user card, per finished month (UTC). ' +
                    `null means fewer than ${MIN_COUNT} (or hidden so a small count cannot be worked out). No case details are published.`,
                min_count: MIN_COUNT,
                months,
            });
        } catch (err) {
            console.error('[ReportTransparency]', err.message);
            res.set('Cache-Control', cache.htmlHeaders({ private: true }));
            return http.sendProblem(res, 500, 'report_transparency.failed', { detail: 'the counts could not be read', ctx: req.ov });
        }
    });
    return r;
}

module.exports = { MIN_COUNT, MONTHS, isEnabled, monthKey, suppress, monthlyCounts, router };
