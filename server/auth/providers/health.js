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
 * An answer is about the settings the Test read: the row keeps a one-way digest of them (settingsOf), and it counts
 * only while the provider's settings are still those. Once the owner saves other keys for that provider, the old
 * answer is not about them, so nothing is confirmed off and the provider is offered as set up until a Test says more.
 *
 *   const at = health.ticket()                                         → this Test's place in line (strictly rising)
 *   await health.record(db, 'google', 'disabled_client', at, digest)  → true, or false when a newer Test is recorded
 *   await health.record(db, 'google', null, at, digest)               → a passing Test: usable again
 *   await health.record(db, 'google', null, at, null, { keep: true }) → an answer that confirms nothing: only its place
 *   await health.unavailable(db, store)   → Map { 'google' => { reason, since } }; throws when it cannot be read
 */
const crypto = require('crypto');
const configNs = require('./config');

// The provider's own words for "this app registration is off or gone": not wrong keys, a switched-off client.
const REGISTRATION_OFF = /\b(disabled_client|deleted_client)\b/i;

/** The provider's code when an answer says the registration is off or gone, else null. */
function registrationOff(said) {
    const m = REGISTRATION_OFF.exec(String(said || ''));
    return m ? m[1].toLowerCase() : null;
}

// No Test starts in the future: a place in line further ahead of this clock than this was written while the clock ran
// ahead (since set right, and the process restarted, so its tickets start from the clock again). Such a place orders
// nothing, or every Test after it would be "older" until the clock caught up, and a passing Test could not bring a
// provider back. The margin is far above the few steps ticket() can run ahead of the clock in one millisecond.
const MAX_AHEAD_MS = 5 * 60 * 1000;

/** Whether a recorded place in line is later than any Test could have started by `now` (ms): it orders nothing. */
function fromTheFuture(place, now = Date.now()) {
    return Number(place) > Number(now) + MAX_AHEAD_MS;
}

let lastTicket = 0;
/**
 * A Test's place in line: the time it started (ms), and never the same number twice in this process, so two Tests
 * that start in the same millisecond still have an order and the later one always wins.
 */
function ticket(at = Date.now()) {
    lastTicket = Math.max(lastTicket + 1, Math.trunc(Number(at) || 0));
    return lastTicket;
}

/**
 * The provider's settings as one digest: its switch and every field it uses. Kept to tell "the same settings" apart
 * from "other settings"; it is one-way (SHA-256), and neither a value nor a secret can be read back from it.
 */
function settingsOf(store, providerId) {
    const seen = JSON.stringify([configNs.isEnabled(store, providerId), configNs.valuesOf(store, providerId)]);
    return crypto.createHash('sha256').update(`ov-signin-health|${providerId}|${seen}`).digest('hex');
}

/**
 * Record one confirmed Test answer: `reason` (the provider's code) or null for "usable", about the settings `settings`
 * (settingsOf). `keep`: an answer that confirms nothing about the registration (wrong keys) takes its place in line
 * and leaves the recorded answer as it was. Answers are ordered by their ticket (when their Test started), not when it
 * finished: a slow older Test never overwrites a newer one, and the answer says whether it was recorded; a recorded
 * place later than any Test could have started by `now` (the wall clock, fromTheFuture) orders nothing. A database
 * error is thrown to the caller, which must not report the state as saved.
 */
async function record(db, providerId, reason, at, settings, { keep = false, now = Date.now() } = {}) {
    const id = String(providerId);
    const place = Math.trunc(Number(at) || 0);
    // A recorded place from a clock that ran ahead (fromTheFuture) gives way to this answer.
    const ahead = Math.trunc(Number(now) || 0) + MAX_AHEAD_MS;
    if (keep) {
        const row = await db.prepare(`INSERT INTO signin_provider_health (provider, reason, checked_at, settings) VALUES (?, NULL, ?, NULL)
            ON CONFLICT (provider) DO UPDATE SET checked_at = excluded.checked_at
            WHERE signin_provider_health.checked_at < excluded.checked_at OR signin_provider_health.checked_at > ?
            RETURNING provider`).get(id, place, ahead);
        return !!row;
    }
    const row = await db.prepare(`INSERT INTO signin_provider_health (provider, reason, checked_at, settings) VALUES (?, ?, ?, ?)
        ON CONFLICT (provider) DO UPDATE SET reason = excluded.reason, checked_at = excluded.checked_at, settings = excluded.settings,
            since = CASE WHEN signin_provider_health.reason IS NOT DISTINCT FROM excluded.reason
                AND signin_provider_health.settings IS NOT DISTINCT FROM excluded.settings THEN signin_provider_health.since ELSE ov_now() END
        WHERE signin_provider_health.checked_at < excluded.checked_at OR signin_provider_health.checked_at > ?
        RETURNING provider`).get(id, reason == null ? null : String(reason).slice(0, 40), place, settings == null ? null : String(settings), ahead);
    return !!row;
}

/**
 * Every provider confirmed unavailable for the settings in `store` now. A row about other settings (keys saved since)
 * confirms nothing and is left out. A read that fails is thrown: the caller decides what "unknown" means where it is.
 */
async function unavailable(db, store) {
    const rows = await db.prepare('SELECT provider, reason, since, settings FROM signin_provider_health WHERE reason IS NOT NULL').all();
    const out = new Map();
    for (const r of rows) {
        if (!store || r.settings !== settingsOf(store, r.provider)) continue;
        out.set(r.provider, { reason: r.reason, since: r.since });
    }
    return out;
}

module.exports = { registrationOff, ticket, fromTheFuture, settingsOf, record, unavailable, MAX_AHEAD_MS };
