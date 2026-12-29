'use strict';
const assert = require('node:assert/strict');
const express = require('express');
const { parseHTML } = require('linkedom');
const { getDb } = require('../server/db/database');
const { createPublicProfiles, recentCandidates, recentLivePictures } = require('../server/profile/public');
const { laterFrame, storedLater } = require('../server/feed/stream-pictures');
const A = 'usr_01JZ0000000000000000000AAA';
const cover = 'https://openvibe.media/o/channel-cover';
const recording = 'https://openvibe.media/o/stream-recording';
const hidden = 'https://openvibe.media/o/not-a-public-recording';
const started = '2026-12-26T12:00:00Z';
const at = Date.parse(started);
const late = id => `https://openvibe.live/api/thumbnails/stream-${id}-${at + 120_000}.jpg`;
const first = id => `https://openvibe.live/api/thumbnails/first-${id}.jpg`;
const avatar = `https://openvibe.network/avatar/u/${A}?s=64`;
const channel = { subject_id: A, is_nsfw: 0, force_nsfw: 0, offline_banner_url: cover };
const vods = [
    { id: 'r1', stream_id: 9, visibility: 'public', title: 'Public recording', thumbnail_url: recording },
    { id: 'r2', stream_id: 10, visibility: 'unlisted', title: 'Unlisted recording', thumbnail_url: hidden },
    { id: 'r3', stream_id: 11, visibility: 'private', title: 'Private recording', thumbnail_url: hidden },
    { id: 'r4', stream_id: 12, visibility: 'public', is_nsfw: 1, title: 'Adult recording', thumbnail_url: hidden },
];
const pictures = recentLivePictures({ vods }, channel);
assert.deepEqual(pictures, { recordings: { 9: recording }, cover });
assert.equal(recentLivePictures({ vods }, { ...channel, force_nsfw: 1 }).cover, null);
assert.equal(laterFrame(first(9), 9, started, 'https://openvibe.live', at + 180_000), null);
assert.equal(laterFrame(late(10), 9, started, 'https://openvibe.live', at + 180_000), null);
assert.equal(laterFrame(late(9), 9, started, 'https://openvibe.live', at + 180_000), late(9));
assert.equal(laterFrame(`https://openvibe.live/api/thumbnails/stream-9-${at + 1000}.jpg`, 9, started, 'https://openvibe.live', at + 180_000), null);
assert.equal(storedLater(first(9), 9), null);
assert.equal(storedLater(late(10), 9), null);
const urls = (c) => c.map(x => x.url);
assert.deepEqual(urls(recentCandidates({ streamId: '9', picture: first(9), laterPicture: late(9) }, { recentPictures: pictures }, avatar)), [recording, late(9), cover, avatar]);
assert.deepEqual(urls(recentCandidates({ streamId: '10', picture: first(10), laterPicture: late(10) }, { recentPictures: pictures }, avatar)), [late(10), cover, avatar]);
assert.deepEqual(urls(recentCandidates({ streamId: '11', picture: first(11) }, { recentPictures: pictures }, avatar)), [cover, avatar]);
assert.deepEqual(recentCandidates({ streamId: '13', picture: first(13) }, {}, avatar), [{ url: avatar, kind: 'avatar' }]);
assert.deepEqual(recentCandidates({ streamId: '13', picture: first(13) }, {}, null), []);

(async () => {
    const db = getDb();
    await db.prepare("INSERT INTO users (id,username,password_hash,role,display_name,subject_id,profile_public) VALUES (91,'ana','x','user','Ana',?,1)").run(A);
    for (const [id, type, kind, vis, pic, later] of [
        [9, 'stream', 'live', 'public', first(9), late(9)],
        [10, 'watched', 'stream', 'public', first(10), late(10)],
        [11, 'watched', 'stream', 'public', first(11), null],
        [12, 'stream', 'live', 'followers', hidden, late(12)],
    ]) await db.prepare(`INSERT INTO feed_items (source_service,source_type,source_id,kind,title,url,site,site_name,actor_subject,visibility,picture_url,later_picture_url,occurred_at)
        VALUES ('live',?,?,?,?,?,'live','Live',?,?,?,?,?)`).run(type, String(id), kind, 'Stream ' + id, 'https://openvibe.live/replay/' + id, A, vis, pic, later, started);
    let reads = 0;
    const fetchImpl = async (url) => {
        if (String(url).includes('/api/streams/channel/by-subject/')) {
            reads++;
            return { ok: true, status: 200, json: async () => ({ channel, streams: [], vods }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };
    const profiles = createPublicProfiles({ db, fetchImpl, liveUrl: 'http://live.test', communityUrl: 'http://x.test', spaceUrl: 'http://x.test',
        inventoryUrl: 'http://x.test', questUrl: 'http://x.test', playUrl: 'http://x.test', now: () => at + 600_000, log: { warn() {} } });
    const app = express();
    app.get('/@:username', profiles.pageHandler);
    app.use((req, res) => res.status(404).send('not found'));
    const srv = await new Promise(ok => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    try {
        const get = async () => {
            const r = await fetch(`http://127.0.0.1:${srv.address().port}/@ana`);
            assert.equal(r.status, 200);
            return parseHTML(await r.text()).document;
        };
        const doc = await get();
        const section = doc.querySelector('[aria-labelledby="pf-recent"]');
        const cards = new Map([...section.querySelectorAll('.pf-place')].map(li => [li.querySelector('strong').textContent, li]));
        const candidates = title => urls(JSON.parse(cards.get(title).querySelector('[data-pf-pictures]').dataset.pfPictures));
        assert.deepEqual(candidates('Stream 9'), [recording, late(9), cover, avatar]);
        assert.deepEqual(candidates('Stream 10'), [late(10), cover, avatar]);
        assert.deepEqual(candidates('Stream 11'), [cover, avatar]);
        assert.equal(cards.has('Stream 12'), false, 'nonpublic feed row is absent');
        assert.ok(!section.innerHTML.includes('not-a-public-recording') && !section.innerHTML.includes('/first-'), 'no first frame or private/unlisted thumbnail');
        await get();
        assert.equal(reads, 1, 'same cached public channel read serves both profile views');
    } finally { await new Promise(ok => srv.close(ok)); }
    console.log('profile recent pictures: exact stream recording, later frame, cover, avatar, absence and public-only cached reads');
})().catch(e => { console.error(e); process.exitCode = 1; });
