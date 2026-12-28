'use strict';
/**
 * OpenVibe.Events → notifications: POST /internal/events, the endpoint of Network's Events
 * subscriptions (consumer `network`, created by scripts/subscribe-events.js).
 *
 *   deals.watch.matched     a Deals watch (keyword, product, price below) matched a fresh observation;
 *                           payload.recipient is the watcher's usr_ subject
 *   coupons.watch.matched   a code for a shop someone watches on Coupons was publicly listed (created
 *                           published, or approved); payload.recipient is the watcher, never the submitter
 *   trade.alert.triggered   a Trade alert rule fired (threshold crossed, filing/document seen);
 *                           event.subject { type: 'user', id } is the rule's owner
 *   live.stream.started     a Live channel went live (OpenVibe.Live server/events/stream-events.js);
 *                           payload.channel.subject is the streamer. Every follower is notified
 *                           (STREAM_LIVE, category 'stream'), plus everyone who opted into all go-lives
 *                           (stream_live_all), and the Discord live alert is sent once it has committed.
 *
 * The followers are Network's own graph (user_follows, server/identity/follows.js; ADR-030, plan T2):
 * the active ('channel', <streamer subject>) rows, read in the inbox transaction. Live is never asked.
 * The announcement window (one per
 * streamer per hour, eight a day) is kept by ./stream-live.js. This consumer is the only go-live path (compatibility
 * register C-85): Live makes no direct call, and POST /internal/events/stream-live is gone.
 * A started event older than LIVE_STARTED_MAX_AGE (30 min; a replay, or Events catching up after an
 * outage) announces nothing: the stream may be long over.
 *
 *   today.event.scheduled   a streamer scheduled a stream on OpenVibe.Today (event.subject is the streamer;
 *                           payload.event_id the tev_ id). Their followers get one STREAM_SCHEDULED notice
 *                           each (low priority: the bell, no toast), for a public or followers-only stream
 *                           starting 15 minutes to 14 days ahead, at most SCHEDULED_PER_DAY announced events
 *                           per streamer in 24 hours.
 *   today.event.updated     the stream's title or time changed (payload.seq went up): the notices people already
 *                           have show the new title and time in place, for those who may still have them (an
 *                           active account that still follows, streams not turned off, no block either way).
 *                           Dismissed notices stay as they were; read state and order stay, nobody new is told,
 *                           nothing is pushed; a repeated or late older seq changes nothing.
 *   today.event.cancelled   the stream was cancelled: those notices are cleared (dismissed), so the bell never
 *                           points at a stream that is not happening.
 *                           Network keeps each stream's latest version (today_event_states), so delivery order does
 *                           not matter: a schedule that arrives after an edit announces the edited stream under its
 *                           rules, and one that arrives (or is retried) after the cancellation announces nothing.
 *                           A schedule or an edit Today wrote more than 7 days before it arrives (the time in its
 *                           event_id) changes nothing, so it can never outlast the kept version that would have
 *                           stopped it. Each handler locks the streamer's users row first (the erasure fence): an
 *                           event that arrives after the account was erased keeps nothing and tells nobody.
 *   views.milestone         a creator's item passed 10, 100, 1,000 or 10,000 real people (OpenVibe.Media
 *                           server/views/unified.js, views.milestone@1); payload.ref.creator is the creator. One
 *                           VIEW_MILESTONE notice to them — "Your clip 'Title' passed 100 people", the title from the
 *                           item when Network has it (feed_items) else a generic phrase — linking to the item and
 *                           never naming a viewer.
 *   share.granted, share.revoked, share.transfer.*  the sharing system (design 2026-11-06): an item
 *                           was shared with a person, their access ended, or an ownership transfer was
 *                           requested or answered. They build Network's "Shared with me" list and the
 *                           share notifications (server/sharing/events.js); the payloads carry ids only.
 *   <service>.usage.recorded  a developer project's hourly usage rollup from Tools, Events or Media
 *                           (common.usage-recorded@1): kept per project and day for its dashboard
 *                           (server/developer/usage.js), never anyone's notification.
 *
 * Coupons' merchant watches arrive as coupons.watch.matched (Coupons server/domain/coupons.js
 * notifyWatchers, Contracts 0.188.0). README "Notifications from Events" has the operator steps.
 *
 * Each event becomes one inbox notification for its person through NotificationService.create(),
 * which applies their preferences: a muted category ('service') creates nothing, and email follows
 * the same per-category choice (shouldEmail). Exactly once: the openvibe-sdk inbox claims
 * (consumer, event_id) in the same PostgreSQL transaction as the notification, so a redelivery does
 * nothing and a failure rolls both back (Events retries).
 *
 * Signature: v2 only (openvibe-sdk parseDelivery with requireV2) — HMAC over "<t>.<raw body>" with t
 * within ±300 s, under NETWORK_EVENTS_SECRET (comma-separated for rotation, each 32+ characters).
 * A v1-only, stale or unsigned delivery is refused. Unset secret = 503: the route is inert until the
 * operator sets it and creates the subscriptions.
 *
 * Links: a notification links to the event's URL only when that host is one of our sites whose
 * public domain serves the service (server/frame/sites.js, via the exposure overlay; openvibe.deals
 * and openvibe.trade are open since contracts 0.125.0). The URL is also kept in
 * rich_content.context.planned_url, so a site that closes keeps the record of where it pointed.
 */
const express = require('express');
const { http, ids } = require('openvibe-contracts');
const { parseDelivery, createPgInbox } = require('openvibe-sdk/events');
const { siteForHost } = require('../frame/sites');
const streamLive = require('./stream-live');

