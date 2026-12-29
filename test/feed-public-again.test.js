'use strict';
// The owner, 2026-12-28: "make it so that when … they're publicized, it'll also … publicize those again … in the feed. And
// also if they publicize it … the rundown works … and it shows in the feed still, like if they do it after the fact".
// A recording made public (again), however old: Live's document for Search is the news, and at the next tick the feed reads
// down to the recording, its Rundown episode and its stream's "N people watched", each back at its own time. A new title is
// no news; made unlisted, the stream's cards are looked at at once; one Live's list does not have is not chased for ever.
// Synthetic rows only; fetch is a stub.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createFeedSources } = require('../server/feed/sources');
const { documentNews } = require('../server/feed/events');

const NOW = Date.parse('2026-12-28T22:00:00.000Z');
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();
const WHO = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
const event = (kind, type, id) => ({ event_type: `live.index_document.${kind}`, subject: { type, id: String(id) }, visibility: 'internal', payload: {} });

(async () => {
    assert.deepStrictEqual(documentNews(event('upserted', 'vod', 7)), { type: 'recording', id: '7', listed: true });
    assert.deepStrictEqual(documentNews(event('deleted', 'clip', 7)), { type: 'clip', id: '7', listed: false });
    for (const other of [null, {}, event('upserted', 'channel', 7), event('upserted', 'vod', '../x'), { event_type: 'live.stream.started', subject: { type: 'vod', id: '7' } }]) assert.strictEqual(documentNews(other), null);

    const db = getDb();
    let clock = NOW, open = false, pages = 0;
    // Live's list: 30 a page, newest first; the old recording (9001) stands on page 4.
    const vod = (id, h) => ({ kind: 'vod', id: String(id), href: `https://openvibe.video/watch?v=${id}`, title: `Stream ${id}`, created_at: ago(h), creator_subject_id: WHO, channel: { username: 'alex', display_name: 'Alex' } });
    const list = () => { const xs = Array.from({ length: 200 }, (_, i) => vod(8000 - i, 100 + i)); if (open) xs.splice(100, 0, vod(9001, 200.5)); return xs; };
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        const ok = (body) => ({ ok: true, status: 200, headers: { get: () => null }, async json() { return body; } });
        if (u.pathname === '/api/streams') return ok({ streams: [] });
        if (u.pathname === '/api/streams/shown') { const ids = u.searchParams.get('ids').split(',').map(Number); return ok({ shown: ids.filter((x) => x !== 501 || open), hidden: ids.filter((x) => x === 501 && !open), unknown: [] }); }
        if (u.pathname === '/api/content/feed') { pages++; const at = Number(u.searchParams.get('cursor') || 0), xs = list(); return ok({ sources: { vods: 'ok', clips: 'ok' }, items: xs.slice(at, at + 30), next: at + 30 < xs.length ? String(at + 30) : null }); }
        if (u.pathname === '/api/rundown/streams') return ok({ streams: [{ stream_id: 501, live: false, title: 'T', started_at: ago(480), user: { subject_id: WHO }, episode: { title: 'The old one', audience: open ? 'public' : 'link', aired_at: ago(480) } }], next: null });
        return { ok: false, status: 404, headers: { get: () => null }, async json() { return {}; } };
    };
    const src = createFeedSources({ db, now: () => clock, log: { warn() {} }, fetchImpl, config: { networkUrl: 'https://openvibe.network', feed: { liveUrl: 'https://live.test', sites: [] } } });
    const row = (type, id) => db.prepare("SELECT occurred_at FROM feed_items WHERE source_service = 'live' AND source_type = ? AND source_id = ?").get(type, String(id));
    const time = async (type, id) => { const r = await row(type, id); return r && new Date(r.occurred_at).toISOString(); };
    await db.prepare(`INSERT INTO creator_streams (stream_id, creator_subject, title, started_at, ended_at, duration_seconds, peak_viewers, received_at)
        VALUES (501, ?, 'Tokey', ?, ?, 600, 4, ?)`).run(WHO, ago(481), ago(480), ago(480));

    // Everything has run a moment ago: the recording is not public, nothing about it is in the feed.
    await src.runOnce({ force: true });
    assert.deepStrictEqual([await time('recording', 9001), await time('episode', 501), await time('watched', 501)].filter(Boolean), [], 'not public, not in the feed');

    // 1. Made public, 20 days after: at the next tick, a minute on, all three are there, at their own time.
    open = true; clock += 60_000; pages = 0;
    await src.heard(documentNews(event('upserted', 'vod', 9001)));
    const ran = (await src.runOnce()).map((r) => r.name);
    assert.deepStrictEqual(['public-content', 'rundown-episodes', 'watched-together'].filter((n) => !ran.includes(n)), [], `they run at once (${ran})`);
    assert.strictEqual(await time('recording', 9001), ago(200.5), 'the recording, where it was in order');
    assert.strictEqual(await time('episode', 501), ago(480), 'its Rundown');
    assert.strictEqual(await time('watched', 501), ago(480), '"4 people watched"');
    assert.strictEqual(pages, 4, 'read down to it and no further');

    // 2. A new title of a recording that is there is no news.
    clock += 60_000; pages = 0;
    await src.heard(documentNews(event('upserted', 'vod', 9001)));
    assert.deepStrictEqual((await src.runOnce()).filter((r) => r.name === 'public-content'), []);

    // 3. Unlisted again: the stream's cards are looked at at the next tick.
    open = false; clock += 60_000;
    await src.heard(documentNews(event('deleted', 'vod', 9001)));
    assert.ok((await src.runOnce()).some((r) => r.name === 'ended-streams'));
    clock += 60 * 60_000;
    await src.endedStreams();
    assert.ok(!await row('watched', 501), 'and leave');

    // 4. One Live's list never has: looked for once.
    clock += 60_000;
    await src.heard(documentNews(event('upserted', 'vod', 77)));
    await src.runOnce(); pages = 0; clock += 4 * 60_000;
    await src.runOnce();
    assert.ok(pages <= 2, `not chased again (${pages} pages)`);

    // 5. Without the news too: once an hour the streams of the last month without a card are asked about.
    open = true; clock += 61 * 60_000;
    await src.watchedTogether();
    assert.ok(await row('watched', 501), 'back within the hour');
    console.log('feed-public-again: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
