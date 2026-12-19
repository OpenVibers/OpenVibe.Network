'use strict';
/**
 * Topic feed alerts (media brain item 164): opt-in follows per topic, read on demand.
 *
 * A topic is a slug (`robotics`, `go-live`: 2–40 lower-case letters, digits and single hyphens). An
 * alert matches a public feed item when every word of the topic appears as a whole word in the
 * item's title, kind or site. Only `visibility = 'public'` rows scanned after the person's own
 * cursor are read; body text is never selected, test accounts are skipped like the public feed,
 * and the answer carries only the topic, the item's id/kind/site/title/url/picture/time. A
 * subscription row holds the topic, the push flag and the cursor — never an item, an author or
 * another person's follow. Reading alerts advances the cursor atomically per subscription; when
 * the answer limit is reached mid-scan the cursor stops at the last delivered item so the next
 * read continues there rather than skipping anything.
 *
 * The module is pure SQL over Network's own database (server/feed/topic-alerts.js) and names no
 * outside host: openvibe-sdk/data-rights scan finds nothing to register (asserted in the test).
 */
const TOPIC_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const MAX_SUBSCRIPTIONS = 40;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_SCAN = 200;
const TITLE_MAX = 200;
const URL_MAX = 500;

class TopicAlertError extends Error {
    constructor(status, code, detail) { super(detail); this.status = status; this.code = code; }
}

/** A topic slug from user input (spaces/underscores become hyphens), or null when malformed. */
function normalizeTopic(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    if (s.length > 40) return null;
    return TOPIC_RE.test(s) ? s : null;
}

const tokensOf = (text) => String(text == null ? '' : text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** True when the item is public and every word of the topic appears in its title, kind or site. */
function matchesTopic(item, topic) {
    if (!item || item.visibility === 'followers') return false;
    if (item.visibility != null && item.visibility !== 'public') return false;
    const slug = normalizeTopic(topic);
    if (!slug) return false;
    const words = slug.split('-').filter(Boolean);
    if (!words.length) return false;
    const hay = new Set(tokensOf([item.kind, item.site, item.site_name, item.title].filter(Boolean).join(' ')));
    return words.every((w) => hay.has(w));
}

/** The public fields an alert may carry: no body text, no actor, no counts. */
function slimItem(row) {
    let at = null;
    if (row.occurred_at != null) {
        const d = row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at);
        if (Number.isFinite(d.getTime())) at = d.toISOString();
    }
    return {
        id: Number(row.id), kind: String(row.kind || '').slice(0, 40), site: String(row.site || '').slice(0, 40),
        site_name: String(row.site_name || row.site || '').slice(0, 60), title: String(row.title || '').slice(0, TITLE_MAX),
        url: String(row.url || '').slice(0, URL_MAX), picture: row.picture_url ? String(row.picture_url).slice(0, URL_MAX) : null, at,
    };
}

const subsView = (rows) => rows.map((r) => ({ topic: r.topic, notify_push: !!r.notify_push, last_item_id: Number(r.last_item_id) || 0 }));

async function listSubscriptions(db, subject) {
    if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(subject || ''))) return [];
    const rows = await db.prepare("SELECT topic, notify_push, last_item_id FROM feed_topic_alerts WHERE subject_id = ? AND active = 1 ORDER BY created_at ASC, topic ASC").all(subject);
    return subsView(rows);
}

