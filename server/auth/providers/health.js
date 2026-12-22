'use strict';
/**
 * Providers whose app registration is switched off or gone (plan new 31, 12-18 owner: "treat a disabled or
 * unavailable provider registration option as unavailable"). Google answers a disabled OAuth client with
 * `disabled_client` and a deleted one with `deleted_client`; its sign-in page then shows "Error 401: disabled_client"
 * and never comes back. A button that leads there is worse than no button.
 *
 * The owner's Setup Test finds it (internal.js) and records it here; while the row names a reason the sign-in page
 * leaves the provider out and its start refuses with a plain sentence. Turning the client back on at the provider is
 * the owner's job; the next passing Test records "usable" and the button is back. Nothing is switched in the owner's
 * settings, and the keys are never touched.
 *
 *   await health.record(db, 'google', 'disabled_client', startedAt)   → true, or false when a newer Test is recorded
 *   await health.record(db, 'google', null, startedAt)                → a passing Test: usable again
 *   await health.unavailable(db)    → Map { 'google' => { reason, since } }
 */

// The provider's own words for "this app registration is off or gone": not wrong keys, a switched-off client.
const REGISTRATION_OFF = /\b(disabled_client|deleted_client)\b/i;

/** The provider's code when an answer says the registration is off or gone, else null. */
function registrationOff(said) {
    const m = REGISTRATION_OFF.exec(String(said || ''));
    return m ? m[1].toLowerCase() : null;
}

/**
 * Record one confirmed Test answer: `reason` (the provider's code) or null for "usable". Answers are ordered by when
 * their Test started, not when it finished: a slow older Test never overwrites a newer one, and the answer says whether
 * it was recorded. A database error is thrown to the caller, which must not report the state as saved.
 */
async function record(db, providerId, reason, startedAt) {
    const row = await db.prepare(`INSERT INTO signin_provider_health (provider, reason, checked_at) VALUES (?, ?, ?)
        ON CONFLICT (provider) DO UPDATE SET reason = excluded.reason, checked_at = excluded.checked_at,
            since = CASE WHEN signin_provider_health.reason IS NOT DISTINCT FROM excluded.reason THEN signin_provider_health.since ELSE ov_now() END
        WHERE signin_provider_health.checked_at <= excluded.checked_at
        RETURNING provider`).get(String(providerId), reason == null ? null : String(reason).slice(0, 40), Math.trunc(Number(startedAt) || 0));
    return !!row;
}

/** Every provider marked unavailable. A database without the table (an old one) has none. */
async function unavailable(db) {
    try {
        const rows = await db.prepare('SELECT provider, reason, since FROM signin_provider_health WHERE reason IS NOT NULL').all();
        return new Map(rows.map((r) => [r.provider, { reason: r.reason, since: r.since }]));
    } catch {
        return new Map();
    }
}

module.exports = { registrationOff, record, unavailable };
