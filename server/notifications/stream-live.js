'use strict';
/**
 * "X is live" fan-out for live.stream.started (server/notifications/events-consumer.js), the only way a go-live
 * reaches Network (compatibility register C-85: Live's direct POST /internal/events/stream-live is gone). The
 * followers are Network's own active user_follows rows; the persisted per-streamer announcement window
 * (stream_live_announcements, keyed by the streamer's NETWORK user id) keeps reconnects from re-announcing.
 */

/**
 * A channel's page on OpenVibe.Live is /@<username>. Links built before 2026-09-23 (and events
 * still queued from then) say https://openvibe.live/<username>, which is not a page: rewrite those.
 */
const LIVE_ORIGIN = 'https://openvibe.live';
function channelUrl(username) {
    return `${LIVE_ORIGIN}/@${encodeURIComponent(String(username || '').replace(/^@+/, ''))}`;
}
function canonicalChannelUrl(url, username) {
    const raw = String(url || '').trim();
    if (!raw) return channelUrl(username);
    // A section (or a query naming one) is not part of a channel: /@name#about, /@name?section=videos and the old
    // /name#about all hand over /@name, so a go-live notice never lands on About (ask 285). Other Live pages keep
    // their own address, including any fragment that means something there.
    try {
        const u = new URL(raw);
        if (u.origin === LIVE_ORIGIN) {
            const m = /^\/(?:@)?([A-Za-z0-9_]{3,24})\/?$/.exec(u.pathname);
            if (m) return channelUrl(m[1]);
        }
    } catch { /* not an absolute URL: the old-style check below */ }
    const m = /^https:\/\/openvibe\.live\/([A-Za-z0-9_]{3,24})\/?$/.exec(raw);
    return m ? channelUrl(m[1]) : raw;
}

/** One fan-out per streamer per `stream_live_cooldown_min` (60) and at most `stream_live_daily_cap` (8) per 24h. */
function ensureAnnouncements(db) { /* the schema is migrations/NNNN_*.sql (plan T2); nothing is created at runtime */ }

async function setting(db, key) {
    if (typeof db.getSetting === 'function') return await db.getSetting(key);
    try { const r = await db.prepare('SELECT value FROM settings WHERE key = ?').get(key); return r ? r.value : null; } catch { return null; }
}

/** The proof a started event carries for a resumed part: an explicit broadcast chain id or predecessor stream id. */
function proofOf(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const num = (v) => {
        const s = typeof v === 'number' ? String(v) : (typeof v === 'string' ? v.trim() : '');
        if (!/^\d{1,16}$/.test(s)) return null;
        const n = Number(s);
        return Number.isSafeInteger(n) && n > 0 ? String(n) : null;
    };
    return {
        broadcastId: num(p.broadcast_id != null ? p.broadcast_id : p.broadcastId),
        resumedFrom: num(p.resumed_from != null ? p.resumed_from : (p.resumedFrom != null ? p.resumedFrom : p.previous_stream_id)),
        explicit: p.resumed === true || p.repeat === true || p.resume === true,
    };
}

async function endedStream(db, streamId) {
    if (streamId == null) return null;
    try {
        return (await db.prepare('SELECT stream_id, name, ended_at, duration_seconds FROM stream_live_ends WHERE stream_id = ?').get(String(streamId))) || null;
    } catch { return null; }
}

/** Remember a stream's end even when no notice exists yet, so out-of-order Starts cannot revive it or replace a replay. */
async function noteStreamEnded(db, { streamId, streamerKey, name, endedAt, durationSeconds }) {
    if (streamId == null) return false;
    const id = String(streamId);
    const key = String(streamerKey == null ? '' : streamerKey).toLowerCase();
    const dur = Number.isFinite(Number(durationSeconds)) && Number(durationSeconds) > 0 ? Math.round(Number(durationSeconds)) : null;
    await db.prepare(`INSERT INTO stream_live_ends (stream_id, streamer_key, name, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(stream_id) DO UPDATE SET
            name = COALESCE(excluded.name, stream_live_ends.name),
            ended_at = COALESCE(excluded.ended_at, stream_live_ends.ended_at),
            duration_seconds = COALESCE(excluded.duration_seconds, stream_live_ends.duration_seconds)`)
        .run(id, key, name || null, endedAt || null, dur);
    return true;
}

