'use strict';

/**
 * user_preferences.site_prefs holds several owners' keys in one JSON value: the site switcher (pinned, recent), the
 * label choices (labels), feed_previews and the AI activity consent switches (ai_activity). A writer that reads the
 * value, changes its key in JS and writes the whole value back can undo a save made between its read and its write,
 * such as a consent turned off while a page load records a site visit. setKeys changes only the top-level keys it is
 * given, in one statement, so every other key keeps whatever was last saved. A stored value that is not a JSON
 * object is treated as empty.
 */
async function setKeys(db, userId, values) {
    await db.prepare(`INSERT INTO user_preferences (user_id, site_prefs, updated_at) VALUES (?, ?, ov_now())
            ON CONFLICT(user_id) DO UPDATE SET site_prefs = (
                (CASE WHEN user_preferences.site_prefs IS JSON OBJECT THEN user_preferences.site_prefs::jsonb ELSE '{}'::jsonb END)
                || excluded.site_prefs::jsonb
            )::text, updated_at = ov_now()`)
        .run(userId, JSON.stringify(values));
}

module.exports = { setKeys };
