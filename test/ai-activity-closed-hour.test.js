'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createReferenceRollup } = require('../server/ai-activity-policy/closed-hour');

const HOUR = 3600000;
const MINUTE = 60000;
const OPEN = Date.parse('2026-12-19T12:00:00.000Z');
const ids = ['A', 'B', 'C', 'D', 'E', 'F'].map(ch => 'evt_' + ch.repeat(26));
const blank = { status: 'available', buckets: [] };
const unknown = { status: 'unavailable', buckets: [] };
const hour = new Date(OPEN).toISOString();

function fixture(maxReceiptsPerHour) {
    let ms = OPEN + 10 * MINUTE;
    const records = new Map();
    const calls = [];
    let coverage = ({ now }) => ({ status: 'complete', checkedAt: now });
    let eligibility = ({ now }) => ({ status: 'verified_public', checkedAt: now, cohortAtLeastThree: true });
    const authority = {
        lookupPublic(input) {
            assert.deepEqual(Object.keys(input), ['eventId', 'now']);
            calls.push(['lookup', input.eventId]);
            const row = records.get(input.eventId);
            return row && { status: 'verified_public', checkedAt: input.now, ...row };
        },
        verifyWindow(input) {
            calls.push(['window', input.from, input.to]);
            return coverage(input);
        },
        verifyBucket(input) {
            calls.push(['bucket', input.site, input.kind, input.hour, input.eventIds]);
            assert.ok(Object.isFrozen(input) && Object.isFrozen(input.eventIds));
            return eligibility(input);
        },
    };
    return {
        rollup: createReferenceRollup({ authority, clock: () => ms, maxReceiptsPerHour }),
        put(id, extra = {}) { records.set(id, { site: 'live', kind: 'ai_clip', at: OPEN, actions: 1, ...extra }); },
        after(hours) { ms = OPEN + hours * HOUR; },
        cover(fn) { coverage = fn; },
        prove(fn) { eligibility = fn; },
        calls,
    };
}

test('requires an explicit authority and clock, and cannot accept a generic event envelope', () => {
    assert.throws(() => createReferenceRollup(), /explicit authority and clock/);
    assert.throws(() => fixture(4097), /receipt bound/);
    const f = fixture();
    assert.equal(f.rollup.accept({ event_id: ids[0], source: 'live', actor: null, visibility: 'public' }), 'unverified');
    assert.equal(f.rollup.accept('usr_' + 'A'.repeat(26)), 'unverified');
    assert.equal(f.calls.length, 0);
    assert.equal(f.rollup.accept(ids[0]), 'unverified');
    assert.deepEqual(f.calls, [['lookup', ids[0]]]);
});

test('rejects private, stale, future, malformed, and extraneous authority results before counting', () => {
    const f = fixture();
    for (const extra of [
        { status: 'private' }, { status: 'unlisted' }, { status: 'unknown' }, { actor: null },
        { source: 'claimed' }, { checkedAt: OPEN }, { at: OPEN + 11 * MINUTE }, { at: OPEN + 1 },
        { site: 'wrong' }, { kind: 'unknown' }, { actions: 0 }, { actions: NaN }, { actions: 2 ** 53 },
        { body: 'not accepted' },
    ]) {
        f.put(ids[0], extra);
        assert.equal(f.rollup.accept(ids[0]), 'unverified', JSON.stringify(extra));
    }
    f.after(1);
    assert.deepEqual(f.rollup.readClosed(), blank);
});

