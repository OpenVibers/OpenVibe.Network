'use strict';
// AI activity rollups (plan-ai-activity-1217): the persistent store behind the public read
// (server/ai-activity.js, #1513). Verified-public events land as per site/kind/hour action sums;
// the reader returns finalized buckets in exactly the shape the public projection accepts.
// Nothing per person is stored: no actor, no event id, no content of any kind.
//
// These checks run against the real migrated database (the runner preloads it), including the
// upsert's insert/update paths and sums past the 32-bit integer boundary — the previous version
// of this test faked the SQL with a Map and proved none of that.
const assert = require('node:assert/strict');
const { getDb } = require('../server/db/database');
const { createRollupStore, SITES, KINDS, FINALIZE_AFTER_MS } = require('../server/ai-activity-rollups');

let now = Date.parse('2026-12-19T10:25:00.000Z');
const store = createRollupStore({ db: getDb(), now: () => now });

(async () => {
    const db = getDb();
    await db.prepare('DELETE FROM ai_activity_rollups').run();
    const bucket = async (site, kind, hour) => db.prepare(
        'SELECT actions::text AS actions, updated_at FROM ai_activity_rollups WHERE site = ? AND kind = ? AND hour_start = ?::timestamptz')
        .get(site, kind, hour);

    // Insert, then update into the same bucket (the ON CONFLICT path against the real migration).
    assert.deepStrictEqual(
        await store.recordVerified({ site: 'live', kind: 'ai_clip', at: '2026-12-19T10:24:31.000Z', actions: 2 }),
        { ok: true, hour: '2026-12-19T10:00:00.000Z' });
    assert.strictEqual((await store.recordVerified({ site: 'live', kind: 'ai_clip', at: now, actions: 3 })).ok, true);
    assert.strictEqual((await store.recordVerified({ site: 'ai', kind: 'ai_run', at: now, actions: 1 })).ok, true);
    const liveBucket = await bucket('live', 'ai_clip', '2026-12-19T10:00:00.000Z');
    assert.strictEqual(liveBucket.actions, '5', 'insert + upsert sum in the real table');
    assert.ok(liveBucket.updated_at && Math.abs(new Date(liveBucket.updated_at).getTime() - Date.now()) < 120000,
        'updated_at is a real timestamptz close to now, not text cast into the column');

    // Boundary sums: three max-size batches sum past int4 — the column must be bigint.
    for (let i = 0; i < 3; i++) {
        assert.strictEqual((await store.recordVerified({ site: 'bot', kind: 'image', at: '2026-12-19T09:31:00.000Z', actions: 1_000_000_000 })).ok, true);
    }
    assert.strictEqual((await bucket('bot', 'image', '2026-12-19T09:00:00.000Z')).actions, '3000000000');

    // Finalization: within the late-arrival grace nothing is published yet, however the caller
    // sets `to` — a closed hour alone is not proof the bucket is complete.
    assert.strictEqual(FINALIZE_AFTER_MS, 24 * 3600000);
    assert.deepStrictEqual(await store.readClosedPublicRollups({ from: now - 48 * 3600000, to: now + 72 * 3600000 }), [],
        'buckets inside the grace window stay unpublished');

    // Past the grace the buckets publish, finalized, in the public projection shape.
    now += FINALIZE_AFTER_MS + 3600000;
    const read = await store.readClosedPublicRollups({ from: now - 72 * 3600000, to: now });
    assert.deepStrictEqual(read, [
        { site: 'bot', kind: 'image', hour: '2026-12-19T09:00:00.000Z', count: 3000000000, visibility: 'public', public_verified: true, finalized: true },
        { site: 'ai', kind: 'ai_run', hour: '2026-12-19T10:00:00.000Z', count: 1, visibility: 'public', public_verified: true, finalized: true },
        { site: 'live', kind: 'ai_clip', hour: '2026-12-19T10:00:00.000Z', count: 5, visibility: 'public', public_verified: true, finalized: true },
    ], 'sums per site/kind/hour, sorted, in the public projection shape');

    // A late event for a finalized bucket is refused: published totals do not drift upwards.
    assert.strictEqual((await store.recordVerified({ site: 'live', kind: 'ai_clip', at: '2026-12-19T10:30:00.000Z', actions: 7 })).ok, false);
    const reread = await store.readClosedPublicRollups({ from: now - 72 * 3600000, to: now });
    assert.strictEqual(reread.find((r) => r.site === 'live').count, 5);
    // …while a late event still inside its grace window records normally.
    assert.strictEqual((await store.recordVerified({ site: 'media', kind: 'image', at: now - 2 * 3600000, actions: 4 })).ok, true);

    // Withdrawal is the one post-publication revision, and it only ever decreases: partial
    // withdrawal lowers the published total, full withdrawal takes the bucket out entirely.
    assert.strictEqual((await store.recordWithdrawal({ site: 'live', kind: 'ai_clip', at: '2026-12-19T10:15:00.000Z', actions: 2 })).ok, true);
    let after = await store.readClosedPublicRollups({ from: now - 72 * 3600000, to: now });
    assert.strictEqual(after.find((r) => r.site === 'live').count, 3);
    assert.strictEqual((await store.recordWithdrawal({ site: 'live', kind: 'ai_clip', at: '2026-12-19T10:15:00.000Z', actions: 99 })).ok, true);
    after = await store.readClosedPublicRollups({ from: now - 72 * 3600000, to: now });
    assert.ok(!after.some((r) => r.site === 'live'), 'a fully withdrawn bucket is no longer published');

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
    assert.strictEqual((await bucket('ai', 'ai_run', '2026-12-19T10:00:00.000Z')).actions, '1', 'refused inputs stored nothing');

    // The enums are the contract's, so a new site/kind cannot sneak in unreviewed.
    assert.deepStrictEqual([...SITES].sort(), ['ai', 'blog', 'bot', 'codes', 'live', 'media']);
    assert.deepStrictEqual([...KINDS].sort(), ['agent_work', 'ai_clip', 'ai_run', 'blog_draft', 'chat_summary', 'coding_task', 'image', 'lending']);

    console.log('ai-activity-rollups: real-DB insert/update/boundary sums, finalization grace and withdrawal');
})().catch((e) => { console.error(e); process.exitCode = 1; });
