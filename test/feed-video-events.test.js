'use strict';
// MediaHub video feed: event-only cards enter the HTTP publication ledger (withdrawn on first GET after removal),
// and a delayed public mediahub.video.published event cannot resurrect a card the site feed already withdrew.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const { eventToItems, apply } = require('../server/feed/events');

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-21T12:00:00.000Z');
    const rows = () => db.prepare("SELECT source_id, title FROM feed_items WHERE source_service = 'media-hub' AND source_type = 'video' ORDER BY source_id").all();
    const gone = () => db.prepare('SELECT source_id FROM feed_video_withdrawals ORDER BY source_id').all();
    const item = (id, title = 'A video') => ({ id, type: 'video', kind: 'video', title, url: `https://openvibe.video/u/${id}`, at: '2026-12-21T10:00:00.000Z' });
    const event = (id, title = 'A video') => ({
        event_id: `evt_${id}`, event_type: 'mediahub.video.published', version: 1, source: 'mediahub', visibility: 'public',
        actor: { type: 'user', id: 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W' }, subject: { type: 'video', id },
        timestamp: '2026-12-21T10:00:00.000Z',
        payload: { video_id: id, title, canonical_url: `https://openvibe.video/u/${id}`, published_at: '2026-12-21T10:00:00.000Z' },
    });
    const response = (body, etag) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', etag } });

    await db.prepare("DELETE FROM feed_items WHERE source_service = 'media-hub' AND source_type = 'video'").run();
    await db.prepare('DELETE FROM feed_video_withdrawals').run();

    // Event-first: the event creates a card before any HTTP feed GET; owner removal before the first GET still comes
    // through the feed's explicit withdrawal and records the marker.
    let mode = 'withdraw';
    const feeds = createSiteFeeds({
        db, now: () => t, log: null,
        sites: [{ id: 'media-hub', name: 'Video', url: 'https://openvibe.video' }],
        fetchImpl: async () => {
            if (mode === 'withdraw') return response({ site: 'media-hub', site_name: 'Video', items: [], withdrawn: [{ type: 'video', id: 'vup_A' }], restored: [] }, '"v0"');
            if (mode === 'restored') return response({ site: 'media-hub', site_name: 'Video', items: [], withdrawn: [], restored: [item('vup_A')] }, '"v1"');
            return response({ site: 'media-hub', site_name: 'Video', items: [item('vup_B', 'Site first')], withdrawn: [], restored: [] }, '"v2"');
        },
    });
    await apply(db, eventToItems(event('vup_A')));
    assert.deepStrictEqual((await rows()).map((x) => x.source_id), ['vup_A'], 'event-only card exists before any HTTP GET');
    await feeds.run();
    assert.deepStrictEqual(await rows(), [], 'the first GET withdrawal removes the event-only card');
    assert.deepStrictEqual((await gone()).map((x) => x.source_id), ['vup_A'], 'withdrawal marker is recorded');
    await apply(db, eventToItems(event('vup_A')));
    assert.deepStrictEqual(await rows(), [], 'a delayed public event cannot resurrect the withdrawn card');
    assert.deepStrictEqual((await gone()).map((x) => x.source_id), ['vup_A']);

    // The feed's restored entry (public again) clears the marker and the card returns.
    mode = 'restored';
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.deepStrictEqual((await rows()).map((x) => x.source_id), ['vup_A'], 'restored public card returns');
    assert.deepStrictEqual(await gone(), [], 'restore clears the withdrawal marker');

    // Site-first: the HTTP feed creates the card, then withdraws it; a later delayed event still cannot recreate it.
    mode = 'public';
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.deepStrictEqual((await rows()).map((x) => x.source_id), ['vup_A', 'vup_B'], 'site feed card exists');
    const publicEtag = '"v2"';
    assert.ok(publicEtag);
    // A withdrawal of vup_B only.
    const withdrawB = createSiteFeeds({
        db, now: () => t, log: null,
        sites: [{ id: 'media-hub', name: 'Video', url: 'https://openvibe.video' }],
        fetchImpl: async () => response({ site: 'media-hub', site_name: 'Video', items: [item('vup_A')], withdrawn: [{ type: 'video', id: 'vup_B' }], restored: [] }, '"v3"'),
    });
    t += 5 * 60 * 1000;
    await withdrawB.run();
    assert.deepStrictEqual((await rows()).map((x) => x.source_id), ['vup_A'], 'site-first withdrawal removes only vup_B');
    await apply(db, eventToItems(event('vup_B', 'Site first')));
    assert.deepStrictEqual((await rows()).map((x) => x.source_id), ['vup_A'], 'delayed event after site-first withdrawal does not recreate vup_B');
    assert.deepStrictEqual((await gone()).map((x) => x.source_id), ['vup_B']);

    console.log('feed-video-events: event-only cards reconcile through HTTP withdrawals and delayed events cannot resurrect them');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
