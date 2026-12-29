'use strict';

/**
 * OpenVibe.Events → one feed.
 *
 * The feed reads events, not each site: a public event that says something happened becomes one row
 * (migrations/0080_feed.sql), in the same item shape every other source uses. Pull, not a webhook:
 * Network already signs its own service tokens for Events (server/developer/event-relay.js), so the
 * feed needs no operator step to start, survives a restart with its cursor in feed_state, and starts
 * at the head on a fresh database (the public API collectors fill the look-back).
 *
 * Only public envelopes enter the feed; a `subject` or `internal` event never does. A topic that
 * names a private or unlisted thing carries an internal visibility, so filtering here also drops it.
 * The mapper is pure (eventToItems) so the recorded-input tests cover every kind.
 */
const crypto = require('crypto');
const { serviceAuth, assertValid, validate } = require('openvibe-contracts');
const store = require('./store');
const topicAlerts = require('../notifications/topic-alerts');
const { questCompletedKnown } = require('./achievement-contract');

const CURSOR_KEY = 'events_cursor';
const TOKEN_TTL_S = 300;
const PAGE = 200;
const MAX_PAGES = 20;

const clean = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const https = (v) => {
    try {
        const u = new URL(String(v));
        return u.protocol === 'https:' ? u.href.slice(0, 2000) : null;
    } catch { return null; }
};
const userOf = (ref) => (ref && ref.type === 'user' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(ref.id)) ? String(ref.id) : null);
const idOf = (event, payload, ...keys) => {
    for (const k of keys) {
        const v = payload && payload[k];
        if (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(v)) return v;
        if (Number.isSafeInteger(v) && v >= 0) return String(v);
    }
    return String((event.subject && event.subject.id) || event.event_id);
};
// Space's tenant sites (OpenVibe.Space hosting-config.js SPACE_SITES_DOMAIN) and its site-name rule (space.deploy.activated@1).
const SPACE_SITES_DOMAIN = String(process.env.SPACE_SITES_DOMAIN || 'openvibe.website').toLowerCase();
const SPACE_SITE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,39}$/;
const urlOf = (payload) => https(payload && (payload.canonical_url || payload.url || payload.href || (payload.media && payload.media.page)));
const mediaOf = (payload) => {
    const p = payload || {};
    const m = p.media && typeof p.media === 'object' ? p.media : p;
    const thumb = https(m.thumb || m.thumbnail_url || m.poster_url || m.picture_url);
    if (!thumb) return null;
    const w = Number(p.width || m.width), h = Number(p.height || m.height);
    return { thumb, ratio: Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w / h : 16 / 9,
        ...(Number(m.duration_seconds || p.duration_seconds) > 0 ? { length: Number(m.duration_seconds || p.duration_seconds) } : {}) };
};
const originOf = (event, subject) => (event.actor && event.actor.type === 'ai' ? 'ai' : (subject ? 'user' : 'system'));
const countsOf = (payload, extra = {}) => {
    const c = payload && (payload.counts || payload.stats) || {};
    const out = { ...extra };
    for (const k of ['views', 'likes', 'comments', 'watchers', 'people']) {
        const n = Number(c[k]);
        if (Number.isSafeInteger(n) && n >= 0) out[k] = n;
    }
    return out;
};

// What an update left out (plan W3-FEED-02, "preserve title/text on partial updates"): a payload with no title of its own
// keeps the card's stored title instead of a stand-in ("A deal", "News: a new story"); one with no text field at all keeps
// the stored text. A text field sent empty (or null) is a real change and clears it.
const sent = (p, k) => Object.prototype.hasOwnProperty.call(p, k) && p[k] !== undefined;
const keepOf = (p, titleKeys, textKeys = []) => [
    ...(titleKeys.some((k) => clean(p[k], 300)) ? [] : ['title']),
    ...(textKeys.some((k) => sent(p, k)) ? [] : ['text']),
];
// The words: the first text field the payload sends, even empty. An emptied description is the change, never a cue to
// fall back to an older excerpt riding beside it.
const textOf = (p, keys) => {
    const k = keys.find((x) => sent(p, x));
    return k === undefined || p[k] == null ? '' : p[k];
};