const CONSUMER = 'network-notifications';
const INBOX_TABLE = 'network_event_inbox';
const AUDIT_TOPICS = require('../admin/moderation-audit').TOPICS;
// Sharing (design 2026-11-06): the share events build Network's "Shared with me" index
// (server/sharing/events.js); owning services send the notifications.
const SHARE_TOPICS = require('../sharing/events').TOPICS;
const USAGE_TOPICS = require('../developer/usage').TOPICS;
const { createAiActivityHandler, TOPIC: AI_ACTIVITY_TOPIC } = require('../ai-activity-consumer');
// Achievement cards (feed/achievement-contract.js): quest.completed and community.comment.created join only once the
// pinned Contracts declare Network consumes them (and define quest.completed@1); before that nothing subscribes to them.
const TOPICS = Object.freeze([...require('../feed/achievement-contract').achievementTopics(), 'deals.watch.matched', 'coupons.watch.matched', 'trade.alert.triggered', 'live.stream.started', 'live.stream.ended', 'today.event.scheduled', 'today.event.updated', 'today.event.cancelled', 'views.milestone', ...SHARE_TOPICS, ...AUDIT_TOPICS, ...USAGE_TOPICS, AI_ACTIVITY_TOPIC]);
const LIVE_STARTED_MAX_AGE_MS = 30 * 60 * 1000;
const SCHEDULED_PER_DAY = 3;
const SCHEDULE_AHEAD_MIN_MS = 15 * 60 * 1000;
const SCHEDULE_AHEAD_MAX_MS = 14 * 24 * 60 * 60 * 1000;
// A today.event.scheduled or today.event.updated that Today wrote more than 7 days ago changes nothing, however it got
// here: Today's outbox retries without end and Events redelivers, so without a bound a schedule (or an edit) could
// arrive after Network forgot the stream's later edit, go-live or cancellation, announce it or put an old time back. Its age is the time in its event_id (the ULID Today minted when it wrote the change;
// Events keeps it, and every retry carries the same one), never the envelope's timestamp, which is the send attempt.
const TODAY_SCHEDULE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// A Today stream's kept version (today_event_states) goes 30 days after its last change, once the stream is past. It
// must outlive TODAY_SCHEDULE_MAX_AGE_MS: any schedule or edit older than a kept version was written before it, so by
// the time the row goes, that event is refused by age. The 23 days between them are the margin for clock skew and delivery.
const TODAY_STATE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
if (TODAY_STATE_KEEP_MS < TODAY_SCHEDULE_MAX_AGE_MS + 7 * 24 * 60 * 60 * 1000) throw new Error('today_event_states must outlive the schedule window');
const TODAY_EVENT_RE = /^tev_[0-9A-Za-z]{10,40}$/;
const EVENT_ID_RE = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** The millisecond time in an evt_<ULID> id (its first 10 characters), or NaN. */
function eventIdTime(eventId) {
    const m = /^evt_([0-9A-HJKMNP-TV-Z]{10})[0-9A-HJKMNP-TV-Z]{16}$/.exec(String(eventId || ''));
    if (!m) return NaN;
    let t = 0;
    for (const c of m[1]) t = t * 32 + CROCKFORD.indexOf(c);
    return t;
}

/** Plain, single-line, length-capped text: no markup or control characters reach the inbox. */
function clean(v, n) {
    return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
}

/** An https URL on one of our sites (any, or only those whose domain serves the service), or null. */
function ownLink(u, { publicOnly = false } = {}) {
    let url;
    try { url = new URL(String(u || '')); } catch { return null; }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const site = siteForHost(url.hostname);
    if (!site || (publicOnly && site.status !== 'open')) return null;
    return url.toString().slice(0, 500);
}
const publicLink = (u) => ownLink(u, { publicOnly: true });

function secretsFrom(value) {
    return String(value || '').split(',').map((s) => s.trim()).filter((s) => s.length >= 32);
}

/** What each event type turns into. Returns { subject, notification } or an 'ignored:*' outcome. */
const HANDLERS = {
    'deals.watch.matched'(event) {
        if (event.source !== 'deals') return 'ignored:source';
        const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
        const title = clean(p.title, 160);
        if (!title || !p.watch_id) return 'ignored:payload';
        const obs = p.observation && typeof p.observation === 'object' ? p.observation : {};
        const price = obs.price ? `${clean(obs.price, 20)}${obs.currency ? ' ' + clean(obs.currency, 3) : ''}` : null;
        let why = '';
        if (p.kind === 'price_below' && p.max_price) why = ` (below your ${clean(p.max_price, 20)} ${clean(p.currency, 3)})`;
        else if (p.kind === 'keyword' && p.query) why = ` (matches "${clean(p.query, 80)}")`;
        return {
            subject: p.recipient,
            notification: {
                type: 'DEAL_WATCH_MATCH', category: 'service', priority: 'normal', icon: '🏷️', title: 'Deal watch matched',
                message: clean(`${title}${price ? ' at ' + price : ''}${why}`, 300),
                service: 'deals', url: publicLink(p.offer_url),
                rich_content: { service: 'deals', context: { event_id: event.event_id, watch_id: clean(p.watch_id, 64), offer_id: clean(p.offer_id, 64), kind: clean(p.kind, 20), planned_url: ownLink(p.offer_url) } },
            },
        };
    },
    'coupons.watch.matched'(event) {
        if (event.source !== 'coupons') return 'ignored:source';
        const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
        const merchant = clean(p.merchant_name, 120);
        const title = clean(p.title, 200);
        if (!merchant || !title || !p.coupon_id) return 'ignored:payload';
        const until = p.expires_at ? ` · until ${clean(p.expires_at, 10)}` : '';
        return {
            subject: p.recipient,
            notification: {
                type: 'COUPON_WATCH_MATCH', category: 'service', priority: 'normal', icon: '🎟️', title: clean(`New code for ${merchant}`, 60),
                message: clean(`${title}${until}`, 300),
                service: 'coupons', url: publicLink(p.coupon_url),
                rich_content: { service: 'coupons', context: { event_id: event.event_id, merchant_id: clean(p.merchant_id, 64), coupon_id: clean(p.coupon_id, 64), planned_url: ownLink(p.coupon_url) } },
            },
        };
    },
    'trade.alert.triggered'(event) {
        if (event.source !== 'trade') return 'ignored:source';
        const s = event.subject && typeof event.subject === 'object' ? event.subject : {};
        if (s.type !== 'user') return 'ignored:payload';
        const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
        const ins = p.instrument && typeof p.instrument === 'object' ? p.instrument : {};
        const rule = p.rule && typeof p.rule === 'object' ? p.rule : {};
        const t = p.trigger && typeof p.trigger === 'object' ? p.trigger : {};
        const symbol = clean(ins.symbol, 20);
        if (!symbol) return 'ignored:payload';
        let what;
        if (t.kind === 'observation') {
            what = `${clean(t.metric || rule.metric, 60)} is ${clean(t.value, 30)}${t.unit ? ' ' + clean(t.unit, 20) : ''}${rule.operator && rule.threshold ? ` (${clean(rule.operator, 5)} ${clean(rule.threshold, 30)})` : ''}`;
        } else if (t.kind === 'document') {
            what = `New ${clean(t.form_type, 20) || 'document'}${t.title ? ': ' + clean(t.title, 160) : ''}`;
        } else {
            return 'ignored:payload';
        }
        const disclaimer = clean(p.disclaimer, 120);
        return {
            subject: s.id,
            notification: {
                type: 'TRADE_ALERT', category: 'service', priority: 'high', icon: '📈', title: clean(`Trade alert: ${symbol}`, 60),
                message: clean(`${ins.name ? clean(ins.name, 80) + ' — ' : ''}${what}.${disclaimer ? ' ' + disclaimer : ''}`, 400),
                service: 'trade', url: publicLink(ins.url),
                rich_content: { service: 'trade', context: { event_id: event.event_id, rule_id: clean(rule.id, 64), delivery_id: clean(p.delivery_id, 64), trigger: clean(t.kind, 20), planned_url: ownLink(ins.url) } },
            },
        };
    },
};

