'use strict';

/**
 * The account-level AI activity choices (plan-ai-activity-1217):
 *   show_ai_activity: whether this person's AI work can count/name them on the public AI at work page;
 *   show_me_as_lender: separately, whether a machine they lend can show them as a lender.
 * Both are off until the person turns them on, stored in user_preferences.site_prefs beside the other
 * account preferences (no new column or migration), and read from GET /api/auth/me preferences.ai_activity.
 * The public ai.activity contract says anonymous counts stay aggregate until current consent is verified.
 */
const DEFAULTS = { show_ai_activity: false, show_me_as_lender: false };
const KEYS = Object.keys(DEFAULTS);

async function rawPrefs(db, userId) {
    try {
        const row = await db.prepare('SELECT site_prefs FROM user_preferences WHERE user_id = ?').get(userId);
        if (!row || !row.site_prefs) return {};
        const parsed = JSON.parse(row.site_prefs);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
}

function normalizePatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Object.assign(new Error('ai_activity must be an object of boolean choices'), { status: 400 });
    const out = {};
    for (const k of Object.keys(patch)) {
        if (!KEYS.includes(k)) throw Object.assign(new Error(`unknown AI activity choice: ${String(k).slice(0, 40)}`), { status: 400 });
        if (typeof patch[k] !== 'boolean') throw Object.assign(new Error(`${k} must be true or false`), { status: 400 });
        out[k] = patch[k];
    }
    if (!Object.keys(out).length) throw Object.assign(new Error('ai_activity needs show_ai_activity or show_me_as_lender'), { status: 400 });
    return out;
}

function storedChoices(prefs) {
    const stored = prefs && prefs.ai_activity && typeof prefs.ai_activity === 'object' && !Array.isArray(prefs.ai_activity) ? prefs.ai_activity : {};
    const out = {};
    for (const k of KEYS) out[k] = stored[k] === true;
    return out;
}

async function read(db, userId) {
    return storedChoices(await rawPrefs(db, userId));
}

async function write(db, userId, patch) {
    const next = normalizePatch(patch);
    const insertPrefs = JSON.stringify({ ai_activity: next });
    await db.prepare(`INSERT INTO user_preferences (user_id, site_prefs, updated_at) VALUES (?, ?, ov_now())
            ON CONFLICT(user_id) DO UPDATE SET site_prefs = jsonb_set(
                COALESCE(NULLIF(user_preferences.site_prefs, ''), '{}')::jsonb,
                '{ai_activity}',
                COALESCE(
                    CASE WHEN jsonb_typeof((COALESCE(NULLIF(user_preferences.site_prefs, ''), '{}')::jsonb)->'ai_activity') = 'object'
                        THEN (COALESCE(NULLIF(user_preferences.site_prefs, ''), '{}')::jsonb)->'ai_activity'
                        ELSE '{}'::jsonb END,
                    '{}'::jsonb
                ) || (excluded.site_prefs::jsonb->'ai_activity'),
                true
            )::text, updated_at = ov_now()`)
        .run(userId, insertPrefs);
    return await read(db, userId);
}

module.exports = { read, write, normalizePatch, KEYS, DEFAULTS };
