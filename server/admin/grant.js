'use strict';
// Select an existing account by an immutable identifier, never by the current holder of a handle.
async function grantAdmin(db, { id, subject_id }, actorId = null) {
    const byId = id != null;
    if (byId === (subject_id != null)) return null;
    if (byId && (!['string', 'number'].includes(typeof id) || !/^[1-9][0-9]{0,15}$/.test(String(id)) || !Number.isSafeInteger(Number(id)))) return null;
    if (!byId && (typeof subject_id !== 'string' || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subject_id))) return null;
    return db.tx(async () => {
        const user = await db.prepare(`UPDATE users SET role = 'admin' WHERE ${byId ? 'id' : 'subject_id'} = ?
            AND COALESCE(is_banned, 0) = 0 AND COALESCE(is_anon, 0) = 0 AND deleted_at IS NULL AND merged_into IS NULL
            RETURNING id, subject_id, username, email`).get(byId ? id : subject_id);
        if (!user) return null;
        await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)')
            .run(actorId, 'grant_admin', JSON.stringify({ targetId: user.id, targetSubject: user.subject_id,
                targetUsername: user.username, method: byId ? 'id' : 'subject_id' }));
        return user;
    });
}

module.exports = { grantAdmin };
