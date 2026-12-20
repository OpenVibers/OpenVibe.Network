'use strict';
/**
 * The ai.activity Events consumer (plan-ai-activity-1217): verified-public AI work, counted.
 *
 * A producer emits only verified public work — private channels/posts, DMs, unlisted media and
 * unknown eligibility produce no event at all, even for counting — so eligibility is the
 * producer's attestation plus this shape check. The payload's actor (consent attestation for a
 * possible future highlight) is sanity-checked for shape and then dropped: the aggregate store
 * has no actor field, and this handler never forwards identity anywhere. Lending additionally
 * requires the lender switch, per the payload contract. The inbox transaction in
 * notifications/events-consumer.js deduplicates redeliveries by event id, so a recorded
 * outcome commits exactly once.
 */
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function actorOk(actor, kind) {
    if (actor === null) return true;
    if (!actor || typeof actor !== 'object' || Array.isArray(actor)) return false;
    if (typeof actor.subject_id !== 'string' || !SUBJECT_RE.test(actor.subject_id)) return false;
    if (actor.show_my_ai_activity !== true) return false;
    if (kind === 'lending' && actor.show_me_as_lender !== true) return false;
    return true;
}

function createAiActivityHandler({ store } = {}) {
    if (!store || typeof store.recordVerified !== 'function') throw new TypeError('ai-activity consumer requires a rollup store');
    return async function aiActivity(event) {
        const p = event && typeof event.payload === 'object' && event.payload !== null && !Array.isArray(event.payload)
            ? event.payload : null;
        if (!p) return 'ignored:bad-payload';
        if (event.source && p.site && event.source !== p.site) return 'ignored:source';
        const counts = p.counts && typeof p.counts === 'object' && !Array.isArray(p.counts) ? p.counts : null;
        if (typeof p.site !== 'string' || typeof p.kind !== 'string' || typeof p.at !== 'string' || !counts ||
            !Number.isSafeInteger(counts.actions) || counts.actions < 1 || !actorOk(p.actor, p.kind)) {
            return 'ignored:bad-payload';
        }
        const r = await store.recordVerified({ site: p.site, kind: p.kind, at: p.at, actions: counts.actions });
        return r && r.ok ? 'recorded' : 'ignored:refused';
    };
}

module.exports = { createAiActivityHandler, TOPIC: 'ai.activity' };
