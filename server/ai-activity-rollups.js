'use strict';

const HOUR = 3600000;
// The enums of events/payloads/ai.activity.v1.json (contracts): a new site or kind needs a
// contract change first, so nothing unreviewed can be recorded as public activity.
const SITES = new Set(['ai', 'blog', 'bot', 'codes', 'live', 'media']);
const KINDS = new Set(['agent_work', 'ai_run', 'ai_clip', 'chat_summary', 'blog_draft', 'image', 'coding_task', 'lending']);
// One verified event is a producer's per-minute batch; a claim beyond this is not credible data.
const MAX_ACTIONS = 1_000_000_000;
// One finalized window, shared with the public read (#1513): a bucket is finalized once its
// hour has closed (hour_start < the current whole hour). The read asks for the latest 24
// hours of closed buckets, [wholeHour(now) - 24h, wholeHour(now)); GET, SSE and this store
// all agree on that window and on as_of = the window's close. Once a bucket is finalized it
// is immutable: recordVerified refuses late writes into it, and a withdrawal removes the
// bucket outright rather than publishing a revised count — the projection reads only
// immutable finalized rollups.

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
 * Publication rule: a bucket is read only when it is finalized — its hour has closed
 * (hour_start < wholeHour(now)), the same window the public read asks for. Events for an
 * already-finalized bucket are refused by recordVerified, so a published bucket never
 * changes. The one post-publication change is recordWithdrawal, which removes the bucket
 * entirely: a withdrawn bucket disappears from the read, never reappearing with a revised
 * count.
 *
 * Off by default (`enabled`, from NETWORK_AI_ACTIVITY in server/config.js): until Events
 * enforces the anonymous internal ai.activity envelope (Events#523) and every producer
 * verifies public eligibility and withdrawal, a disabled store records nothing and its public
 * reader returns nothing, whoever mounts it. Withdrawal stays available: removing is always safe.
 */
function createRollupStore({ db, now = () => Date.now(), enabled = false } = {}) {
    if (!db || typeof db.prepare !== 'function') throw new TypeError('ai-activity rollups require a db');
    const on = enabled === true;

    const valid = ({ site, kind, at, actions }) => {
        const t = atMs(at);
        return SITES.has(site) && KINDS.has(kind) && Number.isFinite(t) && t <= now() &&
            Number.isSafeInteger(actions) && actions >= 1 && actions <= MAX_ACTIONS ? t : NaN;
    };

    async function recordVerified(input) {
        if (!on) return { ok: false, disabled: true };
        const { site, kind, at, actions } = input || {};
        const t = valid({ site, kind, at, actions });
        if (!Number.isFinite(t)) return { ok: false };
        const hourStart = wholeHour(t);
        // Finalized (closed) buckets are immutable: a late verified event landing after its
        // hour closed never revises a bucket the public read may already have published.
        if (hourStart < wholeHour(now())) return { ok: false };
        const hour = isoHour(hourStart);
        await db.prepare(`INSERT INTO ai_activity_rollups (site, kind, hour_start, actions, public_verified, updated_at)
            VALUES (?, ?, ?::timestamptz, ?::bigint, true, now())
            ON CONFLICT (site, kind, hour_start)
            DO UPDATE SET actions = ai_activity_rollups.actions + EXCLUDED.actions, updated_at = now()`)
            .run(site, kind, hour, actions);
        return { ok: true, hour };
    }

    // Withdrawal removes the bucket: published rollups are immutable, so withdrawn work
    // never reappears as a revised (lowered) count. The actions field is accepted for
    // symmetry with recordVerified's input but the whole bucket goes, whatever portion
    // of it the withdrawal names.
    async function recordWithdrawal(input) {
        const { site, kind, at } = input || {};
        const t = atMs(at);
        if (!SITES.has(site) || !KINDS.has(kind) || !Number.isFinite(t) || t > now()) return { ok: false };
        const hour = isoHour(wholeHour(t));
        await db.prepare(`DELETE FROM ai_activity_rollups
            WHERE site = ? AND kind = ? AND hour_start = ?::timestamptz`)
            .run(site, kind, hour);
        return { ok: true, hour };
    }

    async function readClosedPublicRollups({ from, to } = {}) {
        if (!on) return [];
        const fromMs = atMs(from);
        const toMs = atMs(to);
        if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return [];
        const publishedTo = Math.min(wholeHour(toMs), wholeHour(now()));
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

    return { recordVerified, recordWithdrawal, readClosedPublicRollups, enabled: on };
}

module.exports = { createRollupStore, SITES, KINDS };