// A Blog post or Wiki page that is no longer listed (contracts blog.post.*, wiki.page.*): deleted or unpublished (an internal
// tombstone, often with no URL), or published/updated with an internal envelope (no longer public, or held by the gate).
// It only takes a card out, by the id the producer names it with (the envelope's subject), so an internal event is read
// for it as for Live's tombstones. A Wiki page's card is wiki/page (a row an earlier release wrote as wiki/post goes too);
// a Blog post's may still be keyed by the address its RSS read gave it.
const PUBLICATION = /^(blog\.post|wiki\.page)\.(published|updated|unpublished|deleted)$/;
function withdrawalOf(event) {
    const m = PUBLICATION.exec(String(event.event_type || ''));
    if (!m) return null;
    if ((m[2] === 'published' || m[2] === 'updated') && event.visibility === 'public') return null;
    const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
    // `at`: the withdrawal is judged and remembered as of the event's time (store.withdrawItem): one older than the
    // producer's newest public event for it changes nothing, and Wiki's search read, which cannot see the gate, does not
    // put a held or deleted page back; Wiki's next public event for it does.
    const at = store.iso(event.timestamp) || new Date().toISOString();
    if (m[1] === 'wiki.page') return { items: [], remove: [{ service: 'wiki', type: 'page', id: idOf(event, p, 'page_id'), at }] };
    const url = urlOf(p);
    return { items: [], remove: [{ service: 'blog', type: 'post', id: idOf(event, p, 'post_id'), at, ...(url ? { url } : {}) }] };
}

const SITE = { live: 'Live', 'media-hub': 'Video', media: 'Media', games: 'Games', blog: 'Blog', wiki: 'Wiki', news: 'News', chat: 'Chat', deals: 'Deals', space: 'Space', rundown: 'Live', today: 'Today' };

/**
 * A recording or clip became everyone's to see (Live sends Search its document), or stopped being it (its tombstone).
 * → { type: 'recording' | 'clip', id, listed } or null. The feed's sources are told, so what goes with it leaves or comes
 * back within a minute or so instead of at the next read that happens to reach it (sources.js heard).
 */
function documentNews(event) {
    const m = event && typeof event === 'object' && /^live\.index_document\.(upserted|deleted)$/.exec(String(event.event_type || ''));
    const s = m && event.subject;
    if (!s || (s.type !== 'vod' && s.type !== 'clip') || !/^[A-Za-z0-9_-]{1,80}$/.test(String(s.id || ''))) return null;
    return { type: s.type === 'vod' ? 'recording' : 'clip', id: String(s.id), listed: m[1] === 'upserted' };
}

