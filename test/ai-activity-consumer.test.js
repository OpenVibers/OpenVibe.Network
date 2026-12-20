'use strict';
// AI activity consumer (plan-ai-activity-1217): ai.activity envelopes land in the rollup store
// as verified-public sums. The consumer validates the payload shape (producer attests public
// work by emitting at all), never reads the actor beyond shape sanity, and never forwards
// identity anywhere: the store has no actor field to write.
const assert = require('assert');
const { TOPICS } = require('../server/notifications/events-consumer');
const { createAiActivityHandler } = require('../server/ai-activity-consumer');

const recorded = [];
const store = {
    recordVerified: async (input) => {
        if (input.actions > 1_000_000_000) return { ok: false };
        recorded.push(input);
        return { ok: true, hour: '2026-12-19T10:00:00.000Z' };
    },
};
const handle = createAiActivityHandler({ store });
const SUBJECT = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const evt = (payload, extra = {}) => ({ event_type: 'ai.activity', source: payload.site || 'blog', payload, ...extra });

(async () => {
    assert.ok(TOPICS.includes('ai.activity'), 'the consumer subscribes to ai.activity');

    // A verified-public event records exactly site/kind/at/actions — actor never forwarded.
    const out = await handle(evt({
        site: 'blog', kind: 'blog_draft', at: '2026-12-19T10:24:00.000Z',
        counts: { actions: 2 }, actor: { subject_id: SUBJECT, show_my_ai_activity: true },
    }));
    assert.strictEqual(out, 'recorded');
    assert.deepStrictEqual(recorded, [{ site: 'blog', kind: 'blog_draft', at: '2026-12-19T10:24:00.000Z', actions: 2 }]);

    // Anonymous work (actor null) records the same way.
    recorded.length = 0;
    assert.strictEqual(await handle(evt({ site: 'live', kind: 'ai_clip', at: '2026-12-19T10:24:00.000Z', counts: { actions: 1 }, actor: null })), 'recorded');
    assert.strictEqual(recorded.length, 1);

    // Lending needs the lender switch attested; a broken actor shape refuses the event outright.
    assert.strictEqual(await handle(evt({ site: 'ai', kind: 'lending', at: '2026-12-19T10:24:00.000Z', counts: { actions: 1 }, actor: { subject_id: SUBJECT, show_my_ai_activity: true } })), 'ignored:bad-payload');
    assert.strictEqual(await handle(evt({ site: 'ai', kind: 'ai_run', at: '2026-12-19T10:24:00.000Z', counts: { actions: 1 }, actor: { subject_id: 'not-a-subject', show_my_ai_activity: true } })), 'ignored:bad-payload');
    assert.strictEqual(await handle(evt({ site: 'ai', kind: 'ai_run', at: '2026-12-19T10:24:00.000Z', counts: { actions: 1 }, actor: { subject_id: SUBJECT, show_my_ai_activity: false } })), 'ignored:bad-payload');

    // Shape failures never reach the store.
    recorded.length = 0;
    for (const bad of [
        null,
        { kind: 'ai_run', at: '2026-12-19T10:24:00.000Z', counts: { actions: 1 }, actor: null },
        { site: 'blog', kind: 'ai_run', at: '2026-12-19T10:24:00.000Z', counts: {}, actor: null },
        { site: 'blog', kind: 'ai_run', at: '2026-12-19T10:24:00.000Z', counts: { actions: 0 }, actor: null },
        { site: 'blog', kind: 'ai_run', at: '2026-12-19T10:24:00.000Z', counts: { actions: 1.5 }, actor: null },
        { site: 'blog', kind: 'ai_run', counts: { actions: 1 }, actor: null },
    ]) assert.strictEqual(await handle(evt(bad || {})), 'ignored:bad-payload', JSON.stringify(bad));
    assert.deepStrictEqual(recorded, [], 'nothing malformed was recorded');

    // An envelope whose source disagrees with the payload site is not that producer's word.
    assert.strictEqual(await handle({ event_type: 'ai.activity', source: 'media', payload: { site: 'blog', kind: 'ai_run', at: '2026-12-19T10:24:00.000Z', counts: { actions: 1 }, actor: null } }), 'ignored:source');

    // Store refusals (unknown enum, implausible counts) surface as an ignored outcome, not a throw:
    // the inbox transaction must commit a refusal exactly like a recording.
    assert.strictEqual(await handle(evt({ site: 'blog', kind: 'ai_run', at: '2026-12-19T10:24:00.000Z', counts: { actions: 2_000_000_000 }, actor: null })), 'ignored:refused');

    console.log('ai-activity-consumer: verified-public events recorded without identity; malformed and mismatched refused');
})().catch((e) => { console.error(e); process.exit(1); });
