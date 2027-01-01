'use strict';

// ═══════════════════════════════════════════════════════════════
// Notification Service — Server-side notification management
// Creates, stores, queries, and cleans up notifications.
// Also handles cross-service push via internal API.
// ═══════════════════════════════════════════════════════════════

const { v4: uuidv4 } = require('uuid');
const { TYPES, PRIORITY, EMAIL_ELIGIBLE_CATEGORIES, EMAIL_DEFAULT_TYPES } = require('openvibe-shared/notifications');
const tabs = require('./tabs');
const contracts = require('openvibe-contracts');
const eventRelay = require('../developer/event-relay');
const { inQuiet, parseTime, validTimeZone, rowToConfig, configToView } = require('./quiet-hours');
const { DIGEST_PERIODS } = require('./digest');
const emailLimits = require('./email-limits');

// Staff and platform notices: never hidden by a block.
const BLOCK_EXEMPT_CATEGORIES = new Set(['moderation', 'system', 'admin']);
// One page of the email queue's pending read (getPendingEmails).
const EMAIL_PAGE = 200;

/** A validation failure the routes answer 400 to. */
/** The default expiry instant for a type that carries expiryDays: that many days from
 *  now, in the rows' datetime format. Restored (03:27): the keyed upsert called this
 *  helper without it ever being defined, so any upsert carrying an explicit expires_at
 *  threw instead of storing. */
