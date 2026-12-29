'use strict';
// A person's featured video or clip (plan 196): one of their own public videos or clips, pinned in the account hub's
// "Your public page" card (users.public_page_featured) and shown first on openvibe.network/@name.
//
// What may be pinned is what Network's own feed already holds for the person: a public feed item of kind video (an
// OpenVibe.Video upload or a Live recording) or clip whose actor is their subject. Ownership is by subject, never by
// the spelling of a username. The page checks it again on every read, so an item that left the feed (made private,
// removed) stops showing within a minute. It is one of the person's videos, so unticking Videos under "Places to show"
// (public_page_places.media) hides it too; the pin itself is kept for when Videos is ticked again.
//
// The picture, title and length come from MediaHub's public read GET /api/v1/video/watchable?url= on OpenVibe.Video:
// it answers only for a ready video anyone with the link may watch, with no content label in force. Off until the
// operator sets OV_PROFILE_FEATURED_VIDEO_URL (the base of that read, e.g. https://openvibe.video): unset, the
// account hub offers no pin, a pin is refused, and no profile shows one.
const KINDS = ['video', 'clip'];
const { SUBJECT_RE } = require('./links');

/** The base of MediaHub's video read, or '' (off). */
function readBase(config) {
    const raw = String((config && config.profile && config.profile.featuredVideoUrl) || '').trim().replace(/\/+$/, '');
    return /^https?:\/\/[^\s/?#]+$/.test(raw) ? raw : '';
}

/** A pinned address as stored: an https address without a user part, or null. */
function cleanUrl(raw) {
    const text = String(raw || '').trim();
    if (!text || text.length > 2048) return null;
    try {
        const u = new URL(text);
        return u.protocol === 'https:' && !u.username && !u.password ? text : null;
    } catch { return null; }
}

/** The person's own public videos and clips, newest first: what the account hub offers to pin. */
async function choices(db, subject, limit = 30) {
    if (!SUBJECT_RE.test(String(subject || ''))) return [];
    const rows = await db.prepare(`SELECT kind, title, url, occurred_at FROM feed_items WHERE actor_subject = ? AND visibility = 'public'
        AND kind IN ('video', 'clip') ORDER BY occurred_at DESC LIMIT ?`).all(subject, limit);
    const seen = new Set();
    const out = [];
    for (const r of rows) {
        const url = cleanUrl(r.url);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        out.push({ url, kind: r.kind, title: String(r.title || '').slice(0, 160), date: r.occurred_at ? new Date(r.occurred_at).toISOString().slice(0, 10) : null });
    }
    return out;
}

/** Is this address one of the person's own public videos or clips in the feed? */
async function owns(db, subject, url) {
    if (!SUBJECT_RE.test(String(subject || '')) || !cleanUrl(url)) return false;
    const row = await db.prepare(`SELECT kind FROM feed_items WHERE actor_subject = ? AND url = ? AND visibility = 'public'
        AND kind IN ('video', 'clip') LIMIT 1`).get(subject, url);
    return !!(row && KINDS.includes(row.kind));
}

module.exports = { readBase, cleanUrl, choices, owns };
