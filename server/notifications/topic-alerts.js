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
 * the author never alerts themselves, a person following several of an item's topics gets one
 * alert, and an erased account follows nothing (account-data.js sweeps its follows and claims;
 * followersOf also skips a tombstoned row).
 *
 * Collectors (the feed's events pull and site-feeds read) call alertTopicItem every time they
 * record a public item, not only when the row is new (second review round on #1555):
 *   - One canonical identity per item (identityOf): its normalised address, so the same post
 *     arriving from two collectors (a publish event and the site's own list) is one item; an
 *     address many items share (a channel page for every stream, a chat room for every hour)
 *     falls back to the source key the caller marks with urlShared.
 *   - topic_alert_done (migrations/0120) records which topics of that identity were fully
 *     processed. A replay or re-read processes only topics not yet done, so tags that arrive
 *     with a second collector still alert; a pass where a creation threw records nothing, so the
 *     next sighting retries it (topic_alert_sent claims keep everyone else at one notice).
 *   - An item older than FRESH_MS never alerts (a first read of a site's history or a restored
 *     row is not news).
 *   - Verified authors: item.authorSubjects are the signed envelope's user actor, the subject a
 *     site's own list states, and the author recorded from blog.post.created (feed_item_authors)
 *     for posts their service publishes later (a scheduled Blog post's actor is service:blog).
 *     They drive the self-skip and recipients' block checks and are never stored on or exposed by
 *     the notice. An item whose author must be known (item.authorRequired: Blog) and is not stays
 *     held — nothing is sent or recorded, so a later sighting that names the author can alert.
 *
 * Schema is migrations/0118-0120 (plan T2); nothing is created at runtime — request-time DDL
 * fails for the non-owner app role once migrations have run as owner.
 */
const crypto = require('crypto');

const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_TOPICS = 16;
/** An item older than this is history, not news: it never alerts. */
const FRESH_MS = 48 * 60 * 60 * 1000;
/** Services whose items are a person's own writing: no verified author, no alert (held). */
const AUTHOR_REQUIRED = new Set(['blog']);

/** The canonical topic slug, or null when the value can never be a topic. */
function normalizeTopic(topic) {
    if (typeof topic !== 'string') return null;
    const t = topic.trim().toLowerCase();
    return TOPIC_RE.test(t) ? t : null;
}

/**
 * A source's topics in every shape a publisher states them: `topics` and `tags` (strings, or
 * { slug }), and News's single `topic` slug (news.story.published@1). Raw; normalised later.
 */
function topicsOf(src) {
    if (!src || typeof src !== 'object') return [];
    const out = [];
    const take = (v) => {
        if (typeof v === 'string') out.push(v);
        else if (v && typeof v === 'object' && typeof v.slug === 'string') out.push(v.slug);
    };
    for (const k of ['topics', 'tags']) if (Array.isArray(src[k])) src[k].forEach(take);
    take(src.topic);
    return [...new Set(out)].slice(0, MAX_TOPICS);
}

/** An address in one form: host lower-case, no fragment, no trailing slash, scheme-free (http = https). */
function canonicalUrl(v) {
    try {
        const u = new URL(String(v || ''));
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        const p = u.pathname.replace(/\/+$/, '') || '/';
        return `//${u.host.toLowerCase()}${p}${u.search}`;
    } catch { return null; }
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 48);

/** The item's canonical identity for alerting: its address, else (shared address or none) its source key. */
function identityOf(item) {
    const url = item && !item.urlShared ? canonicalUrl(item.url) : null;
    if (url) return `u:${sha(url)}`;
    const s = item && item.source;
    if (s && s.service && s.type && s.id != null) return `s:${sha(`${s.service}\n${s.type}\n${s.id}`)}`;
    if (item && typeof item.key === 'string' && item.key) return `s:${sha(item.key)}`;
    return null;
}

function ensureSchema(db) { /* the schema is migrations/0118-0120 (plan T2); nothing is created at runtime */ }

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

/** A topic's followers; an erased (tombstoned) account is never one, whatever rows remain. */
async function followersOf(db, topic) {
    const t = normalizeTopic(topic);
    if (!t) return [];
    const rows = await db.prepare(`SELECT f.user_id FROM topic_follows f JOIN users u ON u.id = f.user_id
        WHERE f.topic = ? AND u.deleted_at IS NULL ORDER BY f.user_id`).all(t);
    return rows.map((r) => r.user_id);
}

/** Record who wrote a source item, from a signed envelope's user actor; the first record (the creator) stays. */
async function recordAuthor(db, source, subject) {
    if (!source || !source.service || !source.type || source.id == null || !SUBJECT_RE.test(String(subject || ''))) return false;
    await db.prepare(`INSERT INTO feed_item_authors (source_service, source_type, source_id, actor_subject) VALUES (?, ?, ?, ?)
        ON CONFLICT (source_service, source_type, source_id) DO NOTHING`).run(String(source.service), String(source.type), String(source.id), String(subject));
    return true;
}

async function recordedAuthor(db, source) {
    if (!source || !source.service || !source.type || source.id == null) return null;
    const row = await db.prepare('SELECT actor_subject FROM feed_item_authors WHERE source_service = ? AND source_type = ? AND source_id = ?')
        .get(String(source.service), String(source.type), String(source.id));
    return row ? row.actor_subject : null;
}

/**
 * Alert a recorded public item's topic followers. item: { source: { service, type, id }, url,
 * urlShared?, topics?, title?, service?, visibility?, at?, authorId?, authorSubjects?,
 * authorRequired? } (`key` instead of `source` is accepted for identity). Returns { alerted,
 * topics, failed?, reason? } — alerted counts stored notifications (a recipient whose social
 * preference is off, or who blocked a verified author, stores none and is not counted); failed
 * counts recipients whose creation threw (their claim was released and the item's topics stay
 * pending for the next sighting).
 */
async function alertTopicItem({ db, notifications, item, now = Date.now() }) {
    if (!item || item.visibility !== 'public') return { alerted: 0, topics: [], reason: 'not-public' };
    const topics = [...new Set((Array.isArray(item.topics) ? item.topics : []).map(normalizeTopic).filter(Boolean))].slice(0, MAX_TOPICS);
    if (!topics.length) return { alerted: 0, topics, reason: 'no-topics' };
    const key = identityOf(item);
    if (!key) return { alerted: 0, topics, reason: 'no-item-key' };
    const at = item.at != null ? Date.parse(String(item.at)) : NaN;
    if (Number.isFinite(at) && now - at > FRESH_MS) return { alerted: 0, topics, reason: 'stale' };

    // Verified authors: the caller's, plus the one recorded for this source item (scheduled publishes).
    const authorSubjects = new Set((Array.isArray(item.authorSubjects) ? item.authorSubjects : [item.authorSubject])
        .filter((s) => typeof s === 'string' && SUBJECT_RE.test(s)));
    const recorded = await recordedAuthor(db, item.source);
    if (recorded) authorSubjects.add(recorded);
    const required = item.authorRequired === true || AUTHOR_REQUIRED.has(String(item.source && item.source.service || item.service || ''));
    const authorIds = new Set();
    if (item.authorId != null && Number.isInteger(Number(item.authorId))) authorIds.add(Number(item.authorId));
    if (required && !authorSubjects.size && !authorIds.size) return { alerted: 0, topics, reason: 'author-unverified' };
    for (const s of authorSubjects) {
        const row = await db.prepare('SELECT id FROM users WHERE subject_id = ?').get(s);
        if (row) authorIds.add(Number(row.id));
    }
    const subjects = [...authorSubjects];

    const done = new Set((await db.prepare('SELECT topic FROM topic_alert_done WHERE item_key = ?').all(key)).map((r) => r.topic));
    const pending = topics.filter((t) => !done.has(t));
    if (!pending.length) return { alerted: 0, topics, reason: 'done' };

    const byUser = new Map(); // userId -> first matched topic (item order)
    for (const topic of pending) {
        for (const userId of await followersOf(db, topic)) {
            if (authorIds.has(Number(userId))) continue;
            if (!byUser.has(userId)) byUser.set(userId, topic);
        }
    }
    let alerted = 0;
    let failed = 0;
    for (const [userId, topic] of byUser) {
        if (!await claimAlert(db, userId, key)) continue; // already alerted: replay, another topic, another collector
        let created;
        try {
            // A second verified author (creator and publisher differ): the recipient's block of either suppresses.
            let blocked = false;
            for (const s of subjects.slice(1)) {
                if (typeof notifications.fromBlockedActor === 'function' && await notifications.fromBlockedActor({ user_id: userId, actor_subject: s })) { blocked = true; break; }
            }
            created = blocked ? null : await notifications.create({
                user_id: userId,
                type: 'TOPIC_NEW',
                category: 'social',
                title: `New on ${topic}`,
                message: item.title ? String(item.title).slice(0, 200) : `Something new on ${topic}`,
                url: item.url || null,
                service: item.service || (item.source && item.source.service) || null,
                // Block checks only (create() never stores or returns actor_subject).
                ...(subjects.length ? { actor_subject: subjects[0] } : {}),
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
    if (!failed) {
        for (const t of pending) {
            await db.prepare('INSERT INTO topic_alert_done (item_key, topic) VALUES (?, ?) ON CONFLICT (item_key, topic) DO NOTHING').run(key, t);
        }
    }
    return { alerted, topics, ...(failed ? { failed } : {}) };
}

module.exports = {
    ensureSchema, normalizeTopic, topicsOf, canonicalUrl, identityOf, followTopic, unfollowTopic, listTopics, followersOf,
    recordAuthor, recordedAuthor, alertTopicItem, claimAlert, FRESH_MS,
};
