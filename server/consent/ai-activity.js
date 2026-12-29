'use strict';

/**
 * Current AI activity consent for first-party services (plan-ai-activity-1217).
 *
 * The two account choices live in `user_preferences.site_prefs.ai_activity`:
 *   show_ai_activity   whether this person's AI work may count/name them on the public AI at work page;
 *   show_me_as_lender  separately, whether a borrowed machine may show them as a lender.
 * Both are off by default (server/preferences/ai-activity.js owns the account writes and GET/PUT
 * /api/auth/me/preferences). A producer attesting an ai.activity actor, the shared feed highlight and
 * the future private weekly view must recheck the person's CURRENT choice at that moment: a stored
 * consent claim or a cached answer is never proof.
 *
 * Exposed behind the existing `/internal/consent` mount with the dedicated network.ai_activity.read service-token
 * guard (separate from the legacy content/likeness network.consent.read grant):
 *
 *   POST /internal/consent/ai-activity/check { subjects: [usr_...] }
 *     → { subjects: { [subject]: { show_ai_activity, show_me_as_lender } }, checked_at }
 *
 * Unknown, malformed, deleted, merged-away or banned subjects answer both false, exactly like someone who
 * never chose, so the answer never tells whether an account exists. A banned person is never named on the
 * public AI at work page, whatever they chose; their stored choices are kept, so lifting the ban brings them back.
 * Only canonical usr_ subjects are looked up; every requested key (including malformed strings such as
 * __proto__) gets a false default and the response map preserves each key. Only the exact boolean `true` turns a choice on; malformed storage
 * or a missing row leaves it off. A failed check is a 5xx, so the caller must treat both choices as off and
 * show no name.
 */
const MAX_SUBJECTS = 500;
const MAX_SUBJECT_LENGTH = 100;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const OFF = Object.freeze({ show_ai_activity: false, show_me_as_lender: false });

function invalid(message, status = 422, code = 'consent.invalid') {
    return Object.assign(new Error(message), { status, code });
}

/** Read the two booleans from one site_prefs value; anything malformed is off. */
function choicesFromSitePrefs(raw) {
    let prefs = raw;
    if (typeof raw === 'string') {
        try { prefs = JSON.parse(raw); } catch { return { ...OFF }; }
    }
    if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return { ...OFF };
    const ai = prefs.ai_activity;
    if (!ai || typeof ai !== 'object' || Array.isArray(ai)) return { ...OFF };
    return {
        show_ai_activity: ai.show_ai_activity === true,
        show_me_as_lender: ai.show_me_as_lender === true,
    };
}

/** Bound and dedupe the subject list without exposing whether any subject exists. */
function normalizeSubjects(list) {
    if (!Array.isArray(list)) throw invalid('subjects must be a list of subjects');
    const out = [];
    const seen = new Set();
    for (const raw of list) {
        if (typeof raw !== 'string' || !raw || raw.length > MAX_SUBJECT_LENGTH) {
            throw invalid('each subject must be a subject id');
        }
        if (seen.has(raw)) continue;
        seen.add(raw);
        out.push(raw);
    }
    if (!out.length) throw invalid('subjects must name at least one person');
    if (out.length > MAX_SUBJECTS) throw invalid(`at most ${MAX_SUBJECTS} subjects a call`, 422, 'consent.too_many_subjects');
    return out;
}

async function check(db, input, { now = () => Date.now() } = {}) {
    if (!db) throw new TypeError('ai-activity consent check: db is required');
    const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const subjects = normalizeSubjects(body.subjects);
    const canonical = subjects.filter((subject) => SUBJECT_RE.test(subject));
    const rows = canonical.length
        ? await db.prepare(`SELECT u.subject_id, p.site_prefs
            FROM users u LEFT JOIN user_preferences p ON p.user_id = u.id
            WHERE u.subject_id = ANY(?) AND u.deleted_at IS NULL AND u.merged_into IS NULL
              AND COALESCE(u.is_banned, 0) = 0`).all(canonical)
        : [];
    const out = {};
    const put = (subject, value) => {
        Object.defineProperty(out, subject, { value, enumerable: true, configurable: true, writable: true });
    };
    for (const subject of subjects) put(subject, { ...OFF });
    const asked = new Set(subjects);
    for (const row of rows) {
        if (row && asked.has(row.subject_id)) put(row.subject_id, choicesFromSitePrefs(row.site_prefs));
    }
    return { subjects: out, checked_at: new Date(now()).toISOString() };
}

module.exports = { check, choicesFromSitePrefs, normalizeSubjects, SUBJECT_RE, MAX_SUBJECTS, MAX_SUBJECT_LENGTH };