/** "Fri, Oct 30, 8:00 PM PDT" in the event's own zone (UTC when the zone is unknown). */
function whenText(iso, tz) {
    const d = new Date(iso);
    const fmt = (zone) => new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(d);
    try { return fmt(tz || 'UTC'); } catch { return fmt('UTC'); }
}

/** The facts of a today.event.scheduled envelope, or an 'ignored:*' outcome. No I/O. */
function todayScheduled(event, { now }) {
    if (event.source !== 'today') return 'ignored:source';
    const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
    const subject = event.subject && event.subject.type === 'user' ? event.subject.id : null;
    if (!ids.isSubjectId('user', subject)) return 'ignored:subject';
    if (!TODAY_EVENT_RE.test(String(p.event_id || ''))) return 'ignored:payload';
    if (p.kind !== 'stream') return 'ignored:kind';
    if (p.status !== 'scheduled') return 'ignored:status';
    if (!['public', 'followers'].includes(p.visibility)) return 'ignored:visibility';
    const starts = Date.parse(p.starts_at || '');
    if (!Number.isFinite(starts)) return 'ignored:payload';
    if (starts - now < SCHEDULE_AHEAD_MIN_MS) return 'ignored:too_soon';
    if (starts - now > SCHEDULE_AHEAD_MAX_MS) return 'ignored:too_far';
    return {
        subject, eventId: String(p.event_id), title: clean(p.title, 120) || 'A stream', channel: clean(p.channel, 40) || null,
        startsAt: new Date(starts).toISOString(), when: whenText(starts, clean(p.tz, 64)), seq: Number.isSafeInteger(p.seq) && p.seq >= 0 ? p.seq : 0,
        url: ownLink(`https://openvibe.today/e/${p.event_id}`) || null,
    };
}

/** The facts of a live.stream.started envelope, or an 'ignored:*' outcome. No I/O. */
function liveStarted(event, { now, maxAgeMs }) {
    if (event.source !== 'live') return 'ignored:source';
    const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
    if (p.redacted === true) return 'ignored:redacted';
    const streamId = typeof p.stream_id === 'number' || /^\d{1,15}$/.test(String(p.stream_id)) ? Number(p.stream_id) : NaN;
    if (!Number.isSafeInteger(streamId) || streamId <= 0) return 'ignored:payload';
    const ch = p.channel && typeof p.channel === 'object' ? p.channel : {};
    const subject = ch.subject && typeof ch.subject === 'object' && ch.subject.type === 'user' ? ch.subject.id : null;
    if (!ids.isSubjectId('user', subject)) return 'ignored:channel';
    const username = clean(ch.username, 40);
    if (!username) return 'ignored:payload';
    const started = Date.parse(p.started_at || event.occurred_at || '');
    if (Number.isFinite(started) && now - started > maxAgeMs) return 'ignored:stale';
    return {
        streamId, subject, username, displayName: clean(ch.display_name, 60) || username,
        title: clean(p.title, 200) || null, protocol: clean(p.protocol, 20) || null,
        url: require('./stream-live').canonicalChannelUrl(publicLink(ch.url), username),
    };
}

/**
 * @param {object} o
 * @param {object} o.db service database handle
 * @param {{ create(data: object): object|null }} o.notifications  NotificationService
 * @param {string|string[]} o.secrets  NETWORK_EVENTS_SECRET (comma list) or an array
 * @param {() => ({ sendLiveAlert(streamer: object, stream: object): Promise<object> }|null)} [o.discord]
 * @param {{ record(event: object): string }} [o.projectUsage]  ../developer/usage.js createProjectUsage()
 * @param {{ apply(event: object): Promise<{outcome: string, detail?: object}> }} [o.sharing]  ../sharing/events.js
 */