/** One public envelope → { items, remove } (never anything for an internal or subject event). */
function eventToItems(event) {
    // 12-15 (the owner: "when a user unlists something … it should unlist from the feed. and if the public it, it should go
    // back in the feed where it was in order"): the moment a recording or clip stops being public (unlisted, private,
    // deleted, its channel banned) Live sends Search a tombstone. It is an internal event, but it only takes a card out,
    // so it is read here too: the card leaves within a pull (20 s) instead of the next content read (up to 3 minutes).
    // Public again, the content read puts it back at its own time (occurred_at is its created_at), in order.
    if (event && typeof event === 'object' && event.event_type === 'live.index_document.deleted' && event.subject
        && (event.subject.type === 'vod' || event.subject.type === 'clip')) {
        const id = String(event.subject.id || '');
        return /^[A-Za-z0-9_-]{1,80}$/.test(id)
            ? { items: [], remove: [{ service: 'live', type: event.subject.type === 'vod' ? 'recording' : 'clip', id }] }
            : { items: [], remove: [] };
    }
    // A Blog post's author (review round on #1555): blog.post.created is internal and makes no card, but its signed
    // envelope names the person who wrote the draft. A scheduled post is later published by service:blog, so this is the
    // only verified author its topic alerts can use for the self-skip and recipients' blocks (feed_item_authors).
    if (event && typeof event === 'object' && event.event_type === 'blog.post.created' && event.source === 'blog'
        && event.subject && event.subject.type === 'post' && /^[A-Za-z0-9_.:-]{1,120}$/.test(String(event.subject.id || ''))) {
        const author = event.actor && event.actor.type === 'user' ? userOf(event.actor) : null;
        return author ? { items: [], remove: [], authors: [{ service: 'blog', type: 'post', id: String(event.subject.id), subject: author }] } : { items: [], remove: [] };
    }
    if (!event || typeof event !== 'object') return { items: [], remove: [] };
    const withdrawn = withdrawalOf(event);
    if (withdrawn) return withdrawn;
    if (event.visibility !== 'public') return { items: [], remove: [] };
    const p = event.payload && typeof event.payload === 'object' ? event.payload : {};
    const at = store.iso(event.timestamp) || new Date().toISOString();
    const actor = event.actor && event.actor.type === 'user' ? userOf(event.actor) : null;
    const subject = userOf(event.subject) || actor;
    const source = String(event.source || '');
    const type = String(event.event_type || '');
    const item = (over) => ({
        source_service: over.service || source, source_type: over.type, source_id: over.id, kind: over.kind,
        title: clean(over.title, 300), text: clean(over.text, 280), url: over.url,
        site: over.service || source, site_name: SITE[over.service || source] || over.service || source,
        actor_subject: over.subject === undefined ? subject : over.subject,
        actor_name: null, origin: over.origin || originOf(event, subject), visibility: 'public',
        picture_url: over.media && over.media.thumb, preview_url: over.media && over.media.preview,
        media_ratio: over.media && over.media.ratio, media_length: over.media && over.media.length,
        counts: over.counts || {}, live_now: over.live_now === true, label: over.label || null,
        starts_at: over.starts_at || null, occurred_at: over.at || at, touch: over.touch === true,
        // The address many items share (a channel page per stream, a room per hour, the games home per level): topic
        // alerts key these by source, never by address.
        url_shared: topicAlerts.sharedUrl(over.service || source, over.type),
        // For topic alerts (apply): not a feed_items column, never stored. topics, tags or News's one topic slug.
        topics: over.topics || topicAlerts.topicsOf(p),
        // The words are as of the event's own time: a later write that is older never brings them back (store.upsertItem).
        content_at: at,
        ...(Array.isArray(over.keep) && over.keep.length ? { keep: over.keep } : {}),
    });

    if (type === 'quest.completed') {
        const who = userOf({ type: 'user', id: p.person });
        const expected = `${who}~${Math.floor(Date.parse(p.completed_at) / 3600000)}`;
        if (!questCompletedKnown || source !== 'quest' || !who || p.group_id !== expected || !validate('quest.completed@1', p).valid || p.achievement.id !== p.completion_id) return { items: [], remove: [] };
        const row = item({ service: 'quest', type: 'achievement', id: p.group_id, kind: 'quest', subject: who, origin: 'user',
            title: 'Finished a quest', url: `https://openvibe.quest/achievements/${encodeURIComponent(p.group_id)}`, at: p.completed_at });
        row.achievements = [p.achievement];
        return { items: [row], remove: [] };
    }
    if (type === 'live.stream.started') {
        const channel = p.channel && typeof p.channel === 'object' ? p.channel : {};
        const url = https(channel.url) || (channel.username ? `https://openvibe.live/@${encodeURIComponent(channel.username)}` : null);
        if (!url) return { items: [], remove: [] };
        const who = userOf(channel.subject) || actor;
        const name = clean(channel.display_name || channel.username, 80) || 'A channel';
        // The stream's own picture (plan §I.2 "thumbnails on live cards"; 12-01: 5 of 27 stream cards had one): Live's
        // stable address for whatever that stream's live frame is now (media-proxy/thumbnails.js stream-<id>-live.jpg).
        // A card whose picture does not answer (the frame not taken yet, or cleared an hour after the end) shows the
        // site's art instead (Shared ov-home.js).
        const sid = Number(p.stream_id);
        const thumb = Number.isSafeInteger(sid) && sid > 0 ? `https://openvibe.live/api/thumbnails/stream-${sid}-live.jpg` : null;
        return { items: [item({ service: 'live', type: 'stream', id: idOf(event, p, 'stream_id') || String(channel.username || 'live'), kind: 'live',
            title: p.title ? `${name} went live: ${clean(p.title, 160)}` : `${name} went live`, url,
            subject: who, at: p.started_at || at, live_now: true, ...(thumb ? { media: { thumb } } : {}) })], remove: [] };
    }
    if (type === 'mediahub.video.published') {
        const url = urlOf(p);
        if (!url) return { items: [], remove: [] };
        // Position the card at the upload's actual publication time, not the event envelope timestamp (which can
        // differ and must not make arrival order change the feed position).
        return { items: [item({ service: 'media-hub', type: 'video', id: idOf(event, p, 'video_id'), kind: 'video',
            title: clean(p.title, 160) || 'A video', text: p.description || p.excerpt, url, media: mediaOf(p), counts: countsOf(p),
            at: store.iso(p.published_at) || at })], remove: [] };
    }
    if (type === 'mediahub.picture.uploaded') {
        const url = urlOf(p);
        if (!url) return { items: [], remove: [] };
        return { items: [item({ service: 'media-hub', type: 'picture', id: idOf(event, p, 'picture_id'), kind: 'pic',
            title: clean(p.title || p.caption, 160) || 'A picture', url, media: mediaOf(p), counts: countsOf(p) })], remove: [] };
    }
    if (type === 'games.world.published') {
        const url = urlOf(p);
        if (!url) return { items: [], remove: [] };
        return { items: [item({ service: 'games', type: 'world', id: idOf(event, p, 'world_id'), kind: 'game',
            title: clean(p.title, 160) || 'A new world', text: textOf(p, ['description']), url, media: mediaOf(p), keep: keepOf(p, ['title'], ['description']) })], remove: [] };
    }
    if (type === 'network.module.updated') {
        // The game-progress module (games.progress.summary): a public level becomes one game card per level.
        const ns = clean(p.namespace, 60);
        const level = Number(p.public && p.public.level);
        const who = userOf(p.owner) || subject;
        if (ns !== 'games.progress.summary' || !Number.isSafeInteger(level) || level < 1 || level > 100000 || !who) return { items: [], remove: [] };
        const game = clean(p.public && (p.public.title || p.public.game), 80) || 'an OpenVibe game';
        return { items: [item({ service: 'games', type: 'level', id: `${who}:${level}`, kind: 'game',
            title: `Reached level ${level} in ${game}`, url: 'https://openvibe.games/', at })], remove: [] };
    }
    if (type === 'games.skill.leveled') {
        const url = https(p.url) || 'https://openvibe.games/';
        const level = Number(p.level);
        return { items: [item({ service: 'games', type: 'level', id: `${subject || idOf(event, p, 'game')}:${Number.isSafeInteger(level) ? level : idOf(event, p, 'level')}`, kind: 'game',
            title: `Reached level ${Number.isSafeInteger(level) ? level : '?'} in ${clean(p.game_name || p.world || 'a game', 80)}`, url, at })], remove: [] };
    }
    if (type === 'blog.post.published' || type === 'blog.post.updated' || type === 'wiki.page.published' || type === 'wiki.page.updated' || type === 'news.story.published' || type === 'news.story.updated') {
        const url = urlOf(p);
        if (!url) return { items: [], remove: [] };
        const service = type.startsWith('blog') ? 'blog' : type.startsWith('wiki') ? 'wiki' : 'news';
        const kind = service === 'blog' ? 'update' : service === 'wiki' ? 'wiki' : 'news';
        // A post by its own title when the event carries one (12-11: every blog post came twice, once as "New post on the
        // openvibe blog"); the blog's name only when it does not.
        const title = service === 'blog'
            ? (clean(p.title, 160) || (p.blog ? `New post on the ${clean(p.blog.handle || p.blog, 60)} blog` : 'New post on an OpenVibe blog'))
            : service === 'wiki' ? (clean(p.title, 160) || `Wiki: ${clean(p.space, 40)} / ${clean(p.slug, 60)}`)
                : `News: ${clean(p.topic, 60) || clean(p.title, 120) || 'a new story'}`;
        // The id the producer names it by (the envelope's subject: a Blog pst_…, a Wiki pg_…), the same one its withdrawal
        // names; never a field that names the blog or space it sits in.
        const id = service === 'news' ? idOf(event, p, 'news_id', 'page_id', 'post_id') : idOf(event, p, service === 'wiki' ? 'page_id' : 'post_id');
        // A Blog edit (blog.post.updated: a new revision, visibility or address) refreshes the card where it stands; a Wiki
        // or News update moves it (touch), as before.
        // A Wiki page is wiki/page/<page id>, the row the Wiki search read writes too: one card whichever comes first.
        return { items: [item({ service, type: service === 'news' ? 'story' : service === 'wiki' ? 'page' : 'post', id, kind,
            title, text: textOf(p, ['description', 'excerpt', 'summary']), url, media: mediaOf(p), counts: countsOf(p),
            keep: keepOf(p, service === 'news' ? ['topic', 'title'] : ['title'], ['description', 'excerpt', 'summary']),
            ...(type.endsWith('.updated') && service !== 'blog' ? { touch: true } : {}) })], remove: [] };
    }
    if (type === 'news.story.unpublished' || type === 'news.story.retracted') {
        return { items: [], remove: [{ service: 'news', type: 'story', id: idOf(event, p, 'story_id') }] };
    }
    if (type === 'chat.room.message.created') {
        const room = p.room && typeof p.room === 'object' ? p.room : {};
        const slug = clean(room.slug, 64);
        const when = store.iso(p.created_at) || at;
        if (!slug) return { items: [], remove: [] };
        const hour = String(when).slice(0, 13);
        return { items: [item({ service: 'chat', type: 'hour', id: `${slug}:${hour}`, kind: 'chat',
            title: `A busy hour in #${clean(room.name || slug, 60)}`, text: '1 message', url: `https://openvibe.chat/r/${encodeURIComponent(slug)}`,
            subject: null, at: `${hour}:00:00.000Z`, counts: { comments: 1 } })], remove: [] };
    }
    if (type === 'deals.offer.created' || type === 'deals.offer.updated') {
        const url = urlOf(p);
        if (!url) return { items: [], remove: [] };
        return { items: [item({ service: 'deals', type: 'offer', id: idOf(event, p, 'offer_id'), kind: 'deal',
            title: clean(p.title, 160) || 'A deal', text: textOf(p, ['description', 'excerpt']), url, media: mediaOf(p), counts: countsOf(p),
            keep: keepOf(p, ['title'], ['description', 'excerpt']),
            ...(type.endsWith('.updated') ? { touch: true } : {}) })], remove: [] };
    }
    if (type === 'deals.offer.expired') return { items: [], remove: [{ service: 'deals', type: 'offer', id: idOf(event, p, 'offer_id') }] };
    if (type === 'space.deploy.activated') {
        // A site going live (plan §AD.10 step 6): Space's payload names the site and the site is served at
        // https://<site>.openvibe.website/, so the card carries that address. One card a site: a later deploy refreshes
        // it; a rollback is not news.
        if (p.rollback === true) return { items: [], remove: [] };
        const site = typeof p.site === 'string' && SPACE_SITE.test(p.site) ? p.site : null;
        const url = urlOf(p) || (site ? `https://${site}.${SPACE_SITES_DOMAIN}/` : null);
        if (!url) return { items: [], remove: [] };
        return { items: [item({ service: 'space', type: 'space', id: p.site_id || idOf(event, p, 'deploy_id'), kind: 'space',
            title: clean(p.name || p.title, 160) || (site ? `${site}.${SPACE_SITES_DOMAIN}` : 'A new site'), text: textOf(p, ['description']), url,
            keep: keepOf(p, ['name', 'title'], ['description']) })], remove: [] };
    }
    return { items: [], remove: [] };
}

