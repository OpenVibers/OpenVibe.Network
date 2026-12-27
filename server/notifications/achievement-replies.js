'use strict';

/** Called inside the existing Events inbox transaction. The recipient comes from the public feed row. */
async function achievementReply(db, notifications, event) {
    const p = event.payload || {}, ref = p.ref || {};
    if (event.source !== 'community' || !((ref.service === 'quest' && ref.type === 'achievement') || (ref.service === 'games' && ['level', 'achievement'].includes(ref.type)) || (ref.service === 'inventory' && ref.type === 'item')) || p.visibility !== 'public'
        || !p.author || p.author.type !== 'user' || !/^cth_[A-Za-z0-9_-]{22}$/.test(p.thread_access_id || '')) return 'ignored:achievement_reply';
    const row = await db.prepare(`SELECT u.id, u.subject_id, f.id AS feed_id FROM feed_items f JOIN users u ON u.subject_id = f.actor_subject
        WHERE f.source_service = ? AND f.source_type = ? AND f.source_id = ? AND f.visibility = 'public'
        AND u.deleted_at IS NULL AND u.merged_into IS NULL AND COALESCE(u.is_test, 0) = 0 AND COALESCE(u.is_anon, 0) = 0`).get(ref.service, ref.type, ref.id);
    if (!row || row.subject_id === p.author.id) return 'ignored:achievement_owner';
    const sender = await db.prepare('SELECT id FROM users WHERE subject_id = ? AND deleted_at IS NULL').get(p.author.id);
    if (!sender) return 'ignored:achievement_author';
    const hour = Math.floor(Date.parse(event.timestamp) / 3600000);
    if (!Number.isSafeInteger(hour)) return 'ignored:achievement_time';
    const result = await notifications.upsert({ user_id: row.id, sender_id: sender.id, service: 'community', type: 'CONTENT_COMMENT',
        key: `achievement-replies:${row.feed_id}:${hour}`, title: ref.service === 'quest' ? 'Replies to your quests' : 'Replies to your achievement',
        message: 'Your achievement has new replies.', url: `https://openvibe.community/c/${p.thread_access_id}` });
    return result ? 'notified:achievement_reply' : 'suppressed:achievement_reply';
}
module.exports = { achievementReply };
