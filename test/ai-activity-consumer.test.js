'use strict';
// AI activity consumer (plan-ai-activity-1217): ai.activity envelopes through the real Events
// consumer (createEventsConsumer().apply: the inbox transaction) into the real migrated
// ai_activity_rollups table — no fake store. Covers: off by default (NETWORK_AI_ACTIVITY), a real
// receipt, a duplicate, a storage failure rolled back and retried exactly once, the UTC hour
// boundary, every producer-to-site pair Events#523 allows (media-hub reports as media) and the
// anonymous internal envelope Events#523 enforces at publish, re-checked here.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { createEventsConsumer, TOPICS, INBOX_TABLE } = require('../server/notifications/events-consumer');
const { createAiActivityHandler, ACTIVITY_SITES } = require('../server/ai-activity-consumer');
const { createRollupStore } = require('../server/ai-activity-rollups');

const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
const notifications = new NotificationService(db);
const quiet = { log() {}, warn() {}, error() {} };

let now = Date.parse('2026-12-19T10:25:00.000Z');
const clock = () => now;
const envelope = (source, payload, over = {}) => ({
    event_id: ids.newId('event'), event_type: 'ai.activity', version: 1, source,
    actor: { type: 'service', id: source }, subject: { type: 'service', id: source }, visibility: 'internal',
    occurred_at: new Date(now).toISOString(), payload, ...over,
});
const activity = (site, over = {}) => ({ site, kind: 'ai_run', at: '2026-12-19T10:24:00.000Z', counts: { actions: 2 }, actor: null, ...over });
const bucket = async (site, kind, hour) => db.prepare(
    'SELECT actions::text AS actions, updated_at, pg_typeof(updated_at)::text AS updated_type FROM ai_activity_rollups WHERE site = ? AND kind = ? AND hour_start = ?::timestamptz')
    .get(site, kind, hour);
const claimed = async (eventId) => Boolean(await db.prepare(`SELECT 1 AS x FROM ${INBOX_TABLE} WHERE event_id = ?`).get(eventId));