async function createEventsConsumer({ db, notifications, secrets, discord = () => null, moderationAudit = null, projectUsage = null, sharing = null, aiActivity = null, aiActivityEnabled = false, liveStartedMaxAgeMs = LIVE_STARTED_MAX_AGE_MS, now = () => Date.now(), log = console,
    liveUrl = (require('../config').services && require('../config').services.live && require('../config').services.live.internalUrl) || 'http://127.0.0.1:3000',
    liveFetch = globalThis.fetch }) {
    const keys = Array.isArray(secrets) ? secrets.filter((s) => typeof s === 'string' && s.length >= 32) : secretsFrom(secrets);
    const inbox = createPgInbox(db, { table: INBOX_TABLE, now });
    // AI activity rollups (plan-ai-activity-1217): verified-public counts only, never anyone's inbox.
    // Injected in tests; in production it writes ai_activity_rollups through the store. Off unless
    // aiActivityEnabled (config.aiActivity, NETWORK_AI_ACTIVITY): while off, a delivery records nothing.
    const aiOn = aiActivityEnabled === true;
    const aiActivityHandler = aiActivity || createAiActivityHandler({
        enabled: aiOn,
        store: require('../ai-activity-rollups').createRollupStore({ db, now, enabled: aiOn }),
    });
    const userBySubject = db.prepare('SELECT id FROM users WHERE subject_id = ? AND deleted_at IS NULL AND merged_into IS NULL AND coalesce(is_anon, 0) = 0');
    const feedItemOf = db.prepare('SELECT title, url FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ? LIMIT 1');
    const streamerBySubject = db.prepare('SELECT id, username, display_name, avatar_url FROM users WHERE subject_id = ? AND deleted_at IS NULL');
    const followersOf = db.prepare("SELECT follower_subject FROM user_follows WHERE target_type = 'channel' AND target_id = ? AND active = 1");
    // Announced schedules per streamer in the last 24 hours (one notice per follower each, so distinct events).
    const scheduledToday = db.prepare(`SELECT COUNT(DISTINCT (rich_content::jsonb -> 'context' ->> 'today_event_id')) AS n FROM notifications
        WHERE type = 'STREAM_SCHEDULED' AND sender_id = ? AND created_at > ?`);
    const clearScheduled = db.prepare(`UPDATE notifications SET is_dismissed = 1
        WHERE type = 'STREAM_SCHEDULED' AND is_dismissed = 0 AND rich_content::jsonb -> 'context' ->> 'today_event_id' = ?`);
    // A streamer and a follower with a block between them, either way: no schedule notice, and no edit of one.
    const blockedEitherWay = db.prepare(`SELECT 1 AS blocked FROM user_blocks WHERE active = 1
        AND ((blocker_subject = ? AND blocked_subject = ?) OR (blocker_subject = ? AND blocked_subject = ?)) LIMIT 1`);
    // The same for a person named by Network user id (the every-go-live subscribers); one without a subject has no block.
    const blockedByIdEitherWay = db.prepare(`SELECT 1 AS blocked FROM users u JOIN user_blocks b ON b.active = 1
        AND ((b.blocker_subject = u.subject_id AND b.blocked_subject = ?) OR (b.blocker_subject = ? AND b.blocked_subject = u.subject_id))
        WHERE u.id = ? LIMIT 1`);

    // The latest version of each Today stream (migrations/0132): Events may deliver a stream's schedule after its edit or
    // its cancellation, and a failed delivery comes back later. The row keeps the highest seq and a cancellation for
    // good, and the three handlers take the stream's lock first, so a schedule and a cancellation in flight together
    // cannot both commit as if the other had not happened.
    const lockTodayEvent = db.prepare('SELECT pg_advisory_xact_lock(hashtext(?::text)) AS locked');
    // The owner fence (as Levels'): erasure locks the streamer's users rows FOR UPDATE, then deletes their
    // today_event_states and takes their name off the notices they sent. Each Today handler locks the streamer's row
    // FOR SHARE before it writes either, so a delayed event either commits first (and is erased with them) or waits
    // and then sees the tombstone, and writes nothing about an erased account.
    const fenceStreamer = db.prepare('SELECT id, username, display_name, avatar_url, deleted_at FROM users WHERE subject_id = ? FOR SHARE');
    const todayStateOf = db.prepare('SELECT * FROM today_event_states WHERE today_event_id = ?');
    const keepTodayState = db.prepare(`INSERT INTO today_event_states (today_event_id, owner_subject, seq, status, title, channel, starts_at, tz, visibility, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (today_event_id) DO UPDATE SET seq = excluded.seq, status = excluded.status, title = excluded.title, channel = excluded.channel,
            starts_at = excluded.starts_at, tz = excluded.tz, visibility = excluded.visibility, updated_at = excluded.updated_at
        WHERE today_event_states.owner_subject = excluded.owner_subject AND today_event_states.status <> 'cancelled'
            AND (excluded.seq > today_event_states.seq OR excluded.status = 'cancelled')`);
    // Also any kept row whose owner's account is erased: erasure deletes them, but an older release (a rollback) erases
    // without knowing this table, and its leftovers would otherwise stay until the stream is past (up to a year ahead).
    // Only committed tombstones match, and no handler keeps a row for one (the owner fence), so this waits on no lock.
    const pruneTodayStates = db.prepare(`DELETE FROM today_event_states s WHERE (s.updated_at < ? AND (s.starts_at IS NULL OR s.starts_at < ?))
        OR EXISTS (SELECT 1 FROM users u WHERE u.subject_id = s.owner_subject AND u.deleted_at IS NOT NULL)`);

    const todayOwner = (event) => (event.subject && event.subject.type === 'user' && ids.isSubjectId('user', event.subject.id) ? event.subject.id : null);
    const lockToday = async (id) => { await lockTodayEvent.get(`network.today-event:${id}`); };
    /** The streamer's account, locked against erasure until this transaction ends; null when it is not here or erased. */
    const fencedStreamer = async (subject) => {
        if (!ids.isSubjectId('user', subject)) return null;
        const u = await fenceStreamer.get(subject);
        return u && !u.deleted_at ? u : null;
    };
    /** Whether Today wrote this event more than TODAY_SCHEDULE_MAX_AGE_MS ago (an unreadable id counts as too old). */
    const tooOld = (event) => !(now() - eventIdTime(event.event_id) <= TODAY_SCHEDULE_MAX_AGE_MS);

    /** Keep a stream's version when it is newer than the one kept (a cancellation always wins). → whether it was kept.
     * The caller holds the owner fence (fencedStreamer) for the event's owner. */
    async function keepToday(event, p, status) {
        const owner = todayOwner(event);
        if (!owner || (p.kind != null && p.kind !== 'stream')) return false;
        const starts = Date.parse(p.starts_at || '');
        const at = now();
        const r = await keepTodayState.run(String(p.event_id), owner, Number.isSafeInteger(p.seq) && p.seq >= 0 ? p.seq : 0, status,
            clean(p.title, 120) || null, clean(p.channel, 40) || null, Number.isFinite(starts) ? new Date(starts).toISOString() : null,
            clean(p.tz, 64) || null, clean(p.visibility, 20) || null, new Date(at).toISOString());
        await pruneTodayStates.run(new Date(at - TODAY_STATE_KEEP_MS).toISOString(), new Date(at - 86400000).toISOString());
        return (r.changes || 0) > 0;
    }

    /** today.event.scheduled inside the inbox transaction: the latest version, the daily window, then one notice per follower. */
    async function todayEventScheduled(event) {
        const p0 = event.payload && typeof event.payload === 'object' ? event.payload : {};
        // Too old for the kept versions to vouch for: the stream may have moved or been cancelled since. Fail closed.
        if (event.source === 'today' && tooOld(event)) return 'ignored:expired';
        if (event.source === 'today' && TODAY_EVENT_RE.test(String(p0.event_id || ''))) {
            await lockToday(String(p0.event_id));
            const st = await todayStateOf.get(String(p0.event_id));
            if (st && st.owner_subject === todayOwner(event)) {
                if (st.status === 'cancelled') return 'ignored:cancelled';
                // An edit got here first: announce the stream as it is now, under that version's own rules.
                const seq0 = Number.isSafeInteger(p0.seq) && p0.seq >= 0 ? p0.seq : 0;
                if (Number(st.seq) > seq0) {
                    event = { ...event, payload: { ...p0, seq: Number(st.seq), status: st.status, title: st.title, channel: st.channel, starts_at: st.starts_at, tz: st.tz, visibility: st.visibility } };
                }
            }
        }
        const v = todayScheduled(event, { now: now() });
        if (typeof v === 'string') return v;
        const streamer = await fencedStreamer(v.subject);
        if (!streamer) return 'ignored:channel';
        const since = new Date(now() - 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
        const n = Number((await scheduledToday.get(streamer.id, since))?.n) || 0;
        if (n >= SCHEDULED_PER_DAY) return { outcome: 'skipped:daily_limit', detail: { announced_today: n } };
        const followers = await followersOf.all(v.subject);
        const targets = new Set();
        let unresolved = 0;
        for (const f of followers) {
            const u = await userBySubject.get(f.follower_subject);
            if (!u) { unresolved++; continue; }
            if (!await blockedEitherWay.get(f.follower_subject, v.subject, v.subject, f.follower_subject)) targets.add(u.id);
        }
        targets.delete(streamer.id);
        const name = streamer.display_name || streamer.username;
        const created = targets.size ? await notifications.createBulk([...targets], {
            type: 'STREAM_SCHEDULED', category: 'stream', priority: 'low', service: 'today',
            title: `${name} scheduled a stream`, message: `${v.title} · ${v.when}`,
            sender_id: streamer.id, sender_name: name, sender_avatar: streamer.avatar_url || null, url: v.url,
            rich_content: { service: 'today', chips: [v.when], context: { event_id: event.event_id, today_event_id: v.eventId, starts_at: v.startsAt, channel: v.channel, seq: v.seq } },
        }) : [];
        return { outcome: created.length ? 'notified' : targets.size ? 'suppressed:preference' : 'no-recipients', detail: { followers: followers.length, unresolved, targets: targets.size, notified: created.length } };
    }

    // One stream's schedule notices still in bells, and the in-place edit. Every condition sits in the UPDATE itself, so
    // it holds at the moment of writing: the row is still undismissed, its seq is older (a notice from before seq was
    // kept counts as 0), it came from this streamer, and its person is still eligible now — an active account that
    // still follows the channel, has not turned streams off, and has no block with the streamer either way. Only the
    // message and rich_content change: never is_read, is_dismissed, created_at, and nothing is pushed.
    const scheduledNoticeCount = db.prepare(`SELECT COUNT(*) AS n FROM notifications
        WHERE type = 'STREAM_SCHEDULED' AND is_dismissed = 0 AND rich_content::jsonb -> 'context' ->> 'today_event_id' = ?`);
    const editScheduled = db.prepare(`UPDATE notifications n SET message = ?,
            rich_content = jsonb_set(jsonb_set(jsonb_set(n.rich_content::jsonb, '{chips}', ?::jsonb), '{context,starts_at}', to_jsonb(?::text)), '{context,seq}', to_jsonb(?::bigint))::text
        WHERE n.type = 'STREAM_SCHEDULED' AND n.is_dismissed = 0 AND n.sender_id = ?
            AND n.rich_content::jsonb -> 'context' ->> 'today_event_id' = ?
            AND COALESCE((n.rich_content::jsonb -> 'context' ->> 'seq')::bigint, 0) < ?
            AND EXISTS (SELECT 1 FROM users r JOIN user_follows f ON f.follower_subject = r.subject_id
                WHERE r.id = n.user_id AND r.deleted_at IS NULL AND r.merged_into IS NULL AND COALESCE(r.is_anon, 0) = 0
                    AND f.target_type = 'channel' AND f.target_id = ? AND f.active = 1
                    AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.active = 1
                        AND ((b.blocker_subject = r.subject_id AND b.blocked_subject = ?) OR (b.blocker_subject = ? AND b.blocked_subject = r.subject_id))))
            AND NOT EXISTS (SELECT 1 FROM notification_preferences p WHERE p.user_id = n.user_id AND p.category = 'stream' AND COALESCE(p.enabled, 0) = 0)`);

    /**
     * today.event.updated (plan 09 ID-05): one stream is one notice per person. The new version is kept first (so a
     * schedule still on its way announces it), then a new title or time rewrites the notices already in bells of the
     * people who may still have them; read state, dismissals, order and the daily window stay, and nobody without a
     * notice gets one (no create, no push). A repeat or a late older seq is 'stale'; an edit after the cancellation
     * changes nothing. Only a still-scheduled public or followers-only stream is edited. An edit Today wrote more than
     * 7 days ago changes nothing (the kept version that would call it stale may be gone), and nothing is kept or
     * edited for an erased streamer.
     */
    async function todayEventUpdated(event) {
        if (event.source !== 'today') return 'ignored:source';
        const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
        if (!TODAY_EVENT_RE.test(String(p.event_id || '')) || !Number.isSafeInteger(p.seq) || p.seq < 1) return 'ignored:payload';
        const owner = todayOwner(event);
        if (!owner) return 'ignored:subject';
        if (tooOld(event)) return 'ignored:expired';
        const id = String(p.event_id);
        await lockToday(id);
        const streamer = await fencedStreamer(owner);
        if (!streamer) return 'ignored:channel';
        const st = await todayStateOf.get(id);
        if (st && st.owner_subject === owner && st.status === 'cancelled') return 'ignored:cancelled';
        if (st && st.owner_subject === owner && Number(st.seq) >= p.seq) return { outcome: 'stale', detail: { notices: Number((await scheduledNoticeCount.get(id))?.n) || 0, updated: 0 } };
        await keepToday(event, p, clean(p.status, 20) || 'scheduled');
        if (p.status !== 'scheduled') return 'ignored:status';
        if (!['public', 'followers'].includes(p.visibility)) return 'ignored:visibility';
        const starts = Date.parse(p.starts_at || '');
        if (!Number.isFinite(starts)) return 'ignored:payload';
        const notices = Number((await scheduledNoticeCount.get(id))?.n) || 0;
        if (!notices) return { outcome: 'no-notices', detail: { notices: 0, updated: 0 } };
        const when = whenText(starts, clean(p.tz, 64));
        const message = `${clean(p.title, 120) || 'A stream'} · ${when}`;
        const r = await editScheduled.run(message, JSON.stringify([when]), new Date(starts).toISOString(), p.seq, streamer.id, id, p.seq, owner, owner, owner);
        const updated = r.changes || 0;
        return { outcome: updated ? 'updated' : 'unchanged', detail: { notices, updated } };
    }

    /** today.event.cancelled: the cancellation is kept for good (never for an erased streamer), and the stream's
     * schedule notices leave every bell. */
    async function todayEventCancelled(event) {
        if (event.source !== 'today') return 'ignored:source';
        const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
        if (!TODAY_EVENT_RE.test(String(p.event_id || ''))) return 'ignored:payload';
        await lockToday(String(p.event_id));
        if (await fencedStreamer(todayOwner(event))) await keepToday(event, p, 'cancelled');
        const r = await clearScheduled.run(String(p.event_id));
        return { outcome: 'cleared', detail: { notices: r.changes || 0 } };
    }

    /** live.stream.started inside the inbox transaction: the announcement window, then one notification per person. */
    async function liveStreamStarted(event) {
        const v = liveStarted(event, { now: now(), maxAgeMs: liveStartedMaxAgeMs });
        if (typeof v === 'string') return v;
        const streamer = await streamerBySubject.get(v.subject);
        if (!streamer) return 'ignored:channel';   // not a Network account: nobody to announce
        await streamLive.lockStreamer(db, streamer.id);
        const claim = await streamLive.claimAnnouncement(db, {
            streamerKey: streamer.id, streamId: v.streamId, now: now(),
            verifyResume: async ({ lastBroadcast }) => streamLive.verifyPublicContinuity({
                liveUrl, fetchImpl: liveFetch, username: v.username, streamId: v.streamId, lastBroadcastId: lastBroadcast,
            }),
            verifyStream: async ({ streamId = v.streamId } = {}) => streamLive.verifyPublicStream({
                liveUrl, fetchImpl: liveFetch, username: v.username, streamId,
            }),
        });
        if (claim.skipped) {
            // A continuation verified against Live's public channel state (same broadcast chain, within the window)
            // refreshes the just-announced broadcast's notices in place even at the daily cap: no new rows, no repeat
            // push/email/Discord. Unverified starts never relabel notices, and a delayed older start never rewinds.
            if (claim.reason === 'resume' && claim.last_stream_id) {
                const since = new Date(now() - 3 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
                const rows = (await liveNoticesOf.all(streamer.id, since)).filter((r) => {
                    try {
                        const c = JSON.parse(r.rich_content || '{}').context;
                        return c && String(c.stream_id) === String(claim.last_stream_id);
                    } catch { return false; }
                });
                const name = v.displayName || streamer.display_name || streamer.username;
                let refreshed = 0;
                if (claim.ended) {
                    // The resumed part already ended before its Start was delivered: keep the ended replay, now
                    // naming the verified resumed stream, and never revive it live.
                    for (const r of rows) {
                        const f = streamLive.endedNotice(r, {
                            name: claim.ended.name || name, title: (claim.verified && claim.verified.title) || claim.ended.title || null,
                            streamId: v.streamId, endedAt: claim.ended.ended_at, durationSeconds: claim.ended.duration_seconds,
                        });
                        await endNotice.run(f.title, f.message || null, f.url, f.icon, f.rich_content, r.id);
                        refreshed++;
                    }
                } else {
                    for (const r of rows) {
                        const f = streamLive.resumedNotice(r, {
                            name, streamId: v.streamId, title: claim.verified.title, protocol: claim.verified.protocol,
                            eventId: event.event_id, url: v.url,
                        });
                        await resumeNotice.run(f.title, f.message, f.url, f.icon, f.rich_content, r.id);
                        refreshed++;
                    }
                }
                if (claim.last_id != null) await streamLive.noteAnnouncementStream(db, claim.last_id, v.streamId);
                return refreshed
                    ? { outcome: 'refreshed', detail: { stream_id: v.streamId, notices: refreshed } }
                    : { outcome: 'skipped:resume', detail: { stream_id: v.streamId } };
            }
            return { outcome: `skipped:${claim.reason}`, detail: { next_allowed_at: claim.next_allowed_at || null } };
        }
        const followers = await followersOf.all(v.subject);
        const targets = new Set();
        let unresolved = 0;
        // A block either way keeps the go-live away (bell, push and email), as for a schedule: a follow that outlived
        // a block, or a person who asked for every go-live.
        for (const f of followers) {
            const u = await userBySubject.get(f.follower_subject);
            if (!u) { unresolved++; continue; }
            if (!await blockedEitherWay.get(f.follower_subject, v.subject, v.subject, f.follower_subject)) targets.add(u.id);
        }
        for (const uid of await streamLive.allLiveSubscribers(db)) {
            if (targets.has(uid)) continue;
            if (!await blockedByIdEitherWay.get(v.subject, v.subject, uid)) targets.add(uid);
        }
        targets.delete(streamer.id);   // never tell streamers about themselves
        const notification = streamLive.streamLiveNotification({
            username: v.username, displayName: v.displayName, avatarUrl: streamer.avatar_url, senderId: streamer.id,
            stream: { id: v.streamId, title: v.title, protocol: v.protocol, event_id: event.event_id }, url: v.url,
        });
        const created = targets.size ? await notifications.createBulk([...targets], notification) : [];
        const detail = { followers: followers.length, unresolved, targets: targets.size, notified: created.length };
        const after = () => {
            const d = discord && discord();
            if (!d || typeof d.sendLiveAlert !== 'function') return;
            Promise.resolve()
                .then(() => d.sendLiveAlert({ username: v.username, display_name: v.displayName, avatar_url: streamer.avatar_url || null }, { id: v.streamId, title: v.title, protocol: v.protocol }))
                .catch((err) => log.warn(`[Events consumer] Discord live alert for ${v.username} failed:`, err.message));
        };
        return { outcome: created.length ? 'notified' : targets.size ? 'suppressed:preference' : 'no-recipients', detail, after };
    }

    // A stream's go-live notices once it ended (the owner's register #331): the streamer's STREAM_LIVE rows of the last
    // three days that name this stream. A few hundred rows at most (one per follower), each rewritten from its own
    // rich_content.
    const liveNoticesOf = db.prepare(`SELECT id, message, rich_content FROM notifications WHERE type = 'STREAM_LIVE' AND sender_id = ? AND created_at > ?`);
    const endNotice = db.prepare('UPDATE notifications SET title = ?, message = ?, url = ?, icon = ?, rich_content = ? WHERE id = ?');
    const resumeNotice = db.prepare('UPDATE notifications SET title = ?, message = ?, url = ?, icon = ?, rich_content = ? WHERE id = ?');

    /** live.stream.ended inside the inbox transaction: "X was live", opening Live's /replay/<id>. → how many changed, or why none. */
    async function liveStreamEnded(event) {
        if (event.source !== 'live') return 'ignored:source';
        const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
        const streamId = Number(p.stream_id);
        const ch = p.channel && typeof p.channel === 'object' ? p.channel : {};
        const subject = ch.subject && typeof ch.subject === 'object' && ch.subject.type === 'user' ? ch.subject.id : null;
        if (!Number.isSafeInteger(streamId) || streamId < 1 || !ids.isSubjectId('user', subject)) return 'ignored:payload';
        const streamer = await streamerBySubject.get(subject);
        if (!streamer) return 'ignored:channel';
        await streamLive.lockStreamer(db, streamer.id);
        const since = new Date(now() - 3 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
        const rows = (await liveNoticesOf.all(streamer.id, since)).filter((r) => {
            try { const c = JSON.parse(r.rich_content || '{}').context; return c && Number(c.stream_id) === streamId; } catch { return false; }
        });
        const name = clean(ch.display_name, 60) || streamer.display_name || streamer.username;
        const started = Date.parse(p.started_at || ''); const ended = Date.parse(p.ended_at || event.occurred_at || '');
        const seconds = Number(p.duration_seconds) > 0 ? Number(p.duration_seconds) : (Number.isFinite(started) && Number.isFinite(ended) && ended > started ? (ended - started) / 1000 : 0);
        const endedAt = Number.isFinite(ended) ? new Date(ended).toISOString() : null;
        const title = clean(p.title, 200) || null;
        await streamLive.noteStreamEnded(db, { streamId, streamerKey: streamer.id, name, title, endedAt, durationSeconds: seconds });
        for (const r of rows) {
            const f = streamLive.endedNotice(r, { name, streamId, endedAt, durationSeconds: seconds });
            await endNotice.run(f.title, f.message || null, f.url, f.icon, f.rich_content, r.id);
        }
        return rows.length;
    }

    const MILESTONE_NUMBERS = [10, 100, 1000, 10000];
    const MILESTONE_KINDS = { clip: 'clip', vod: 'video', video: 'video', recording: 'recording', stream: 'stream', post: 'post', article: 'article', photo: 'photo', picture: 'picture', paste: 'paste', page: 'page', thread: 'thread', comment: 'comment' };
    const MILESTONE_COUNT = new Intl.NumberFormat('en-US');

    /**
     * views.milestone inside the inbox transaction: one notice to the item's creator. The sentence is
     * "Your clip 'Title' passed 100 people" when Network has the item's title (feed_items) and a generic phrase
     * otherwise; it links to the item and never names a viewer. Returns an outcome string.
     */
    async function viewMilestone(event) {
        if (event.source !== 'media') return 'ignored:source';
        const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
        const ref = p.ref && typeof p.ref === 'object' ? p.ref : {};
        const service = String(ref.service || ''), kind = String(ref.kind || ''), id = String(ref.id || '');
        if (!/^[a-z][a-z0-9-]{1,39}$/.test(service) || !/^[a-z][a-z0-9_]{1,39}$/.test(kind) || !id || id.length > 200) return 'ignored:payload';
        const milestone = Number(p.milestone), people = Number(p.people);
        if (!MILESTONE_NUMBERS.includes(milestone) || !Number.isInteger(people) || people < milestone) return 'ignored:payload';
        const creator = String(ref.creator || '').trim();
        if (!creator || creator.length > 200) return 'ignored:payload';
        // A delayed view event cannot prove that today's holder of a handle made
        // a clip. Never direct a private creator notice using that ambiguous text.
        const user = ids.isSubjectId('user', creator) ? await userBySubject.get(creator) : null;
        if (!user) return 'ignored:recipient';
        const item = await feedItemOf.get(service, kind, id);
        const title = item ? clean(item.title, 160) : '';
        const noun = MILESTONE_KINDS[kind] || 'item';
        const count = MILESTONE_COUNT.format(milestone);
        const sentence = clean(title ? `Your ${noun} '${title}' passed ${count} people` : `Your ${noun} passed ${count} people`, 300);
        const link = item && item.url ? publicLink(item.url) : null;
        const fallback = !link && service === 'media'
            ? (kind === 'clip' ? ownLink(`https://openvibe.video/c/${encodeURIComponent(id)}`)
                : (kind === 'vod' || kind === 'recording') ? ownLink(`https://openvibe.video/v/${encodeURIComponent(id)}`) : null)
            : null;
        const url = link || fallback;
        const created = await notifications.create({
            user_id: user.id, type: 'VIEW_MILESTONE', category: 'service', priority: 'normal', icon: '🎉',
            title: sentence, message: null, service, url,
            rich_content: { service, context: { event_id: event.event_id, ref: { service, kind, id }, people, milestone, planned_url: url } },
        });
        return created ? 'notified' : 'suppressed:preference';
    }

    /** Apply one envelope. Returns { duplicate, outcome, detail }. Throws only on a storage failure. */
    async function apply(event) {
        let after = null;
        const r = await inbox.once(CONSUMER, event.event_id, async () => {
            if (event.event_type === 'quest.completed' && TOPICS.includes('quest.completed')) {
                const feed = require('../feed/events');
                return await feed.apply(db, feed.eventToItems(event)) ? 'updated:achievement' : 'ignored:achievement';
            }
            if (event.event_type === 'community.comment.created' && TOPICS.includes('community.comment.created')) return require('./achievement-replies').achievementReply(db, notifications, event);
            // Staff actions go to the moderation audit log (ADR-022), never to anyone's inbox.
            if (AUDIT_TOPICS.includes(event.event_type)) return moderationAudit ? moderationAudit.record(event) : 'ignored:audit_off';
            // Developer projects' usage rollups go to their dashboards (WS-N task 4), never to an inbox.
            if (USAGE_TOPICS.includes(event.event_type)) return projectUsage ? projectUsage.record(event) : 'ignored:usage_off';
            if (event.event_type === AI_ACTIVITY_TOPIC) return aiActivityHandler(event);
            // Creator analytics (WS-E task 6): each ended stream's totals, counts only; then its go-live notices open the replay.
            if (event.event_type === 'live.stream.ended') {
                const analytics = await require('../analytics/creators').record(db, event);
                const notices = await liveStreamEnded(event);
                return { outcome: analytics, detail: { notices } };
            }
            // View milestones (Task 9, 12-16): a creator's item passed a milestone in real people; never names a viewer.
            if (event.event_type === 'views.milestone') return await viewMilestone(event);
            if (event.event_type === 'today.event.scheduled' || event.event_type === 'today.event.updated' || event.event_type === 'today.event.cancelled') {
                const out = event.event_type === 'today.event.scheduled' ? await todayEventScheduled(event)
                    : event.event_type === 'today.event.updated' ? await todayEventUpdated(event) : await todayEventCancelled(event);
                return typeof out === 'string' ? out : { outcome: out.outcome, detail: out.detail };
            }
            // Sharing: Network projects the index of what is shared with whom; the owning service notifies.
            if (SHARE_TOPICS.includes(event.event_type)) {
                if (!sharing) return 'ignored:sharing_off';
                const out = await sharing.apply(event);
                return typeof out === 'string' ? out : { outcome: out.outcome, detail: out.detail };
            }
            if (event.event_type === 'live.stream.started') {
                const out = await liveStreamStarted(event);
                if (typeof out === 'string') return out;
                after = out.after || null;
                return { outcome: out.outcome, detail: out.detail };
            }
            const handler = Object.prototype.hasOwnProperty.call(HANDLERS, event.event_type) ? HANDLERS[event.event_type] : null;
            if (!handler) return 'ignored:type';
            const out = handler(event);
            if (typeof out === 'string') return out;
            if (!ids.isSubjectId('user', out.subject)) return 'ignored:recipient';
            const user = await userBySubject.get(out.subject);
            if (!user) return 'ignored:recipient';
            // create() returns null when the person turned the category off.
            return await notifications.create({ ...out.notification, user_id: user.id }) ? 'notified' : 'suppressed:preference';
        });
        if (r.duplicate) return { duplicate: true, outcome: null };
        // Side effects outside the database run only after the commit, once per event.
        if (after) { try { after(); } catch (err) { log.warn('[Events consumer] after-commit step failed:', err.message); } }
        return typeof r.result === 'object' && r.result ? { duplicate: false, outcome: r.result.outcome, detail: r.result.detail } : { duplicate: false, outcome: r.result };
    }

    const router = express.Router();
    router.post('/', express.raw({ type: () => true, limit: '256kb' }), async (req, res) => {
        if (!keys.length) return http.sendProblem(res, 503, 'network.webhook_disabled', { detail: 'NETWORK_EVENTS_SECRET is not set' });
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        let delivery = null;
        // Signature v2 only: a v1-only (v2 stripped), stale or forged delivery is refused.
        for (const s of keys) { delivery = parseDelivery(raw, req.headers, s, { requireV2: true, now: now() }); if (delivery) break; }
        if (!delivery) return http.sendProblem(res, 401, 'network.bad_signature', { detail: 'X-OpenVibe-Signature-V2 does not verify or is outside the replay window' });
        const event = delivery.event;
        if (!event || typeof event !== 'object' || typeof event.event_id !== 'string' || !EVENT_ID_RE.test(event.event_id) || typeof event.event_type !== 'string') {
            return http.sendProblem(res, 400, 'network.bad_delivery', { detail: 'body must be { event: <envelope> }' });
        }
        let out;
        try {
            out = await apply(event);
        } catch (err) {
            // Not acknowledged: the inbox claim rolled back with the notification, and Events retries.
            log.error(`[Events consumer] ${event.event_id} (${event.event_type}) failed:`, err.message);
            return http.sendProblem(res, 500, 'network.event_failed', { detail: 'processing failed; it will be retried' });
        }
        // A go-live's outcome is logged (counts only): how an operator sees that the consumer, not Live's
        // direct call, notified a real go-live (compatibility register C-85).
        if (event.event_type === 'live.stream.started' && !out.duplicate && typeof log.log === 'function') {
            log.log(`[Events consumer] live.stream.started ${event.event_id}: ${out.outcome}${out.detail ? ` ${JSON.stringify(out.detail)}` : ''}`);
        }
        res.status(200).json({ event_id: event.event_id, duplicate: out.duplicate, outcome: out.outcome, ...(out.detail ? { detail: out.detail } : {}) });
    });

    return { router, apply, enabled: keys.length > 0 };
}

module.exports = { createEventsConsumer, CONSUMER, TOPICS, INBOX_TABLE, LIVE_STARTED_MAX_AGE_MS, TODAY_SCHEDULE_MAX_AGE_MS, TODAY_STATE_KEEP_MS, eventIdTime, secretsFrom };
