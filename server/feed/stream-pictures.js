'use strict';

// The first frame and the stable "live" address cannot establish that a frame was taken later.
// Live's public list also returns a timestamped capture; keep one only for this exact listed stream.
function laterFrame(url, streamId, startedAt, origin = 'https://openvibe.live', now = Date.now()) {
    try {
        const u = new URL(String(url || ''));
        if (u.protocol !== 'https:' || u.origin !== new URL(origin).origin || u.username || u.password || u.search || u.hash) return null;
        const m = /^\/api\/thumbnails\/stream-(\d{1,12})-(\d{13})\.jpg$/.exec(u.pathname);
        const start = Date.parse(startedAt);
        if (!m || m[1] !== String(streamId) || !Number.isFinite(start) || Number(m[2]) < start + 30_000 || Number(m[2]) > now + 300_000) return null;
        return u.href;
    } catch { return null; }
}

// A persisted later frame already passed the clock check when it was seen on Live's public list.
// Do not turn an old first or live frame, or another stream's capture, into a new candidate.
function storedLater(url, streamId) {
    const s = String(url || '');
    const m = /^https:\/\/openvibe\.live\/api\/thumbnails\/stream-(\d{1,12})-\d{13}\.jpg$/.exec(s);
    return m && m[1] === String(streamId) ? s : null;
}

module.exports = { laterFrame, storedLater };