/**
 * Claim the announcement for a streamer, or say why not. A resumed part is recognised only with proof:
 * an explicit broadcast id/resume marker matching the last announcement's broadcast, a predecessor id, or a
 * start arriving while the predecessor has no recorded End. Proven continuations are returned as
 * `{ skipped: true, reason: 'resume', ... }` before the daily cap so they can refresh notices without a new alert.
 * `force` (admin/manual) bypasses the cooldown, never the daily cap. Returns { ok: true } or { skipped: true, reason, ... }.
 */
async function claimAnnouncement(db, { streamerKey, streamId, broadcastId = null, proof = null, force = false, now = Date.now() }) {
    try { ensureAnnouncements(db); } catch { /* exists */ }
    const key = String(streamerKey).toLowerCase();
    const cooldownMin = Math.max(1, parseInt(await setting(db, 'stream_live_cooldown_min'), 10) || 60);
    const dailyCap = Math.max(1, parseInt(await setting(db, 'stream_live_daily_cap'), 10) || 8);
    const last = await db.prepare('SELECT id, sent_at, stream_id, broadcast_id FROM stream_live_announcements WHERE streamer_key = ? ORDER BY sent_at DESC, id DESC LIMIT 1').get(key);
    const lastStream = last && last.stream_id != null ? String(last.stream_id) : null;
    const lastBroadcast = last ? String(last.broadcast_id || last.stream_id || '') : null;
    const newStream = streamId != null ? String(streamId) : null;
    const p = proof || {};
    if (last && newStream && newStream !== lastStream) {
        let continuation = false;
        const eventBroadcast = broadcastId ? String(broadcastId) : (p.broadcastId ? String(p.broadcastId) : null);
        const resumedFrom = p.resumedFrom ? String(p.resumedFrom) : null;
        if (eventBroadcast) continuation = !!lastBroadcast && eventBroadcast === lastBroadcast;
        else if (resumedFrom) continuation = resumedFrom === lastStream || (!!lastBroadcast && resumedFrom === lastBroadcast);
        else if (p.explicit === true) continuation = true;
        else if (lastStream) continuation = !(await endedStream(db, lastStream));
        if (continuation) {
            return { skipped: true, reason: 'resume', last_id: last.id, last_stream_id: lastStream, last_broadcast_id: lastBroadcast,
                stream_id: newStream, ended: await endedStream(db, newStream) };
        }
    }
    const today = (await db.prepare("SELECT COUNT(*) AS c FROM stream_live_announcements WHERE streamer_key = ? AND sent_at > datetime('now','-1 day')").get(key))?.c || 0;
    const lastMs = last ? new Date(String(last.sent_at).replace(' ', 'T') + 'Z').getTime() : 0;
    const sinceMin = last ? (now - lastMs) / 60000 : Infinity;
    if (today >= dailyCap) return { skipped: true, reason: 'daily-cap', announced_today: today, cap: dailyCap };
    if (!force && sinceMin < cooldownMin) {
        return { skipped: true, reason: 'cooldown', next_allowed_at: new Date(lastMs + cooldownMin * 60000).toISOString(),
            last_id: last ? last.id : null, last_stream_id: lastStream, last_broadcast_id: lastBroadcast };
    }
    const storedBroadcast = broadcastId ? String(broadcastId) : (p.broadcastId ? String(p.broadcastId) : (newStream || null));
    await db.prepare('INSERT INTO stream_live_announcements (streamer_key, stream_id, broadcast_id) VALUES (?, ?, ?)').run(key, newStream, storedBroadcast);
    await db.prepare("DELETE FROM stream_live_announcements WHERE sent_at < datetime('now','-7 days')").run();
    return { ok: true };
}

/** People who asked for every go-live on the network (preference category stream_live_all). */
async function allLiveSubscribers(db) {
    return (await db.prepare("SELECT user_id FROM notification_preferences WHERE category = 'stream_live_all' AND enabled = 1").all()).map(r => r.user_id);
}