/** Apply mapped rows; a chat hour grows instead of duplicating. Every recorded public item with topics asks its topic
 * followers to be alerted — new or not (a replay retries a failed pass; tags may arrive later); topic-alerts.js keeps it
 * to one notice per recipient per canonical item and skips topics already done. */
async function apply(db, mapped, { notifications = null, log = console, now = Date.now() } = {}) {
    let n = 0;
    for (const a of mapped.authors || []) await topicAlerts.recordAuthor(db, a, a.subject);
    for (const it of mapped.items) {
        if (it.source_service === 'quest' && it.source_type === 'achievement') {
            const result = await store.upsertAchievement(db, it);
            if (!result.skipped) n++;
            continue;
        }
        if (it.source_service === 'chat' && it.source_type === 'hour') {
            const had = await db.prepare('SELECT counts, text FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ?').get('chat', 'hour', it.source_id);
            if (had) {
                const messages = Math.max(0, Number(had.counts && had.counts.comments) || 0) + 1;
                await db.prepare("UPDATE feed_items SET text = ?, counts = ?, updated_at = now() WHERE source_service = 'chat' AND source_type = 'hour' AND source_id = ?")
                    .run(`${messages} messages`, JSON.stringify({ comments: messages }), it.source_id);
                continue;
            }
        }
        let res;
        if (it.source_service === 'media-hub' && it.source_type === 'video') {
            // The shared per-video decision keeps a delayed publish event from resurrecting a withdrawn card or
            // replacing the site feed's current public metadata; unrelated event rows still go through upsertItem.
            // A skip over a current site card still names the stored row, so its topic followers are still asked
            // (once per canonical item); a withdrawn card has none and alerts nobody.
            res = await store.applyVideoEvent(db, it);
            if (res && res.skipped && !res.item) continue;
            if (!(res && res.skipped)) n++;
        } else {
            // A card its producer withdrew (store.withdrawItem) comes back only on a public event newer than the withdrawal;
            // an older one stores nothing, so it alerts nobody.
            res = await store.relistItem(db, it);
            if (res && res.skipped) continue;
            n++;
        }
        if (notifications && it.visibility === 'public') await alertRecorded(db, notifications, it, res && res.item, { log, now });
    }
    for (const r of mapped.remove) {
        if (r.at) await store.withdrawItem(db, r.service, r.type, r.id, r.at, { url: r.url || null });
        else await store.removeItem(db, r.service, r.type, r.id);
    }
    return n;
}