(async () => {
    assert.ok(TOPICS.includes('ai.activity'), 'the consumer knows ai.activity');
    await db.prepare('DELETE FROM ai_activity_rollups').run();

    // Off by default: until Events#523 enforces the anonymous internal envelope and producers
    // verify eligibility and withdrawal, a valid delivery is acknowledged and nothing is stored.
    const off = await createEventsConsumer({ db, notifications, secrets: '', now: clock, log: quiet });
    const offEvent = envelope('ai', activity('ai'));
    assert.deepEqual(await off.apply(offEvent), { duplicate: false, outcome: 'ignored:ai_activity_off' });
    assert.equal(await bucket('ai', 'ai_run', '2026-12-19T10:00:00.000Z'), undefined, 'ingestion off records nothing');
    const offHandler = createAiActivityHandler({ store: createRollupStore({ db, now: clock, enabled: true }) });
    assert.equal(await offHandler(envelope('ai', activity('ai'))), 'ignored:ai_activity_off', 'the handler is off unless enabled');

    const consumer = await createEventsConsumer({ db, notifications, secrets: '', now: clock, log: quiet, aiActivityEnabled: true });

    // A real receipt: the upsert runs against the migrated table inside the inbox transaction,
    // and updated_at is a real timestamptz (not ov_now() text cast into the column).
    const first = envelope('blog', activity('blog', { kind: 'blog_draft' }));
    assert.deepEqual(await consumer.apply(first), { duplicate: false, outcome: 'recorded' });
    const blog = await bucket('blog', 'blog_draft', '2026-12-19T10:00:00.000Z');
    assert.equal(blog.actions, '2');
    assert.equal(blog.updated_type, 'timestamp with time zone');
    assert.ok(Math.abs(new Date(blog.updated_at).getTime() - Date.now()) < 120000, 'updated_at is the database clock');

    // A duplicate (the same event id redelivered) changes nothing.
    assert.deepEqual(await consumer.apply(first), { duplicate: true, outcome: null });
    assert.equal((await bucket('blog', 'blog_draft', '2026-12-19T10:00:00.000Z')).actions, '2', 'a redelivery is not counted twice');

    // Every producer-to-site pair Events#523 allows records under its site; media-hub is media.
    assert.deepEqual(ACTIVITY_SITES, { ai: 'ai', blog: 'blog', bot: 'bot', codes: 'codes', live: 'live', media: 'media', 'media-hub': 'media' });
    for (const [source, site] of Object.entries(ACTIVITY_SITES)) {
        const out = await consumer.apply(envelope(source, activity(site, { kind: 'image', counts: { actions: 1 } })));
        assert.equal(out.outcome, 'recorded', `${source} → ${site}`);
    }
    for (const site of ['ai', 'blog', 'bot', 'codes', 'live']) {
        assert.equal((await bucket(site, 'image', '2026-12-19T10:00:00.000Z')).actions, '1', site);
    }
    assert.equal((await bucket('media', 'image', '2026-12-19T10:00:00.000Z')).actions, '2', 'media and media-hub both count as media');

    // Any other pair is not that producer's word: a spoofed site, an unknown or missing source.
    for (const [source, site] of [['media-hub', 'live'], ['ai', 'media'], ['live', 'blog'], ['network', 'ai'], ['events', 'media'],
        ['__proto__', 'ai'], ['constructor', 'ai'], [undefined, 'ai'], ['media-hub', 'media-hub']]) {
        assert.equal((await consumer.apply(envelope(source, activity(site)))).outcome, 'ignored:source', `${source} → ${site}`);
    }

    // The anonymous internal envelope: version 1, internal, actor and subject the publishing
    // service itself, payload.actor null. Anything that could carry an identity records nothing.
    const SUBJECT = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const refusals = [
        ['ignored:envelope', { visibility: 'public' }],
        ['ignored:envelope', { visibility: 'subject' }],
        ['ignored:envelope', { version: 2 }],
        ['ignored:envelope', { actor: { type: 'user', id: SUBJECT } }],
        ['ignored:envelope', { actor: { type: 'service', id: 'blog' } }],
        ['ignored:envelope', { subject: { type: 'run', id: 'run_1' } }],
        ['ignored:envelope', { subject: undefined }],
    ];
    for (const [outcome, over] of refusals) {
        assert.equal((await consumer.apply(envelope('ai', activity('ai'), over))).outcome, outcome, JSON.stringify(over));
    }
    assert.equal((await consumer.apply(envelope('ai', activity('ai', { actor: { subject_id: SUBJECT, show_my_ai_activity: true } })))).outcome, 'ignored:identity');
    assert.equal((await consumer.apply(envelope('ai', activity('ai', { kind: 'lending', actor: { subject_id: SUBJECT, show_my_ai_activity: true, show_me_as_lender: true } })))).outcome, 'ignored:identity');

    // Shape failures never reach the store.
    for (const bad of [
        null,
        (({ actor, ...rest }) => rest)(activity('ai')), // the contract requires actor (null)
        activity('ai', { counts: {} }),
        activity('ai', { counts: { actions: 0 } }),
        activity('ai', { counts: { actions: 1.5 } }),
        activity('ai', { at: undefined }),
        activity('ai', { at: '2026-12-19T10:24:31.000Z' }),
        activity('ai', { at: '2026-12-19T10:24:00+01:00' }),
    ]) {
        assert.equal((await consumer.apply(envelope('ai', bad))).outcome, 'ignored:bad-payload', JSON.stringify(bad));
    }
    // Store refusals (unknown kind, implausible count) commit as an ignored outcome, not a throw.
    assert.equal((await consumer.apply(envelope('ai', activity('ai', { kind: 'nope' })))).outcome, 'ignored:refused');
    assert.equal((await consumer.apply(envelope('ai', activity('ai', { counts: { actions: 2_000_000_000 } })))).outcome, 'ignored:refused');
    assert.equal(await bucket('ai', 'ai_run', '2026-12-19T10:00:00.000Z'), undefined, 'no refused event stored anything');

    // A storage failure after the upsert rolls back the rollup and the inbox claim together;
    // Events' retry then records it exactly once, and a later redelivery is a duplicate.
    const realStore = createRollupStore({ db, now: clock, enabled: true });
    let failures = 1;
    const flaky = {
        async recordVerified(input) {
            const r = await realStore.recordVerified(input);
            if (failures > 0) { failures--; throw new Error('storage failure'); }
            return r;
        },
    };
    const retrying = await createEventsConsumer({ db, notifications, secrets: '', now: clock, log: quiet,
        aiActivity: createAiActivityHandler({ store: flaky, enabled: true }) });
    const retried = envelope('codes', activity('codes', { kind: 'coding_task', counts: { actions: 3 } }));
    await assert.rejects(retrying.apply(retried), /storage failure/);
    assert.equal(await bucket('codes', 'coding_task', '2026-12-19T10:00:00.000Z'), undefined, 'the failed upsert rolled back');
    assert.equal(await claimed(retried.event_id), false, 'the inbox claim rolled back, so Events retries');
    assert.deepEqual(await retrying.apply(retried), { duplicate: false, outcome: 'recorded' });
    assert.deepEqual(await retrying.apply(retried), { duplicate: true, outcome: null });
    assert.equal((await bucket('codes', 'coding_task', '2026-12-19T10:00:00.000Z')).actions, '3', 'failure + retry + redelivery count once');

    // The UTC hour boundary: the last minute of 10:00 lands in 10:00 until the hour closes, the
    // first minute of 11:00 in 11:00; once 10:00 has closed it is final, so a late event for it —
    // including a retry of one that failed before the boundary — commits a refusal, not a revision.
    now = Date.parse('2026-12-19T10:59:59.999Z');
    assert.equal((await consumer.apply(envelope('live', activity('live', { kind: 'ai_clip', at: '2026-12-19T10:59:00.000Z' })))).outcome, 'recorded');
    assert.equal((await consumer.apply(envelope('live', activity('live', { kind: 'ai_clip', at: '2026-12-19T11:00:00.000Z' })))).outcome, 'ignored:refused', 'not yet: a future minute');
    failures = 1;
    const acrossBoundary = envelope('live', activity('live', { kind: 'ai_clip', at: '2026-12-19T10:59:00.000Z', counts: { actions: 5 } }));
    await assert.rejects(retrying.apply(acrossBoundary), /storage failure/);
    now = Date.parse('2026-12-19T11:00:00.000Z');
    assert.equal((await consumer.apply(envelope('live', activity('live', { kind: 'ai_clip', at: '2026-12-19T11:00:00.000Z', counts: { actions: 4 } })))).outcome, 'recorded');
    assert.deepEqual(await retrying.apply(acrossBoundary), { duplicate: false, outcome: 'ignored:refused' }, 'the retry after the hour closed is refused and committed');
    assert.deepEqual(await retrying.apply(acrossBoundary), { duplicate: true, outcome: null }, 'and not redelivered forever');
    assert.equal((await consumer.apply(envelope('live', activity('live', { kind: 'ai_clip', at: '2026-12-19T10:59:00.000Z' })))).outcome, 'ignored:refused');
    assert.equal((await bucket('live', 'ai_clip', '2026-12-19T10:00:00.000Z')).actions, '2', 'the closed hour kept its total');
    assert.equal((await bucket('live', 'ai_clip', '2026-12-19T11:00:00.000Z')).actions, '4', 'the new hour has its own bucket');

    // The closed hour publishes through an enabled reader; the default (off) reader shows nothing.
    const read = await realStore.readClosedPublicRollups({ from: now - 24 * 3600000, to: now });
    assert.ok(read.some((r) => r.site === 'live' && r.kind === 'ai_clip' && r.hour === '2026-12-19T10:00:00.000Z' && r.count === 2));
    assert.ok(!read.some((r) => r.hour === '2026-12-19T11:00:00.000Z'), 'the open hour is not published');
    assert.deepEqual(await createRollupStore({ db, now: clock }).readClosedPublicRollups({ from: now - 24 * 3600000, to: now }), []);

    console.log('ai-activity-consumer: off by default; real receipt, duplicate, storage-failure retry, hour boundary, every producer pair, anonymous envelope');
})().catch((e) => { console.error(e); process.exitCode = 1; });