function expiryFor(days) {
    return new Date(Date.now() + Number(days) * 86400000).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

/** Normalize a caller-supplied expiry to the rows' format (05:46): 'YYYY-MM-DD HH:MM:SS' UTC.
 *  Cleanup compares expires_at as TEXT against datetime('now'), and an ISO 'T…Z' value sorts
 *  after every same-day space-separated cutoff ('T' > ' '), lingering until tomorrow. Both
 *  write paths (upsert, resolve, create) go through here; unparseable values pass through. */
function normalizeExpires(v) {
    if (v == null) return null;
    let text = String(v).trim();
    if (!text) return null;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(text)) text = `${text.replace(' ', 'T')}Z`;
    const time = new Date(text).getTime();
    if (Number.isNaN(time)) return String(v);
    return new Date(time).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

function badRequest(message) {
    const err = new Error(message);
    err.status = 400;
    err.code = 'notification.invalid';
    return err;
}

// A category's channel switches and what a first write stores for the ones the request does not name.
// email and push take null too: no explicit choice (email follows shouldEmail()'s defaults, push is on).
const PREF_CHANNELS = [['enabled', false], ['sound', false], ['toasts', false], ['email', true], ['push', true]];
const PREF_DEFAULTS = { enabled: 1, sound: 1, toasts: 1, email: null, digest: null, push: null, digest_tz: null };

/**
 * One channel switch from a request: true/false (also 1/0 and their strings) or, where allowed, null. Anything
 * else is refused, never read as truthy: the string "false" used to turn a channel ON. null on enabled, sound or
 * toasts keeps its old meaning (off).
 */
function channelValue(name, v, nullable) {
    if (v === null) return nullable ? null : 0;
    if (v === true || v === 1 || v === '1' || v === 'true') return 1;
    if (v === false || v === 0 || v === '0' || v === 'false') return 0;
    throw badRequest(`${name} must be true or false${nullable ? ' (or null for the default)' : ''}`);
}

/**
 * network.notification.created (Contracts 0.61.0; ADR-005 amendment 2, roadmap WS-E task 3): every stored
 * notification is announced to its person over OpenVibe.Events, so the notification badge on any site
 * updates without polling. The envelope goes into network_event_outbox in the transaction that stores the
 * notification (relayed by server/developer/event-relay.js): both exist or neither. Subject the recipient,
 * visibility subject (Events streams it to that person only), actor system:network (never the sender: a
 * subject event reaches its actor too). The payload is what a badge needs, never what it shows: no title,
 * message, link or sender. Guests and accounts without a usr_ subject get no event.
 */
const NOTIFICATION_EVENT = 'network.notification.created';
// A keyed notification's per-recipient key (the upsert contract's pattern): stream-no-sound:kim.
const KEY_RE = /^[a-z0-9][a-z0-9:._-]{0,127}$/;
const SEVERITIES = new Set(['info', 'warning', 'error']);
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PRIORITIES = new Set(['low', 'normal', 'high', 'critical']);
// Checked against its contract once the installed openvibe-contracts knows it (0.61.0+).
const knowsNotificationEvent = (() => { try { return !!contracts.resolve(`${NOTIFICATION_EVENT}@1`); } catch { return false; } })();

class NotificationService {
    constructor(db) {
        this.db = db;
        this._prepareStatements();
    }

    _prepareStatements() {
        const db = this.db;

        this._insertNotif = db.prepare(`
            INSERT INTO notifications (id, user_id, type, category, priority, title, message, icon,
                sender_id, sender_name, sender_avatar, service, url, rich_content, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        this._getById = db.prepare('SELECT * FROM notifications WHERE id = ?');
        this._getByKey = db.prepare('SELECT * FROM notifications WHERE user_id = ? AND service = ? AND notif_key = ?');
        // Mute identity is scoped to the alert's service (a key mute recorded under 'live' does not
        // silence 'chat' reusing the key string); a TYPE mute recorded with no service ('') is the
        // person's global "never this kind", so it covers every service.
        this._muteGet = db.prepare("SELECT 1 AS muted FROM notification_mutes WHERE user_id = ? AND ((service = ? AND kind = 'key' AND target = ?) OR (kind = 'type' AND target = ? AND (service = ? OR service = '')))");
        this._muteAdd = db.prepare("INSERT INTO notification_mutes (user_id, service, target, kind) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, service, target, kind) DO NOTHING");
        this._muteDel = db.prepare('DELETE FROM notification_mutes WHERE user_id = ? AND service = ? AND target = ? AND kind = ?');
        this._listMutes = db.prepare('SELECT service, target, kind, created_at FROM notification_mutes WHERE user_id = ? ORDER BY created_at DESC');

        this._getForUser = db.prepare(`
            SELECT * FROM notifications
            WHERE user_id = ? AND is_dismissed = 0
            ORDER BY created_at DESC
            LIMIT ? OFFSET ?
        `);

        this._getUnreadForUser = db.prepare(`
            SELECT * FROM notifications
            WHERE user_id = ? AND is_read = 0 AND is_dismissed = 0
            ORDER BY created_at DESC
            LIMIT ? OFFSET ?
        `);

        this._getByCategory = db.prepare(`
            SELECT * FROM notifications
            WHERE user_id = ? AND category = ? AND is_dismissed = 0
            ORDER BY created_at DESC
            LIMIT ? OFFSET ?
        `);

        this._unreadCount = db.prepare(`
            SELECT COUNT(*) as count FROM notifications
            WHERE user_id = ? AND is_read = 0 AND is_dismissed = 0
        `);

        this._unreadCountByKind = db.prepare(`
            SELECT category, type, COUNT(*) as count FROM notifications
            WHERE user_id = ? AND is_read = 0 AND is_dismissed = 0
            GROUP BY category, type
        `);

        this._unreadCountByCategory = db.prepare(`
            SELECT category, COUNT(*) as count FROM notifications
            WHERE user_id = ? AND is_read = 0 AND is_dismissed = 0
            GROUP BY category
        `);

        this._markRead = db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?');
        this._markAllRead = db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0');
        this._markReadByCategory = db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND category = ? AND is_read = 0');
        this._markReadByType = db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND type = ? AND is_read = 0');
        this._markReadByTypeAndUrl = db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND type = ? AND url LIKE ? AND is_read = 0');
        this._dismiss = db.prepare('UPDATE notifications SET is_dismissed = 1 WHERE id = ? AND user_id = ?');
        this._dismissAll = db.prepare('UPDATE notifications SET is_dismissed = 1 WHERE user_id = ?');
        this._markEmailed = db.prepare('UPDATE notifications SET is_emailed = 1 WHERE id = ?');
        // Give up on an email only while the account still has the address that could not be mailed: one changed
        // while the send was out keeps the notice for the next pass, which mails the new address.
        this._giveUpEmail = db.prepare(`UPDATE notifications SET is_emailed = 1 WHERE id = ? AND is_emailed = 0
            AND EXISTS (SELECT 1 FROM users u WHERE u.id = notifications.user_id AND u.email = ?)`);

        this._deleteExpired = db.prepare("DELETE FROM notifications WHERE expires_at IS NOT NULL AND expires_at < datetime('now')");
        // Keyed rows age by last activity (01:40): a frequently refreshed alert's creation
        // date would let cleanup delete it under its owner and push it again as new.
        this._deleteOld = db.prepare("DELETE FROM notifications WHERE COALESCE(CASE WHEN notif_key IS NOT NULL THEN last_at END, created_at) < datetime('now', ?)");

        this._getPrefs = db.prepare('SELECT * FROM notification_preferences WHERE user_id = ?');
        this._getPrefByCategory = db.prepare('SELECT * FROM notification_preferences WHERE user_id = ? AND category = ?');
        this._deletePrefs = db.prepare('DELETE FROM notification_preferences WHERE user_id = ? AND category = ?');

        this._getQuietHours = db.prepare('SELECT * FROM notification_quiet_hours WHERE user_id = ?');
        this._upsertQuietHours = db.prepare(`
            INSERT INTO notification_quiet_hours (user_id, enabled, start_min, end_min, tz, updated_at)
            VALUES (?, ?, ?, ?, ?, ov_now())
            ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled, start_min = excluded.start_min,
                end_min = excluded.end_min, tz = excluded.tz, updated_at = ov_now()
        `);

        // The pending read, one page at a time, critical first. The queue pages on past rows it may not send yet (quiet
        // hours, a daily cap): a full page of one person's held rows must not keep everyone else's email waiting. The
        // order has a tie-break on id so the next page starts exactly after the last row of this one.
        const pendingEmails = (after) => `
            SELECT n.*, u.email, u.username, u.display_name, u.email_verified, u.email_bounced_at FROM notifications n
            JOIN users u ON u.id = n.user_id
            WHERE n.is_emailed = 0 AND n.is_dismissed = 0
            AND u.email IS NOT NULL AND u.email != ''
            -- Notifications waiting for a digest are the digest job's (runDigests): left in this queue they would fill
            -- its 200 slots and starve everyone else's emails.
            AND (n.priority = 'critical' OR NOT EXISTS (
                SELECT 1 FROM notification_preferences p
                WHERE p.user_id = n.user_id AND p.category = n.category AND p.digest IN ('hourly', 'daily', 'weekly')))
            ${after}
            -- Critical first: a full page of normal rows held for quiet hours must not keep a critical email waiting.
            ORDER BY CASE WHEN n.priority = 'critical' THEN 0 ELSE 1 END, n.created_at ASC, n.id ASC
            LIMIT ${EMAIL_PAGE}
        `;
        this._getPendingEmails = db.prepare(pendingEmails(''));
        this._getPendingEmailsAfter = db.prepare(pendingEmails(
            "AND (CASE WHEN n.priority = 'critical' THEN 0 ELSE 1 END, n.created_at, n.id) > (?, ?, ?)"));
        this._pendingEmailNow = db.prepare(`
            SELECT n.is_emailed, n.is_dismissed, u.email, u.username, u.display_name, u.email_verified, u.email_bounced_at
              FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.id = ?
        `);
        // Dedupe: an unread go-live from the same streamer within the hour means the viewer
        // already has the alert — reconnects/restarts must not stack ten of them.
        this._recentFromSender = db.prepare(`
            SELECT id FROM notifications
            WHERE user_id = ? AND type = ? AND sender_id = ?
              AND created_at > datetime('now', '-60 minutes')
            LIMIT 1
        `);
        this._recentEmailFromSender = db.prepare(`
            SELECT 1 FROM email_delivery_log l JOIN notifications n ON n.id = l.notification_id
            WHERE n.user_id = ? AND n.type = ? AND n.sender_id = ? AND l.status = 'sent'
              AND l.created_at > datetime('now', '-60 minutes')
            LIMIT 1
        `);
        this._emailsSentToUserToday = db.prepare(`
            SELECT COUNT(*) AS c FROM email_delivery_log WHERE user_id = ? AND status = 'sent' AND created_at > datetime('now', '-1 day')
        `);
        this._emailsSentToday = db.prepare(`
            SELECT COUNT(*) AS c FROM email_delivery_log WHERE status = 'sent' AND created_at > datetime('now', '-1 day')
        `);

        // Platform blocks (server/identity/blocks.js): the recipient blocked the actor, named by subject or
        // by Network user id (sender_id).
        require('../identity/blocks').ensureSchema(db);
        this._blockedActorSubject = db.prepare(`
            SELECT 1 FROM user_blocks b JOIN users r ON r.subject_id = b.blocker_subject
            WHERE r.id = ? AND b.blocked_subject = ? AND b.active = 1 LIMIT 1
        `);
        this._blockedActorId = db.prepare(`
            SELECT 1 FROM user_blocks b JOIN users r ON r.subject_id = b.blocker_subject JOIN users s ON s.subject_id = b.blocked_subject
            WHERE r.id = ? AND s.id = ? AND b.active = 1 LIMIT 1
        `);
        this._recipient = db.prepare('SELECT subject_id, is_anon FROM users WHERE id = ?');

        this._newestForUser = db.prepare(`
            SELECT * FROM notifications
            WHERE user_id = ? AND is_dismissed = 0
            ORDER BY created_at DESC
            LIMIT 1
        `);
    }

    // ─── Create ────────────────────────────────────────────────

    /**
     * Create a notification. Returns the created notification object.
     * @param {Object} data - { user_id, type, title, message, sender_id, sender_name, sender_avatar, service, url, rich_content, expires_at }
     */
    async create(data, { securityNotice = false, noEmail = false } = {}) {
        const db = this.db;
        const typeDef = TYPES[data.type] || {};
        const id = uuidv4();
        const category = data.category || typeDef.category || 'system';
        const priority = data.priority || typeDef.priority || PRIORITY.NORMAL;
        const icon = data.icon || typeDef.icon || '🔔';
        const title = data.title || typeDef.title || 'Notification';

        // Check user's preferences — skip if disabled
        const pref = await this._getPrefByCategory.get(data.user_id, category);
        // The second argument is service-owned, never a public notification field.
        if (pref && !pref.enabled && !securityNotice) return null;
        // Nothing from a person the recipient blocked (platform blocks, WS-E task 5). A block never hides a
        // staff action: moderation, system and admin notices are always created.
        if (!BLOCK_EXEMPT_CATEGORIES.has(category) && await this.fromBlockedActor(data)) return null;
        // Go-live and follow dedupe (see _recentFromSender): one an hour per sender, so following again after an
        // unfollow does not notify again.
        if ((data.type === 'STREAM_LIVE' || data.type === 'FOLLOW') && data.sender_id != null) {
            try { if (await this._recentFromSender.get(data.user_id, data.type, data.sender_id)) return null; } catch { /* */ }
        }

        const richContent = data.rich_content ? JSON.stringify(data.rich_content) : null;
        const createdAt = new Date().toISOString();

        // The notification and its network.notification.created event: one transaction.
        let announced = false;
        await db.tx(async () => {
            await this._insertNotif.run(
                id, data.user_id, data.type || 'GENERIC', category, priority,
                title, data.message || null, icon,
                data.sender_id || null, data.sender_name || null, data.sender_avatar || null,
                data.service || null, data.url || null, richContent,
                normalizeExpires(data.expires_at || null),
            );
            // A bell-only notice (noEmail, service-owned like securityNotice) is written as emailed: no queue pass,
            // digest or email preference ever mails it.
            if (noEmail) await this._markEmailed.run(id);
            announced = await this._announce({ id, userId: data.user_id, type: data.type, category, priority, service: data.service, createdAt });
        });
        // Wake the relay after the commit (the outbox row committed with the notification).
        if (announced) {
            const wake = () => eventRelay.outboxFor(this.db)?.kick();
            if (securityNotice) db.afterCommit(wake);
            else wake();
        }

        // Fire browser push notification (async, non-blocking); `silent` keeps it to the bell. The category's
        // push channel and quiet hours decide (pushHeld), read now and again by sendPush right before it sends:
        // `pref` above was read before the insert, and a "push off" saved since then must hold this push.
        if (!data.silent) {
            await this._pushOnceCommitted(data.user_id, category, priority, { title, message: data.message, icon, url: data.url, type: data.type });
        }

        return { id, user_id: data.user_id, type: data.type, category, priority, title, message: data.message, icon, service: data.service, url: data.url, rich_content: data.rich_content, is_read: 0, created_at: createdAt };
    }

    /**
     * The browser push for a notification just written, sent only once its row is committed. Called inside a
     * caller's open transaction (createBulk, an Events delivery), it waits for that commit: a rollback or a
     * restart before it sends nothing, so a redelivered event pushes nobody twice and nobody is pushed for a
     * notice that never reaches the bell. Outside one, the row is committed already and it goes now. The
     * held() check runs at that moment, and again inside sendPush.
     */
    async _pushOnceCommitted(userId, category, priority, payload) {
        const held = () => this.pushHeld(userId, category, priority);
        const send = async () => {
            if (await held()) return;
            try {
                require('../push/push-service').sendPush(userId, payload, { held }).catch(() => {});
            } catch (_) { /* push module not available */ }
        };
        if (typeof this.db.inTransaction === 'function' && this.db.inTransaction()) {
            this.db.afterCommit(() => send().catch(() => {}));
            return;
        }
        await send();
    }

    /**
     * Queue network.notification.created for a notification just inserted (inside its transaction).
     * Returns whether an event was queued. A recipient without a usr_ subject (a guest, an account not yet
     * given one) gets none; an envelope that would not match its contract is skipped with a warning rather
     * than losing the notification (the badge's polling still finds it).
     */
    async _announce({ id, userId, type, category, priority, service, createdAt }) {
        const r = await this._recipient.get(userId);
        if (!r || r.is_anon || !SUBJECT_RE.test(String(r.subject_id || ''))) return false;
        const payload = {
            notification_id: String(id),
            type: /^[A-Z][A-Z0-9_]{1,63}$/.test(String(type || '')) ? String(type) : 'GENERIC',
            category: /^[a-z][a-z0-9_]{1,31}$/.test(String(category || '')) ? String(category) : 'system',
            priority: PRIORITIES.has(priority) ? priority : 'normal',
            service: /^[a-z][a-z0-9-]{1,39}$/.test(String(service || '')) ? String(service) : null,
            created_at: createdAt,
            unread_count: (await this._unreadCount.get(userId))?.count || 0,
        };
        const ms = Date.parse(createdAt) || Date.now();
        const env = {
            event_id: contracts.ids.newId('event', ms), event_type: NOTIFICATION_EVENT, version: 1, source: 'network',
            actor: { type: 'system', id: 'network' }, timestamp: createdAt, visibility: 'subject', priority: 'low',
            subject: { type: 'user', id: r.subject_id }, payload,
        };
        const v = contracts.validate('events.event-envelope@1', env);
        const pv = knowsNotificationEvent ? contracts.validate(`${NOTIFICATION_EVENT}@1`, payload) : { valid: true };
        if (!v.valid || !pv.valid) {
            console.warn(`[Notifications] ${NOTIFICATION_EVENT} not queued for notification ${id}: ${JSON.stringify((v.errors || []).concat(pv.errors || [])).slice(0, 200)}`);
            return false;
        }
        await eventRelay.writerFor(this.db).enqueue(this.db, env);
        return true;
    }

    /**
     * Whether the recipient (data.user_id) blocked the notification's actor: data.actor_subject (a usr_
     * subject; null = no known person) when given, else data.sender_id as a Network user id.
     */
    async fromBlockedActor(data) {
        try {
            if (Object.prototype.hasOwnProperty.call(data, 'actor_subject')) {
                return /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(data.actor_subject || '')) && !!await this._blockedActorSubject.get(data.user_id, data.actor_subject);
            }
            const sender = Number(data.sender_id);
            return Number.isInteger(sender) && sender > 0 && Number(data.user_id) !== sender && !!await this._blockedActorId.get(data.user_id, sender);
        } catch { return false; }
    }

    // ─── Keyed upsert / resolve / mute (M28) ───────────────────────────────────

    /** The recipient muted this key under this service (or this type): upserts skip, resolves land. */
    async isMuted(userId, service, key, type) {
        return !!(await this._muteGet.get(userId, String(service || ''), key || '', type || '', String(service || '')));
    }

    async mute(userId, { key = null, type = null, service = '' } = {}) {
        if (key) { if (!KEY_RE.test(key)) throw badRequest('key is invalid'); const svc = String(service || ''); if (!svc) throw badRequest('a keyed mute needs its service'); await this._muteAdd.run(userId, svc, key, 'key'); return { key, kind: 'key', service: svc }; }
        if (type) { const svc = String(service || ''); await this._muteAdd.run(userId, svc, String(type), 'type'); return { type: String(type), kind: 'type', service: svc }; }
        throw badRequest('mute needs a key or a type');
    }

    async unmute(userId, { key = null, type = null, service = '' } = {}) {
        if (key) { const svc = String(service || ''); if (!svc) throw badRequest('a keyed unmute needs its service'); await this._muteDel.run(userId, svc, key, 'key'); return { key, kind: 'key', service: svc }; }
        if (type) { const svc = String(service || ''); await this._muteDel.run(userId, svc, String(type), 'type'); return { type: String(type), kind: 'type', service: svc }; }
        throw badRequest('unmute needs a key or a type');
    }

    async listMutes(userId) {
        return await this._listMutes.all(userId);
    }

    /**
     * Upsert one keyed notification for its recipient (network.notification-upsert-request@1): the
     * same (user, key) is the same row. First sighting inserts (count 1, first_at = last_at, the
     * one browser push); later sightings update in place (count+1, last_at moves, fields refresh,
     * read/dismissed reset so it re-surfaces once) and announce for the badge without re-pushing.
     * state 'resolved' marks it resolved and read; a later active upsert reactivates it. A muted
     * key/type skips entirely ({ muted: true }); a disabled category or blocked actor is create()'s
     * null. Returns { notification, created } or { muted: true } or null.
     */
    async upsert(data) {
        const db = this.db;
        if (!data || !KEY_RE.test(String(data.key || ''))) throw badRequest('key is required and must match [a-z0-9][a-z0-9:._-]{0,127}');
        const key = String(data.key);
        // The row identity is (recipient, AUTHENTICATED service namespace, key): the internal routes
        // force data.service to the token's own namespace, so one service can never reach another's row.
        const service = String(data.service || '');
        if (!service) throw badRequest('service namespace is required (the authenticated caller, e.g. live)');
        const userId = data.user_id;
        const type = data.type || 'GENERIC';
        const typeDef = TYPES[type] || {};
        const category = data.category || typeDef.category || 'system';
        const now = new Date().toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
        const pref = await this._getPrefByCategory.get(userId, category);
        if (pref && !pref.enabled) return null;
        if (!BLOCK_EXEMPT_CATEGORIES.has(category) && await this.fromBlockedActor({ ...data, user_id: userId })) return null;
        if (await this.isMuted(userId, service, key, type)) return { muted: true };

        const severity = data.severity != null ? String(data.severity) : null;
        if (severity != null && !SEVERITIES.has(severity)) throw badRequest("severity must be 'info', 'warning' or 'error'");
        // Never slice serialized JSON (03:48): a cut actions payload decodes to
        // nothing on read and silently drops every button. Oversize is refused
        // before writing; the route answers the same 400 bad_request.
        let actions = null;
        if (data.actions != null) {
            actions = JSON.stringify(data.actions);
            if (actions.length > 4000) throw badRequest('actions is too large');
        }
        const resolved = data.state === 'resolved';
        const id = uuidv4();
        const priority = data.priority || typeDef.priority || 'normal';
        const icon = data.icon || typeDef.icon || null;
        const title = (data.title || typeDef.title || 'Notification').slice(0, 200);
        const expires = data.expires_at ? normalizeExpires(data.expires_at) : (typeDef.expiryDays ? expiryFor(typeDef.expiryDays) : null);

        // Atomic first sighting (M28 review): the INSERT itself decides creation against the
        // (user_id, service, notif_key) unique index — simultaneous first sightings cannot both
        // insert, and the loser falls through to the in-place update below instead of dropping
        // its sighting on a unique violation.
        const inserted = await db.tx(async () => {
            const row = await db.prepare(`INSERT INTO notifications
                (id, user_id, type, category, priority, title, message, icon, sender_id, sender_name, sender_avatar, service, url, rich_content, is_read, is_dismissed, expires_at, created_at, notif_key, count, first_at, last_at, state, severity, actions, resolved_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (user_id, service, notif_key) WHERE notif_key IS NOT NULL DO NOTHING RETURNING *`)
                .get(id, userId, type, category, priority, title, data.message || null, icon,
                    data.sender_id || null, data.sender_name || null, data.sender_avatar || null,
                    service, data.url || null, data.rich_content ? JSON.stringify(data.rich_content) : null,
                    resolved ? 1 : 0, 0, expires, now, key, now, now, resolved ? 'resolved' : 'active', severity, actions, resolved ? now : null);
            if (!row) return null;
            await this._announce({ id: row.id, userId: row.user_id, type: row.type, category: row.category, priority: row.priority, service: row.service, createdAt: new Date().toISOString() });
            return row;
        });
        if (inserted) {
            eventRelay.outboxFor(db)?.kick();
            // Browser push only on first creation, under the same channel and quiet-hours rule as create():
            // updates move the badge, they never re-push (M28).
            // The channel is read at dispatch, not from `pref` above (read before the insert).
            if (!resolved && !data.silent) {
                await this._pushOnceCommitted(userId, category, priority, { title, message: data.message, icon, url: data.url, type });
            }
            return { notification: this._decorate(inserted), created: true };
        }

        // The row already exists (or a concurrent first sighting just created it): update in place.
        const existing = await this._getByKey.get(userId, service, key);
        if (!existing) return null;
        const sets = ['count = count + 1', 'last_at = ?', 'is_read = ?', 'is_dismissed = 0'];
        const args = [now, resolved ? 1 : 0];
        const put = (col, v, slice) => { if (v !== undefined) { sets.push(`${col} = ?`); args.push(slice ? String(v).slice(0, slice) : v); } };
        put('title', data.title, 200); put('message', data.message); put('icon', data.icon);
        put('url', data.url); put('priority', data.priority); put('category', data.category, 50);
        if (data.severity !== undefined) { sets.push('severity = ?'); args.push(severity); }
        if (data.actions !== undefined) { sets.push('actions = ?'); args.push(actions); }
        if (data.expires_at !== undefined) { sets.push('expires_at = ?'); args.push(normalizeExpires(data.expires_at)); }
        else if (!resolved) {
            // Reactivation drops the resolution fade-out deadline (01:40), decided
            // ATOMICALLY in the UPDATE (02:08): `existing` was read before this write,
            // so a resolve landing between that read and here would leave the row
            // active under the resolver's old expiry. The CASE reads the row's state
            // as the UPDATE sees it: resolved rows take the fresh expiry, active
            // rows keep theirs.
            sets.push("expires_at = CASE WHEN state = 'resolved' THEN ? ELSE expires_at END"); args.push(expires);
        }
        if (data.rich_content !== undefined) { sets.push('rich_content = ?'); args.push(JSON.stringify(data.rich_content)); }
        if (resolved) { sets.push("state = 'resolved'", 'resolved_at = ?'); args.push(now); }
        else { sets.push("state = 'active'", 'resolved_at = NULL'); }
        args.push(existing.id);
        await db.tx(async () => {
            await db.prepare(`UPDATE notifications SET ${sets.join(', ')} WHERE id = ?`).run(...args);
            const row = await this._getById.get(existing.id);
            if (row) await this._announce({ id: row.id, userId: row.user_id, type: row.type, category: row.category, priority: row.priority, service: row.service, createdAt: new Date().toISOString() });
        });
        eventRelay.outboxFor(db)?.kick();
        // A cleanup that removed the row under this sighting is a null, never a throw (01:40).
        const freshRow = await this._getById.get(existing.id);
        if (!freshRow) return null;
        return { notification: this._decorate(freshRow), created: false };
    }

    /**
     * Resolve one keyed notification: shown resolved and read, fading out at expires_at when the
     * caller sets one (the row's own expiry then deletes it like any other). Null when no such row.
     */
    async resolve(userId, service, key, { expires_at = null } = {}) {
        if (!service) throw badRequest('service namespace is required (the authenticated caller, e.g. live)');
        const existing = await this._getByKey.get(userId, String(service), String(key || ''));
        if (!existing) return null;
        const now = new Date().toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
        const sets = ["state = 'resolved'", 'resolved_at = ?', 'last_at = ?', 'is_read = 1'];
        const args = [now, now];
        if (expires_at !== undefined && expires_at !== null) { sets.push('expires_at = ?'); args.push(normalizeExpires(expires_at)); }
        args.push(existing.id);
        await this.db.tx(async () => {
            await this.db.prepare(`UPDATE notifications SET ${sets.join(', ')} WHERE id = ?`).run(...args);
            const row = await this._getById.get(existing.id);
            if (row) await this._announce({ id: row.id, userId: row.user_id, type: row.type, category: row.category, priority: row.priority, service: row.service, createdAt: new Date().toISOString() });
        });
        eventRelay.outboxFor(this.db)?.kick();
        const freshRow = await this._getById.get(existing.id);
        return freshRow ? this._decorate(freshRow) : null;
    }

    /**
     * Bulk-create notifications for multiple users (e.g., broadcast).
     */
    async createBulk(userIds, data) {
        const db = this.db;
        const results = [];
        await db.tx(async () => {
            for (const uid of userIds) {
                const notif = await this.create({ ...data, user_id: uid });
                if (notif) results.push(notif);
            }
        });
        return results;
    }

    // ─── Read ──────────────────────────────────────────────────

    /** Row decoration for API answers: JSON fields parsed, the upsert key under its contract name. */
    _decorate(n) {
        if (!n) return n;
        if (n.rich_content) { try { n.rich_content = JSON.parse(n.rich_content); } catch { n.rich_content = null; } }
        if (n.actions) { try { n.actions = JSON.parse(n.actions); } catch { n.actions = null; } }
        if (n.notif_key != null) n.key = n.notif_key;
        return n;
    }

    async getById(id) {
        return this._decorate(await this._getById.get(id));
    }

    /**
     * List notifications with composable filters. Returns { notifications, has_more, total }.
     *  - category + unreadOnly combine (they used to be either/or)
     *  - q: case-insensitive substring over title/message/sender_name
     *  - since: ISO timestamp, only rows created after it (toasts)
     * Fetches limit+1 so the client knows whether another page exists.
     */
    async getForUser(userId, { limit = 50, offset = 0, category = null, unreadOnly = false, readOnly = false, q = null, since = null, type = null, tab = null } = {}) {
        const where = ['user_id = ?', 'is_dismissed = 0'];
        const params = [userId];
        const inTab = tabs.tabWhere(tab);
        if (inTab) { where.push(inTab.sql); params.push(...inTab.params); }
        if (category) { where.push('category = ?'); params.push(category); }
        if (type) { where.push('type = ?'); params.push(type); }
        if (unreadOnly) where.push('is_read = 0');
        else if (readOnly) where.push('is_read = 1');
        if (since) { where.push('created_at > ?'); params.push(String(since).replace('T', ' ').replace(/Z$/, '').slice(0, 19)); }
        if (q) {
            const like = `%${String(q).replace(/[%_\\]/g, c => '\\' + c).slice(0, 80)}%`;
            where.push("(title LIKE ? ESCAPE '\\' OR message LIKE ? ESCAPE '\\' OR sender_name LIKE ? ESCAPE '\\')");
            params.push(like, like, like);
        }
        const sql = `SELECT * FROM notifications WHERE ${where.join(' AND ')} ORDER BY COALESCE(last_at, created_at) DESC, created_at DESC, seq DESC LIMIT ? OFFSET ?`;
        const rows = await this.db.prepare(sql).all(...params, limit + 1, offset);
        const has_more = rows.length > limit;
        if (has_more) rows.length = limit;
        const total = (await this.db.prepare(`SELECT COUNT(*) AS c FROM notifications WHERE ${where.join(' AND ')}`).get(...params))?.c || 0;
        // Defensive: a single corrupt row must never 500 the whole dropdown (_decorate never throws).
        const notifications = rows.map(n => this._decorate(n));
        return { notifications, has_more, total };
    }

    async markReadMany(ids, userId) {
        const db = this.db;
        if (!Array.isArray(ids) || !ids.length) return 0;
        const stmt = this.db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ? AND is_read = 0');
        let n = 0;
        const tx = db.txFn(async () => { for (const id of ids.slice(0, 500)) n += (await stmt.run(String(id), userId)).changes; });
        await tx();
        return n;
    }

    async getUnreadCount(userId) {
        return (await this._unreadCount.get(userId))?.count || 0;
    }

    /** Unread counts for the bell's tabs: { all, mentions, live, alerts, system, agents }. */
    async getUnreadByTab(userId) {
        return tabs.countsByTab(await this._unreadCountByKind.all(userId));
    }

    async getUnreadByCategory(userId) {
        return await this._unreadCountByCategory.all(userId);
    }

    async getNewest(userId) {
        return this._decorate(await this._newestForUser.get(userId));
    }

    // ─── Update ────────────────────────────────────────────────

    /** Edit one of a user's notifications in place (an operator alert that resolves or fires again). */
    async revise(id, userId, { title, message, icon, is_read: isRead, rich_content: richContent } = {}) {
        const sets = []; const args = [];
        if (title != null) { sets.push('title = ?'); args.push(String(title).slice(0, 200)); }
        if (message != null) { sets.push('message = ?'); args.push(String(message)); }
        if (icon != null) { sets.push('icon = ?'); args.push(String(icon)); }
        if (richContent != null) { sets.push('rich_content = ?'); args.push(JSON.stringify(richContent)); }
        if (isRead != null) { sets.push('is_read = ?'); args.push(isRead ? 1 : 0); }
        if (!sets.length) return false;
        const r = await this.db.prepare(`UPDATE notifications SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(...args, id, userId);
        return r.changes > 0;
    }

    async markRead(id, userId) {
        return (await this._markRead.run(id, userId)).changes > 0;
    }

    async markAllRead(userId, category = null) {
        if (category) return (await this._markReadByCategory.run(userId, category)).changes;
        return (await this._markAllRead.run(userId)).changes;
    }

    async dismiss(id, userId) {
        return (await this._dismiss.run(id, userId)).changes > 0;
    }

    async dismissAll(userId) {
        return (await this._dismissAll.run(userId)).changes;
    }

    async markReadByType(userId, type, urlPattern = null) {
        if (urlPattern) return (await this._markReadByTypeAndUrl.run(userId, type, urlPattern)).changes;
        return (await this._markReadByType.run(userId, type)).changes;
    }

    async markEmailed(id) {
        return (await this._markEmailed.run(id)).changes > 0;
    }

    /** End a notice's email because `address` cannot be mailed, only if it is still the account's address. */
    async giveUpEmail(id, address) {
        return (await this._giveUpEmail.run(id, address)).changes > 0;
    }

    // ─── Preferences ──────────────────────────────────────────

    async getPreferences(userId) {
        return (await this._getPrefs.all(userId)).map((pref) => ({ ...pref, digest: pref.digest || 'off' }));
    }

    /**
     * Whether a browser push for this category is held back, read from the database each time it is asked (at
     * dispatch, never a row read earlier). The person's own "push off" for the category always holds it (the
     * bell still has the notice, as an explicit "email off" does for mail); otherwise quiet hours hold it,
     * except a critical notice, which breaks through. A choice or a quiet window that cannot be read holds the
     * push (the bell has it), as the email queue holds that mail.
     */
    async pushHeld(userId, category, priority) {
        let pref;
        try { pref = await this._getPrefByCategory.get(userId, category); } catch { return true; }
        if (pref && pref.push != null && Number(pref.push) === 0) return true;
        if (priority === PRIORITY.CRITICAL) return false;
        try { return await this.inQuietHours(userId); } catch { return true; /* unreadable: hold, never "no window" */ }
    }

    /**
     * Save the channels a request names, and only those: one statement, no read first. Two edits of one
     * category at the same moment (push off from one tab, email on from another) each keep their own choice;
     * a read-modify-write of the whole row let the later one put back the earlier one's old value.
     */
    async setPreference(userId, category, updates = {}) {
        const set = {};
        for (const [col, nullable] of PREF_CHANNELS) {
            if (updates[col] !== undefined) set[col] = channelValue(col, updates[col], nullable);
        }
        if (updates.digest !== undefined) {
            if (updates.digest === null || updates.digest === 'off') { set.digest = null; set.digest_tz = null; }
            else if (DIGEST_PERIODS.has(updates.digest)) set.digest = updates.digest;
            else throw badRequest("digest must be 'off', 'hourly', 'daily' or 'weekly'");
            // The zone a daily or weekly digest reads 08:00 in unless quiet hours are on: sent with the choice (the
            // page sends the device's zone). An "off" forgets it; a choice without one keeps the zone saved.
            if (set.digest && updates.tz !== undefined) {
                if (updates.tz !== null && !validTimeZone(updates.tz)) throw badRequest("tz must be an IANA time zone");
                set.digest_tz = updates.tz;
            }
        }
        const cols = Object.keys(set);   // names from PREF_CHANNELS/digest only, never from the request
        const row = { ...PREF_DEFAULTS, ...set };
        // A digest chosen without a zone (a /my tab loaded before 0152, a device whose Intl gives none) keeps the
        // row's own zone, else takes the person's: the one their other digests already read 08:00 in. Without this a
        // new category's digest came at 08:00 UTC (midnight in Los Angeles) beside one that comes at 08:00 there.
        const inherit = !!set.digest && set.digest_tz === undefined;
        const assigns = cols.map((c) => `${c} = excluded.${c}`);
        if (inherit) assigns.push('digest_tz = COALESCE(notification_preferences.digest_tz, excluded.digest_tz)');
        const upsert = () => this.db.prepare(`
            INSERT INTO notification_preferences (user_id, category, enabled, sound, toasts, email, digest, push, digest_tz)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${inherit
                ? `(SELECT z.digest_tz FROM notification_preferences z
                     WHERE z.user_id = ? AND z.digest IS NOT NULL AND z.digest_tz IS NOT NULL ORDER BY z.category LIMIT 1)`
                : '?'})
            ON CONFLICT(user_id, category) DO ${assigns.length ? `UPDATE SET ${assigns.join(', ')}` : 'NOTHING'}
        `).run(userId, category, row.enabled, row.sound, row.toasts, row.email, row.digest, row.push, inherit ? userId : row.digest_tz);
        if (typeof set.digest_tz !== 'string') { await upsert(); return; }
        // The zone is the person's, not the category's: the latest one sent becomes the zone of every category they
        // digest, so the digest's hour does not depend on which category holds the oldest notice. Only that column.
        await this.db.tx(async () => {
            await upsert();
            await this.db.prepare('UPDATE notification_preferences SET digest_tz = ? WHERE user_id = ? AND category <> ? AND digest IS NOT NULL')
                .run(set.digest_tz, userId, category);
        });
    }

    /**
     * Give a zone to the daily and weekly digests chosen before 0152 (or on a device that sent none), so their 08:00
     * stops being UTC. Fill only: one statement that writes a row only while it is still daily or weekly and still
     * has no zone, so a late or repeated call, a digest turned off meanwhile, or a zone chosen meanwhile is left as it
     * is. A row takes the person's own zone when another digest already has one (one person, one zone), else `tz`.
     * Returns how many rows it filled.
     */
    async fillDigestZone(userId, tz) {
        if (typeof tz !== 'string' || !validTimeZone(tz)) throw badRequest('tz must be an IANA time zone');
        const result = await this.db.prepare(`
            UPDATE notification_preferences SET digest_tz = COALESCE(
                (SELECT z.digest_tz FROM notification_preferences z
                  WHERE z.user_id = ? AND z.digest IS NOT NULL AND z.digest_tz IS NOT NULL ORDER BY z.category LIMIT 1), ?)
             WHERE user_id = ? AND digest IN ('daily', 'weekly') AND digest_tz IS NULL
        `).run(userId, tz, userId);
        return result.changes || 0;
    }

    async resetPreference(userId, category) {
        await this._deletePrefs.run(userId, category);
    }

    // ─── Quiet Hours ─────────────────────────────────────────

    /** The API shape { enabled, start: 'HH:MM', end: 'HH:MM', tz }, with the 22:00–07:00 UTC default. */
    async getQuietHours(userId) {
        return configToView(rowToConfig(await this._getQuietHours.get(userId)));
    }

    /** The numeric config inQuiet() reads (also gives the digest its zone when quiet hours are off). */
    async getQuietHoursConfig(userId) {
        return rowToConfig(await this._getQuietHours.get(userId));
    }

    async inQuietHours(userId, at = Date.now()) {
        return inQuiet(await this.getQuietHoursConfig(userId), at);
    }

    async setQuietHours(userId, { enabled, start, end, tz } = {}) {
        const row = await this._getQuietHours.get(userId);
        const current = rowToConfig(row);
        const startMin = start === undefined ? current.start_min : parseTime(start);
        const endMin = end === undefined ? current.end_min : parseTime(end);
        if (startMin === null) throw badRequest("start must be a time 'HH:MM'");
        if (endMin === null) throw badRequest("end must be a time 'HH:MM'");
        const zone = tz === undefined ? current.tz : tz;
        if (!validTimeZone(zone)) throw badRequest("tz must be an IANA time zone");
        const on = enabled === undefined ? (row ? current.enabled : true) : !(enabled === false || Number(enabled) === 0);
        await this._upsertQuietHours.run(userId, on ? 1 : 0, startMin, endMin, zone);
        return await this.getQuietHours(userId);
    }

    // ─── Email Queue ──────────────────────────────────────────

    /**\n     * Get notifications that should be emailed.\n     * Now checks ALL un-emailed notifications (not just critical),\n     * because shouldEmail() will filter by user preference.\n     */
    async getPendingEmails(after = null) {
        if (!after) return await this._getPendingEmails.all();
        // The page after `after` (the last row of the previous page), in the same order.
        return await this._getPendingEmailsAfter.all(after.priority === 'critical' ? 0 : 1, after.created_at, after.id);
    }

    /**
     * One pending email's notice and address as they are now (the queue read its list at the start of the run and
     * sends one after another): null when the notice is gone, mailed, dismissed, or the account has no address.
     */
    async pendingEmailNow(id) {
        const row = await this._pendingEmailNow.get(id);
        if (!row || Number(row.is_emailed) || Number(row.is_dismissed) || !row.email) return null;
        return row;
    }

    /**
     * Check if a notification should trigger an email.
     * Priority: user's per-category email preference > built-in rules.
     * Built-in: CRITICAL + system/moderation/admin always email.
     * User opt-in: any category the user explicitly enabled email for.
     */
    async shouldEmail(notification) {
        const pref = await this._getPrefByCategory.get(notification.user_id, notification.category);
        // If user disabled the whole category, no email
        if (pref && !pref.enabled) return false;
        // A digested category waits for its summary; critical still emails at once.
        if (pref && DIGEST_PERIODS.has(pref.digest) && notification.priority !== PRIORITY.CRITICAL) return false;
        // LOW priority never emails
        if (notification.priority === PRIORITY.LOW) return false;
        const critical = notification.priority === PRIORITY.CRITICAL && EMAIL_ELIGIBLE_CATEGORIES.has(notification.category);
        // Deliverability gate: a bouncing address never gets mail; an UNVERIFIED address
        // only gets critical security/moderation mail (password changed, ban) — never
        // opt-in style alerts, so nobody can point our sender at a stranger's inbox.
        if (notification.email_bounced_at) return false;
        if (!notification.email_verified && !critical) return false;
        // Explicit per-category choice wins (email column: NULL = no choice made).
        if (pref && pref.email != null) return !!pref.email;
        // Defaults: go-live alerts email unless turned off; critical eligible categories email.
        if (EMAIL_DEFAULT_TYPES.has(notification.type)) return true;
        return critical;
    }

    /** Whether this notification belongs to a digest category (critical never waits for the digest). */
    async isDigest(notification) {
        if (notification.priority === PRIORITY.CRITICAL) return false;
        const pref = await this._getPrefByCategory.get(notification.user_id, notification.category);
        return !!(pref && Number(pref.enabled) !== 0 && DIGEST_PERIODS.has(pref.digest));
    }

    /**
     * Whether a notice's email must not go because of a block either way between its recipient and its sender, read
     * now: a go-live written before the block and held (quiet hours, caps, a slow queue) is checked again right before
     * its email. Staff notices (moderation, system, admin) are never stopped by a block. Throws when the blocks cannot
     * be read: the caller holds the email for a later pass, never "no block".
     */
    async emailBlocked(notification) {
        return (await this.emailBlockedIds([notification])).has(String(notification.id));
    }

    /**
     * The ids (as strings) of the notices among `notifications` whose email must not go because of a block either way
     * between each one's recipient and sender, all read in one query, so a digest's items are checked at one moment
     * (one item at a time left a block made between two lookups unseen). The same exemptions as emailBlocked; throws
     * when the blocks cannot be read.
     */
    async emailBlockedIds(notifications) {
        const list = [...(notifications || [])];
        // The pair a block between would stop, or null: a staff notice, no sender, or one's own.
        const pairOf = (n) => {
            if (!n || BLOCK_EXEMPT_CATEGORIES.has(n.category)) return null;
            const sender = Number(n.sender_id);
            const recipient = Number(n.user_id);
            if (!Number.isSafeInteger(sender) || sender <= 0 || !Number.isSafeInteger(recipient) || sender === recipient) return null;
            return [recipient, sender];
        };
        const pairs = new Map();
        for (const n of list) {
            const pair = pairOf(n);
            if (pair) pairs.set(pair.join(':'), pair);
        }
        const blocked = new Set();
        if (!pairs.size) return blocked;
        const found = new Set((await this._blocksEitherWay([...pairs.values()])).map((r) => `${Number(r.recipient)}:${Number(r.sender)}`));
        for (const n of list) {
            const pair = pairOf(n);
            if (pair && found.has(pair.join(':'))) blocked.add(String(n.id));
        }
        return blocked;
    }

    /** One read of the active blocks either way for [recipient, sender] Network user id pairs: [{ recipient, sender }]. */
    async _blocksEitherWay(pairs) {
        const where = pairs.map(() => '(r.id = ? AND s.id = ?)').join(' OR ');
        return this.db.prepare(`
            SELECT DISTINCT r.id AS recipient, s.id AS sender FROM users r CROSS JOIN users s
              JOIN user_blocks b ON b.active = 1
               AND ((b.blocker_subject = r.subject_id AND b.blocked_subject = s.subject_id)
                 OR (b.blocker_subject = s.subject_id AND b.blocked_subject = r.subject_id))
             WHERE ${where}
        `).all(...pairs.flat());
    }

    /**
     * The daily caps, shared by the queue and the digest: 'user-cap', 'global-cap' or null.
     *  - user cap: site_settings email_user_daily_cap (default 30)
     *  - global cap: site_settings email_daily_cap (default 2000)
     * Read through ./email-limits.js, the same reading Setup shows.
     */
    async emailCaps(userId) {
        try {
            const userCap = await emailLimits.appliedLimit(this.db, 'email_user_daily_cap');
            if (((await this._emailsSentToUserToday.get(userId))?.c || 0) >= userCap) return 'user-cap';
            const globalCap = await emailLimits.appliedLimit(this.db, 'email_daily_cap');
            if (((await this._emailsSentToday.get())?.c || 0) >= globalCap) return 'global-cap';
        } catch { /* guards are best-effort */ }
        return null;
    }

    /**
     * Abuse/cost guards evaluated right before a send. Returns a reason string to skip, or null.
     *  - stale: a go-live alert older than 2h is useless in an inbox
     *  - dup: same streamer already emailed this user within the hour
     *  - user cap / global cap (see emailCaps)
     */
    async emailGuard(notification) {
        try {
            if (notification.type === 'STREAM_LIVE') {
                const ageMs = Date.now() - new Date(String(notification.created_at).replace(' ', 'T') + 'Z').getTime();
                if (ageMs > 2 * 3600 * 1000) return 'stale';
                if (notification.sender_id != null && await this._recentEmailFromSender.get(notification.user_id, 'STREAM_LIVE', notification.sender_id)) return 'dup';
            }
            return await this.emailCaps(notification.user_id);
        } catch { /* guards are best-effort */ }
        return null;
    }

    // ─── Cleanup ──────────────────────────────────────────────

    async cleanExpired() {
        return (await this._deleteExpired.run()).changes;
    }

    async cleanOld(days = 90) {
        return (await this._deleteOld.run(`-${days} days`)).changes;
    }

    /**
     * Run periodic maintenance (call from setInterval in main server).
     */
    async maintenance() {
        const expired = await this.cleanExpired();
        const maxAge = await this.db.getSetting?.('notification_max_age_days') || 90;
        const old = await this.cleanOld(maxAge);
        if (expired + old > 0) {
            console.log(`[Notifications] Cleaned ${expired} expired + ${old} old notifications`);
        }
        // Topic alerts' once-per-item claims, done topics and retries (topic-alerts.js sweep): kept only while they can
        // still decide a notice, so the ledgers do not grow without bound.
        const swept = await require('./topic-alerts').sweep(this.db);
        if (swept.claims + swept.done + swept.retries + swept.days > 0) {
            console.log(`[Notifications] Topic alerts: forgot ${swept.claims} claim(s), ${swept.done} done topic(s), ${swept.retries} retry(ies), ${swept.days} daily count(s)`);
        }
    }
}

module.exports = { NotificationService, NOTIFICATION_EVENT, EMAIL_PAGE };
