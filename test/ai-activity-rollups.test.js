'use strict';
// AI activity rollups (plan-ai-activity-1217): the persistent store behind the public read
// (server/ai-activity.js, #1513). Verified-public events land as per site/kind/hour action sums;
// the reader returns closed, finalized buckets in exactly the shape the public projection accepts.
// Nothing per person is stored: no actor, no event id, no content of any kind.
const assert = require('assert');
const { createRollupStore, SITES, KINDS } = require('../server/ai-activity-rollups');

const rows = new Map(); // `${site}|${kind}|${hourIso}` -> actions (stand-in for ai_activity_rollups)
const db = { prepare(sql) {
    const q = sql.trim();
    return {
        run: async (...a) => {
            if (/^INSERT INTO ai_activity_rollups/.test(q)) {
                const [site, kind, hour, actions] = a;
                const k = `${site}|${kind}|${hour}`;
                rows.set(k, (rows.get(k) || 0) + actions);
                return { changes: 1 };
            }
            return { changes: 0 };
        },
        all: async (...a) => {
            if (/FROM ai_activity_rollups/.test(q)) {
                const [from, to] = a;
                return [...rows.entries()]
                    .map(([k, actions]) => { const [site, kind, hour] = k.split('|'); return { site, kind, hour_start: hour, actions, public_verified: true }; })
                    .filter((r) => r.hour_start >= from && r.hour_start < to)
                    .sort((x, y) => (x.hour_start + x.site + x.kind).localeCompare(y.hour_start + y.site + y.kind));
            }
            return [];
        },
    };
} };

let now = Date.parse('2026-12-19T10:25:00.000Z');
const store = createRollupStore({ db, now: () => now });

(async () => {
    // Recording: verified-public work adds actions into its UTC hour bucket (at rounds down).
    assert.deepStrictEqual(
        await store.recordVerified({ site: 'live', kind: 'ai_clip', at: '2026-12-19T10:24:31.000Z', actions: 2 }),
        { ok: true, hour: '2026-12-19T10:00:00.000Z' });
    assert.strictEqual((await store.recordVerified({ site: 'live', kind: 'ai_clip', at: now, actions: 3 })).ok, true);
    assert.strictEqual((await store.recordVerified({ site: 'ai', kind: 'ai_run', at: now, actions: 1 })).ok, true);
    // A just-closed hour (consumer lag) still records, and reads back finalized.
    assert.strictEqual((await store.recordVerified({ site: 'bot', kind: 'coding_task', at: Date.parse('2026-12-19T09:31:00.000Z'), actions: 4 })).ok, true);

    // Reading: only closed hours are finalized; the open hour is never published early.
    const to = Date.parse('2026-12-19T11:00:00.000Z');
    const read = await store.readClosedPublicRollups({ from: to - 24 * 3600000, to });
    assert.deepStrictEqual(read, [
        { site: 'bot', kind: 'coding_task', hour: '2026-12-19T09:00:00.000Z', count: 4, visibility: 'public', public_verified: true, finalized: true },
        { site: 'ai', kind: 'ai_run', hour: '2026-12-19T10:00:00.000Z', count: 1, visibility: 'public', public_verified: true, finalized: true },
        { site: 'live', kind: 'ai_clip', hour: '2026-12-19T10:00:00.000Z', count: 5, visibility: 'public', public_verified: true, finalized: true },
    ], 'sums per site/kind/hour, sorted, in the public projection shape');
    const openRead = await store.readClosedPublicRollups({ from: to - 24 * 3600000, to: now });
    assert.ok(openRead.every((r) => r.hour < '2026-12-19T10:00:00.000Z'), 'the still-open hour is not finalized yet');

    // Validation: unknown site/kind, future times, zero/unsafe counts and junk record nothing.
    const bad = [
        { site: 'nope', kind: 'ai_run', at: now, actions: 1 },
        { site: 'ai', kind: 'nope', at: now, actions: 1 },
        { site: 'ai', kind: 'ai_run', at: now + 60000, actions: 1 },
        { site: 'ai', kind: 'ai_run', at: now, actions: 0 },
        { site: 'ai', kind: 'ai_run', at: now, actions: 1.5 },
        { site: 'ai', kind: 'ai_run', at: 'not-a-date', actions: 1 },
        { site: 'ai', kind: 'ai_run', at: now, actions: Number.MAX_SAFE_INTEGER },
        null,
    ];
    for (const input of bad) assert.strictEqual((await store.recordVerified(input)).ok, false, `refused: ${JSON.stringify(input)}`);
    assert.strictEqual(rows.get('ai|ai_run|2026-12-19T10:00:00.000Z'), 1, 'refused inputs stored nothing');

    // The enums are the contract's, so a new site/kind cannot sneak in unreviewed.
    assert.deepStrictEqual([...SITES].sort(), ['ai', 'blog', 'bot', 'codes', 'live', 'media']);
    assert.deepStrictEqual([...KINDS].sort(), ['agent_work', 'ai_clip', 'ai_run', 'blog_draft', 'chat_summary', 'coding_task', 'image', 'lending']);

    console.log('ai-activity-rollups: verified sums, closed-hour finalization and refusal paths');
})().catch((e) => { console.error(e); process.exit(1); });
