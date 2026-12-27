'use strict';
// A page of recording and clip cards reads Media's playback views together, preserves live reactions,
// and keeps rendering if Media does not answer in time.
const assert = require('assert');
const { attachCounts, refOf, _cache, _likesCache } = require('../server/views/counts');

(async () => {
    _cache.clear(); _likesCache.clear();
    const items = [
        { ref: { service: 'live', kind: 'recording', id: '101' }, counts: { watchers: 1 } },
        { ref: { service: 'live', kind: 'clip', id: '202' }, counts: {} },
    ];
    assert.deepStrictEqual(items.map(refOf), [
        { service: 'media', kind: 'vod', id: '101' },
        { service: 'media', kind: 'clip', id: '202' },
    ]);
    const asked = [];
    await attachCounts(items, { fetchImpl: async (url) => {
        const u = new URL(url);
        asked.push(u);
        if (u.pathname === '/api/v1/views/counts') return { ok: true, async json() { return { counts: {
            'media:vod:101': { views: 12 }, 'media:clip:202': { views: 8 },
        } }; } };
        if (u.pathname === '/api/v1/comments/reactions') return { ok: true, async json() { return { counts: {
            'live:recording:101': { up: 2 },
        } }; } };
        return { ok: false };
    } });
    const reads = asked.filter((u) => u.pathname === '/api/v1/views/counts');
    assert.strictEqual(reads.length, 1, 'one Media request for the page');
    assert.deepStrictEqual(JSON.parse(reads[0].searchParams.get('refs')), [
        { service: 'media', kind: 'vod', id: '101' },
        { service: 'media', kind: 'clip', id: '202' },
    ]);
    assert.strictEqual(items[0].counts.views, 12);
    assert.strictEqual(items[0].counts.watchers, 1);
    assert.strictEqual(items[0].counts.likes, 2, 'reactions keep the Live card ref');
    assert.strictEqual(items[1].counts.views, 8);

    _cache.clear(); _likesCache.clear();
    const slow = [
        { ref: { service: 'live', kind: 'recording', id: '303' }, counts: { views: 4, watchers: 1 } },
        { ref: { service: 'live', kind: 'clip', id: '404' }, counts: {} },
    ];
    let timer;
    const settled = await Promise.race([attachCounts(slow, { timeoutMs: 20, fetchImpl: async (url) => {
        if (new URL(url).pathname === '/api/v1/views/counts') return new Promise(() => {});
        return { ok: false };
    } }).then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), 2000); })]);
    clearTimeout(timer);
    assert.strictEqual(settled, true, 'Media silence cannot hold the feed page');
    assert.deepStrictEqual(slow.map((item) => item.counts), [{ views: 4, watchers: 1 }, {}], 'keep a known source count and omit an unknown one');
    console.log('feed-recording-views: batched playback views, Live reactions, and bounded Media silence');
})().catch((error) => { console.error(error); process.exitCode = 1; });
