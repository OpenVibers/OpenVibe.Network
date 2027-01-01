'use strict';
// The owner, 12-31 (item 124): everybody whose username was taken from their sign-in provider's profile when the
// account was made may change it once, with the offer a made-up name has (made-up.js). Decided from what is stored,
// never from a guess about the person:
//   - the account has no password ('!provider': a sign-in provider made it) and is a live, unmerged account;
//   - its first sign-in provider link was made within ten minutes of the account;
//   - its username is that link's name (the provider's login or display name, as the sign-in stored it) or the first
//     part of the account's e-mail address, or was built from one of them the way a sign-in builds a name: other
//     letters dropped, a script read in Latin letters, a number added (name2), "_vibe" after a short one, cut at the
//     length limit;
//   - the username was never changed (no username_history row).
// Nothing here logs or returns a name or an address: only yes or no, and counts.
const { transliterate } = require('./transliterate');
const { BY_ID } = require('../auth/providers/presets');

const WITHIN_SECONDS = 10 * 60;
const NO_PASSWORD = '!provider';
const PROVIDERS = [...BY_ID.keys()];

const plain = (text) => String(text || '').normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
/** The ways a sign-in could have spelled `text` in a username: as written, and read in Latin letters. */
const spellings = (text) => [...new Set([plain(text), plain(transliterate(String(text || '')))])].filter(Boolean);

/** Whether `username` is one of `sources` or was built from one of them by a sign-in. Pure; logs nothing. */
function builtFrom(username, sources) {
    const raw = String(username || '');
    const name = plain(raw);
    if (name.length < 3) return false;
    const numbered = name.replace(/\d{1,2}$/, '');
    const padded = /_vibe\d{0,2}$/i.test(raw) ? numbered.replace(/vibe$/, '') : null;
    const cut = raw.replace(/\d{1,2}$/, '').length >= 20;
    for (const source of sources) {
        for (const s of spellings(source)) {
            if (s === name || (s.length >= 3 && s === numbered)) return true;
            if (padded && s === padded) return true;
            if (cut && numbered.length >= 16 && s.startsWith(numbered)) return true;
        }
    }
    return false;
}

const SQL = `SELECT u.id, u.username, u.email, l.service_username,
        abs(extract(epoch FROM (ov_ts(l.linked_at) - ov_ts(u.created_at)))) AS apart,
        EXISTS (SELECT 1 FROM username_history h WHERE h.user_id = u.id) AS changed,
        EXISTS (SELECT 1 FROM username_made_up m WHERE m.user_id = u.id) AS offered
    FROM users u
    LEFT JOIN LATERAL (SELECT a.service_username, a.linked_at FROM linked_accounts a
        WHERE a.user_id = u.id AND a.service IN (${PROVIDERS.map(() => '?').join(', ')}) ORDER BY a.id LIMIT 1) l ON true
    WHERE u.password_hash = ? AND coalesce(u.is_anon, 0) = 0 AND u.deleted_at IS NULL AND u.merged_into IS NULL`;

function judge(row) {
    if (!row || row.changed || row.service_username == null || row.apart == null || Number(row.apart) > WITHIN_SECONDS) return false;
    const local = String(row.email || '').split('@')[0].split('+')[0];
    return builtFrom(row.username, [row.service_username, local].filter(Boolean));
}

/** Whether this account's username was taken from its provider's profile and never changed. */
async function named(db, user) {
    if (!user || user.id == null || user.password_hash !== NO_PASSWORD) return false;
    return judge(await db.prepare(SQL + ' AND u.id = ?').get(...PROVIDERS, NO_PASSWORD, user.id));
}

/** Numbers only, for the dry count (scripts/provider-named-count.js): nothing is written. */
async function count(db) {
    const rows = await db.prepare(SQL).all(...PROVIDERS, NO_PASSWORD);
    const out = { provider_accounts: rows.length, named_by_provider: 0, already_offered: 0, would_be_offered: 0 };
    for (const row of rows) {
        if (!judge(row)) continue;
        out.named_by_provider += 1;
        if (row.offered) out.already_offered += 1; else out.would_be_offered += 1;
    }
    return out;
}

module.exports = { WITHIN_SECONDS, builtFrom, named, count };
