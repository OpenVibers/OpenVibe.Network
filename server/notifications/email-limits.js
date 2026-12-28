'use strict';
/**
 * Network's daily email limits, read the one way they are enforced (plan new 332; config-agent-1205: the Setup and
 * Settings screens left it unclear which email limit really applies). Three site_settings rows:
 *
 *   email_user_daily_cap         notification and digest emails to one person in 24 hours (default 30)
 *   email_daily_cap              notification and digest emails to everyone in 24 hours (default 2000)
 *   email_verify_user_daily_cap  emails that confirm a person's address, in 24 hours (default 6)
 *
 * A saved value counts only when it reads as a whole number other than 0: blank, 0 or words fall back to the default,
 * exactly as before (parseInt(value) || default). The person limit is checked first, then the total; both count every
 * email Network sent in the last 24 hours. The enforcing code (notification-service.js emailCaps, email-verify.js)
 * calls appliedLimit, and Setup shows describeLimits: the same answer, so the page cannot drift from what applies.
 * Nothing here writes a limit.
 *
 * test/email-limits.test.js
 */
const LIMITS = Object.freeze([
    Object.freeze({ key: 'email_user_daily_cap', fallback: 30, title: 'Emails to one person a day',
        what: 'Notification and digest emails one person can get in 24 hours. Checked first.' }),
    Object.freeze({ key: 'email_daily_cap', fallback: 2000, title: 'Emails in total a day',
        what: 'Notification and digest emails everyone together can get in 24 hours. Checked second.' }),
    Object.freeze({ key: 'email_verify_user_daily_cap', fallback: 6, title: 'Address checks per person a day',
        what: 'Emails that confirm a person\'s address. A limit of its own: the two above never stop them.' }),
]);
const BY_KEY = new Map(LIMITS.map((l) => [l.key, l]));

/** The number a saved value becomes: the default unless it reads as a whole number other than 0. */
function applies(raw, fallback) {
    return parseInt(raw, 10) || fallback;
}

/** What a saved value means, in a word: saved, unset (no value) or ignored (a value that falls back). */
function sourceOf(raw) {
    if (raw === null || raw === undefined || String(raw).trim() === '') return 'unset';
    return parseInt(raw, 10) ? 'saved' : 'ignored';
}

async function readRaw(db, key) {
    if (!db || typeof db.getSetting !== 'function') return null;
    return db.getSetting(key);
}

/** The limit that applies now for one key (what the senders use). */
async function appliedLimit(db, key) {
    const l = BY_KEY.get(key);
    if (!l) throw new Error(`not an email limit: ${key}`);
    return applies(await readRaw(db, key), l.fallback);
}

/**
 * Every email limit as Setup shows it, read only: { limits: [{ key, title, what, saved, applies, default, source }],
 * per_person, sent_24h }. per_person is what really caps one person: the lower of the person and total limits.
 * sent_24h is the count the total limit is held against (null when it cannot be read).
 */
async function describeLimits(db) {
    const limits = [];
    for (const l of LIMITS) {
        let raw = null;
        try { raw = await readRaw(db, l.key); } catch { raw = null; }
        limits.push({
            key: l.key, title: l.title, what: l.what, default: l.fallback,
            saved: raw === null || raw === undefined ? null : String(raw).slice(0, 40),
            applies: applies(raw, l.fallback), source: sourceOf(raw),
        });
    }
    const [person, total] = limits;
    let sent24h = null;
    try {
        const row = await db.prepare("SELECT COUNT(*) AS c FROM email_delivery_log WHERE status = 'sent' AND created_at > datetime('now', '-1 day')").get();
        sent24h = Number(row && row.c) || 0;
    } catch { sent24h = null; }
    return { limits, per_person: Math.min(person.applies, total.applies), sent_24h: sent24h };
}

module.exports = { LIMITS, applies, sourceOf, appliedLimit, describeLimits };
