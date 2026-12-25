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

/**
 * Serialize a streamer's start and end handling inside the caller's inbox transaction. A row lock on the
 * per-streamer lock row keeps an End that arrives during a Start's public-continuity lookup from committing
 * between the check and the notice rewrite (and vice versa).
 */
async function lockStreamer(db, streamerKey) {
    const key = String(streamerKey == null ? '' : streamerKey).toLowerCase();
    await db.prepare('INSERT INTO stream_live_locks (streamer_key) VALUES (?) ON CONFLICT(streamer_key) DO NOTHING').run(key);
    await db.prepare('SELECT streamer_key FROM stream_live_locks WHERE streamer_key = ? FOR UPDATE').get(key);
    return key;
}

async function endedStream(db, streamId) {
    if (streamId == null) return null;
    try {
        return (await db.prepare('SELECT stream_id, name, title, ended_at, duration_seconds FROM stream_live_ends WHERE stream_id = ?').get(String(streamId))) || null;
    } catch { return null; }
}

/** Remember a stream's end even when no notice exists yet, so out-of-order Starts cannot revive it or replace a replay. */
async function noteStreamEnded(db, { streamId, streamerKey, name, title = null, endedAt, durationSeconds }) {
    if (streamId == null) return false;
    const id = String(streamId);
    const key = String(streamerKey == null ? '' : streamerKey).toLowerCase();
    const dur = Number.isFinite(Number(durationSeconds)) && Number(durationSeconds) > 0 ? Math.round(Number(durationSeconds)) : null;
    await db.prepare(`INSERT INTO stream_live_ends (stream_id, streamer_key, name, title, ended_at, duration_seconds)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(stream_id) DO UPDATE SET
            name = COALESCE(excluded.name, stream_live_ends.name),
            title = COALESCE(excluded.title, stream_live_ends.title),
            ended_at = COALESCE(excluded.ended_at, stream_live_ends.ended_at),
            duration_seconds = COALESCE(excluded.duration_seconds, stream_live_ends.duration_seconds)`)
        .run(id, key, name || null, cleanPublicTitle(title) || null, endedAt || null, dur);
    // Out-of-order Ends are only useful until the corresponding Start's delivery window closes; keep a week of
    // proofs (matching the announcement retention) and drop older rows so the table stays bounded.
    await db.prepare("DELETE FROM stream_live_ends WHERE created_at < datetime('now','-7 days')").run();
    return true;
}

/** Strip public row text to the bounded fields Network keeps on a notice. */
const cleanPublicTitle = (v) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
const cleanPublicProtocol = (v) => typeof v === 'string' ? v.replace(/[^a-z]/g, '').slice(0, 20) : '';

function publicRowProof(row, { liveFeed = false } = {}) {
    if (!row || typeof row !== 'object') return null;
    const chain = Number(row.broadcast_id != null ? row.broadcast_id : row.broadcastId);
    if (!Number.isSafeInteger(chain) || chain < 1) return null;
    const ended = liveFeed ? false : (row.is_live === false || row.is_live === 0 || row.is_live == null);
    const name = typeof row.display_name === 'string' && row.display_name.trim()
        ? row.display_name.replace(/[\u0000-\u001f\u007f<>]/g, ' ').trim().slice(0, 60)
        : (typeof row.username === 'string' && row.username.trim() ? row.username.trim().slice(0, 40) : null);
    return {
        broadcast_id: chain,
        title: cleanPublicTitle(row.title) || null,
        protocol: cleanPublicProtocol(row.protocol) || null,
        started_at: row.started_at || null,
        ended_at: row.ended_at || null,
        is_live: !ended,
        name,
        duration_seconds: Number.isFinite(Number(row.duration_seconds)) && Number(row.duration_seconds) > 0 ? Number(row.duration_seconds) : null,
    };
}

/**
 * Read Live's public stream proof: first its public channel/live feeds (public, non-agent rows), then the
 * durable single-stream endpoint (`GET /api/streams/:id` -> `{ stream }`) for an already-ended row that the
 * live feeds deliberately exclude. Only a row for this channel with a durable broadcast_id is proof.
 */