/** The STREAM_LIVE notification (category 'stream' from openvibe-shared, so the person's mute and email choice apply). */
function streamLiveNotification({ username, displayName, avatarUrl, senderId, stream, url }) {
    const name = displayName || username;
    const title = (stream && stream.title) || 'Started streaming';
    return {
        type: 'STREAM_LIVE',
        title: `${name} is live!`,
        message: title,
        icon: '🔴',
        sender_id: senderId || null,
        sender_name: name,
        sender_avatar: avatarUrl || null,
        service: 'live',
        url: canonicalChannelUrl(url, username),
        rich_content: {
            thumbnail: avatarUrl || null,
            context: {
                stream_id: stream ? stream.id : null,
                username,
                title,
                protocol: (stream && stream.protocol) || null,
                ...(stream && stream.event_id ? { event_id: stream.event_id } : {}),
            },
        },
    };
}

/** Live's address for a stream once it ended: its recording when Media has a public one, else the channel. */
function replayUrl(streamId) {
    return `${LIVE_ORIGIN}/replay/${Number(streamId)}`;
}

/** "2 h 10 min", "45 min", "under a minute": how long an ended stream ran. */
function durationText(seconds) {
    const s = Math.max(0, Math.round(Number(seconds) || 0));
    if (s < 60) return 'under a minute';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
}

/**
 * A go-live notice once its stream ended (2026-11-20; the owner's register #331: "live notifications should switch to
 * the VOD once the streamer goes offline"): "X was live", opening the replay, the stream's length as a chip. The row's
 * other fields (read, dismissed, its message) stay as they were. → the fields to write, from the row's rich_content.
 */
function endedNotice(row, { name, streamId, endedAt, durationSeconds }) {
    let rich = {};
    try { rich = row && row.rich_content ? JSON.parse(row.rich_content) : {}; } catch { rich = {}; }
    if (!rich || typeof rich !== 'object' || Array.isArray(rich)) rich = {};
    const context = rich.context && typeof rich.context === 'object' ? rich.context : {};
    const length = durationSeconds > 0 ? durationText(durationSeconds) : null;
    return {
        title: `${name} was live`,
        url: replayUrl(streamId),
        icon: '\u25B6\uFE0F',
        rich_content: JSON.stringify({
            ...rich,
            ...(length ? { chips: [length] } : {}),
            context: { ...context, stream_id: streamId, ended_at: endedAt || null, duration_seconds: durationSeconds > 0 ? Math.round(durationSeconds) : null, replay: true },
        }),
    };
}

/**
 * One live stream resumed inside the announcement window (continuity): a part's ended event already turned the
 * followers' STREAM_LIVE notices into "was live" / replay links; the same broadcast's next part refreshes those
 * notices back to live in place, without creating or re-notifying rows. → the fields to write.
 */
function resumedNotice(row, { name, streamId, title, protocol, eventId, url }) {
    let rich = {};
    try { rich = row && row.rich_content ? JSON.parse(row.rich_content) : {}; } catch { rich = {}; }
    if (!rich || typeof rich !== 'object' || Array.isArray(rich)) rich = {};
    const context = rich.context && typeof rich.context === 'object' ? rich.context : {};
    const { ended_at: _ended, duration_seconds: _duration, replay: _replay, event_id: _oldEvent, ...kept } = context;
    const { chips: _chips, ...keptRich } = rich;
    const message = typeof title === 'string' && title.trim() ? title : 'Started streaming';
    return {
        title: `${name} is live!`,
        message,
        url: canonicalChannelUrl(url, kept.username || ''),
        icon: '\uD83D\uDD34',
        rich_content: JSON.stringify({
            ...keptRich,
            context: {
                ...kept,
                stream_id: streamId,
                title: message,
                protocol: protocol || kept.protocol || null,
                ...(eventId ? { event_id: eventId } : {}),
            },
        }),
    };
}

/** Remember which stream row the streamer's latest announcement now points at (a resumed part reuses the window). */
async function noteAnnouncementStream(db, id, streamId) {
    if (id == null) return false;
    await db.prepare('UPDATE stream_live_announcements SET stream_id = ? WHERE id = ?').run(streamId != null ? String(streamId) : null, id);
    return true;
}

module.exports = { ensureAnnouncements, proofOf, claimAnnouncement, endedStream, noteStreamEnded, allLiveSubscribers, streamLiveNotification, channelUrl, canonicalChannelUrl, replayUrl, durationText, endedNotice, resumedNotice, noteAnnouncementStream };
