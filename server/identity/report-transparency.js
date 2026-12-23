'use strict';
/**
 * Public transparency counts for user reports (plan 110). The user card's Report (about a person)
 * and Help's safety reports (about a site) file into user_reports and staff read that one queue
 * (server/identity/user-reports.js); this route
 * publishes only how many reports came in each finished month, by reason. It never names a
 * case: no id, no subject, no detail text, no day.
 *
 *   GET /api/v1/transparency/reports      { months: [{ month, received, by_reason }] }
 *
 * Off unless NETWORK_REPORT_TRANSPARENCY is on; off means the route is not mounted.
 *
 * Where the counts come from: user_report_intake (migrations/0118_user_report_intake.sql), one
 * anonymous count per month and reason that filing adds to in its own transaction. Account
 * erasure deletes the person's user_reports rows and leaves the intake alone, so a finished
 * month reads the same on every request: two reads cannot be compared to see that someone who
 * filed or was reported was erased. A report's status is not published: it changes after the
 * month ends (and goes with an erased row), so it would make a finished month move between reads.
 *
 * Privacy rules:
 *   - only the last 12 finished UTC months, and a month only from a day after it ended, so a
 *     filing that commits just after midnight still lands before the month is first shown; the
 *     month in progress is left out, so a count cannot be watched moving after someone files
 *   - one breakdown (by reason) beside the month's total; no second breakdown of the same total
 *   - a count from 1 to MIN_COUNT - 1 is published as null ("a few"); 0 is published as 0,
 *     except beside a hidden count: in a month where any reason (or the total) is hidden, the
 *     zeros are null too, so which reasons had none does not narrow the hidden ones
 *   - when a reason is hidden, more reasons are hidden with it (the smallest shown first) until
 *     at least two are hidden and the hidden ones add up to MIN_COUNT or more, so the total
 *     minus the shown counts gives neither one hidden count nor a small sum of them. The test
 *     checks this against every month of up to 14 reports, knowing this rule.
 */
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const { http } = require('openvibe-contracts');
const { REASONS } = require('./user-reports');

const MIN_COUNT = 5;
const MONTHS = 12;
const GRACE_MS = 24 * 60 * 60 * 1000;

const isEnabled = (env = process.env) => /^(1|true|on|yes)$/i.test(String(env.NETWORK_REPORT_TRANSPARENCY || ''));

/** 'YYYY-MM' of the month `back` months before the one `now` is in (UTC). */
function monthKey(now, back) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    return d.toISOString().slice(0, 7);
}

const small = (n) => n > 0 && n < MIN_COUNT;

/**
 * Hide the small counts of the by-reason breakdown (a key → count map). When any count is hidden,
 * the smallest shown non-zero counts are hidden with it until two or more are hidden and the
 * hidden ones add up to MIN_COUNT or more: the month's total minus the shown counts then never
 * gives one hidden count, nor a sum under MIN_COUNT. (When every non-zero count is hidden, their
 * sum is the total, which is itself hidden when small.) The zeros are hidden with them, so how
 * many reasons share the hidden sum does not show either.
 */
function suppress(cells) {
    const out = {};
    for (const [k, n] of Object.entries(cells)) out[k] = small(n) ? null : n;
    const hidden = Object.keys(cells).filter((k) => out[k] === null);
    if (!hidden.length) return out;
    let sum = hidden.reduce((a, k) => a + cells[k], 0);
    const shown = Object.keys(cells).filter((k) => out[k] !== null && cells[k] > 0)
        .sort((a, b) => cells[a] - cells[b] || a.localeCompare(b));
    while ((hidden.length < 2 || sum < MIN_COUNT) && shown.length) {
        const k = shown.shift();
        out[k] = null;
        hidden.push(k);
        sum += cells[k];
    }
    // The zeros are hidden too: shown, they would tell how many reasons share the hidden sum (five reasons hiding
    // five reports would be one each).
    for (const k of Object.keys(cells)) if (cells[k] === 0) out[k] = null;
    return out;
}

/**
 * One month as published, from its counts by reason. A month of 1 to MIN_COUNT - 1 reports hides
 * its total and every reason, zeros included: which reasons had none would narrow the few that
 * came in (four reasons above zero in a month of at most four means one report each).
 */
function publish(month, byReason) {
    const received = Object.values(byReason).reduce((a, n) => a + n, 0);
    if (small(received)) return { month, received: null, by_reason: Object.fromEntries(Object.keys(byReason).map((k) => [k, null])) };
    return { month, received, by_reason: suppress(byReason) };
}

/** The published months, oldest first. `now` is injectable for tests. */
async function monthlyCounts(db, { now = new Date() } = {}) {
    const anchor = new Date(now.getTime() - GRACE_MS);
    const from = monthKey(anchor, MONTHS);
    const until = monthKey(anchor, 0);
    const rows = await db.prepare('SELECT month, reason, n FROM user_report_intake WHERE month >= ? AND month < ?').all(from, until);
    const months = [];
    for (let back = MONTHS; back >= 1; back--) {
        const month = monthKey(anchor, back);
        const byReason = Object.fromEntries([...REASONS].map((r) => [r, 0]));
        for (const row of rows) {
            if (row.month !== month) continue;
            // A reason outside today's list still counts in the total, under other.
            byReason[REASONS.has(row.reason) ? row.reason : 'other'] += Number(row.n) || 0;
        }
        months.push(publish(month, byReason));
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

module.exports = { MIN_COUNT, MONTHS, GRACE_MS, isEnabled, monthKey, suppress, publish, monthlyCounts, router };
