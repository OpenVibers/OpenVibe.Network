'use strict';
/**
 * Topic feed alerts (media brain, R1220-0931-3): a person follows a topic (a slug like
 * `openvibe-live`); when a public feed item carrying that topic is published, each follower gets
 * one notification through the notification service — so their per-category preferences, blocks
 * and quiet hours apply exactly as for any other notification, and nothing is tracked about
 * people beyond the follow they chose themselves.
 *
 * Privacy rules enforced here: only `public` items alert (anything else — private, members,
 * moderated-hidden — is silent by construction for the caller, who passes the item's visibility),
 * the author never alerts themselves, and a person following several of an item's topics gets
 * one alert, not one per topic. Publishers call alertTopicItem at publish time (the feed's
 * events pull and site-feeds read, on a newly created public item); the follow endpoints live
 * in ./routes.js.
 *
 * One notice per recipient per canonical item (review round on #1555): item.key is the item's
 * canonical identity (feed service:type:id) and a topic_alert_sent claim (migrations/0116) is
 * written before the notice is created, so replays, a second topic matching later, concurrent
 * publishers and partial failures cannot duplicate — a claim whose creation threw is released
 * for retry, one suppressed by preference or block stays processed. The author's verified
 * subject (item.authorSubject, from the signed event envelope, never payload flavour) is passed
 * to create() only so its block check can apply; it is never stored on or exposed by the notice.
 *
 * Schema is migrations/0115+0116 (plan T2); nothing is created at runtime — request-time DDL
 * fails for the non-owner app role once migrations have run as owner.
 */
const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KEY_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

/** The canonical topic slug, or null when the value can never be a topic. */
function normalizeTopic(topic) {
    if (typeof topic !== 'string') return null;
    const t = topic.trim().toLowerCase();
    return TOPIC_RE.test(t) ? t : null;
}

function ensureSchema(db) { /* the schema is migrations/0115+0116 (plan T2); nothing is created at runtime */ }

/** Claim (recipient, item) for one alert; false when it was already claimed (replay/concurrency). */
async function claimAlert(db, userId, key) {
    const r = await db.prepare('INSERT INTO topic_alert_sent (user_id, item_key) VALUES (?, ?) ON CONFLICT (user_id, item_key) DO NOTHING').run(userId, key);
    return !!r && Number(r.changes) > 0;
}

/** Release a claim whose notice creation failed, so a later retry can alert this recipient. */
async function unclaimAlert(db, userId, key) {
    await db.prepare('DELETE FROM topic_alert_sent WHERE user_id = ? AND item_key = ?').run(userId, key);
}

async function followTopic(db, userId, topic) {
    const t = normalizeTopic(topic);
    if (!t || !Number.isInteger(userId)) return false;
    await db.prepare('INSERT INTO topic_follows (user_id, topic) VALUES (?, ?) ON CONFLICT (user_id, topic) DO NOTHING').run(userId, t);
    return true;
}

async function unfollowTopic(db, userId, topic) {
    const t = normalizeTopic(topic);
    if (!t || !Number.isInteger(userId)) return false;
    await db.prepare('DELETE FROM topic_follows WHERE user_id = ? AND topic = ?').run(userId, t);
    return true;
}

async function listTopics(db, userId) {
    if (!Number.isInteger(userId)) return [];
    const rows = await db.prepare('SELECT topic FROM topic_follows WHERE user_id = ? ORDER BY topic').all(userId);
    return rows.map((r) => r.topic);
}

async function followersOf(db, topic) {
    const t = normalizeTopic(topic);
    if (!t) return [];
    const rows = await db.prepare('SELECT user_id FROM topic_follows WHERE topic = ? ORDER BY user_id').all(t);
    return rows.map((r) => r.user_id);
}

/**
 * Alert a published item's topic followers. item: { key, topics?, title?, url?, service?,
 * visibility?, authorId?, authorSubject? } — key is the item's canonical identity (required:
 * without it, exactly-once per item cannot be promised, so nothing is sent). Returns
 * { alerted, topics, failed?, reason? } — alerted counts stored notifications (a recipient
 * whose social preference is off, or who blocked the verified author, stores none and is not
 * counted); failed counts recipients whose creation threw (their claim was released to retry).
 */
async function alertTopicItem({ db, notifications, item }) {
    if (!item || item.visibility !== 'public') return { alerted: 0, topics: [], reason: 'not-public' };
    const topics = [...new Set((Array.isArray(item.topics) ? item.topics : []).map(normalizeTopic).filter(Boolean))];
    if (!topics.length) return { alerted: 0, topics, reason: 'no-topics' };
    const key = typeof item.key === 'string' ? item.key : '';
    if (!KEY_RE.test(key)) return { alerted: 0, topics, reason: 'no-item-key' };
    // The author never alerts themselves — by user id when the caller knows it, else by the
    // verified subject (resolved here; the subject itself never reaches the notice).
    let authorUserId = item.authorId != null && Number.isInteger(Number(item.authorId)) ? Number(item.authorId) : null;
    const authorSubject = typeof item.authorSubject === 'string' && SUBJECT_RE.test(item.authorSubject) ? item.authorSubject : null;
    if (authorUserId == null && authorSubject) {
        const row = await db.prepare('SELECT id FROM users WHERE subject_id = ?').get(authorSubject);
        if (row) authorUserId = Number(row.id);
    }
    const byUser = new Map(); // userId -> first matched topic (item order)
    for (const topic of topics) {
        for (const userId of await followersOf(db, topic)) {
            if (authorUserId != null && Number(userId) === authorUserId) continue;
            if (!byUser.has(userId)) byUser.set(userId, topic);
        }
    }
    let alerted = 0;
    let failed = 0;
    for (const [userId, topic] of byUser) {
        if (!await claimAlert(db, userId, key)) continue; // already alerted: replay, later topic, concurrent publisher
        let created;
        try {
            created = await notifications.create({
                user_id: userId,
                type: 'TOPIC_NEW',
                category: 'social',
                title: `New on ${topic}`,
                message: item.title ? String(item.title).slice(0, 200) : `Something new on ${topic}`,
                url: item.url || null,
                service: item.service || null,
                // Block checks only (create() never stores or returns actor_subject).
                ...(authorSubject ? { actor_subject: authorSubject } : {}),
            });
        } catch {
            failed++;
            try { await unclaimAlert(db, userId, key); } catch { /* the claim releases on the next pass */ }
            continue;
        }
        if (created) alerted++;
        // created == null (preference off / author blocked): deliberately suppressed — the
        // claim stays, so a replay cannot re-decide it into a notice later.
    }
    return { alerted, topics, ...(failed ? { failed } : {}) };
}

module.exports = { ensureSchema, normalizeTopic, followTopic, unfollowTopic, listTopics, followersOf, alertTopicItem, claimAlert };
