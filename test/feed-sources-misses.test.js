'use strict';
// Plan card 31 (SRC-01), the older readers: Community, Pics, Live's Rundown episodes, Live's recordings and clips, and
// Space remove a card their source stopped listing only after two reads in a row missed it. One read that misses a row
// leaves the row and a receipt; a read that lists it again clears the receipt; an empty answer and a failed one remove
// nothing; the second miss removes it. A site list that cannot be believed does not reset these readers' receipts.
// Synthetic rows only; fetch is a stub.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createFeedSources } = require('../server/feed/sources');

const NOW = Date.parse('2026-12-23T09:00:00.000Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const ULID = (n) => `01M6SV8E153FM2T70WAF14TB${String(n).padStart(2, '0')}`;

(async () => {
    const db = getDb();
    let clock = NOW;
    let answer = {};   // path needle → body, or a number for an error status
    const headers = { get: () => null };
    const fetchImpl = async (url) => {
        const u = String(url);
        for (const [needle, body] of Object.entries(answer)) {
            if (!u.includes(needle)) continue;
            if (typeof body === 'number') return { ok: false, status: body, headers, async json() { return {}; } };
            return { ok: true, status: 200, headers, async json() { return typeof body === 'function' ? body(u) : body; } };
        }
        return { ok: false, status: 404, headers, async json() { return {}; } };
    };
    const src = createFeedSources({ db, now: () => clock, log: { warn() {} }, fetchImpl, config: { networkUrl: 'https://openvibe.network', feed: {
        sites: [{ id: 'live', name: 'Live', url: 'https://openvibe.live' }],
        communityUrl: 'https://community.test', picsUrl: 'https://pics.test', liveUrl: 'https://live.test', spaceUrl: 'https://space.test',
    } } });
    const ids = async (service, type) => (await db.prepare('SELECT source_id FROM feed_items WHERE source_service = ? AND source_type = ? ORDER BY source_id')
        .all(service, type)).map((r) => r.source_id);
    const misses = async (service, type, id) => {
        const r = await db.prepare(`SELECT m.misses FROM feed_item_misses m JOIN feed_items i ON i.id = m.item_id
            WHERE i.source_service = ? AND i.source_type = ? AND i.source_id = ?`).get(service, type, id);
        return r ? Number(r.misses) : 0;
    };

    // Each reader: its name, the source answer for a list of entries, the reader, and where its rows live.
    const readers = [
        { name: 'Community', service: 'community', type: 'paste', path: '/api/v1/activity', run: () => src.communityActivity(),
            list: (xs) => ({ items: xs.map((x, i) => ({ id: x, type: 'paste', title: `Paste ${x}`, url: `https://openvibe.community/p/${x}`, at: ago(10 + i) })) }) },
        { name: 'Pics', service: 'pics', type: 'picture', path: '/api/v1/gallery', run: () => src.publicPictures(),
            list: (xs) => ({ pictures: xs.map((x, i) => ({ id: x, listed: true, title: `Picture ${x}`, published_at: ago(10 + i),
                links: { page: `https://openvibe.pics/p/${x}`, thumb: `https://openvibe.media/t/${x}.jpg` } })), next: null }) },
        { name: 'Rundown', service: 'live', type: 'episode', path: '/api/rundown/streams', run: () => src.rundownEpisodes(),
            list: (xs) => ({ streams: xs.map((x, i) => ({ stream_id: Number(x), live: false, title: `Episode ${x}`, started_at: ago(60 + i),
                episode: { title: `Episode ${x}`, audience: 'public', aired_at: ago(60 + i) } })), next: null }) },
        { name: 'Live recordings', service: 'live', type: 'recording', path: '/api/content/feed', run: () => src.publicContent(),
            extra: { '/api/streams': { streams: [] } },
            list: (xs) => ({ sources: { vods: 'ok', clips: 'ok' }, items: xs.map((x, i) => ({ kind: 'vod', id: x, href: `https://openvibe.video/watch?v=${x}`,
                title: `Stream ${x}`, created_at: ago(120 + i), channel: { username: 'alex' } })), next: null }) },
        { name: 'Space', service: 'space', type: 'space', path: '/api/v1/apps/gallery', run: () => src.publicSpaces(),
            list: (xs) => ({ spaces: xs.map((x, i) => ({ id: x, name: `Space ${x}`, url: `https://openvibe.space/s/${x}`, published_at: NOW - (10 + i) * 60_000 })), next_cursor: null }) },
    ];
    const keyset = {
        Community: ['qa_1', 'qa_2', 'qa_3'],
        Pics: [`pic_${ULID(1)}`, `pic_${ULID(2)}`, `pic_${ULID(3)}`],
        Rundown: ['5001', '5002', '5003'],
        'Live recordings': ['rec1', 'rec2', 'rec3'],
        Space: [`spc_${ULID(1)}`, `spc_${ULID(2)}`, `spc_${ULID(3)}`],
    };

    for (const r of readers) {
        const [a, b, c] = keyset[r.name];
        const read = async (body) => { clock += 5 * 60_000; answer = { ...(r.extra || {}), [r.path]: body }; return await r.run(); };
        await read(r.list([a, b, c]));
        assert.deepStrictEqual(await ids(r.service, r.type), [a, b, c], `${r.name}: the first list is stored`);

        // One read that misses b (the middle of the list): b stays, with a receipt.
        await read(r.list([a, c]));
        assert.deepStrictEqual(await ids(r.service, r.type), [a, b, c], `${r.name}: one read that misses a row does not remove it`);
        assert.strictEqual(await misses(r.service, r.type, b), 1, `${r.name}: the miss is a receipt`);
        // The source lists b again: its receipt goes; the next miss is a first miss again.
        await read(r.list([a, b, c]));
        assert.strictEqual(await misses(r.service, r.type, b), 0, `${r.name}: a row listed again loses its receipt`);
        await read(r.list([a, c]));
        assert.strictEqual(await misses(r.service, r.type, b), 1, `${r.name}: a new chain starts at one`);
        // An empty answer and a failed one are no news that b is gone.
        await read(r.list([]));
        await assert.rejects(read(500), `${r.name}: a failed read throws`);
        assert.deepStrictEqual(await ids(r.service, r.type), [a, b, c], `${r.name}: an empty or failed read removes nothing`);
        // The second whole read in a row that misses b removes it, and its receipt with it.
        await read(r.list([a, c]));
        assert.deepStrictEqual(await ids(r.service, r.type), [a, c], `${r.name}: the second read that misses it removes it`);
        assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM feed_item_misses').get()).n), 0, `${r.name}: no receipt is left behind`);
    }

    // Live's own site list (site-feeds.js), when it cannot be believed (marked partial), clears its own receipts but not
    // the ones the recordings reader is counting: that reader's next miss still removes the row.
    await db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name, occurred_at)
        VALUES ('live', 'note', 'n1', 'post', 'A note', 'https://openvibe.live/n/1', 'live', 'Live', ?)`).run(ago(5));
    const noteId = (await db.prepare("SELECT id FROM feed_items WHERE source_service = 'live' AND source_type = 'note'").get()).id;
    await db.prepare('INSERT INTO feed_item_misses (item_id) VALUES (?)').run(noteId);
    const rec = readers.find((x) => x.name === 'Live recordings');
    answer = { '/api/streams': { streams: [] }, '/api/content/feed': rec.list(['rec1']) };
    await src.publicContent();
    assert.strictEqual(await misses('live', 'recording', 'rec3'), 1, 'the recordings reader counts a miss');
    // Every source runs once; only Live's site list answers, marked partial (the other readers fail and remove nothing).
    answer = { '/api/v1/feed/public': { site: 'live', site_name: 'Live', partial: true, items: [] } };
    await src.runOnce({ force: true });
    assert.strictEqual(await misses('live', 'note', 'n1'), 0, "the site list's doubt clears its own receipts");
    assert.strictEqual(await misses('live', 'recording', 'rec3'), 1, "and keeps the recordings reader's");
    answer = { '/api/streams': { streams: [] }, '/api/content/feed': rec.list(['rec1']) };
    await src.publicContent();
    assert.deepStrictEqual(await ids('live', 'recording'), ['rec1'], 'so its second miss removes the recording');

    console.log('feed sources misses: Community, Pics, Rundown, Live recordings and Space remove a card only after two reads miss it');
})().catch((err) => { console.error(err); process.exit(1); });
