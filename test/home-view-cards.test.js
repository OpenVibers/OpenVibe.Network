'use strict';
// Task R1218-0600-2 (views plan step 5, Network feed): the front door's server-rendered Right now cards carry their
// view-store refs (site network), show the public number from Media's one store, and keep the source count on a miss.
const assert = require('assert');
const activity = require('../server/home/activity');
const home = require('../server/home/render');
const viewCounts = require('../server/views/counts');

activity.setEnabled(false);

const json = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });
function sourceFetch(url) {
    const u = new URL(String(url));
    if (u.pathname === '/api/streams') return json({ streams: [
        { id: 101, is_live: 1, is_nsfw: 0, username: 'alice', display_name: 'Alice', title: 'Live now', thumbnail_url: '/t/a.jpg', viewer_count: 3, category: 'tech' },
    ] });
    if (u.pathname === '/api/vods') return json({ vods: [
        { id: 9, username: 'gus', display_name: 'Gus', title: 'Long one', status: 'ready', visibility: 'public', duration_seconds: 4000, thumbnail_url: 'https://openvibe.media/t/9.jpg', view_count: 5, created_at: '2026-12-17T10:00:00Z' },
        { id: 10, username: 'zero', display_name: 'Zero', title: 'Recorded zero', status: 'ready', visibility: 'public', duration_seconds: 4000, view_count: 0, created_at: '2026-12-17T10:00:00Z' },
        { id: 11, username: 'source', display_name: 'Source kept', title: 'Missing Media counter', status: 'ready', visibility: 'public', duration_seconds: 4000, view_count: 8, created_at: '2026-12-17T10:00:00Z' },
        { id: 12, username: 'unknown', display_name: 'Unknown', title: 'No counter anywhere', status: 'ready', visibility: 'public', duration_seconds: 4000, created_at: '2026-12-17T10:00:00Z' },
    ] });
    if (u.pathname === '/api/pastes') return json({ pastes: [
        { slug: 'one', title: 'Screenshot one', visibility: 'public', type: 'screenshot', screenshot_url: 'https://openvibe.media/o/shot', views: 4, likes: 2, created_at: '2026-12-17T10:00:00Z' },
        { slug: 'two', title: 'Text paste', visibility: 'public', type: 'code', language: 'js', views: 7, created_at: '2026-12-17T10:00:00Z' },
    ] });
    if (u.pathname === '/feed.json') return json({ items: [] });
    if (u.pathname === '/api/v1/search') return json({ results: [] });
    return json({});
}

(async () => {
    // Source mapping keeps refs only for valid ids/slugs.
    assert.strictEqual(activity.liveStreams({ streams: [{ id: 7, is_live: 1, username: 'a', title: 't' }] })[0].viewRef, 'live:stream:7');
    assert.strictEqual(activity.liveStreams({ streams: [{ is_live: 1, username: 'a', title: 't' }] })[0].viewRef, null);
    assert.strictEqual(activity.recordings({ vods: [{ id: 9, username: 'a', title: 't', status: 'ready', visibility: 'public', duration_seconds: 1000 }] })[0].viewRef, 'media:vod:9');
    assert.strictEqual(activity.publicPastes({ pastes: [{ slug: 'hello', title: 't', visibility: 'public' }] })[0].viewRef, 'community:paste:hello');

    // One refresh reads Media's public counts for every ref the cards show.
    let askedRefs = null;
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/v1/views/counts') {
            askedRefs = JSON.parse(u.searchParams.get('refs'));
            return json({ counts: {
                'live:stream:101': { views: 11 },
                'media:vod:9': { views: 22 },
                'media:vod:10': { views: 0 },
                // Media returns views 0 for a missing counter too: 11 has a positive source count that must survive;
                // 12 has no view-store entry at all and no source counter, so it stays unknown rather than a fake zero.
                'media:vod:11': { views: 0 },
                'community:paste:one': { views: 33 },
                'community:paste:two': { views: 44 },
            } });
        }
        return sourceFetch(url);
    };
    const st = await activity.refresh({ fetch: fetchImpl });
    for (const ref of [
        { service: 'live', kind: 'stream', id: '101' },
        { service: 'media', kind: 'vod', id: '9' },
        { service: 'community', kind: 'paste', id: 'one' },
        { service: 'community', kind: 'paste', id: 'two' },
    ]) assert.ok(askedRefs.some((r) => r.service === ref.service && r.kind === ref.kind && r.id === ref.id), `asked ${ref.service}:${ref.kind}:${ref.id}`);
    assert.deepStrictEqual([st.live[0].viewRef, st.live[0].views], ['live:stream:101', 11]);
    const rec = (id) => st.recordings.find((r) => r.viewRef === `media:vod:${id}`);
    assert.deepStrictEqual([rec(9).views, rec(10).views, rec(11).views, rec(12).views], [22, 0, 8, null],
        'initialized positive and zero counters override; a missing counter keeps a positive source count or stays unknown');
    assert.strictEqual(activity.sourceView(undefined, null), null);
    assert.strictEqual(activity.sourceView('0'), 0);
    assert.deepStrictEqual(st.pastes.map((p) => [p.viewRef, p.views]), [['community:paste:one', 33], ['community:paste:two', 44]]);

    // The server-rendered cards carry the refs and the view-store public numbers; binary/page requests get the
    // Shared ov-views tracker through the navbar (which loads ov-views.js for [data-ov-view]).
    activity._set({ live: st.live, liveCount: st.liveCount, recordings: st.recordings, pastes: st.pastes, posts: [], jobs: [], codes: [] });
    const { html } = home.render();
    for (const ref of ['live:stream:101', 'media:vod:9', 'community:paste:one', 'community:paste:two']) {
        assert.ok(html.includes(`data-ov-view="${ref}" data-ov-view-site="network"`), `card carries ${ref} on site network`);
    }
    assert.ok(html.includes('22 views'), 'recording shows the view-store public count');
    assert.ok(html.includes('0 views'), 'a recorded zero is shown as 0 views, not hidden');
    assert.ok(html.includes('8 views'), 'a missing view-store counter keeps the positive source count');
    assert.ok(html.includes('33 views'), 'screenshot shows the view-store public count');
    assert.ok(html.includes('44 views'), 'text paste row shows the view-store public count');
    assert.ok(html.includes('LIVE · 3'), 'live badge still shows current viewers');
    assert.ok(!/href="https:\/\/openvibe\.video\/v\/12"[\s\S]{0,700}0 views/.test(html), 'an unknown counter is not rendered as a fake zero');

    // A Media view-store outage leaves each source's own count (no zeroing or invented number).
    viewCounts._cache.clear();
    const down = await activity.refresh({ fetch: async (url) => {
        if (String(url).includes('/api/v1/views/counts')) throw new Error('Media down');
        return sourceFetch(url);
    } });
    assert.strictEqual(down.recordings[0].views, 5, 'recording keeps its source count when Media is down');
    assert.deepStrictEqual(down.recordings.map((r) => r.views), [5, 0, 8, null], 'explicit zeros stay zeros and unknown counts stay absent on outage');
    assert.deepStrictEqual(down.pastes.map((p) => p.views), [4, 7], 'pastes keep their source counts when Media is down');
    console.log('home view cards: view-store refs and public counts on Right now cards, source fallback on outage');
})().catch((err) => { console.error(err); process.exit(1); });