/**
 * Topic alerts for one recorded item (events pull and site-feeds share this). The stored row is the item's identity:
 * a post folded into its twin by address (store ONE_ROW_PER_URL) alerts as that row, and its stored author counts too.
 * The author is only a verified subject: the envelope's user actor or a site's own list, never payload flavour.
 */
async function alertRecorded(db, notifications, it, row, { log = console, now = Date.now() } = {}) {
    // Nothing stored, nothing alerted: the store keeps no card for an erased account (#1791) or a withdrawn video, and
    // its followers are not told about what the feed will never show.
    if (!row || !row.source_service) return { alerted: 0, reason: 'not-stored' };
    const src = row;
    const subjects = [it.actor_subject, row && row.actor_subject].filter(Boolean);
    try {
        // The stored row's source is the identity a shared address keys by (a reconnect folded into its broadcast is that
        // broadcast); the caller's own source, when it differs, may still have a recorded author.
        if (Array.isArray(it.topics) && it.topics.length && src !== it && (src.source_service !== it.source_service || src.source_type !== it.source_type || String(src.source_id) !== String(it.source_id))) {
            const own = await topicAlerts.recordedAuthor(db, { service: it.source_service, type: it.source_type, id: String(it.source_id) });
            if (own) subjects.push(own);
        }
        const out = await topicAlerts.alertTopicItem({ db, notifications, now, item: {
            source: { service: src.source_service, type: src.source_type, id: String(src.source_id) },
            url: (row && row.url) || it.url,
            // Every collector's shared address keys by source, whether or not it marked the row (review round 3 on #1555).
            urlShared: it.url_shared === true || topicAlerts.sharedUrl(src.source_service, src.source_type),
            // The card's title as stored: an update that left its title out (keep) carries only a stand-in ("A deal"),
            // and the card keeps its own (store.upsertItem).
            topics: it.topics, title: (row && row.title) || it.title, service: src.source_service, visibility: it.visibility,
            at: (row && row.occurred_at) || it.occurred_at, authorSubjects: [...new Set(subjects)],
        } });
        if (out.failed && log && log.warn) log.warn(`[Feed] topic alerts failed for ${it.source_service}:${it.source_type}:${it.source_id}: ${out.failed} recipient(s), retried at the next sighting`);
        return out;
    } catch (err) { if (log && log.warn) log.warn('[Feed] topic alerts', err.message); return null; }
}