async function verifyPublicStream({ liveUrl, fetchImpl = globalThis.fetch, username, streamId, timeoutMs = 1500 }) {
    const base = String(liveUrl || '').replace(/\/+$/, '');
    const name = String(username || '');
    const newId = Number(streamId);
    if (!base || !name || !Number.isSafeInteger(newId) || newId < 1) return null;
    const rowsOf = (data) => {
        if (!data || typeof data !== 'object') return [];
        if (Array.isArray(data.streams)) return data.streams;
        if (Array.isArray(data.liveStreams)) return data.liveStreams;
        if (Array.isArray(data.live_streams)) return data.live_streams;
        return [];
    };
    const belongs = (row) => {
        if (!row || Number(row.id) !== newId) return false;
        if (row.username && String(row.username).toLowerCase() !== name.toLowerCase()) return false;
        if (row.channel && row.channel.username && String(row.channel.username).toLowerCase() !== name.toLowerCase()) return false;
        return true;
    };
    const paths = [
        `/api/streams/channel/${encodeURIComponent(name)}/live`,
        `/api/streams/channel/${encodeURIComponent(name)}`,
        '/api/streams',
    ];
    for (const path of paths) {
        try {
            const res = await fetchImpl(`${base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
            if (!res || !res.ok) continue;
            const data = await res.json().catch(() => null);
            const row = rowsOf(data).find(belongs);
            if (!row) continue;
            const proof = publicRowProof(row, { liveFeed: true });
            if (proof) return proof;
        } catch { /* try the next public shape; unavailable means not verified */ }
    }
    // A resumed part that already ended is no longer in the live feeds. Live's durable public stream row still
    // carries its broadcast chain; only an ended row is accepted here so a private live agent stream is never proof.
    try {
        const res = await fetchImpl(`${base}/api/streams/${newId}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
        if (!res || !res.ok) return null;
        const data = await res.json().catch(() => null);
        const row = data && data.stream && typeof data.stream === 'object' ? data.stream : null;
        if (!belongs(row) || !(row.is_live === false || row.is_live === 0 || row.is_live == null)) return null;
        return publicRowProof(row);
    } catch { return null; }
}

/** Verify a public stream belongs to the same durable broadcast chain as the last announced stream. */
async function verifyPublicContinuity({ liveUrl, fetchImpl = globalThis.fetch, username, streamId, lastBroadcastId, timeoutMs = 1500 }) {
    const broadcast = Number(lastBroadcastId);
    if (!Number.isSafeInteger(broadcast) || broadcast < 1) return null;
    const proof = await verifyPublicStream({ liveUrl, fetchImpl, username, streamId, timeoutMs });
    return proof && proof.broadcast_id === broadcast ? proof : null;
}

/**
 * Claim the announcement for a streamer, or say why not. A resumed part is recognised only when `verifyResume`
 * verifies public continuity with the live broadcast chain inside the announcement window; unverified starts never
 * relabel notices. Proven continuations are returned as `{ skipped: true, reason: 'resume', ... }` before the daily
 * cap so they can refresh notices without a new alert. `force` bypasses the cooldown, never the daily cap.
 */
async function claimAnnouncement(db, { streamerKey, streamId, force = false, now = Date.now(), verifyResume = null, verifyStream = null }) {
    try { ensureAnnouncements(db); } catch { /* exists */ }
    const key = String(streamerKey).toLowerCase();
    const cooldownMin = Math.max(1, parseInt(await setting(db, 'stream_live_cooldown_min'), 10) || 60);
    const dailyCap = Math.max(1, parseInt(await setting(db, 'stream_live_daily_cap'), 10) || 8);
    const last = await db.prepare('SELECT id, sent_at, stream_id, broadcast_id FROM stream_live_announcements WHERE streamer_key = ? ORDER BY sent_at DESC, id DESC LIMIT 1').get(key);
    const lastStream = last && last.stream_id != null ? String(last.stream_id) : null;
    const lastBroadcast = last ? String(last.broadcast_id || last.stream_id || '') : null;
    const lastUnconfirmed = Boolean(last && (!last.broadcast_id || String(last.broadcast_id) === String(last.stream_id)));
    const newStream = streamId != null ? String(streamId) : null;
    const lastMs = last ? new Date(String(last.sent_at).replace(' ', 'T') + 'Z').getTime() : 0;
    const sinceMin = last ? (now - lastMs) / 60000 : Infinity;
    if (last && newStream && lastStream && Number.isFinite(Number(newStream)) && Number.isFinite(Number(lastStream)) && Number(newStream) < Number(lastStream)) {
        return { skipped: true, reason: 'older', last_id: last.id, last_stream_id: lastStream };
    }
    if (last && newStream && newStream !== lastStream && typeof verifyResume === 'function' && sinceMin < cooldownMin) {
        let verified = null;
        let resumeBroadcast = lastBroadcast;
        try {
            verified = await verifyResume({ last, lastStream, lastBroadcast: resumeBroadcast, newStream, sinceMin, cooldownMin });
        } catch { verified = null; }
        // A first announcement that had no public proof stored its own row id. When a later public proof
        // confirms the durable root, recover that root and verify the continuation against it instead of
        // treating the same broadcast as an unrelated new show.
        if (!verified && lastUnconfirmed && typeof verifyStream === 'function') {
            let priorRoot = null;
            try {
                const prior = await verifyStream({ newStream: lastStream, streamId: lastStream });
                const root = Number(prior && prior.broadcast_id);
                if (Number.isSafeInteger(root) && root > 0) priorRoot = String(root);
            } catch { priorRoot = null; }
            if (!priorRoot) {
                try {
                    const current = await verifyStream({ newStream, streamId: newStream });
                    const root = Number(current && current.broadcast_id);
                    // A middle/continuation part's root is earlier than its own stream id and no newer than the
                    // last announcement; a brand-new show's root is its own id.
                    if (Number.isSafeInteger(root) && root > 0 && String(root) !== newStream
                        && Number.isFinite(Number(lastStream)) && root <= Number(lastStream)) {
                        priorRoot = String(root);
                        verified = current;
                    }
                } catch { /* no proof */ }
            }
            if (priorRoot) {
                resumeBroadcast = priorRoot;
                if (resumeBroadcast !== lastBroadcast) {
                    try { await db.prepare('UPDATE stream_live_announcements SET broadcast_id = ? WHERE id = ?').run(resumeBroadcast, last.id); } catch { /* best effort */ }
                }
                if (!verified) {
                    try {
                        verified = await verifyResume({ last, lastStream, lastBroadcast: resumeBroadcast, newStream, sinceMin, cooldownMin });
                    } catch { verified = null; }
                }
            }
        }
        if (verified) {
            const storedEnd = await endedStream(db, newStream);
            const verifiedEnd = verified.is_live === false && !storedEnd
                ? { stream_id: newStream, name: verified.name || null, title: verified.title || null, ended_at: verified.ended_at || null, duration_seconds: verified.duration_seconds || null }
                : null;
            const ended = storedEnd || verifiedEnd;
            if (ended && !ended.title && verified.title) ended.title = verified.title;
            return { skipped: true, reason: 'resume', last_id: last.id, last_stream_id: lastStream, last_broadcast_id: resumeBroadcast,
                stream_id: newStream, verified, ended };
        }
    }
    if (newStream) {
        const storedEnd = await endedStream(db, newStream);
        if (storedEnd) return { skipped: true, reason: 'ended', stream_id: newStream, ended: storedEnd };
    }
    const today = (await db.prepare("SELECT COUNT(*) AS c FROM stream_live_announcements WHERE streamer_key = ? AND sent_at > datetime('now','-1 day')").get(key))?.c || 0;
    if (today >= dailyCap) return { skipped: true, reason: 'daily-cap', announced_today: today, cap: dailyCap };
    if (!force && sinceMin < cooldownMin) {
        return { skipped: true, reason: 'cooldown', next_allowed_at: new Date(lastMs + cooldownMin * 60000).toISOString(),
            last_id: last ? last.id : null, last_stream_id: lastStream, last_broadcast_id: lastBroadcast };
    }
    // Remember the durable broadcast root, not the row id: Network may first hear of a middle part. Live's public
    // stream proof supplies the root when available; an unproved first announcement falls back to its own id.
    // A stream whose public proof is already terminal (an End that reached Network first) is never alerted live.
    let proof = null;
    if (newStream && typeof verifyStream === 'function') {
        try { proof = await verifyStream({ newStream, streamId: newStream }); } catch { proof = null; }
    }
    if (proof && proof.is_live === false) {
        const ended = { stream_id: newStream, name: proof.name || null, title: proof.title || null,
            ended_at: proof.ended_at || null, duration_seconds: proof.duration_seconds || null };
        try {
            await noteStreamEnded(db, { streamId: newStream, streamerKey: key, name: ended.name, title: ended.title,
                endedAt: ended.ended_at, durationSeconds: ended.duration_seconds });
        } catch { /* proof still prevents a false alert */ }
        const root = Number(proof.broadcast_id);
        if (last && newStream !== lastStream && Number.isSafeInteger(root) && root > 0
            && (String(root) === String(lastBroadcast) || lastUnconfirmed && root <= Number(lastStream))) {
            return { skipped: true, reason: 'resume', last_id: last.id, last_stream_id: lastStream, last_broadcast_id: String(root),
                stream_id: newStream, verified: proof, ended };
        }
        return { skipped: true, reason: 'ended', stream_id: newStream, verified: proof, ended };
    }
    let durableBroadcast = newStream;
    if (proof) {
        const root = Number(proof.broadcast_id);
        if (Number.isSafeInteger(root) && root > 0) durableBroadcast = String(root);
    }
    await db.prepare('INSERT INTO stream_live_announcements (streamer_key, stream_id, broadcast_id) VALUES (?, ?, ?)').run(key, newStream, durableBroadcast);
    await db.prepare("DELETE FROM stream_live_announcements WHERE sent_at < datetime('now','-7 days')").run();
    return { ok: true, broadcast_id: durableBroadcast };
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
function endedNotice(row, { name, title = null, streamId, endedAt, durationSeconds }) {
    let rich = {};
    try { rich = row && row.rich_content ? JSON.parse(row.rich_content) : {}; } catch { rich = {}; }
    if (!rich || typeof rich !== 'object' || Array.isArray(rich)) rich = {};
    const context = rich.context && typeof rich.context === 'object' ? rich.context : {};
    const length = durationSeconds > 0 ? durationText(durationSeconds) : null;
    const currentTitle = cleanPublicTitle(title) || (typeof row?.message === 'string' && row.message.trim() ? row.message : null)
        || (typeof context.title === 'string' && context.title.trim() ? context.title : null);
    return {
        title: `${name} was live`,
        message: currentTitle || row?.message || null,
        url: replayUrl(streamId),
        icon: '\u25B6\uFE0F',
        rich_content: JSON.stringify({
            ...rich,
            ...(length ? { chips: [length] } : {}),
            context: { ...context, ...(currentTitle ? { title: currentTitle } : {}), stream_id: streamId, ended_at: endedAt || null,
                duration_seconds: durationSeconds > 0 ? Math.round(durationSeconds) : null, replay: true },
        }),
    };
}

/**
 * One live stream resumed inside the announcement window (continuity): a part's ended event already turned the
 * followers' STREAM_LIVE notices into "was live" / replay links; the same broadcast's next part (verified against
 * Live's public chain) refreshes those notices back to live in place, without creating or re-notifying rows.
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
                protocol: protocol || null,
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

module.exports = { ensureAnnouncements, lockStreamer, verifyPublicStream, verifyPublicContinuity, claimAnnouncement, endedStream, noteStreamEnded, allLiveSubscribers, streamLiveNotification, channelUrl, canonicalChannelUrl, replayUrl, durationText, endedNotice, resumedNotice, noteAnnouncementStream };