test('dedupes one stable ID, closes the UTC hour, refuses late events, and returns no identifiers or totals', () => {
    const f = fixture();
    f.put(ids[0], { actions: 2 });
    f.put(ids[1], { site: 'codes', kind: 'coding_task', actions: 4 });
    f.put(ids[2], { site: 'codes', kind: 'coding_task', actions: 2 });
    f.put(ids[3], { actions: 500 });
    assert.equal(f.rollup.accept(ids[0]), 'accepted');
    assert.equal(f.rollup.accept(ids[0]), 'duplicate');
    assert.equal(f.rollup.accept(ids[1]), 'accepted');
    assert.equal(f.rollup.accept(ids[2]), 'accepted');
    assert.deepEqual(f.rollup.readClosed(), blank, 'current hour is never output or revalidated for publication');
    assert.equal(f.calls.some(c => c[0] === 'bucket'), false);
    f.after(1);
    assert.equal(f.rollup.accept(ids[3]), 'outside_open_hour');
    const expectation = { status: 'available', buckets: [
        { site: 'codes', kind: 'coding_task', hour, count: 6 },
        { site: 'live', kind: 'ai_clip', hour, count: 'a few' },
    ] };
    assert.deepEqual(f.rollup.readClosed(), expectation);
    const outward = f.rollup.readClosed();
    outward.buckets[0].count = 99;
    assert.deepEqual(f.rollup.readClosed(), expectation, 'external callers cannot mutate a published count');
    assert.equal(f.calls.filter(c => c[0] === 'bucket' && c[1] === 'live').every(c => c[4].length === 1), true);
});

test('known withdrawal removes the whole bucket and never subtracts, republishes or returns its receipt', () => {
    const f = fixture();
    f.put(ids[0], { actions: 3 });
    f.put(ids[1], { actions: 7 });
    f.put(ids[2], { site: 'blog', kind: 'blog_draft', actions: 8 });
    ids.slice(0, 3).forEach(id => assert.equal(f.rollup.accept(id), 'accepted'));
    f.after(1);
    const retained = { site: 'blog', kind: 'blog_draft', hour, count: 8 };
    assert.equal(f.rollup.readClosed().buckets.find(x => x.site === 'live').count, 10);
    f.prove(({ now, eventIds }) => eventIds.includes(ids[0])
        ? { status: 'withdrawn', checkedAt: now }
        : { status: 'verified_public', checkedAt: now, cohortAtLeastThree: true });
    assert.deepEqual(f.rollup.readClosed(), { status: 'available', buckets: [retained] });
    f.prove(({ now }) => ({ status: 'verified_public', checkedAt: now, cohortAtLeastThree: true }));
    assert.deepEqual(f.rollup.readClosed(), { status: 'available', buckets: [retained] });
});

test('high action count is not proof of three contributors; later changing proof cannot reveal a withheld bucket', () => {
    const f = fixture();
    f.put(ids[0], { actions: 50 });
    f.put(ids[1], { site: 'blog', kind: 'blog_draft', actions: 1 });
    assert.equal(f.rollup.accept(ids[0]), 'accepted');
    assert.equal(f.rollup.accept(ids[1]), 'accepted');
    f.after(1);
    f.prove(({ now }) => ({ status: 'verified_public', checkedAt: now, cohortAtLeastThree: false }));
    const small = { site: 'blog', kind: 'blog_draft', hour, count: 'a few' };
    assert.deepEqual(f.rollup.readClosed(), { status: 'available', buckets: [small] });
    f.prove(({ now }) => ({ status: 'verified_public', checkedAt: now, cohortAtLeastThree: true }));
    assert.deepEqual(f.rollup.readClosed(), { status: 'available', buckets: [small] });
});

test('positive cohort proof lost after publication withholds the entire previously public count', () => {
    const f = fixture();
    f.put(ids[0], { actions: 3 });
    assert.equal(f.rollup.accept(ids[0]), 'accepted');
    f.after(1);
    assert.equal(f.rollup.readClosed().buckets[0].count, 3);
    f.prove(({ now }) => ({ status: 'verified_public', checkedAt: now, cohortAtLeastThree: false }));
    assert.deepEqual(f.rollup.readClosed(), blank);
    f.prove(({ now }) => ({ status: 'verified_public', checkedAt: now, cohortAtLeastThree: true }));
    assert.deepEqual(f.rollup.readClosed(), blank);
});

