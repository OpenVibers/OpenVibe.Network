'use strict';
/**
 * The ai.activity Events consumer (plan-ai-activity-1217): verified-public AI work, counted.
 *
 * A producer emits only verified public work — private channels/posts, DMs, unlisted media and
 * unknown eligibility produce no event at all, even for counting — so eligibility is the
 * producer's attestation plus these checks. The inbox transaction in
 * notifications/events-consumer.js deduplicates redeliveries by event id, so a recorded outcome
 * commits exactly once, and a storage failure rolls the claim back for Events to retry.
 *
 * Off by default (`enabled`, NETWORK_AI_ACTIVITY): ingestion stays off until Events enforces the
 * anonymous internal envelope (Events#523) and the producers verify public eligibility and
 * withdrawal. While off, a delivery is acknowledged as `ignored:ai_activity_off` and nothing is
 * read from it or stored.
 *
 * When on, the same rules Events#523 enforces at publish are checked again here, so an event that
 * reached Network some other way still cannot record anything:
 *   - the producer-to-site binding: the authenticated `source` maps to the one site it may claim
 *     (ACTIVITY_SITES, Events config.activitySites; media-hub reports as media);
 *   - the anonymous internal envelope: version 1, visibility internal, actor and subject both the
 *     publishing service itself, and payload.actor null — no person, run or post identifier;
 *   - the ai.activity@1 payload shape (site, kind, minute-rounded UTC `at`, counts.actions ≥ 1);
 *     the store re-checks the enums, the count bound and the closed-hour rule.
 */
// Events config.activitySites (Events#523): the site each authenticated producer may claim.
const ACTIVITY_SITES = Object.freeze({ ai: 'ai', blog: 'blog', bot: 'bot', codes: 'codes', live: 'live', media: 'media', 'media-hub': 'media' });
// ai.activity@1 `at`: UTC, rounded down to the minute before emission.
const AT_RE = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:00(?:\.000)?Z$/;

const own = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function siteFor(source) {
    return own(ACTIVITY_SITES, source) ? ACTIVITY_SITES[source] : null;
}

/** Version 1, internal, and actor/subject naming only the publishing service. */
function anonymousInternalEnvelope(event) {
    const src = event.source;
    const isService = (r) => isObject(r) && r.type === 'service' && r.id === src;
    return event.version === 1 && event.visibility === 'internal' && isService(event.actor) && isService(event.subject);
}

function createAiActivityHandler({ store, enabled = false } = {}) {
    if (!store || typeof store.recordVerified !== 'function') throw new TypeError('ai-activity consumer requires a rollup store');
    const on = enabled === true;
    return async function aiActivity(event) {
        if (!on) return 'ignored:ai_activity_off';
        const p = event && isObject(event.payload) ? event.payload : null;
        if (!p) return 'ignored:bad-payload';
        const site = siteFor(event.source);
        if (!site || p.site !== site) return 'ignored:source';
        if (!anonymousInternalEnvelope(event)) return 'ignored:envelope';
        if (!own(p, 'actor')) return 'ignored:bad-payload';
        if (p.actor !== null) return 'ignored:identity';
        const counts = isObject(p.counts) ? p.counts : null;
        if (typeof p.kind !== 'string' || typeof p.at !== 'string' || !AT_RE.test(p.at) || !counts ||
            !Number.isSafeInteger(counts.actions) || counts.actions < 1) {
            return 'ignored:bad-payload';
        }
        // Only the aggregate key and the count go on; nothing that names anyone exists to forward.
        const r = await store.recordVerified({ site, kind: p.kind, at: p.at, actions: counts.actions });
        return r && r.ok ? 'recorded' : 'ignored:refused';
    };
}

module.exports = { createAiActivityHandler, ACTIVITY_SITES, TOPIC: 'ai.activity' };
