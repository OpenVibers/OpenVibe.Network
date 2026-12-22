'use strict';
/**
 * Providers whose app registration is switched off or gone (plan new 31, 12-18 owner: "treat a disabled or
 * unavailable provider registration option as unavailable"). Google answers a disabled OAuth client with
 * `disabled_client` and a deleted one with `deleted_client`; its sign-in page then shows "Error 401: disabled_client"
 * and never comes back. A button that leads there is worse than no button.
 *
 * The owner's Setup Test finds it (internal.js) and records it here; while the row is there the sign-in page leaves
 * the provider out and its start refuses with a plain sentence. Turning the client back on at the provider is the
 * owner's job; the next passing Test deletes the row and the button is back. Nothing is switched in the owner's
 * settings, and the keys are never touched.
 *
 *   await health.mark(db, 'google', 'disabled_client')
 *   await health.clear(db, 'google')
 *   await health.unavailable(db)    → Map { 'google' => { reason, since } }
 */

// The provider's own words for "this app registration is off or gone": not wrong keys, a switched-off client.
const REGISTRATION_OFF = /\b(disabled_client|deleted_client)\b/i;

/** The provider's code when an answer says the registration is off or gone, else null. */
function registrationOff(said) {
    const m = REGISTRATION_OFF.exec(String(said || ''));
    return m ? m[1].toLowerCase() : null;
}

async function mark(db, providerId, reason) {
    await db.prepare(`INSERT INTO signin_provider_health (provider, reason) VALUES (?, ?)
        ON CONFLICT (provider) DO UPDATE SET reason = excluded.reason`).run(String(providerId), String(reason).slice(0, 40));
}

async function clear(db, providerId) {
    await db.prepare('DELETE FROM signin_provider_health WHERE provider = ?').run(String(providerId));
}

/** Every provider marked unavailable. A database without the table (an old one) has none. */
async function unavailable(db) {
    try {
        const rows = await db.prepare('SELECT provider, reason, since FROM signin_provider_health').all();
        return new Map(rows.map((r) => [r.provider, { reason: r.reason, since: r.since }]));
    } catch {
        return new Map();
    }
}

module.exports = { registrationOff, mark, clear, unavailable };
