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

// Each switch has its own revision (site_prefs.ai_activity_rev, 0 when never written by this release): a write that
// names the revision it was based on is stored only if no other write of that switch was stored since. A save that
// timed out in the browser can still reach the server after the person's next choice was saved; without the check it
// was stored last and turned a withdrawn consent back on while the page said "Saved." (review of #1665, point 3).
// A revision is the server's clock in milliseconds (never lower than the previous one plus one), so a row deleted and
// made again never gives back a revision an old page still holds.
function storedRevs(prefs) {
    const stored = prefs && prefs.ai_activity_rev && typeof prefs.ai_activity_rev === 'object' && !Array.isArray(prefs.ai_activity_rev) ? prefs.ai_activity_rev : {};
    const out = {};
    for (const k of KEYS) out[k] = Number.isSafeInteger(stored[k]) && stored[k] > 0 ? stored[k] : 0;
    return out;
}

/** The base revisions a write names: { [choice]: revision } for choices in the patch, or null (an older page). */
function normalizeIfRev(ifRev, patch) {
    if (ifRev === undefined || ifRev === null) return null;
    if (typeof ifRev !== 'object' || Array.isArray(ifRev)) throw Object.assign(new Error('ai_activity_if_rev must be an object of revisions'), { status: 400 });
    const out = {};
    for (const k of Object.keys(ifRev)) {
        if (!KEYS.includes(k) || !(k in patch)) throw Object.assign(new Error(`ai_activity_if_rev names a choice this write does not set: ${String(k).slice(0, 40)}`), { status: 400 });
        if (!Number.isSafeInteger(ifRev[k]) || ifRev[k] < 0) throw Object.assign(new Error(`ai_activity_if_rev.${k} must be a whole number`), { status: 400 });
        out[k] = ifRev[k];
    }
    return Object.keys(out).length ? out : null;
}

async function read(db, userId) {
    return storedChoices(await rawPrefs(db, userId));
}

/** The choices and their revisions, as GET /api/auth/me and a refused write answer them. */
async function readState(db, userId) {
    const prefs = await rawPrefs(db, userId);
    return { choices: storedChoices(prefs), revs: storedRevs(prefs) };
}

const PREFS = "(CASE WHEN site_prefs IS JSON OBJECT THEN site_prefs::jsonb ELSE '{}'::jsonb END)";
const objectAt = (key) => `(CASE WHEN jsonb_typeof(${PREFS}->'${key}') = 'object' THEN ${PREFS}->'${key}' ELSE '{}'::jsonb END)`;
const revOf = (k) => `(CASE WHEN jsonb_typeof(${objectAt('ai_activity_rev')}->'${k}') = 'number' THEN (${objectAt('ai_activity_rev')}->>'${k}')::numeric ELSE 0 END)`;

/**
 * Store the choices in patch. With ifRev ({ [choice]: revision }) the write is stored only if each named choice's
 * revision is still the one given; otherwise nothing changes and the answer is { stale: true } with the stored state.
 * Every write moves the revision of each choice it sets. The check and the change are one UPDATE, so two writes based
 * on the same revision can never both be stored.
 *
 * A choice turned on without its revision (a page loaded before revisions existed sends both switches, each as its box
 * showed at load) is stored only if that choice is already on or was never stored. An explicit off on the account is a
 * withdrawal this write may never have seen: another tab turned it off after the old page loaded, and the old page's
 * lender click would otherwise send its stale activity `true` and switch public attribution back on (review of
 * 006a9f18, point 2). Such a write is refused whole ({ stale: true, needsRevision: true }); turning a withdrawn choice
 * back on needs the current revision, which only a page that read it sends.
 *
 * owner: the write named the account its page verified, and the session is that account (PUT /api/auth/me/preferences
 * checks expect_user_id before calling). Without it a choice may be turned on only if the account already holds it
 * on. A page from before this release sends both switches and no owner: after another person's token replaced its
 * own (the multi-account entry), its click carried activity `true` to that other account, and a switch the other
 * person never stored was turned on, so they were publicly attributed without opting in (review of 02753264, point
 * 2). Off and an on the account already holds need no owner; withdrawing never waits.
 */
async function writeChecked(db, userId, patch, ifRev = null, { owner = false } = {}) {
    const next = normalizePatch(patch);
    const base = ifRev ? normalizeIfRev(ifRev, next) : null;
    for (const k of [...Object.keys(next), ...Object.keys(base || {})]) if (!KEYS.includes(k)) throw new Error('unknown AI activity choice');   // only fixed names reach the SQL
    await db.prepare(`INSERT INTO user_preferences (user_id, site_prefs, updated_at) VALUES (?, '{}', ov_now()) ON CONFLICT(user_id) DO NOTHING`).run(userId);
    const bumps = Object.keys(next).map((k) => `'${k}', GREATEST(${revOf(k)} + 1, floor(extract(epoch from clock_timestamp()) * 1000)::numeric)`).join(', ');
    const turnsOn = Object.keys(next).filter((k) => next[k] === true);
    const unowned = owner === true ? [] : turnsOn;   // no verified owner: only an on the account already holds
    const blindOn = turnsOn.filter((k) => !unowned.includes(k) && !(base && k in base));
    const checks = [
        ...Object.keys(base || {}).map((k) => `AND ${revOf(k)} = ?::numeric`),
        ...unowned.map((k) => `AND ${objectAt('ai_activity')}->'${k}' = 'true'::jsonb`),
        ...blindOn.map((k) => `AND (${objectAt('ai_activity')}->'${k}' = 'true'::jsonb OR (${objectAt('ai_activity')}->'${k}' IS NULL AND ${revOf(k)} = 0))`),
    ].join(' ');
    const row = await db.prepare(`UPDATE user_preferences SET site_prefs = (${PREFS} || jsonb_build_object(
                'ai_activity', ${objectAt('ai_activity')} || ?::jsonb,
                'ai_activity_rev', ${objectAt('ai_activity_rev')} || jsonb_build_object(${bumps})
            ))::text, updated_at = ov_now()
            WHERE user_id = ? ${checks} RETURNING site_prefs`)
        .get(JSON.stringify(next), userId, ...Object.values(base || {}).map(String));
    if (!row) {
        const state = await readState(db, userId);
        const needsOwner = unowned.some((k) => state.choices[k] !== true);
        return { stale: true, needsOwner, needsRevision: needsOwner || blindOn.some((k) => state.choices[k] !== true), ...state };
    }
    let prefs = {};
    try { prefs = JSON.parse(row.site_prefs); } catch { prefs = {}; }
    return { stale: false, choices: storedChoices(prefs), revs: storedRevs(prefs) };
}

/** A server-side write for an account the caller names itself (no session that could be someone else's). */
async function write(db, userId, patch) {
    const saved = await writeChecked(db, userId, patch, null, { owner: true });
    if (saved.stale) throw Object.assign(new Error('a withdrawn AI activity choice is turned on only with its revision'), { status: 409 });
    return saved.choices;
}

module.exports = { read, readState, write, writeChecked, normalizePatch, normalizeIfRev, KEYS, DEFAULTS };