async function subscribe(db, subject, rawTopic, { notifyPush = true, at = null } = {}) {
    if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(subject || ''))) throw new TopicAlertError(403, 'feed.topic_sign_in', 'sign in with an account to follow a topic');
    const topic = normalizeTopic(rawTopic);
    if (!topic) throw new TopicAlertError(400, 'feed.topic_invalid', 'topic must be 2–40 letters, digits or hyphens');
    return await db.tx(async () => {
        const when = at || (await db.prepare('SELECT ov_now_iso() AS now').get()).now;
        const prev = await db.prepare('SELECT active, notify_push, last_item_id FROM feed_topic_alerts WHERE subject_id = ? AND topic = ?').get(subject, topic);
        const push = notifyPush === undefined ? (prev ? !!prev.notify_push : true) : !!notifyPush;
        if (prev && prev.active) {
            if (!!prev.notify_push !== push) {
                await db.prepare('UPDATE feed_topic_alerts SET notify_push = ?, updated_at = ? WHERE subject_id = ? AND topic = ?').run(push ? 1 : 0, when, subject, topic);
            }
            return { created: false, subscription: { topic, notify_push: push, last_item_id: Number(prev.last_item_id) || 0 } };
        }
        const n = Number((await db.prepare('SELECT COUNT(*) AS n FROM feed_topic_alerts WHERE subject_id = ? AND active = 1').get(subject)).n) || 0;
        if (n >= MAX_SUBSCRIPTIONS) throw new TopicAlertError(409, 'feed.topic_limit', `at most ${MAX_SUBSCRIPTIONS} topic alerts`);
        // Start from now: a new follow hears about items posted after it, never the archive.
        const start = Number((await db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM feed_items WHERE visibility = 'public'").get()).id) || 0;
        if (prev) {
            await db.prepare('UPDATE feed_topic_alerts SET active = 1, notify_push = ?, last_item_id = ?, updated_at = ? WHERE subject_id = ? AND topic = ?').run(push ? 1 : 0, start, when, subject, topic);
        } else {
            await db.prepare('INSERT INTO feed_topic_alerts (subject_id, topic, active, notify_push, last_item_id, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?)').run(subject, topic, push ? 1 : 0, start, when, when);
        }
        return { created: true, subscription: { topic, notify_push: push, last_item_id: start } };
    });
}

async function unsubscribe(db, subject, rawTopic, { at = null } = {}) {
    if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(subject || ''))) throw new TopicAlertError(403, 'feed.topic_sign_in', 'sign in with an account to follow a topic');
    const topic = normalizeTopic(rawTopic);
    if (!topic) throw new TopicAlertError(400, 'feed.topic_invalid', 'topic must be 2–40 letters, digits or hyphens');
    const when = at || (await db.prepare('SELECT ov_now_iso() AS now').get()).now;
    const out = await db.prepare('UPDATE feed_topic_alerts SET active = 0, updated_at = ? WHERE subject_id = ? AND topic = ? AND active = 1').run(when, subject, topic);
    const changed = Number(out && (out.changes ?? out.rowCount ?? 0)) > 0;
    return { topic, active: false, changed };
}

/**
 * The caller's newest matching public items since each subscription's cursor.
 * → { alerts: [{ topic, item }], subscriptions: [{ topic, notify_push, last_item_id }] }
 * Newest alert first; at most `limit` (1..50). Cursors advance only over rows actually scanned.
 */
async function readAlerts(db, subject, { limit = DEFAULT_LIMIT, scanLimit = MAX_SCAN } = {}) {
    if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(subject || ''))) throw new TopicAlertError(403, 'feed.topic_sign_in', 'sign in to read your topic alerts');
    const cap = Math.min(Math.max(parseInt(limit, 10) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const scan = Math.min(Math.max(parseInt(scanLimit, 10) || MAX_SCAN, 1), MAX_SCAN);
    return await db.tx(async () => {
        const subs = await db.prepare("SELECT topic, notify_push, last_item_id FROM feed_topic_alerts WHERE subject_id = ? AND active = 1 ORDER BY created_at ASC, topic ASC").all(subject);
        if (!subs.length) return { alerts: [], subscriptions: [] };
        const minCursor = Math.min(...subs.map((s) => Number(s.last_item_id) || 0));
        const rows = await db.prepare(`SELECT id, kind, site, site_name, title, url, picture_url, occurred_at
            FROM feed_items i
            WHERE i.id > ? AND i.visibility = 'public'
              AND (i.actor_subject IS NULL OR NOT EXISTS (SELECT 1 FROM users u WHERE u.subject_id = i.actor_subject AND COALESCE(u.is_test, 0) = 1))
            ORDER BY i.id ASC LIMIT ?`).all(minCursor, scan);
        const alerts = [];
        let left = cap;
        const maxId = rows.length ? Number(rows[rows.length - 1].id) : minCursor;
        const out = subsView(subs);
        if (rows.length) {
            const when = (await db.prepare('SELECT ov_now_iso() AS now').get()).now;
            for (const view of out) {
                let cursor = view.last_item_id;
                let stopped = false;
                const mine = rows.filter((r) => Number(r.id) > cursor && matchesTopic(r, view.topic));
                for (const r of mine) {
                    if (left <= 0) { stopped = true; break; }
                    alerts.push({ topic: view.topic, item: slimItem(r) });
                    cursor = Number(r.id);
                    left--;
                }
                if (!stopped) cursor = Math.max(cursor, maxId);
                if (cursor !== view.last_item_id) {
                    await db.prepare('UPDATE feed_topic_alerts SET last_item_id = ?, updated_at = ? WHERE subject_id = ? AND topic = ?').run(cursor, when, subject, view.topic);
                    view.last_item_id = cursor;
                }
                if (stopped) break;
            }
        }
        alerts.sort((a, b) => b.item.id - a.item.id);
        return { alerts, subscriptions: out };
    });
}

module.exports = { normalizeTopic, matchesTopic, slimItem, listSubscriptions, subscribe, unsubscribe, readAlerts, TopicAlertError, MAX_SUBSCRIPTIONS, MAX_LIMIT, MAX_SCAN };
