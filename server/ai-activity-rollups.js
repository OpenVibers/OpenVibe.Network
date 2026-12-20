'use strict';

const HOUR = 3600000;
// The enums of events/payloads/ai.activity.v1.json (contracts): a new site or kind needs a
// contract change first, so nothing unreviewed can be recorded as public activity.
const SITES = new Set(['ai', 'blog', 'bot', 'codes', 'live', 'media']);
const KINDS = new Set(['agent_work', 'ai_run', 'ai_clip', 'chat_summary', 'blog_draft', 'image', 'coding_task', 'lending']);
// One verified event is a producer's per-minute batch; a claim beyond this is not credible data.
const MAX_ACTIONS = 1_000_000_000;
// A bucket is publishable only once it is finalized: closed, and past the late-arrival grace in
// which verified events may still land. After that, recordVerified refuses the bucket, so a
// published total can be revised only downward, by an explicit withdrawal.
const FINALIZE_AFTER_MS = 24 * HOUR;

const wholeHour = (ms) => Math.floor(ms / HOUR) * HOUR;
const isoHour = (ms) => new Date(ms).toISOString();
const atMs = (v) => {
    if (v instanceof Date) return v.getTime();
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
 *
 * Publication rule: a bucket is read only when it is finalized — its hour has closed AND it is
 * at least FINALIZE_AFTER_MS old, so late verified events have had their grace window. Events
 * for an already-finalized bucket are refused by recordVerified; the one way a published
 * total still changes afterwards is recordWithdrawal, which only ever decreases it (work
 * withdrawn after publication stops counting, down to the bucket disappearing at zero).
 */
function createRollupStore({ db, now = () => Date.now() } = {}) {
    if (!db || typeof db.prepare !== 'function') throw new TypeError('ai-activity rollups require a db');

    const finalizedFloor = (ms) => wholeHour(ms) - FINALIZE_AFTER_MS;
    const valid = ({ site, kind, at, actions }) => {
        const t = atMs(at);
        return SITES.has(site) && KINDS.has(kind) && Number.isFinite(t) && t <= now() &&
            Number.isSafeInteger(actions) && actions >= 1 && actions <= MAX_ACTIONS ? t : NaN;
    };

    async function recordVerified(input) {
        const { site, kind, at, actions } = input || {};
        const t = valid({ site, kind, at, actions });
        if (!Number.isFinite(t)) return { ok: false };
        const hourStart = wholeHour(t);
        if (hourStart < finalizedFloor(now())) return { ok: false };
        const hour = isoHour(hourStart);
        await db.prepare(`INSERT INTO ai_activity_rollups (site, kind, hour_start, actions, public_verified, updated_at)
            VALUES (?, ?, ?::timestamptz, ?::bigint, true, now())
            ON CONFLICT (site, kind, hour_start)
            DO UPDATE SET actions = ai_activity_rollups.actions + EXCLUDED.actions, updated_at = now()`)
            .run(site, kind, hour, actions);
        return { ok: true, hour };
    }

    async function recordWithdrawal(input) {
        const { site, kind, at, actions } = input || {};
        const t = valid({ site, kind, at, actions });
        if (!Number.isFinite(t)) return { ok: false };
        const hour = isoHour(wholeHour(t));
        await db.prepare(`UPDATE ai_activity_rollups
            SET actions = GREATEST(actions - ?::bigint, 0), updated_at = now()
            WHERE site = ? AND kind = ? AND hour_start = ?::timestamptz`)
            .run(actions, site, kind, hour);
        return { ok: true, hour };
    }

    async function readClosedPublicRollups({ from, to } = {}) {
        const fromMs = atMs(from);
        const toMs = atMs(to);
        if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return [];
        const publishedTo = Math.min(wholeHour(toMs), finalizedFloor(now()));
        if (fromMs >= publishedTo) return [];
        const rows = await db.prepare(`SELECT site, kind, hour_start, actions, public_verified
            FROM ai_activity_rollups WHERE hour_start >= ?::timestamptz AND hour_start < ?::timestamptz
            ORDER BY hour_start, site, kind`)
            .all(isoHour(wholeHour(fromMs)), isoHour(publishedTo));
        return rows
            .filter((r) => r && r.public_verified === true && Number(r.actions) > 0)
            .map((r) => ({
                site: r.site, kind: r.kind, hour: isoHour(atMs(r.hour_start)),
                count: Number(r.actions), visibility: 'public', public_verified: true, finalized: true,
            }));
    }

    return { recordVerified, recordWithdrawal, readClosedPublicRollups };
}

module.exports = { createRollupStore, SITES, KINDS, FINALIZE_AFTER_MS };
