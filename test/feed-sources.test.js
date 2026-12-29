'use strict';
// The public API collectors, each against a recorded input: every one writes feed.item@1 rows with the
// kind the feed draws, its own link and the source's numbers. No network: fetch is a map of URL → JSON.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createFeedSources } = require('../server/feed/sources');

const NOW = Date.parse('2026-11-12T09:00:00.000Z');
const A = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';

function fakeFetch(routes) {
    return async (url) => {
        const u = String(url);
        // Live shows every ended stream here (which it hides: feed-ended-streams.test.js).
        if (u.includes('/api/streams/shown?ids=') && !routes['/api/streams/shown']) return { ok: true, status: 200, async json() { return { shown: new URL(u).searchParams.get('ids').split(',').map(Number), hidden: [], unknown: [] }; } };
        for (const [needle, body] of Object.entries(routes)) {
            if (u.includes(needle)) return { ok: true, status: 200, async json() { return typeof body === 'function' ? body(u) : body; },
                async text() { return typeof body === 'function' ? body(u) : (typeof body === 'string' ? body : JSON.stringify(body)); } };
        }
        return { ok: false, status: 404, async json() { return {}; } };
    };
}

(async () => {
    const db = getDb();
    const rows = () => db.prepare('SELECT * FROM feed_items ORDER BY id').all();
    const kinds = async () => (await rows()).map((r) => r.kind);
    const make = (routes, presence = null) => createFeedSources({
        db, now: () => NOW, log: { warn() {} },
        config: { networkUrl: 'https://openvibe.network', feed: {
            communityUrl: 'https://community.test', todayUrl: 'https://today.test', questUrl: 'https://quest.test',
            playUrl: 'https://play.test', memeUrl: 'https://meme.test', picsUrl: 'https://pics.test', liveUrl: 'https://live.test',
            spaceUrl: 'https://space.test', workUrl: 'https://work.test', dealsUrl: 'https://deals.test',
            newsUrl: 'https://news.test', reportUrl: 'https://report.test', blogUrl: 'https://blog.test', wikiUrl: 'https://wiki.test',
        } },
        fetchImpl: fakeFetch(routes), presence,
    });

    // Community's direct public activity (no Pulse store).
    let src = make({ '/api/v1/activity': { items: [
        { id: '2', type: 'thread', title: 'A public thread', text: 'hello', url: 'https://openvibe.community/forum/status/t', actor: A, at: new Date(NOW - 60_000).toISOString(), counts: { likes: 3, comments: 1 } },
        { id: 'shot', type: 'paste', title: 'A screenshot', url: 'https://openvibe.community/p/shot', picture_url: 'https://openvibe.media/t/shot.jpg', at: new Date(NOW - 120_000).toISOString() },
    ] } });
    assert.strictEqual(await src.communityActivity(), 2);
    let row = (await rows()).find((r) => r.source_id === '2');
    assert.deepStrictEqual([row.kind, row.actor_subject, row.counts.likes], ['post', A, 3]);
    assert.strictEqual((await rows()).find((r) => r.source_id === 'shot').kind, 'pic');
    // A paste Community deleted leaves the feed (12-13: two deleted "QA 1213" pastes opened "Paste not found"); the
    // thread it still lists stays; an empty read removes nothing. Its silence is believed twice (plan card 31, SRC-01).
    src = make({ '/api/v1/activity': { items: [
        { id: '2', type: 'thread', title: 'A public thread', text: 'hello', url: 'https://openvibe.community/forum/status/t', actor: A, at: new Date(NOW - 60_000).toISOString(), counts: { likes: 3, comments: 1 } },
    ] } });
    await src.communityActivity();
    assert.ok((await rows()).some((r) => r.source_id === 'shot'), 'one read that misses the paste keeps it');
    await src.communityActivity();
    assert.ok(!(await rows()).some((r) => r.source_id === 'shot'), 'the deleted paste is gone from the feed');
    assert.ok((await rows()).some((r) => r.source_id === '2'), 'the thread Community still lists stays');
    src = make({ '/api/v1/activity': { items: [] } });
    await src.communityActivity();
    assert.ok((await rows()).some((r) => r.source_id === '2'), 'an empty read removes nothing');

    // Today's calendar.
    src = make({ '/api/v1/events': { events: [{ id: 'tev_1', title: 'A stream', starts_at: new Date(NOW + 86400000).toISOString(), created_at: new Date(NOW).toISOString(), visibility: 'public', url: 'https://openvibe.today/e/tev_1', owner_subject: A }] } });
    assert.strictEqual(await src.todayEvents(), 1);
    assert.strictEqual((await rows()).find((r) => r.source_id === 'tev_1').kind, 'event');

    // Quest badges for a recent actor.
    src = make({ '/badges': { badges: [{ id: 'first-broadcast', name: 'First Broadcast', awarded_at: new Date(NOW - 3600000).toISOString() }] } });
    await src.questBadges();
    assert.strictEqual((await rows()).some((r) => r.kind === 'quest'), true);

    // Play achievements.
    src = make({ '/api/v1/achievements/feed': { items: [{ id: 'a1', player: A, title: 'scraplandia', title_name: 'Scraplandia', name: 'First landing', description: '', unlocked_at: new Date(NOW - 3600000).toISOString() }], next: null } });
    assert.strictEqual(await src.playAchievements(), 1);
    assert.strictEqual((await rows()).find((r) => r.source_id === `${A}:scraplandia:a1`).kind, 'game');

    // Meme entries.
    src = make({ '/api/v1/entries': { entries: [{ id: 'mem_1', slug: 'a-meme', title: 'A meme', summary: 'with receipts', visibility: 'public', published_at: new Date(NOW - 3600000).toISOString() }], next_cursor: null } });
    assert.strictEqual(await src.memeEntries(), 1);
    assert.strictEqual((await rows()).find((r) => r.source_id === 'a-meme').kind, 'meme');

    // Pics gallery.
    src = make({ '/api/v1/gallery': { pictures: [{ id: 'pic_01M6SV8E153FM2T70WAF14TB4W', listed: true, title: 'A picture', author: 'Alex', links: { page: 'https://openvibe.pics/p/1', thumb: 'https://openvibe.media/t/1.jpg' }, published_at: new Date(NOW - 3600000).toISOString(), width: 1200, height: 800 }], next: null } });
    assert.strictEqual(await src.publicPictures(), 1);
    assert.strictEqual((await rows()).find((r) => r.kind === 'pic' && r.source_service === 'pics').source_service, 'pics');

    // 11-20: Play's API is at play.openvibe.network; openvibe.games (its pages) answered 404 to every feed read.
    const asked = [];
    const playDefault = createFeedSources({ db, now: () => NOW, log: { warn() {} }, config: { networkUrl: 'https://openvibe.network', feed: {} },
        fetchImpl: async (u) => { asked.push(String(u)); return { ok: true, status: 200, async json() { return { items: [], next: null }; } }; } });
    await playDefault.playAchievements();
    assert.ok(asked.some((u) => u.startsWith('https://play.openvibe.network/api/v1/achievements/feed')), asked.join(' '));
    assert.strictEqual(require('../server/config').feed.playUrl, process.env.OV_PLAY_URL || 'https://play.openvibe.network');

    // Live: on air, recordings and clips; the Rundown episodes.
    src = make({
        '/api/streams': { streams: [{ id: 9, username: 'alex', display_name: 'Alex', creator_subject_id: A, title: 'a stream', started_at: '2026-11-12 08:55:00' }] },
        '/api/content/feed': { sources: { vods: 'ok', clips: 'ok' }, items: [
            { kind: 'vod', id: 'r1', creator_subject_id: A, href: 'https://openvibe.video/watch?v=r1', title: 'A stream', created_at: '2026-11-12 07:00:00', channel: { username: 'alex', display_name: 'Alex' }, duration_seconds: 3600, preview_url: 'https://openvibe.media/p/vod-r1-preview.mp4', views: 12 },
            { kind: 'clip', id: 'c1', href: 'https://openvibe.live/clip/c1', title: 'A clip', created_at: '2026-11-12 08:00:00', channel: { username: 'alex' }, views: 3 },
        ], next: null },
        '/api/rundown/streams': { streams: [{ stream_id: 3005, user: { username: 'alex', display_name: 'Alex' }, title: 'An episode', started_at: '2026-11-11 20:00:00', live: false, episode: { title: 'The case for a feed', logline: 'A logline', audience: 'public', aired_at: '2026-11-11 21:00:00' }, thumbnail_url: 'https://openvibe.media/t/e.jpg' }], next: null },
    });
    assert.ok(await src.publicContent() >= 2);
    assert.ok((await rows()).some((r) => r.kind === 'live' && r.live_now === true));
    assert.ok((await rows()).some((r) => r.kind === 'video'));
    assert.ok((await rows()).some((r) => r.kind === 'clip'));
    assert.strictEqual((await rows()).find(r => r.source_id === 'c1').actor_subject, null, 'a clip name alone does not identify its owner');
    assert.strictEqual((await rows()).find(r => r.source_id === 'r1').actor_subject, A, 'stable creator attribution');
    assert.strictEqual((await rows()).find(r => r.source_id === 'r1').counts.views, 12, 'recording views from Live reach the feed row');
    assert.strictEqual((await rows()).find(r => r.source_id === 'c1').counts.views, 3, 'clip views from Live reach the feed row');
    // The preview the feed plays in view (register #691): a recording's from Media; none where Live sent none.
    assert.strictEqual((await rows()).find((r) => r.source_type === 'recording' && r.source_id === 'r1').preview_url, 'https://openvibe.media/p/vod-r1-preview.mp4');
    assert.strictEqual((await rows()).find((r) => r.source_type === 'clip' && r.source_id === 'c1').preview_url, null);
    // Every stream a person has live (plan §I.10): alex's second stream, same title, at the same time, is a second card,
    // not a reconnect of the first; each opens its own stream. The first stream then ends: alex's other card is the plain
    // /@alex again, and a later reconnect (a new id, the same title, the old one gone) still keeps one card.
    const liveRows = async () => (await rows()).filter((r) => r.source_service === 'live' && r.source_type === 'stream');
    let two = make({ '/api/streams': { streams: [
        { id: 9, username: 'alex', display_name: 'Alex', creator_subject_id: A, title: 'a stream', started_at: '2026-11-12 08:55:00', managed_stream_id: 265, thumbnail_url: '/api/thumbnails/stream-9-1797051068437.jpg' },
        { id: 10, username: 'alex', display_name: 'Alex', creator_subject_id: A, title: 'a stream', started_at: '2026-11-12 08:56:00', managed_stream_slug: 'robot', managed_stream_id: 266, thumbnail_url: '/api/thumbnails/stream-10-1797051068440.jpg' },
    ] }, '/api/content/feed': { items: [], next: null } });
    await two.publicContent();
    let onAirNow = (await liveRows()).filter((r) => r.live_now === true).sort((a, b) => Number(a.source_id) - Number(b.source_id));
    assert.deepStrictEqual(onAirNow.map((r) => [r.source_id, r.url]), [['9', 'https://live.test/@alex/265'], ['10', 'https://live.test/@alex/robot']], 'two streams, two cards, two addresses');
    two = make({ '/api/streams': { streams: [
        { id: 10, username: 'alex', display_name: 'Alex', creator_subject_id: A, title: 'a stream', started_at: '2026-11-12 08:56:00', managed_stream_slug: 'robot', managed_stream_id: 266 },
    ] }, '/api/content/feed': { items: [], next: null } });
    await two.publicContent();
    onAirNow = (await liveRows()).filter((r) => r.live_now === true);
    assert.deepStrictEqual(onAirNow.map((r) => [r.source_id, r.url]), [['10', 'https://live.test/@alex']], 'one stream left: the plain address');
    // 12-12 (the owner: "VOD or 'if no thumbnail' put no img"): the ended stream's card drops its live frame (for an
    // audio-only or bot stream, the avatar it drew); the one still on air keeps its own. 12-16 ("add earliest thumbnail
    // available from that stream itself"): it takes the stream's first frame, which Live keeps.
    const pics = Object.fromEntries((await liveRows()).map((r) => [r.source_id, r.picture_url]));
    assert.strictEqual(pics['9'], 'https://live.test/api/thumbnails/first-9.jpg', 'the ended stream shows its first frame, not a live one');
    assert.strictEqual(pics['10'], 'https://live.test/api/thumbnails/stream-10-1797051068440.jpg', 'the stream on air keeps its frame');
    // "live chat data + add chat replay": the ended card opens its replay (the recording, with the chat beside it) and
    // carries its chat's numbers once Network has the stream's analytics; the one on air still opens the channel.
    await db.prepare(`INSERT INTO creator_streams (stream_id, creator_subject, title, started_at, ended_at, duration_seconds, peak_viewers, unique_chatters, messages, received_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(9, A, 'a stream', '2026-11-12T08:55:00Z', '2026-11-12T09:40:00Z', 2700, 0, 6, 83, new Date(NOW).toISOString());   // no peak: not a "people watched" card of its own
    await two.publicContent();
    const ended = (await liveRows()).find((r) => r.source_id === '9');
    assert.strictEqual(ended.url, 'https://live.test/replay/9', 'the ended stream opens its replay');
    assert.deepStrictEqual([ended.counts.chats, ended.counts.chatters], [83, 6], 'with its chat\'s numbers');
    assert.strictEqual((await liveRows()).find((r) => r.source_id === '10').url, 'https://live.test/@alex', 'the one on air: its channel');
    // A later capture stays available to the profile without changing the feed's first-frame rule.
    const later = `https://live.test/api/thumbnails/stream-10-${NOW - 60_000}.jpg`;
    const laterRead = make({ '/api/streams': { streams: [
        { id: 10, username: 'alex', display_name: 'Alex', creator_subject_id: A, title: 'a stream', started_at: '2026-11-12T08:56:00Z', managed_stream_slug: 'robot', managed_stream_id: 266, thumbnail_url: later },
    ] }, '/api/content/feed': { items: [], next: null } });
    await laterRead.publicContent();
    assert.strictEqual((await liveRows()).find(r => r.source_id === '10').later_picture_url, later);
    const noLater = make({ '/api/streams': { streams: [
        { id: 10, username: 'alex', display_name: 'Alex', creator_subject_id: A, title: 'a stream', started_at: '2026-11-12T08:56:00Z', managed_stream_slug: 'robot', managed_stream_id: 266, thumbnail_url: '/api/thumbnails/stream-10-live.jpg' },
    ] }, '/api/content/feed': { items: [], next: null } });
    await noLater.publicContent();
    assert.strictEqual((await liveRows()).find(r => r.source_id === '10').later_picture_url, later, 'the stable live alias cannot replace the later capture');
    const { cardOf } = require('../server/feed/card');
    assert.deepStrictEqual([cardOf(ended).counts.chats, cardOf(ended).counts.chatters], [83, 6], 'the card passes them on');
    two = make({ '/api/streams': { streams: [
        { id: 11, username: 'alex', display_name: 'Alex', creator_subject_id: A, title: 'a stream', started_at: '2026-11-12 08:59:00', managed_stream_slug: 'robot', managed_stream_id: 266 },
    ] }, '/api/content/feed': { items: [], next: null } });
    const before11 = (await liveRows()).length;
    await two.publicContent();
    assert.strictEqual((await liveRows()).length, before11, 'a reconnect (new id, same title, the old one gone) keeps one card');
    assert.deepStrictEqual((await liveRows()).filter((r) => r.live_now === true).map((r) => r.source_id), ['10'], 'and that card is the one on air');
    await src.rundownEpisodes();
    assert.ok((await rows()).some((r) => r.kind === 'rundown'));

    // "312 people watched …": Network's own ended-stream analytics.
    await db.prepare(`INSERT INTO creator_streams (stream_id, creator_subject, title, started_at, ended_at, duration_seconds, peak_viewers, received_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(4242, A, 'The evening stream', new Date(NOW - 7200000).toISOString(), new Date(NOW - 3600000).toISOString(), 3600, 312, new Date(NOW).toISOString());
    assert.strictEqual(await src.watchedTogether(), 1);
    const watched = (await rows()).find((r) => r.source_id === '4242');
    assert.deepStrictEqual([watched.kind, watched.counts.watchers], ['stream', 312]);
    assert.match(watched.title, /^312 people watched .+ live$/, 'said as "watched X live", not "tonight"');
    assert.strictEqual(watched.url, 'https://openvibe.live/replay/4242', 'the stream is over: its replay');
    assert.strictEqual(watched.picture_url, 'https://openvibe.live/api/thumbnails/first-4242.jpg', 'with its first frame');
    // New members by day, said as people say a day.
    await db.prepare(`INSERT INTO users (username, password_hash, created_at) VALUES ('newbie1', 'x', ?), ('newbie2', 'x', ?), ('newbie3', 'x', ?)`)
        .run(new Date(NOW).toISOString(), new Date(NOW - 86400000).toISOString(), new Date(NOW - 3 * 86400000).toISOString());
    await src.networkMembers();
    const joined = (await db.prepare("SELECT title FROM feed_items WHERE source_service = 'network' AND source_type = 'members' ORDER BY source_id DESC").all()).map((r) => r.title);
    assert.ok(joined.some((t) => / joined today$/.test(t)) && joined.some((t) => / joined yesterday$/.test(t)), joined.join(' | '));
    const older = new Date(NOW - 3 * 86400000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    assert.ok(joined.some((t) => t.endsWith(` joined on ${older}`)), `an older day by its month and day (${joined.join(' | ')})`);
    assert.ok(!joined.some((t) => /\d{4}-\d\d-\d\d/.test(t)), 'never a raw date');

    // Spaces.
    src = make({ '/api/v1/apps/gallery': { spaces: [{ id: 'spc_01M6SV8E153FM2T70WAF14TB4W', name: 'A space', url: 'https://openvibe.space/s/1', published_at: NOW - 3600000, owner_name: 'Alex' }], next_cursor: null } });
    assert.strictEqual(await src.publicSpaces(), 1);
    assert.strictEqual((await rows()).find((r) => r.source_service === 'space').kind, 'space');

    // Work jobs: the hand-written /api/v1/jobs reader is retired; Work publishes /api/v1/feed/public for site-feeds.
    assert.ok(!src.SOURCES.includes('work-jobs'));
    assert.strictEqual(src.workJobs, undefined);
    // Deals offers, News stories.
    src = make({ '/api/v1/offers': { offers: [{ id: 'dof_1', title: 'A deal', description: '20% off', url: 'https://openvibe.deals/d/1', created_at: new Date(NOW).toISOString(), votes: 4 }] } });
    assert.strictEqual(await src.dealOffers(), 1);
    assert.strictEqual((await rows()).find((r) => r.kind === 'deal').counts.likes, 4);
    src = make({ '/api/v1/stories': { stories: [{ id: 'sty_1', title: 'A story', summary: 'Sourced', url: 'https://openvibe.news/s/1', status: 'published', published_at: new Date(NOW).toISOString() }] } });
    assert.strictEqual(await src.newsStories(), 1);
    assert.strictEqual((await rows()).find((r) => r.kind === 'news').source_service, 'news');

    // Blog RSS and recent Wiki pages: the sources that only have a public feed/search.
    src = make({ '/feed.xml': `<rss><channel><item><title>A blog post</title><link>https://openvibe.blog/p/a</link>`
        + `<pubDate>Wed, 12 Nov 2026 08:00:00 GMT</pubDate><description>What changed this week.</description></item></channel></rss>` });
    assert.strictEqual(await src.blogPosts(), 1);
    assert.strictEqual((await rows()).find((r) => r.kind === 'update').source_service, 'blog');
    src = make({ '/api/v1/search': { results: [{ id: 'pg_01M6SV8E153FM2T70WAF14TB4W', state: 'published', visibility: 'public', title: 'A wiki page',
        url: 'https://openvibe.wiki/w/openvibe/feed', revision_published_at: new Date(NOW - 3600000).toISOString() }] } });
    assert.strictEqual(await src.wikiPages(), 1);
    assert.strictEqual((await rows()).find((r) => r.kind === 'wiki').source_service, 'wiki');

    // Report: the online peak from presence, then the day's report card with its trend.
    const DAY = new Date(NOW).toISOString().slice(0, 10);
    src = make({ '/api/v1/traffic/now': { window_minutes: 10, bots: [{ host: 'openvibe.live', who: 'ai_crawler', agent: 'ClaudeBot', requests: 9 },
        { host: 'openvibe.network', who: 'ai_crawler', agent: 'ClaudeBot', requests: 3 }, { host: 'openvibe.media', who: 'script', agent: 'Node.js', requests: 40 }] },
    '/api/v1/stats': { totals: { pageviews: 363633, change_pct: 44, sites_open: 56, accounts: 506 }, pageviews_daily: [{ day: DAY, n: 2031 }], accounts: { daily: [{ day: DAY, n: 9 }] }, live: { live_now: 2 } } },
        { snapshot: () => ({ members: new Map([[A, { at: NOW, site: 'live' }]]), guests: 3 }), today: () => ({ day: DAY, members: 40, guests: 1200 }) });
    // Signed in today are today's heartbeats (frame/people-counts.js): the memory's 40 ids cannot tell a test account apart.
    const SIGNED = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V8Y';
    await db.prepare("INSERT INTO users (username, password_hash, subject_id) VALUES ('peakperson', 'x', ?)").run(SIGNED);
    await db.prepare('INSERT INTO person_presence (subject_id, last_heartbeat_at, updated_at) VALUES (?, ?, ?)').run(SIGNED, new Date(NOW).toISOString(), new Date(NOW).toISOString());
    assert.strictEqual(await src.samplePeak(), 1);
    // A restart empties the memory; the stored anons and heartbeats still say how many people came today.
    const NEXT = NOW + 86400000; const nextDay = new Date(NEXT).toISOString().slice(0, 10); const beatAt = new Date(NEXT).toISOString();
    await db.prepare("INSERT INTO frame_visitors (day, host, v) VALUES (?, '*guests', 'a'), (?, '*guests', 'b'), (?, '*guests', 'c')").run(nextDay, nextDay, nextDay);
    const TODAY_PERSON = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V8Z';
    await db.prepare("INSERT INTO users (username, password_hash, subject_id) VALUES ('todayperson', 'x', ?)").run(TODAY_PERSON);
    await db.prepare('INSERT INTO person_presence (subject_id, last_heartbeat_at, updated_at) VALUES (?, ?, ?)').run(TODAY_PERSON, beatAt, beatAt);
    await createFeedSources({ db, now: () => NEXT, log: { warn() {} }, presence: { snapshot: () => ({ members: new Map(), guests: 1 }), today: () => ({ day: nextDay, members: 0, guests: 1 }) } }).samplePeak();
    assert.deepStrictEqual({ ...(await db.prepare('SELECT members_day, guests_day FROM feed_peaks WHERE day = ?').get(nextDay)) }, { members_day: 1, guests_day: 3 });
    await db.prepare('DELETE FROM feed_peaks WHERE day = ?').run(nextDay);
    await db.prepare('DELETE FROM users WHERE subject_id = ?').run(TODAY_PERSON);
    assert.ok(await src.reportCard() >= 1);
    const report = (await rows()).find((r) => r.kind === 'report');
    assert.match(report.title, /people online|page views/);
    assert.ok(report.trend || report.counts.people >= 1);
    // The peak says no time in its words (each reader's clock does, from stat.at) and carries today's numbers (11-14).
    const peakRow = (await rows()).find((r) => r.source_type === 'peak');
    assert.strictEqual(peakRow.title, 'Most at once today: 4 people online together');
    assert.doesNotMatch(peakRow.title, /UTC/);
    const stat = typeof peakRow.stat === 'string' ? JSON.parse(peakRow.stat) : peakRow.stat;
    assert.ok(Number.isFinite(Date.parse(stat.at)), 'the moment, for the reader\'s clock');
    assert.deepStrictEqual(stat.facts, [{ label: 'people today', n: 1201 }, { label: 'signed in today', n: 1 }, { label: 'page views today', n: 2031 }, { label: 'new accounts today', n: 9 }, { label: 'live now', n: 2 }]);
    const peakCard = require('../server/feed/card').cardOf(peakRow);
    // Where people are now (11-14): the online count and the sites they are on.
    const whereRow = (await rows()).find((r) => r.source_type === 'where');
    // 12-11 (the owner: "42 online, 20 people, 22 bots"): people and bots apart, the total their sum; one bot on two sites
    // is one bot.
    assert.strictEqual(whereRow && whereRow.title, 'Online now: 6 online · 4 people · 2 bots', 'the where card');
    assert.strictEqual((typeof whereRow.counts === 'string' ? JSON.parse(whereRow.counts) : whereRow.counts).people, 6, "the tile's number is the total");
    const whereStat = typeof whereRow.stat === 'string' ? JSON.parse(whereRow.stat) : whereRow.stat;
    assert.deepStrictEqual(whereStat.facts[0], { label: 'on Live', n: 1 }, 'a site and how many are on it');
    assert.deepStrictEqual(peakCard.stat.facts[0], { label: 'people today', n: 1201 });

    // 12-26 (the owner: "broke … fix the page views"): Report left its totals empty, and the card said "Page views, 30 days:
    // 0 · +0% on the 30 days before". A number Report does not say is left out: no zero, no change, and the card keeps the last one.
    const viewsRow = async () => (await rows()).find((r) => r.source_type === 'views');
    assert.strictEqual((await viewsRow()).title, 'Page views, 30 days: 363,633');
    assert.strictEqual((await viewsRow()).text, '56 sites open · 506 accounts · +44% on the 30 days before');
    const where = { snapshot: () => ({ members: new Map([[A, { at: NOW, site: 'live' }]]), guests: 3 }), today: () => ({ day: DAY, members: 40, guests: 1200 }) };
    src = make({ '/api/v1/stats': { totals: { pageviews: null, change_pct: null, sites_open: 56, accounts: 506 }, pageviews_daily: [{ day: DAY, n: null }], accounts: { daily: [{ day: DAY, n: 9 }] }, live: { live_now: null }, sites: [{ id: 'live', short: 'Live', pageviews: null }] } }, where);
    await src.reportCard();
    assert.strictEqual((await viewsRow()).title, 'Page views, 30 days: 363,633', 'an unknown total never replaces a known one with a zero');
    const quietPeak = (await rows()).find((r) => r.source_type === 'peak').stat;
    assert.deepStrictEqual((typeof quietPeak === 'string' ? JSON.parse(quietPeak) : quietPeak).facts.map((f) => f.label), ['people today', 'signed in today', 'new accounts today'], 'no "page views today: 0"');
    src = make({ '/api/v1/stats': { totals: { pageviews: 312250, change_pct: null, sites_open: 59, accounts: null } } }, where);
    await src.reportCard();
    assert.strictEqual((await viewsRow()).title, 'Page views, 30 days: 312,250');
    assert.strictEqual((await viewsRow()).text, '59 sites open', 'an unknown change or account count is not a zero either');

    // 11-20: a recording deleted on Live leaves the feed. Live's list ran past the 20 pages a run reads, so the removal,
    // which waited for its end, never ran (RePlayer009's deleted recording stayed, its preview a 404). A run removes what
    // is missing from the stretch it read; an hourly run reads it all and removes older ones too. Each on the second read
    // of its stretch that misses it (plan card 31, SRC-01).
    let liveList = Array.from({ length: 25 }, (_, i) => ({ kind: 'vod', id: `g${i + 1}`, href: `https://openvibe.video/watch?v=g${i + 1}`, title: `Stream ${i + 1}`,
        created_at: new Date(NOW - (i + 1) * 3600000).toISOString(), channel: { username: 'alex' } }));
    let asks = 0;
    const pageOf = (u) => {
        asks++;
        const at = Number(new URL(u).searchParams.get('cursor') || 0);
        return { sources: { vods: 'ok', clips: 'ok' }, items: liveList.slice(at, at + 1), next: at + 1 < liveList.length ? String(at + 1) : null };
    };
    let clock = NOW;
    const pages = createFeedSources({ db, now: () => clock, log: { warn() {} }, config: { networkUrl: 'https://openvibe.network', feed: { liveUrl: 'https://live.test' } },
        fetchImpl: fakeFetch({ '/api/streams': { streams: [] }, '/api/content/feed': pageOf }) });
    const recordings = async () => (await rows()).filter((r) => r.source_type === 'recording').map((r) => r.source_id).sort();
    await pages.publicContent();
    assert.strictEqual((await recordings()).filter((x) => /^g\d+$/.test(x)).length, 25, 'the first run reads the whole list');
    assert.strictEqual(asks, 25);
    liveList = liveList.filter((v) => v.id !== 'g2' && v.id !== 'g5' && v.id !== 'g24');   // deleted on Live: new, middle, old
    // A run reads the top 2 pages (this sweep was 93 % of Live's feed asks): what it read is current.
    asks = 0; clock = NOW + 5 * 60000;
    await pages.publicContent();
    let left = await recordings();
    assert.strictEqual(asks, 2, 'two pages');
    assert.ok(left.includes('g2'), 'one run that misses a recording keeps it');
    clock = NOW + 8 * 60000;
    await pages.publicContent();
    left = await recordings();
    assert.ok(!left.includes('g2'), 'a recording deleted from the stretch a run read leaves on the next run');
    assert.ok(left.includes('g5') && left.includes('g24'), 'ones further down wait for a deeper run');
    // Every 30 minutes, 20 pages.
    asks = 0; clock = NOW + 31 * 60000;
    await pages.publicContent();
    left = await recordings();
    assert.strictEqual(asks, 20);
    assert.ok(left.includes('g5') && left.includes('g24'), 'the 30-minute run reaches the middle: a first miss');
    // Hourly, the whole list: the middle one's second miss, the old one's first.
    asks = 0; clock = NOW + 61 * 60000;
    await pages.publicContent();
    left = await recordings();
    assert.ok(asks >= 22, `the whole list (${asks})`);
    assert.ok(!left.includes('g5') && left.includes('g24'), 'the next deep run removes the middle one');
    clock = NOW + 122 * 60000;
    await pages.publicContent();
    left = await recordings();
    assert.ok(!left.includes('g24'), 'the next hourly run reads it all and removes the old one');
    assert.strictEqual(left.filter((x) => /^g\d+$/.test(x)).length, 22);

    // The watched summary copies only a later image from the exact public stream's retained row.
    const preserved = (await liveRows()).find(r => r.source_id === '10');
    assert.strictEqual(preserved.later_picture_url, later);
    assert.strictEqual(preserved.picture_url, 'https://live.test/api/thumbnails/first-10.jpg');
    await db.prepare(`INSERT INTO creator_streams (stream_id,creator_subject,title,started_at,ended_at,duration_seconds,peak_viewers,received_at)
        VALUES (10,?,'a stream','2026-11-12T08:56:00Z','2026-11-12T09:00:00Z',240,2,?)`).run(A, new Date(NOW).toISOString());
    await two.watchedTogether();
    assert.strictEqual((await rows()).find(r => r.source_type === 'watched' && r.source_id === '10').later_picture_url, later);
    console.log('feed sources: community, today, quest, play, meme, pics, live, rundown, watch, space, work, deals, news and report map to feed.item@1');
})().catch((err) => { console.error(err); process.exit(1); });