function tokenSource({ privateKey, issuer }) {
    let cached = null;
    return () => {
        const now = Math.floor(Date.now() / 1000);
        if (cached && cached.exp - 60 > now) return cached.token;
        const claims = { iss: issuer, sub: 'svc:network', actor_type: 'service', aud: ['openvibe.events'],
            cap: ['events.event.read'], iat: now, exp: now + TOKEN_TTL_S, jti: `tok_${crypto.randomBytes(12).toString('hex')}` };
        assertValid('identity.service-token-claims@1', claims);
        cached = { token: serviceAuth.signServiceToken(claims, privateKey), exp: claims.exp };
        return cached.token;
    };
}

function createEventsPull({ db, eventsUrl, privateKey, issuer, fetchImpl = globalThis.fetch, log = console, now = () => Date.now(), notifications = null, onDocument = null }) {
    const base = String(eventsUrl || '').replace(/\/+$/, '');
    const token = privateKey && issuer ? tokenSource({ privateKey, issuer }) : null;
    let timer = null;
    let running = null;

    async function get(params) {
        const u = new URL('/api/v1/events', base);
        for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
        const res = await fetchImpl(u.href, { headers: { Authorization: `Bearer ${token()}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`Events ${res.status}`);
        return await res.json();
    }
    const saved = async () => {
        const row = await db.prepare('SELECT value FROM feed_state WHERE key = ?').get(CURSOR_KEY);
        return row && row.value && typeof row.value.cursor === 'string' ? row.value.cursor : null;
    };
    const save = async (cursor) => {
        await db.prepare(`INSERT INTO feed_state (key, value, updated_at) VALUES (?, ?, now())
            ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`).run(CURSOR_KEY, JSON.stringify({ cursor, at: new Date(now()).toISOString() }));
    };

    /** Read pages after the saved cursor. A fresh feed starts at the head (the API collectors cover the look-back). */
    async function pullOnce({ pages = MAX_PAGES } = {}) {
        if (!base || !token) return { skipped: 'events not configured' };
        let cursor = await saved();
        if (!cursor) {
            const head = await get({ limit: '1' });
            if (typeof head.latest_cursor === 'string') { await save(head.latest_cursor); return { bootstrapped: true }; }
            return { bootstrapped: false };
        }
        let created = 0, seen = 0;
        for (let i = 0; i < pages; i++) {
            const out = await get({ topic: '*', after: cursor, limit: String(PAGE) });
            const events = Array.isArray(out.events) ? out.events : [];
            for (const row of events) {
                seen++;
                const mapped = eventToItems(row && row.event);
                created += await apply(db, mapped, { notifications, log, now: now() });
                const news = onDocument && documentNews(row && row.event);
                if (news) await onDocument(news);
            }
            if (typeof out.next_cursor === 'string') { cursor = out.next_cursor; await save(cursor); }
            if (!events.length || !out.next_cursor) break;
        }
        return { seen, created };
    }

    function start({ every = 20_000 } = {}) {
        if (timer || !base || !token) return;
        const tick = () => { if (!running) running = pullOnce().catch((err) => log.warn && log.warn('[Feed events]', err.message)).finally(() => { running = null; }); };
        timer = setInterval(tick, every);
        if (timer.unref) timer.unref();
        const first = setTimeout(tick, 2500);
        if (first.unref) first.unref();
        timer.first = first;
    }
    function stop() {
        if (timer) clearInterval(timer);
        if (timer && timer.first) clearTimeout(timer.first);
        timer = null;
    }
    return { pullOnce, start, stop, eventToItems, apply };
}

module.exports = { eventToItems, documentNews, apply, alertRecorded, createEventsPull, SITE };