test('missing complete coverage is unavailable, never zero; uncertain published results cannot be recovered', async () => {
    const f = fixture();
    f.cover(async () => { throw new Error('not a synchronous view'); });
    assert.deepEqual(f.rollup.readClosed(), unknown);
    f.cover(({ now }) => ({ status: 'complete', checkedAt: now }));
    assert.deepEqual(f.rollup.readClosed(), blank);
    f.put(ids[0], { actions: 3 });
    assert.equal(f.rollup.accept(ids[0]), 'accepted');
    f.after(1);
    assert.equal(f.rollup.readClosed().buckets.length, 1);
    f.cover(({ now }) => ({ status: 'complete', checkedAt: now - 1 }));
    assert.deepEqual(f.rollup.readClosed(), unknown);
    f.cover(({ now }) => ({ status: 'complete', checkedAt: now }));
    assert.deepEqual(f.rollup.readClosed(), unknown, 'a complete window cannot silently reopen a previously uncertain bucket');
    f.after(25);
    assert.deepEqual(f.rollup.readClosed(), blank, 'the uncertainty marker expires with its hour');
});

test('unverifiable bucket proof is unavailable, not empty or a recoverable revised count', () => {
    for (const proof of [
        () => { throw new Error('cannot reach authority'); },
        () => ({ status: 'unavailable' }),
        ({ now }) => ({ status: 'verified_public', checkedAt: now - 1, cohortAtLeastThree: true }),
        ({ now }) => ({ status: 'verified_public', checkedAt: now }),
    ]) {
        const f = fixture();
        f.put(ids[0], { actions: 3 });
        assert.equal(f.rollup.accept(ids[0]), 'accepted');
        f.after(1);
        assert.equal(f.rollup.readClosed().buckets[0].count, 3);
        f.prove(proof);
        assert.deepEqual(f.rollup.readClosed(), unknown);
        f.prove(({ now }) => ({ status: 'verified_public', checkedAt: now, cohortAtLeastThree: true }));
        assert.deepEqual(f.rollup.readClosed(), unknown);
    }
});

test('conflicting stable IDs, bounded capacity and overflow withhold data rather than truncate totals', () => {
    const f = fixture();
    f.put(ids[0], { actions: 8 });
    assert.equal(f.rollup.accept(ids[0]), 'accepted');
    f.after(1);
    assert.equal(f.rollup.readClosed().buckets[0].count, 8);
    f.put(ids[0], { at: OPEN + HOUR, site: 'codes', kind: 'coding_task', actions: 19 });
    assert.equal(f.rollup.accept(ids[0]), 'conflict');
    assert.deepEqual(f.rollup.readClosed(), unknown);

    const capped = fixture(1);
    capped.put(ids[0], { actions: 4 });
    capped.put(ids[1], { site: 'ai', kind: 'image', actions: 9 });
    assert.equal(capped.rollup.accept(ids[0]), 'accepted');
    assert.equal(capped.rollup.accept(ids[1]), 'unavailable');
    capped.after(1);
    assert.deepEqual(capped.rollup.readClosed(), unknown);
    capped.after(25);
    assert.deepEqual(capped.rollup.readClosed(), blank);

    const oversized = fixture();
    oversized.put(ids[0], { actions: Number.MAX_SAFE_INTEGER });
    oversized.put(ids[1], { actions: 1 });
    assert.equal(oversized.rollup.accept(ids[0]), 'accepted');
    assert.equal(oversized.rollup.accept(ids[1]), 'unavailable');
    oversized.after(1);
    assert.deepEqual(oversized.rollup.readClosed(), unknown);
});

test('retains just the current and latest 24 closed hours, rejecting late original receipts and clock rollback', () => {
    const f = fixture();
    f.put(ids[0], { actions: 3 });
    assert.equal(f.rollup.accept(ids[0]), 'accepted');
    f.after(24);
    assert.equal(f.rollup.readClosed().buckets[0].hour, hour);
    const checks = f.calls.filter(c => c[0] === 'bucket').length;
    f.after(25);
    assert.deepEqual(f.rollup.readClosed(), blank);
    assert.equal(f.calls.filter(c => c[0] === 'bucket').length, checks, 'expired receipts no longer inform proof or snapshots');
    assert.equal(f.rollup.accept(ids[0]), 'outside_open_hour', 'original replay cannot rebuild the old hour');
    f.after(23);
    assert.deepEqual(f.rollup.readClosed(), unknown);
    assert.equal(f.rollup.accept(ids[0]), 'unavailable');
});
