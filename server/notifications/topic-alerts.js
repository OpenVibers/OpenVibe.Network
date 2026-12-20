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
 * one alert, not one per topic. Publishers call alertTopicItem at publish time; the follow
 * endpoints live in ./routes.js.
 */
const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The canonical topic slug, or null when the value can never be a topic. */
function normalizeTopic(topic) {
    if (typeof topic !== 'string') return null;
    const t = topic.trim().toLowerCase();
    return TOPIC_RE.test(t) ? t : null;
}

function ensureSchema(db) {
    db.prepare(`CREATE TABLE IF NOT EXISTS topic_follows (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        topic TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, topic))`).run();
    db.prepare('CREATE INDEX IF NOT EXISTS topic_follows_topic_idx ON topic_follows (topic, user_id)').run();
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
 * Alert a published item's topic followers. item: { topics?, title?, url?, service?,
 * visibility?, authorId? }. Returns { alerted, topics, reason? } — alerted counts stored
 * notifications (a recipient whose social preference is off stores none and is not counted).
 */
async function alertTopicItem({ db, notifications, item }) {
    ensureSchema(db);
    if (!item || item.visibility !== 'public') return { alerted: 0, topics: [], reason: 'not-public' };
    const topics = [...new Set((Array.isArray(item.topics) ? item.topics : []).map(normalizeTopic).filter(Boolean))];
    if (!topics.length) return { alerted: 0, topics, reason: 'no-topics' };
    const byUser = new Map(); // userId -> first matched topic (item order)
    for (const topic of topics) {
        for (const userId of await followersOf(db, topic)) {
            if (item.authorId != null && Number(userId) === Number(item.authorId)) continue;
            if (!byUser.has(userId)) byUser.set(userId, topic);
        }
    }
    let alerted = 0;
    for (const [userId, topic] of byUser) {
        const created = await notifications.create({
            user_id: userId,
            type: 'TOPIC_NEW',
            category: 'social',
            title: `New on ${topic}`,
            message: item.title ? String(item.title).slice(0, 200) : `Something new on ${topic}`,
            url: item.url || null,
            service: item.service || null,
        });
        if (created) alerted++;
    }
    return { alerted, topics };
}

module.exports = { ensureSchema, normalizeTopic, followTopic, unfollowTopic, listTopics, followersOf, alertTopicItem };
