'use strict';
// Plan card 31 (SRC-01), the older readers: Community, Games' achievements, Pics, Live's Rundown episodes, Live's
// recordings and clips, and Space remove a card their source stopped listing only after two reads in a row missed it.
// One read that misses a row leaves the row and a receipt; a read that lists it again clears the receipt; an empty
// answer, one whose entries name nothing and a failed one remove nothing; the second miss removes it. A row the source
// still names but marks not public leaves on that read. A site list that cannot be believed does not reset these readers' receipts.
// Synthetic rows only; fetch is a stub.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createFeedSources } = require('../server/feed/sources');

const NOW = Date.parse('2026-12-23T09:00:00.000Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const ULID = (n) => `01M6SV8E153FM2T70WAF14TB${String(n).padStart(2, '0')}`;
const PLAYER = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';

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
        communityUrl: 'https://community.test', playUrl: 'https://play.test', picsUrl: 'https://pics.test', liveUrl: 'https://live.test', spaceUrl: 'https://space.test',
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
            list: (xs) => ({ items: xs.map((x, i) => ({ id: x, type: 'paste', title: `Paste ${x}`, url: `https://openvibe.community/p/${x}`, at: ago(10 + i) })) }),
            nameless: { items: [{ type: 'paste', title: 'A paste', url: 'https://openvibe.community/p/x', at: ago(1) }] } },
        { name: 'Games', service: 'games', type: 'achievement', path: '/api/v1/achievements/feed', run: () => src.playAchievements(),
            list: (xs) => ({ items: xs.map((x, i) => ({ id: x.split(':')[2], player: PLAYER, title: 'scraplandia', title_name: 'Scraplandia', name: `Badge ${x}`,
                description: '', unlocked_at: ago(10 + i) })), next: null }),
            nameless: { items: [{ player: PLAYER, title: 'scraplandia', name: 'A badge', unlocked_at: ago(1) }], next: null } },
        { name: 'Pics', service: 'pics', type: 'picture', path: '/api/v1/gallery', run: () => src.publicPictures(),
            list: (xs) => ({ pictures: xs.map((x, i) => ({ id: x, listed: true, title: `Picture ${x}`, published_at: ago(10 + i),
                links: { page: `https://openvibe.pics/p/${x}`, thumb: `https://openvibe.media/t/${x}.jpg` } })), next: null }),
            nameless: { pictures: [{ listed: true, title: 'A picture', links: { page: 'https://openvibe.pics/p/x', thumb: 'https://openvibe.media/t/x.jpg' } }], next: null } },
        { name: 'Rundown', service: 'live', type: 'episode', path: '/api/rundown/streams', run: () => src.rundownEpisodes(),
            list: (xs) => ({ streams: xs.map((x, i) => ({ stream_id: Number(x), live: false, title: `Episode ${x}`, started_at: ago(60 + i),
                episode: { title: `Episode ${x}`, audience: 'public', aired_at: ago(60 + i) } })), next: null }),
            nameless: { streams: [{ live: false, title: 'An episode', episode: { title: 'An episode', audience: 'public', aired_at: ago(1) } }], next: null } },
        { name: 'Live recordings', service: 'live', type: 'recording', path: '/api/content/feed', run: () => src.publicContent(),
            extra: { '/api/streams': { streams: [] } },
            list: (xs) => ({ sources: { vods: 'ok', clips: 'ok' }, items: xs.map((x, i) => ({ kind: 'vod', id: x, href: `https://openvibe.video/watch?v=${x}`,
                title: `Stream ${x}`, created_at: ago(120 + i), channel: { username: 'alex' } })), next: null }),
            nameless: { sources: { vods: 'ok', clips: 'ok' }, items: [{ kind: 'vod', href: 'https://openvibe.video/watch?v=x', title: 'A stream', created_at: ago(1) }], next: null } },
        { name: 'Space', service: 'space', type: 'space', path: '/api/v1/apps/gallery', run: () => src.publicSpaces(),
            list: (xs) => ({ spaces: xs.map((x, i) => ({ id: x, name: `Space ${x}`, url: `https://openvibe.space/s/${x}`, published_at: NOW - (10 + i) * 60_000 })), next_cursor: null }),
            nameless: { spaces: [{ name: 'A space', url: 'https://openvibe.space/s/x', published_at: NOW - 60_000 }], next_cursor: null } },
    ];
    const keyset = {
        Community: ['qa_1', 'qa_2', 'qa_3'],
        Games: [1, 2, 3].map((n) => `${PLAYER}:scraplandia:badge-${n}`),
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
        // An empty answer, one whose entries name nothing (a half-written one) and a failed one are no news that b is gone.
        await read(r.list([]));
        await read(r.nameless);
        await read(r.nameless);
        await assert.rejects(read(500), `${r.name}: a failed read throws`);
        assert.deepStrictEqual(await ids(r.service, r.type), [a, b, c], `${r.name}: an empty, nameless or failed read removes nothing`);
        assert.strictEqual(await misses(r.service, r.type, a), 0, `${r.name}: a nameless answer counts no miss`);
        // The second whole read in a row that misses b removes it, and its receipt with it.
        await read(r.list([a, c]));
        assert.deepStrictEqual(await ids(r.service, r.type), [a, c], `${r.name}: the second read that misses it removes it`);
        assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM feed_item_misses').get()).n), 0, `${r.name}: no receipt is left behind`);
    }

    // A source that still names a row but says it is not public withdraws it: that is no silence to doubt, so it leaves on
    // this read, not the next whole one, and a later page that fails does not keep it on the public feed.
    const episode = (id, audience) => ({ stream_id: id, live: false, title: `Episode ${id}`, started_at: ago(60),
        episode: { title: `Episode ${id}`, audience, aired_at: ago(60) } });
    answer = { '/api/rundown/streams': { streams: [episode(6001, 'public'), episode(6002, 'public'), episode(6003, 'public')], next: null } };
    await src.rundownEpisodes();
    const mine = async (service, type, re) => (await ids(service, type)).filter((x) => re.test(x));
    assert.deepStrictEqual(await mine('live', 'episode', /^600/), ['6001', '6002', '6003']);
    answer = { 'before=p2': 500, '/api/rundown/streams': { streams: [episode(6001, 'public'), episode(6002, 'private'), episode(6003, 'people')], next: 'p2' } };
    await assert.rejects(src.rundownEpisodes(), 'the second page fails');
    assert.deepStrictEqual(await mine('live', 'episode', /^600/), ['6001'], 'an episode Live names as private or for some people leaves the feed on that read');
    const picture = (n, listed) => ({ id: `pic_${ULID(n)}`, listed, title: `Picture ${n}`, published_at: ago(10),
        links: { page: `https://openvibe.pics/p/${n}`, thumb: `https://openvibe.media/t/${n}.jpg` } });
    answer = { '/api/v1/gallery': { pictures: [picture(41, true), picture(42, true)], next: null } };
    await src.publicPictures();
    answer = { '/api/v1/gallery': { pictures: [picture(41, true), picture(42, false)], next: null } };
    await src.publicPictures();
    assert.deepStrictEqual(await mine('pics', 'picture', /4[12]$/), [`pic_${ULID(41)}`], 'a picture Pics names as unlisted leaves the feed on that read');
    await db.prepare('DELETE FROM feed_item_misses').run();   // the two reads above missed the loop's rows: start the site-list check clean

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

    // Main's whole list (`complete`, #1600) owns its removals and breaks every other chain of the site, but not the ones
    // the recordings reader is counting: a believed empty Live list keeps that reader's receipt, and its next miss
    // still removes the row.
    answer = { '/api/streams': { streams: [] }, '/api/content/feed': rec.list(['rec1', 'rec4', 'rec5']) };
    await src.publicContent();
    answer = { '/api/streams': { streams: [] }, '/api/content/feed': rec.list(['rec1', 'rec4']) };
    await src.publicContent();
    assert.strictEqual(await misses('live', 'recording', 'rec5'), 1, 'the recordings reader counts a miss again');
    await db.prepare('INSERT INTO feed_item_misses (item_id) VALUES (?)').run(noteId);
    answer = { '/api/v1/feed/public': { site: 'live', site_name: 'Live', complete: true, total: 0, items: [] } };
    await src.runOnce({ force: true });
    assert.strictEqual(await misses('live', 'note', 'n1'), 0, "a whole site list clears the receipts it does not count");
    assert.strictEqual(await misses('live', 'recording', 'rec5'), 1, "and keeps the recordings reader's");
    answer = { '/api/streams': { streams: [] }, '/api/content/feed': rec.list(['rec1', 'rec4']) };
    await src.publicContent();
    assert.deepStrictEqual(await ids('live', 'recording'), ['rec1', 'rec4'], 'so its second miss after a whole list removes the recording');

    console.log('feed sources misses: Community, Games, Pics, Rundown, Live recordings and Space remove a card only after two reads miss it; a private one at once');
})().catch((err) => { console.error(err); process.exit(1); });
