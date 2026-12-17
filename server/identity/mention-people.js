'use strict';

// Shared by Frame and the composer. A user suggestion already carries the immutable
// subject; consumers keep it as typed metadata, never re-resolve old text at display time.
// lower(username) uses the existing C-collated unique index. With the ASCII grammar,
// [prefix, prefix+'{') bounds all suffixes; '_' is literal and cannot become a SQL wildcard.
async function mentionPeople(db, query, viewerId, limit) {
    if (typeof query !== 'string' || query.length > 24 || /[^A-Za-z0-9_]/.test(query)) return [];
    const prefix = query.toLowerCase();
    const person = Number.isSafeInteger(viewerId) ? viewerId : null;
    const max = Math.min(32, Math.max(1, Number(limit) || 8));
    // Cap ranking work for empty / one-character searches. Exact hits sort before
    // longer handles in C order and therefore always enter the candidate set.
    const rows = await db.prepare(`WITH candidates AS (
        SELECT id, subject_id, lower(username) AS username,
            coalesce(display_name, username) AS display_name, avatar_url
        FROM users WHERE is_anon = 0 AND coalesce(is_banned, 0) = 0
            AND merged_into IS NULL AND deleted_at IS NULL AND subject_id IS NOT NULL
            AND lower(username) >= ? AND lower(username) < ?
            AND ${person ? 'id <> ?' : 'profile_public = 1'}
        ORDER BY lower(username) LIMIT 128
    ) SELECT c.* FROM candidates c
        ORDER BY (c.username = ?) DESC, ${person ? 'EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = ? AND f.followed_id = c.id) DESC,' : ''}
                 c.username LIMIT ?`).all(prefix, prefix + '{', ...(person ? [person] : []),
        prefix, ...(person ? [person] : []), max);
    return rows;
}

module.exports = { mentionPeople };
