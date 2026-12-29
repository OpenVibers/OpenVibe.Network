'use strict';
// AI activity rollups (plan-ai-activity-1217): the persistent store behind the public read
// (server/ai-activity.js, #1513). Verified-public events land as per site/kind/hour action sums;
// the reader returns finalized buckets in exactly the shape the public projection accepts.
// One finalized window is shared by GET, SSE and this store: the latest 24 hours of closed
// UTC-hour buckets, [wholeHour(now) - 24h, wholeHour(now)). A finalized bucket is immutable —
// late writes into it are refused, and a withdrawal removes the bucket rather than publishing
// a revised count. Nothing per person is stored: no actor, no event id, no content of any kind.
//
// These checks run against the real migrated database (the runner preloads it), including the
// upsert's insert/update paths and sums past the 32-bit integer boundary — the previous version
// of this test faked the SQL with a Map and proved none of that.
const assert = require('node:assert/strict');
const HOUR = 3600000;
const { getDb } = require('../server/db/database');
const { createRollupStore, SITES, KINDS } = require('../server/ai-activity-rollups');

let now = Date.parse('2026-12-18T09:25:00.000Z');
const store = createRollupStore({ db: getDb(), now: () => now, enabled: true });

(async () => {
    const db = getDb();
    await db.prepare('DELETE FROM ai_activity_rollups').run();
    const bucket = async (site, kind, hour) => db.prepare(
        'SELECT actions::text AS actions, updated_at FROM ai_activity_rollups WHERE site = ? AND kind = ? AND hour_start = ?::timestamptz')
        .get(site, kind, hour);

    // Off by default (NETWORK_AI_ACTIVITY): until Events#523 enforces the anonymous internal
    // envelope and producers verify eligibility and withdrawal, a default store records nothing
    // and its public reader publishes nothing, even over a closed bucket that is in the table.
    const off = createRollupStore({ db, now: () => now });
    assert.equal(off.enabled, false);
    assert.deepEqual(await off.recordVerified({ site: 'media', kind: 'image', at: '2026-12-18T09:15:00.000Z', actions: 1 }), { ok: false, disabled: true });
    assert.equal(await bucket('media', 'image', '2026-12-18T09:00:00.000Z'), undefined, 'a disabled store wrote nothing');
    await db.prepare("INSERT INTO ai_activity_rollups (site, kind, hour_start, actions, public_verified) VALUES ('codes', 'coding_task', '2026-12-18T07:00:00Z'::timestamptz, 9, true)").run();
    assert.deepEqual(await off.readClosedPublicRollups({ from: now - 24 * HOUR, to: now }), [], 'a disabled reader publishes nothing');
    await db.prepare('DELETE FROM ai_activity_rollups').run();

    // Yesterday's bucket, recorded while its hour was still open. At the read below it sits
    // just outside the latest-24h window and must not publish there.
    assert.strictEqual((await store.recordVerified({ site: 'media', kind: 'image', at: '2026-12-18T09:15:00.000Z', actions: 4 })).ok, true);

    // Boundary sums while the 09:00 bucket is still open: three max-size batches sum past
    // int4 — the column must be bigint.
    now = Date.parse('2026-12-19T09:25:00.000Z');
    for (let i = 0; i < 3; i++) {
        assert.strictEqual((await store.recordVerified({ site: 'bot', kind: 'image', at: '2026-12-19T09:24:00.000Z', actions: 1_000_000_000 })).ok, true);
    }
    assert.strictEqual((await bucket('bot', 'image', '2026-12-19T09:00:00.000Z')).actions, '3000000000');

    // Insert, then update into the same bucket (the ON CONFLICT path against the real migration).
    now = Date.parse('2026-12-19T10:25:00.000Z');
    assert.deepStrictEqual(
        await store.recordVerified({ site: 'live', kind: 'ai_clip', at: '2026-12-19T10:24:31.000Z', actions: 2 }),
        { ok: true, hour: '2026-12-19T10:00:00.000Z' });
    assert.strictEqual((await store.recordVerified({ site: 'live', kind: 'ai_clip', at: now, actions: 3 })).ok, true);
    assert.strictEqual((await store.recordVerified({ site: 'ai', kind: 'ai_run', at: now, actions: 1 })).ok, true);
    const liveBucket = await bucket('live', 'ai_clip', '2026-12-19T10:00:00.000Z');
    assert.strictEqual(liveBucket.actions, '5', 'insert + upsert sum in the real table');
    assert.ok(liveBucket.updated_at && Math.abs(new Date(liveBucket.updated_at).getTime() - Date.now()) < 120000,
        'updated_at is a real timestamptz close to now, not text cast into the column');

    // The public read's window (#1513): to = wholeHour(now), from = to - 24h. The closed
    // 09:00 bucket publishes inside it; the still-open 10:00 buckets and yesterday's bucket
    // (before `from`) stay out — the exact shape GET and SSE project.
    const to = Math.floor(now / HOUR) * HOUR;
    const win = await store.readClosedPublicRollups({ from: to - 24 * HOUR, to });
    assert.deepStrictEqual(win, [
        { site: 'bot', kind: 'image', hour: '2026-12-19T09:00:00.000Z', count: 3000000000, visibility: 'public', public_verified: true, finalized: true },
    ], 'latest-24h window returns the closed bucket, excludes open and out-of-window rows');

    // Even a caller asking past now gets only closed buckets, oldest first.
    const capped = await store.readClosedPublicRollups({ from: to - 48 * HOUR, to: now + 72 * HOUR });
    assert.deepStrictEqual(capped, [
        { site: 'media', kind: 'image', hour: '2026-12-18T09:00:00.000Z', count: 4, visibility: 'public', public_verified: true, finalized: true },
        { site: 'bot', kind: 'image', hour: '2026-12-19T09:00:00.000Z', count: 3000000000, visibility: 'public', public_verified: true, finalized: true },
    ], 'publication is capped at the last closed hour however far `to` reaches');

    // Finalized buckets are immutable: once the 10:00 hour closes, a late event for it is
    // refused and the published totals do not drift.
    now = Date.parse('2026-12-19T11:05:00.000Z');
    assert.strictEqual((await store.recordVerified({ site: 'live', kind: 'ai_clip', at: '2026-12-19T10:15:00.000Z', actions: 7 })).ok, false,
        'a late write into a finalized bucket is refused');
    const to2 = Math.floor(now / HOUR) * HOUR;
    const published = await store.readClosedPublicRollups({ from: to2 - 24 * HOUR, to: to2 });
    assert.deepStrictEqual(published, [
        { site: 'bot', kind: 'image', hour: '2026-12-19T09:00:00.000Z', count: 3000000000, visibility: 'public', public_verified: true, finalized: true },
        { site: 'ai', kind: 'ai_run', hour: '2026-12-19T10:00:00.000Z', count: 1, visibility: 'public', public_verified: true, finalized: true },
        { site: 'live', kind: 'ai_clip', hour: '2026-12-19T10:00:00.000Z', count: 5, visibility: 'public', public_verified: true, finalized: true },
    ], 'closed buckets publish unchanged in the latest-24h window');

    // Withdrawal removes the bucket outright: naming part of its actions never exposes a
    // revised count (not 5 - 2 = 3) — the bucket is simply gone from store and read.
    assert.strictEqual((await store.recordWithdrawal({ site: 'live', kind: 'ai_clip', at: '2026-12-19T10:15:00.000Z', actions: 2 })).ok, true);
    assert.strictEqual(await bucket('live', 'ai_clip', '2026-12-19T10:00:00.000Z'), undefined, 'withdrawn bucket row is removed');
    const afterWithdrawal = await store.readClosedPublicRollups({ from: to2 - 24 * HOUR, to: to2 });
    assert.ok(!afterWithdrawal.some((r) => r.site === 'live'), 'withdrawn bucket does not publish at any count');
    assert.strictEqual((await store.recordWithdrawal({ site: 'nope', kind: 'ai_clip', at: now, actions: 1 })).ok, false);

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

    console.log('ai-activity-rollups: real-DB insert/update/boundary sums, latest-24h finalized window, withdrawal removes the bucket');
})().catch((e) => { console.error(e); process.exitCode = 1; });
