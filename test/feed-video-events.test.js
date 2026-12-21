'use strict';
// MediaHub video feed: event-only cards enter the HTTP publication ledger (withdrawn on first GET after removal),
// a delayed public mediahub.video.published event cannot resurrect a withdrawn card, and the shared per-video
// decision keeps the site feed's current public metadata in both arrival orders (including after a 304).
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const { eventToItems, apply } = require('../server/feed/events');

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-21T12:00:00.000Z');
    const rows = () => db.prepare("SELECT source_id, title FROM feed_items WHERE source_service = 'media-hub' AND source_type = 'video' ORDER BY source_id").all();
    const gone = () => db.prepare('SELECT source_id FROM feed_video_state WHERE withdrawn = true ORDER BY source_id').all();
    const state = (id) => db.prepare('SELECT withdrawn, site_metadata FROM feed_video_state WHERE source_id = ?').get(id);
    const meta = async (id) => {
        const row = await db.prepare("SELECT title, text, picture_url, counts, occurred_at FROM feed_items WHERE source_service = 'media-hub' AND source_type = 'video' AND source_id = ?").get(id);
        if (!row) return null;
        const at = row.occurred_at instanceof Date ? row.occurred_at.toISOString() : String(row.occurred_at || '');
        return { ...row, counts: typeof row.counts === 'string' ? JSON.parse(row.counts) : row.counts, occurred_at: at };
    };
    const item = (id, o = {}) => ({
        id, type: 'video', kind: 'video', title: o.title || 'A video',
        text: o.text === undefined ? 'Current caption' : o.text,
        url: `https://openvibe.video/u/${id}`,
        at: o.at || '2026-12-21T10:00:00.000Z',
        picture: o.picture || 'https://openvibe.media/new.jpg',
        counts: o.counts || { views: 42 },
    });
    const event = (id, o = {}) => ({
        event_id: `evt_${id}_${o.n || 1}`, event_type: 'mediahub.video.published', version: 1, source: 'mediahub', visibility: 'public',
        actor: { type: 'user', id: 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W' }, subject: { type: 'video', id },
        timestamp: o.envelopeAt || o.at || '2026-12-21T10:00:00.000Z',
        payload: {
            video_id: id, title: o.title || 'A video', canonical_url: `https://openvibe.video/u/${id}`,
            published_at: o.at || '2026-12-21T10:00:00.000Z', description: o.description === undefined ? 'Old caption' : o.description,
            thumbnail_url: o.thumbnail || 'https://openvibe.media/old.jpg', counts: o.counts || { views: 1 },
        },
    });
    const response = (body, etag, status = 200) => new Response(status === 304 ? null : JSON.stringify(body),
        { status, headers: { 'content-type': 'application/json', etag } });
    const feedBody = (items = [], withdrawn = [], restored = []) => ({ site: 'media-hub', site_name: 'Video', items, withdrawn, restored });

    await db.prepare("DELETE FROM feed_items WHERE source_service = 'media-hub' AND source_type = 'video'").run();
    await db.prepare('DELETE FROM feed_video_state').run();

    let respond = async () => response(feedBody([], [{ type: 'video', id: 'vup_A' }]), '"v0"');
    const feeds = createSiteFeeds({
        db, now: () => t, log: null,
        sites: [{ id: 'media-hub', name: 'Video', url: 'https://openvibe.video' }],
        fetchImpl: async (url, init) => await respond(url, init),
    });

    // Event-first: the event creates a card before any HTTP feed GET; owner removal before the first GET still comes
    // through the feed's explicit withdrawal and records the decision.
    await apply(db, eventToItems(event('vup_A')));
    assert.deepStrictEqual((await rows()).map((x) => x.source_id), ['vup_A'], 'event-only card exists before any HTTP GET');
    await feeds.run();
    assert.deepStrictEqual(await rows(), [], 'the first GET withdrawal removes the event-only card');
    assert.deepStrictEqual((await gone()).map((x) => x.source_id), ['vup_A'], 'withdrawal is recorded');
    await apply(db, eventToItems(event('vup_A')));
    assert.deepStrictEqual(await rows(), [], 'a delayed public event cannot resurrect the withdrawn card');
    assert.deepStrictEqual((await gone()).map((x) => x.source_id), ['vup_A']);
    assert.strictEqual((await state('vup_A')).withdrawn, true);

    // The feed's restored entry (public again) clears withdrawal and returns the site's current metadata.
    respond = async () => response(feedBody([], [], [item('vup_A', { title: 'Restored title', text: 'Restored caption', picture: 'https://openvibe.media/restored.jpg', counts: { views: 9 } })]), '"v1"');
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.deepStrictEqual((await rows()).map((x) => x.source_id), ['vup_A'], 'restored public card returns');
    assert.deepStrictEqual(await gone(), [], 'restore clears the withdrawal');
    assert.strictEqual((await state('vup_A')).site_metadata, true);
    assert.deepStrictEqual(await meta('vup_A'), {
        title: 'Restored title', text: 'Restored caption', picture_url: 'https://openvibe.media/restored.jpg',
        counts: { views: 9 }, occurred_at: '2026-12-21T10:00:00.000Z',
    });
    // A delayed event after restoration cannot replace the restored public metadata.
    await apply(db, eventToItems(event('vup_A', { title: 'Old event title', description: 'Old event caption', thumbnail: 'https://openvibe.media/old.jpg', counts: { views: 1 } })));
    assert.deepStrictEqual((await meta('vup_A')).title, 'Restored title', 'late event preserves restored title');
    assert.deepStrictEqual((await meta('vup_A')).text, 'Restored caption', 'late event preserves restored caption');
    assert.strictEqual((await meta('vup_A')).picture_url, 'https://openvibe.media/restored.jpg');
    assert.deepStrictEqual((await meta('vup_A')).counts, { views: 9 });

    // Site-first: the HTTP feed creates the card with current metadata; a late publish event cannot replace it,
    // and a subsequent 304 leaves the current metadata intact.
    respond = async () => response(feedBody([item('vup_A', { title: 'Current title', text: 'Current caption', picture: 'https://openvibe.media/current.jpg', counts: { views: 42 } }), item('vup_B', { title: 'Site first' })]), '"v2"');
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.deepStrictEqual((await rows()).map((x) => x.source_id), ['vup_A', 'vup_B'], 'site feed cards exist');
    await apply(db, eventToItems(event('vup_A', { title: 'Old event title', description: 'Old event caption', thumbnail: 'https://openvibe.media/old.jpg', counts: { views: 1 } })));
    const current = await meta('vup_A');
    assert.strictEqual(current.title, 'Current title', 'late event does not replace current title');
    assert.strictEqual(current.text, 'Current caption', 'late event does not replace current caption');
    assert.strictEqual(current.picture_url, 'https://openvibe.media/current.jpg', 'late event does not replace current thumbnail');
    assert.deepStrictEqual(current.counts, { views: 42 }, 'late event does not replace current counts');
    respond = async (_url, init) => {
        const inm = init && init.headers && (init.headers['If-None-Match'] || init.headers['if-none-match']);
        assert.strictEqual(inm, '"v2"', 'conditional poll sends the stored validator');
        return response(null, '"v2"', 304);
    };
    t += 5 * 60 * 1000;
    const unchanged = await feeds.run();
    assert.strictEqual(unchanged.changed, 0, '304 leaves the feed untouched');
    assert.deepStrictEqual(await meta('vup_A'), current, '304 keeps the current public metadata');

    // Reverse arrival order: event first, then the site feed updates the metadata to the current public values;
    // a late event after that still cannot replace them.
    respond = async () => response(feedBody([], [], []), '"v3"');
    await apply(db, eventToItems(event('vup_C', { title: 'Old event title', description: 'Old event caption', thumbnail: 'https://openvibe.media/old.jpg', counts: { views: 1 } })));
    assert.strictEqual((await meta('vup_C')).title, 'Old event title', 'event creates the missing card');
    respond = async () => response(feedBody([item('vup_C', { title: 'Fresh title', text: 'Fresh caption', picture: 'https://openvibe.media/fresh.jpg', counts: { views: 7 } })]), '"v4"');
    t += 5 * 60 * 1000;
    await feeds.run();
    const fresh = await meta('vup_C');
    assert.strictEqual(fresh.title, 'Fresh title', 'site feed replaces event title');
    assert.strictEqual(fresh.text, 'Fresh caption', 'site feed replaces event caption');
    assert.strictEqual(fresh.picture_url, 'https://openvibe.media/fresh.jpg', 'site feed replaces event thumbnail');
    assert.deepStrictEqual(fresh.counts, { views: 7 }, 'site feed replaces event counts');
    await apply(db, eventToItems(event('vup_C', { n: 2, title: 'Stale event title', description: 'Stale event caption', thumbnail: 'https://openvibe.media/stale.jpg', counts: { views: 2 } })));
    assert.deepStrictEqual(await meta('vup_C'), fresh, 'a later late event preserves the current site metadata');

    // Site-first withdrawal removes only the named video and keeps delayed events out; unrelated events still apply.
    respond = async () => response(feedBody([item('vup_A')], [{ type: 'video', id: 'vup_B' }]), '"v5"');
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.deepStrictEqual((await rows()).map((x) => x.source_id), ['vup_A', 'vup_C'], 'site-first withdrawal removes only vup_B');
    await apply(db, eventToItems(event('vup_B', { title: 'Site first' })));
    assert.deepStrictEqual((await rows()).map((x) => x.source_id), ['vup_A', 'vup_C'], 'delayed event after site-first withdrawal does not recreate vup_B');
    assert.deepStrictEqual((await gone()).map((x) => x.source_id), ['vup_B']);
    const picture = { event_id: 'evt_pic_1', event_type: 'mediahub.picture.uploaded', version: 1, source: 'mediahub', visibility: 'public',
        actor: { type: 'user', id: 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W' }, subject: { type: 'picture', id: 'pic_1' },
        timestamp: '2026-12-21T10:00:00.000Z', payload: { picture_id: 'pic_1', title: 'A picture', canonical_url: 'https://openvibe.video/p/pic_1', uploaded_at: '2026-12-21T10:00:00.000Z' } };
    await apply(db, eventToItems(picture));
    const unrelated = await db.prepare("SELECT title FROM feed_items WHERE source_service = 'media-hub' AND source_type = 'picture' AND source_id = 'pic_1'").get();
    assert.strictEqual(unrelated && unrelated.title, 'A picture', 'unrelated media-hub events still apply while a video is withdrawn');

    // Publication clock vs envelope timestamp: the card's position must be the upload's publication time in both
    // arrival orders, after restoration, and across a 304.
    const clockState = { etag: '"c0"', respond: async () => response(feedBody(), '"c0"'), seenInm: [] };
    const clockFeeds = createSiteFeeds({
        db, now: () => t, log: null,
        sites: [{ id: 'media-hub', name: 'Video', url: 'https://openvibe.video' }],
        fetchImpl: async (_url, init) => {
            clockState.seenInm.push(init && init.headers ? init.headers['If-None-Match'] : null);
            return await clockState.respond();
        },
    });
    const PUB = '2026-12-21T08:15:00.000Z';
    const ENVELOPE = '2026-12-21T12:34:56.000Z';
    // Site-first with the site's publication time, then a late event carrying a different envelope timestamp.
    clockState.respond = async () => response(feedBody([item('vup_D', { at: PUB, title: 'Site clock' })]), '"c1"');
    t += 5 * 60 * 1000;
    await clockFeeds.run();
    assert.strictEqual((await meta('vup_D')).occurred_at, PUB, 'site-first uses site publication time');
    await apply(db, eventToItems(event('vup_D', { at: PUB, envelopeAt: ENVELOPE, title: 'Late envelope' })));
    assert.strictEqual((await meta('vup_D')).occurred_at, PUB, 'late event keeps the publication position, not its envelope clock');
    assert.strictEqual((await meta('vup_D')).title, 'Site clock', 'late event still preserves site metadata');
    clockState.respond = async () => { assert.strictEqual(clockState.seenInm.at(-1), '"c1"', 'conditional clock poll sends ETag'); return response(null, null, 304); };
    t += 5 * 60 * 1000;
    await clockFeeds.run();
    assert.strictEqual((await meta('vup_D')).occurred_at, PUB, '304 preserves the publication position');

    // Event-first with a distinct envelope clock uses payload.published_at, then the site feed keeps that position.
    const PUB2 = '2026-12-21T07:45:00.000Z';
    await apply(db, eventToItems(event('vup_E', { at: PUB2, envelopeAt: ENVELOPE, title: 'Event clock' })));
    assert.strictEqual((await meta('vup_E')).occurred_at, PUB2, 'event-first card uses payload publication time, not envelope timestamp');
    clockState.respond = async () => response(feedBody([item('vup_D', { at: PUB, title: 'Site clock' }), item('vup_E', { at: PUB2, title: 'Site clock E' })]), '"c2"');
    t += 5 * 60 * 1000;
    await clockFeeds.run();
    assert.strictEqual((await meta('vup_E')).occurred_at, PUB2, 'site feed after event-first keeps the same publication position');
    assert.strictEqual((await meta('vup_E')).title, 'Site clock E');

    // Restoration uses the restored item's original publication time even when a delayed event has another envelope clock.
    clockState.respond = async () => response(feedBody([item('vup_D', { at: PUB, title: 'Site clock' }), item('vup_E', { at: PUB2, title: 'Site clock E' })], [{ type: 'video', id: 'vup_F' }]), '"c3"');
    t += 5 * 60 * 1000;
    await clockFeeds.run();
    assert.ok((await gone()).some((x) => x.source_id === 'vup_F'), 'vup_F withdrawal recorded before restoration');
    const RESTORED = '2026-12-21T06:15:00.000Z';
    clockState.respond = async () => response(feedBody([item('vup_D', { at: PUB, title: 'Site clock' }), item('vup_E', { at: PUB2, title: 'Site clock E' })], [], [item('vup_F', { at: RESTORED, title: 'Restored clock' })]), '"c4"');
    t += 5 * 60 * 1000;
    await clockFeeds.run();
    assert.strictEqual((await meta('vup_F')).occurred_at, RESTORED, 'restoration takes the restored item publication time');
    assert.strictEqual((await meta('vup_F')).title, 'Restored clock');
    await apply(db, eventToItems(event('vup_F', { at: RESTORED, envelopeAt: ENVELOPE, title: 'Old event F' })));
    assert.strictEqual((await meta('vup_F')).occurred_at, RESTORED, 'late event after restoration keeps publication position');
    assert.strictEqual((await meta('vup_F')).title, 'Restored clock', 'late event after restoration keeps restored metadata');

    console.log('feed-video-events: event-only cards reconcile through HTTP withdrawals and delayed events cannot resurrect them');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
