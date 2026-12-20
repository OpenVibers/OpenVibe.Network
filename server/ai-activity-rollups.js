'use strict';

const HOUR = 3600000;
// The enums of events/payloads/ai.activity.v1.json (contracts): a new site or kind needs a
// contract change first, so nothing unreviewed can be recorded as public activity.
const SITES = new Set(['ai', 'blog', 'bot', 'codes', 'live', 'media']);
const KINDS = new Set(['agent_work', 'ai_run', 'ai_clip', 'chat_summary', 'blog_draft', 'image', 'coding_task', 'lending']);
// One verified event is a producer's per-minute batch; a claim beyond this is not credible data.
const MAX_ACTIONS = 1_000_000_000;

const wholeHour = (ms) => Math.floor(ms / HOUR) * HOUR;
const isoHour = (ms) => new Date(ms).toISOString();
const atMs = (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') { const t = Date.parse(v); return Number.isFinite(t) ? t : NaN; }
    return NaN;
};

/**
 * The persistent rollup store behind the public AI-activity read (#1513 mounts
 * GET /api/v1/ai/activity with an injectable readClosedPublicRollups reader; this is that
 * reader over Postgres). Only verified-public rows are ever recorded here — the Events
 * consumer that will call recordVerified must itself refuse private/unlisted/unknown work
 * upstream, per the ai.activity contract. Counts are per site/kind/hour sums; the public
 * projection's cohort floor ('a few' under 3) is applied at read time by the API layer.
 */
function createRollupStore({ db, now = () => Date.now() } = {}) {
    if (!db || typeof db.prepare !== 'function') throw new TypeError('ai-activity rollups require a db');

    async function recordVerified(input) {
        const { site, kind, at, actions } = input || {};
        const t = atMs(at);
        if (!SITES.has(site) || !KINDS.has(kind) || !Number.isFinite(t) || t > now() ||
            !Number.isSafeInteger(actions) || actions < 1 || actions > MAX_ACTIONS) {
            return { ok: false };
        }
        const hour = isoHour(wholeHour(t));
        await db.prepare(`INSERT INTO ai_activity_rollups (site, kind, hour_start, actions, public_verified, updated_at)
            VALUES (?, ?, ?::timestamptz, ?, true, ov_now())
            ON CONFLICT (site, kind, hour_start)
            DO UPDATE SET actions = ai_activity_rollups.actions + EXCLUDED.actions, updated_at = ov_now()`)
            .run(site, kind, hour, actions);
        return { ok: true, hour };
    }

    async function readClosedPublicRollups({ from, to } = {}) {
        const fromMs = atMs(from);
        const closedTo = wholeHour(atMs(to));
        if (!Number.isFinite(fromMs) || !Number.isFinite(closedTo) || fromMs >= closedTo) return [];
        const rows = await db.prepare(`SELECT site, kind, hour_start, actions, public_verified
            FROM ai_activity_rollups WHERE hour_start >= ?::timestamptz AND hour_start < ?::timestamptz
            ORDER BY hour_start, site, kind`)
            .all(isoHour(wholeHour(fromMs)), isoHour(closedTo));
        return rows
            .filter((r) => r && r.public_verified === true)
            .map((r) => ({
                site: r.site, kind: r.kind, hour: isoHour(atMs(r.hour_start)),
                count: Number(r.actions), visibility: 'public', public_verified: true, finalized: true,
            }));
    }

    return { recordVerified, readClosedPublicRollups };
}

module.exports = { createRollupStore, SITES, KINDS };
