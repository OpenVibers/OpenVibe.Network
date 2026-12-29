'use strict';
// The owner, 2026-12-28, on the feed's "Alex went live", with the picture of a stream whose recording they had deleted: "These
// should prolly clear from feed when vod is deleted". Both cards about an ended stream ("X went live", "N people watched X
// live") leave once Live says the stream is not shown to everybody any more (GET /api/streams/shown), and are not made
// again; a stream on air, one never recorded and one Live cannot answer for keep theirs; a failed read changes nothing.
// Synthetic rows only; fetch is a stub.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createFeedSources } = require('../server/feed/sources');

const NOW = Date.parse('2026-12-28T22:00:00.000Z');
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const WHO = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';

(async () => {
    const db = getDb();
    let clock = NOW, hidden = new Set(), unknown = new Set(), down = false;
    const asked = [];
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        const headers = { get: () => null };
        if (down || u.pathname !== '/api/streams/shown') return { ok: false, status: down ? 503 : 404, headers, async json() { return {}; } };
        const ids = u.searchParams.get('ids').split(',');
        assert.ok(ids.length <= 100, 'Live is asked about at most 100 at once');
        asked.push(ids);
        const of = (set) => ids.filter((x) => set.has(x)).map(Number);
        return { ok: true, status: 200, headers, async json() { return { hidden: of(hidden), unknown: of(unknown), shown: ids.filter((x) => !hidden.has(x) && !unknown.has(x)).map(Number) }; } };
    };
    const src = createFeedSources({ db, now: () => clock, log: { warn() {} }, fetchImpl, config: { networkUrl: 'https://openvibe.network', feed: { liveUrl: 'https://live.test' } } });
    const cards = async () => (await db.prepare("SELECT source_type, source_id FROM feed_items WHERE source_service = 'live' AND source_type IN ('stream', 'watched') ORDER BY source_id, source_type").all())
        .map((r) => `${r.source_type} ${r.source_id}`);
    const { upsertItem } = require('../server/feed/store');
    const card = (type, id, min, over = {}) => upsertItem(db, { source_service: 'live', source_type: type, source_id: String(id), kind: type === 'stream' ? 'live' : 'stream',
        title: `Alex went live: ${id}`, url: `https://openvibe.live/replay/${id}`, site: 'live', site_name: 'Live', actor_subject: WHO, origin: 'user', occurred_at: ago(min), ...over });
    const ended = (id, min, peak = 4) => db.prepare(`INSERT INTO creator_streams (stream_id, creator_subject, title, started_at, ended_at, duration_seconds, peak_viewers, received_at)
        VALUES (?, ?, 'Tokey', ?, ?, 600, ?, ?)`).run(id, WHO, ago(min + 10), ago(min), peak, ago(min));

    await card('stream', 701, 60); await card('watched', 701, 50);       // deleted later
    await card('stream', 702, 40); await card('watched', 702, 30);       // never recorded, or public
    await card('stream', 703, 5, { live_now: true });                    // on air
    await card('stream', 704, 9 * 24 * 60); await card('watched', 704, 9 * 24 * 60);   // an old one, deleted too
    await card('stream', 705, 20);                                       // Media does not answer for its person
    await upsertItem(db, { source_service: 'live', source_type: 'recording', source_id: '701', kind: 'video', title: 'Recording: another stream', url: 'https://openvibe.video/watch?v=x',
        site: 'live', site_name: 'Live', actor_subject: WHO, origin: 'user', occurred_at: ago(300) });
    const all = await cards();

    // 1. Nothing hidden, or Live does not answer: every card stays.
    down = true;
    await assert.rejects(src.endedStreams(), /answered 503/);
    assert.deepStrictEqual(await cards(), all, 'a failed read removes nothing');
    down = false; unknown = new Set(['705']);
    assert.strictEqual(await src.endedStreams(), 0);
    assert.deepStrictEqual(await cards(), all);
    assert.ok(asked.flat().includes('704'), 'the first read asks about every one');
    assert.ok(!asked.flat().includes('703'), 'a stream on air is not asked about');

    // 2. The recording of 701 is deleted: both its cards go on the next read, in two minutes; nothing else does.
    hidden = new Set(['701', '704']); clock += 2 * 60_000; asked.length = 0;
    assert.strictEqual(await src.endedStreams(), 2);
    assert.deepStrictEqual(await cards(), all.filter((c) => !c.endsWith(' 701')));
    assert.ok(!asked.flat().includes('704'), 'between the hourly whole reads only the last three days are asked about');
    assert.ok(await db.prepare("SELECT 1 AS here FROM feed_items WHERE source_service = 'live' AND source_type = 'recording' AND source_id = '701'").get(), 'a recording with the same number is another thing');

    // 3. "N people watched" is made again from the analytics every ten minutes: not for a hidden stream, nor for one nobody can say.
    await ended(701, 50); await ended(702, 30); await ended(705, 20); await ended(706, 15);
    unknown = new Set(['705']);
    assert.strictEqual(await src.watchedTogether(), 1, 'only 706 is new');
    assert.deepStrictEqual((await cards()).filter((c) => /^watched/.test(c)), ['watched 702', 'watched 704', 'watched 706']);
    hidden = new Set(['701', '702', '704']);
    await src.watchedTogether();
    assert.ok(!(await cards()).includes('watched 702'), 'hidden since: this read takes it out too');
    down = true; await ended(707, 5);
    assert.strictEqual(await src.watchedTogether(), 0, 'Live is down: none is made');
    assert.ok((await cards()).includes('watched 706'), 'and none that stands is lost');
    down = false;

    // 4. The hourly whole read reaches the old ones.
    clock += 61 * 60_000;
    await src.endedStreams();
    assert.deepStrictEqual(await cards(), ['stream 703', 'stream 705', 'watched 706']);
    assert.ok(src.SOURCES.includes('ended-streams'));
    console.log('feed-ended-streams: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
