'use strict';
// Topic feed alerts (media brain, R1220-0931-3): a person follows a topic slug; a public feed
// item carrying it alerts each follower once through the notification service (preferences and
// blocks still apply). Privacy rails: non-public items never alert, the author never alerts
// themselves, and several matched topics still produce one alert per person per item.
// Second review round on #1555, each point through the real collectors:
//   (1) News's single `topic` and a standard site list's `tags`/`topic` reach the alerts;
//   (2) one canonical identity per address across collectors, in either order, with overlap; a
//       replay or re-read retries a failed pass; tags from a second collector still alert; a
//       suppressed notice stays suppressed;
//   (3) a scheduled Blog post (published by service:blog) alerts with its verified author from
//       blog.post.created — self-skip and blocks apply — and is held while no author is known;
//   (4) export carries the topic follows and claims, erasure sweeps them for the person and the
//       accounts folded into it, and an erased account gets no new notice.
// Third review round on #1555:
//   (5) a shared address (a channel page per stream) is one source key in every collector: the
//       same stream via a site list and the events pull alerts once, two streams on one channel
//       alert twice;
//   (6) the hand-written readers (News's list, Live's streams and content) alert like the rest;
//   (7) tracking parameters do not split an address, a failed pass is retried past the item's
//       freshness within its own window, an undated item never alerts, and the claims, done
//       topics and retries are swept (from the hourly notification maintenance).
// Merge with main's erased-account rule (#1791):
//   (8) an erased account's item is stored by no collector, and alerts no topic follower.
// Merge with main's consumer acknowledgement (#1633):
//   (9) a site read whose acknowledgement fails still alerts the rows it committed, once.
// Merge with main's partial updates and sticky withdrawals (#1595):
//   (10) an event older than a withdrawal stores and alerts nothing; a partial update's notice names the card's title.
// Merge with main's recording news (#1903):
//   (11) one events pull alerts a story's topic followers and still hands a recording made public to onDocument.
//   node test/topic-alerts.test.js
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');

(async () => {
    const log = console.log;
    console.log = () => {};
    const db = await getDb();
    console.log = log;
    require('../server/identity/blocks').ensureSchema(db);
    const quiet = { warn() {}, log() {} };

    const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    const BOB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB';
    const CAT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPC';
    const DAN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPD';
    const EVE = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPE';
    const EDITOR = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPF';   // a publisher with no account here
    await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, avatar_url) VALUES
        (1, 'ann', 'Ann', 'x', ?, NULL), (2, 'bob', 'Bob', 'x', ?, NULL), (3, 'cat', 'Cat', 'x', ?, NULL), (4, 'dan', 'Dan', 'x', ?, NULL)`).run(ANN, BOB, CAT, DAN);

    const { NotificationService } = require('../server/notifications/notification-service');
    const notifications = new NotificationService(db);
    const alerts = require('../server/notifications/topic-alerts');
    const events = require('../server/feed/events');
    const { createSiteFeeds } = require('../server/feed/site-feeds');
    // No ensureSchema call: the tables are migrations/0187-0190, applied by getDb (request-time
    // DDL fails for the non-owner app role).
    {
        // The topic migrations keep numbers of their own: the runner keys the ledger by the four-digit id, so a number
        // main already took (0129-0180 went to push channels, stream-live, Today states, analytics, term discovery, Today tombstones, the AI training switch, feed source spans, term request days, the erasure sweeps, per-app coin keys, experience refusals, the feed's content clocks, field clocks, one Wiki row, withdrawals and the site sweep, sign-in provider health, report sites, mesh domains, the digest zone, featured profile items, used connect approvals, Link Send withdrawals, AI activity rollups history agents' forget, linked guests, mesh names, term mentions and their publication, sharing erasure, the feed's later picture, online listing, the Wiki feed reconciliation, profile pictures on Pics, achievement cards, cleared action failures, account restarts, term clicks, the staff role's since, the mesh domains recheck, daily push uptake, feed pastes alike, erased account emails, the history AI analysis, the egress assignment generation and email delivery outcomes) would collide.
        const fs = require('fs');
        const path = require('path');
        const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => /^\d{4,}_.*\.sql$/.test(f));
        const idOf = (f) => f.slice(0, f.indexOf('_'));
        const dupes = files.map(idOf).filter((id, i, all) => all.indexOf(id) !== i);
        assert.deepStrictEqual(dupes, [], 'every migration id is used once');
        const topicFiles = ['0187_topic_follows.sql', '0188_topic_alert_sent.sql', '0189_topic_alert_items.sql', '0190_topic_alert_retention.sql', '0191_topic_alert_daily.sql'];
        assert.ok(topicFiles.every((f) => files.includes(f)), 'the topic migrations are 0187-0191 (after the released 0186)');
        const applied = (await db.prepare('SELECT id FROM ov_migrations').all()).map((r) => String(r.id));
        assert.ok(topicFiles.every((f) => applied.includes(idOf(f))), 'getDb applied every topic migration');
    }

    const NOW = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const topicNotifs = async (userId, topic) => await db.prepare(
        `SELECT * FROM notifications WHERE user_id = ? AND type = 'TOPIC_NEW'${topic ? ' AND title = ?' : ''} ORDER BY created_at, id`).all(...(topic ? [userId, `New on ${topic}`] : [userId]));
    const count = async (userId, topic) => (await topicNotifs(userId, topic)).length;
    const envelope = (type, payload, over = {}) => ({
        event_id: `evt_${ids.ulid()}`, event_type: type, version: 1, source: String(type).split('.')[0],
        actor: { type: 'user', id: EDITOR }, timestamp: iso(NOW - 60000), visibility: 'public',
        subject: { type: 'thing', id: 'x' }, payload, ...over,
    });
    const applyEvent = async (env, notify = notifications) => await events.apply(db, events.eventToItems(env), { notifications: notify, log: quiet, now: NOW });
    const siteReader = (site, list) => {
        let items = list;
        let tag = 0;
        const feeds = createSiteFeeds({ db, log: quiet, now: () => NOW, notifications, sites: [site],
            fetchImpl: async () => new Response(JSON.stringify({ site: site.id, site_name: site.name, items }),
                { status: 200, headers: { 'content-type': 'application/json', etag: `"v${++tag}"` } }) });
        return { run: () => feeds.run(), set: (next) => { items = next; } };
    };

    // ── The core rails (unit) ─────────────────────────────────────────────────────────────────
    assert.strictEqual(alerts.normalizeTopic(' OpenVibe-Live '), 'openvibe-live');
    assert.strictEqual(alerts.normalizeTopic('two words'), null);
    assert.strictEqual(alerts.normalizeTopic(''), null);
    assert.strictEqual(alerts.normalizeTopic(42), null);
    assert.deepStrictEqual(alerts.topicsOf({ topics: ['c'], tags: ['a', { slug: 'b' }, 7], topic: 'd' }), ['c', 'a', 'b', 'd'], 'topics, tags and a single topic slug');
    assert.strictEqual(alerts.identityOf({ url: 'https://OpenVibe.Video/watch/1/#t=3' }), alerts.identityOf({ url: 'http://openvibe.video/watch/1' }), 'one identity per address');
    assert.notStrictEqual(alerts.identityOf({ url: 'https://openvibe.live/@a', urlShared: true, source: { service: 'live', type: 'stream', id: '1' } }),
        alerts.identityOf({ url: 'https://openvibe.live/@a', urlShared: true, source: { service: 'live', type: 'stream', id: '2' } }), 'a shared address keys by source');
    assert.strictEqual(await alerts.followTopic(db, 2, 'two words'), false, 'invalid topic refused');
    assert.strictEqual(await alerts.followTopic(db, 2, 'OpenVibe-Live'), true);
    assert.strictEqual(await alerts.followTopic(db, 2, 'openvibe-live'), true, 're-follow is idempotent');
    assert.deepStrictEqual(await alerts.listTopics(db, 2), ['openvibe-live']);
    await alerts.followTopic(db, 2, 'trains');
    await alerts.followTopic(db, 3, 'trains');

    let n = 0;
    const item = (over = {}) => ({ source: { service: 'media', type: 'video', id: `u${++n}` }, url: `https://openvibe.media/watch/u${n}`,
        topics: ['trains', 'openvibe-live'], title: `Item ${n}`, service: 'media', visibility: 'public', at: iso(NOW), authorId: 1, ...over });
    const first = item({ title: 'Night trains return' });
    const r1 = await alerts.alertTopicItem({ db, notifications, item: first, now: NOW });
    assert.deepStrictEqual(r1, { alerted: 2, topics: ['trains', 'openvibe-live'] }, `both followers alerted (${JSON.stringify(r1)})`);
    const bob = await topicNotifs(2);
    assert.strictEqual(bob.length, 1, 'two matched topics still alert bob once');
    assert.deepStrictEqual([bob[0].title, bob[0].message, bob[0].url, bob[0].sender_id], ['New on trains', 'Night trains return', first.url, null], 'the notice carries no author identity');
    assert.strictEqual(await count(3), 1);
    assert.strictEqual(await count(1), 0, 'the author is not a recipient');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: first, now: NOW })).reason, 'done', 'a replay alerts nobody again');
    const race = item();
    const [c1, c2] = await Promise.all([alerts.alertTopicItem({ db, notifications, item: race, now: NOW }), alerts.alertTopicItem({ db, notifications, item: race, now: NOW })]);
    assert.strictEqual(c1.alerted + c2.alerted, 2, 'two concurrent publishers alert each follower once in total');
    assert.deepStrictEqual([await count(2), await count(3)], [2, 2]);
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: item({ visibility: 'private' }), now: NOW })).reason, 'not-public');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: item({ visibility: 'members' }), now: NOW })).alerted, 0);
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: item({ visibility: 'hidden' }), now: NOW })).reason, 'not-public', 'moderated-hidden items are silent');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: item({ source: null, url: null }), now: NOW })).reason, 'no-item-key');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: item({ at: iso(NOW - 3 * 86400000) }), now: NOW })).reason, 'stale', 'history is not news');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: item({ authorId: 2 }), now: NOW })).alerted, 1, 'only cat when bob is the author');
    assert.strictEqual(await count(2), 2, 'bob gained no self alert');
    await db.prepare('INSERT INTO user_blocks (blocker_subject, blocked_subject) VALUES (?, ?)').run(BOB, ANN);
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: item({ authorId: null, authorSubjects: [ANN] }), now: NOW })).alerted, 1, 'bob blocked the verified author');
    assert.strictEqual(await count(2), 2);
    const catLast = (await topicNotifs(3)).pop();
    assert.deepStrictEqual([catLast.sender_id, catLast.sender_name], [null, null], 'the notice does not expose the author');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: item({ authorId: null, authorSubjects: [CAT] }), now: NOW })).alerted, 1, 'cat is skipped as the author by subject; bob alerted');
    await alerts.unfollowTopic(db, 3, 'trains');
    const catBefore = await count(3);
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: item(), now: NOW })).alerted, 1, 'unfollow stops future alerts');
    assert.strictEqual(await count(3), catBefore);

    // ── (1) News's topic and a standard site list's tags reach the alerts ─────────────────────
    await alerts.followTopic(db, 4, 'elections');
    await alerts.followTopic(db, 4, 'gardening');
    const news = envelope('news.story.published', { canonical_url: 'https://openvibe.news/s/sty_1', publication_state: 'published',
        indexability: { decision: 'index', reasons: [] }, topic: 'elections' }, { subject: { type: 'story', id: 'sty_1' } });
    assert.deepStrictEqual(events.eventToItems(news).items[0].topics, ['elections'], 'news.story.published@1 states one topic slug');
    await applyEvent(news);
    assert.strictEqual(await count(4, 'elections'), 1, 'a normal public News story alerts its topic followers');
    const tools = siteReader({ id: 'tools', name: 'Tools', url: 'https://openvibe.tools' }, [
        { id: 'g1', type: 'guide', kind: 'post', title: 'Raised beds', url: 'https://openvibe.tools/g1', at: iso(NOW - 60000), tags: ['gardening'] },
        { id: 'g2', type: 'guide', kind: 'post', title: 'Compost', url: 'https://openvibe.tools/g2', at: iso(NOW - 60000), topic: 'Gardening' },
    ]);
    await tools.run();
    assert.strictEqual(await count(4, 'gardening'), 2, 'a site list\'s tags and topic alert');

    // ── (2) Canonical identity, both collector orders, overlap, replay, suppression ───────────
    // A failed pass is retried by the replay; the recipients already alerted are not duplicated.
    await alerts.followTopic(db, 2, 'ferries');
    await alerts.followTopic(db, 3, 'ferries');
    const ferry = envelope('mediahub.video.published', { video_id: 'v1', title: 'Ferry', canonical_url: 'https://openvibe.video/watch/v1', tags: ['ferries'] });
    const flaky = { create: async (d) => { if (d.user_id === 2) throw new Error('boom'); return notifications.create(d); }, fromBlockedActor: (d) => notifications.fromBlockedActor(d) };
    await applyEvent(ferry, flaky);
    assert.deepStrictEqual([await count(2, 'ferries'), await count(3, 'ferries')], [0, 1], 'bob failed, cat alerted');
    await applyEvent(ferry);
    assert.deepStrictEqual([await count(2, 'ferries'), await count(3, 'ferries')], [1, 1], 'the replay recovers bob without duplicating cat');
    await applyEvent(ferry);
    assert.deepStrictEqual([await count(2, 'ferries'), await count(3, 'ferries')], [1, 1], 'a later replay sends nothing');

    // Events first without tags, then the site's own list of the same thing with tags: it alerts once;
    // an Events redelivery that now carries the tags overlaps and sends nothing more.
    await alerts.followTopic(db, 4, 'canals');
    const canal = { video_id: 'v2', title: 'Canal', canonical_url: 'https://openvibe.video/watch/v2' };
    await applyEvent(envelope('mediahub.video.published', canal));
    assert.strictEqual(await count(4, 'canals'), 0, 'no topics yet');
    const video = siteReader({ id: 'media-hub', name: 'Video', url: 'https://openvibe.video' }, [
        { id: 'v2', type: 'video', kind: 'video', title: 'Canal', url: 'https://openvibe.video/watch/v2', at: iso(NOW - 60000), tags: ['canals'] },
    ]);
    await video.run();
    assert.strictEqual(await count(4, 'canals'), 1, 'tags from the second collector alert');
    await applyEvent(envelope('mediahub.video.published', { ...canal, tags: ['canals'] }));
    assert.strictEqual(await count(4, 'canals'), 1, 'the overlapping collector does not duplicate');

    // The other order, two source keys for one address: the site list first, then the publish event.
    await alerts.followTopic(db, 4, 'bridges');
    video.set([{ id: 'clip-v3', type: 'clip', kind: 'clip', title: 'Bridge', url: 'https://openvibe.video/watch/v3', at: iso(NOW - 60000), tags: ['bridges'] }]);
    await video.run();
    assert.strictEqual(await count(4, 'bridges'), 1);
    await applyEvent(envelope('mediahub.video.published', { video_id: 'v3', title: 'Bridge', canonical_url: 'https://openvibe.video/watch/v3/#top', tags: ['bridges'] }));
    assert.strictEqual(await count(4, 'bridges'), 1, 'one alert for one address, whichever collector came first');

    // Suppressed stays suppressed: a block decided it; lifting the block later does not turn a replay into a notice.
    await alerts.followTopic(db, 2, 'kites');
    await db.prepare('INSERT INTO user_blocks (blocker_subject, blocked_subject) VALUES (?, ?)').run(BOB, EVE);
    const kite = envelope('mediahub.video.published', { video_id: 'v4', title: 'Kite', canonical_url: 'https://openvibe.video/watch/v4', tags: ['kites'] }, { actor: { type: 'user', id: EVE } });
    await applyEvent(kite);
    assert.strictEqual(await count(2, 'kites'), 0, 'bob blocked the author');
    await db.prepare('UPDATE user_blocks SET active = 0 WHERE blocker_subject = ? AND blocked_subject = ?').run(BOB, EVE);
    await applyEvent(kite);
    assert.strictEqual(await count(2, 'kites'), 0, 'a replay never re-decides a suppressed notice');

    // ── (3) Scheduled Blog: the verified author from blog.post.created ────────────────────────
    for (const id of [1, 2, 3]) await alerts.followTopic(db, id, 'poetry');
    const created = (post) => envelope('blog.post.created', { blog: { id: 'blg_01JAB2C3D4E5F6G7H8J9K0MNPA', handle: 'verse' }, state: 'draft', visibility: 'public', authorship: 'human' },
        { visibility: 'internal', actor: { type: 'user', id: ANN }, subject: { type: 'post', id: post, revision: 1 } });
    const scheduled = (post) => envelope('blog.post.published', { canonical_url: `https://openvibe.blog/verse/${post}`, publication_state: 'published',
        indexability: { decision: 'index', reasons: [] }, blog: { id: 'blg_01JAB2C3D4E5F6G7H8J9K0MNPA', handle: 'verse' }, visibility: 'public', tags: ['poetry'] },
    { actor: { type: 'service', id: 'blog' }, subject: { type: 'post', id: post, revision: 1 } });
    assert.deepStrictEqual(events.eventToItems(created('pst_1')).items, [], 'blog.post.created makes no card');
    await applyEvent(created('pst_1'));
    await applyEvent(scheduled('pst_1'));
    assert.deepStrictEqual([await count(1, 'poetry'), await count(2, 'poetry'), await count(3, 'poetry')], [0, 0, 1],
        'ann is the author (no self alert), bob blocked her, cat is alerted');
    // No verified author yet: held, nothing sent; the blog's own list naming the author releases it with the checks.
    await applyEvent(scheduled('pst_2'));
    assert.deepStrictEqual([await count(1, 'poetry'), await count(2, 'poetry'), await count(3, 'poetry')], [0, 0, 1], 'held without a verified author');
    const blog = siteReader({ id: 'blog', name: 'Blog', url: 'https://openvibe.blog' }, [
        { id: 'pst_2', type: 'post', kind: 'post', title: 'Stanzas', url: 'https://openvibe.blog/verse/pst_2', at: iso(NOW - 60000), tags: ['poetry'], actor: { subject: ANN, name: 'Ann' } },
    ]);
    await blog.run();
    assert.deepStrictEqual([await count(1, 'poetry'), await count(2, 'poetry'), await count(3, 'poetry')], [0, 0, 2], 'released with the self-skip and block applied');

    // ── (4) Export and erasure: the person and the accounts folded into it ────────────────────
    const accountData = require('../server/identity/account-data');
    const subjects = require('../server/identity/subjects');
    const mk = async (name) => {
        const id = (await db.prepare('INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?) RETURNING id').run(name, `${name}@example.com`, 'x')).lastInsertRowid;
        await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(id));
        return await db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    };
    const gus = await mk('gus');
    const gusOld = await mk('gus_old');
    await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(gus.id, gusOld.id);
    for (const u of [gus, gusOld]) await alerts.followTopic(db, u.id, 'robots');
    await alerts.recordAuthor(db, { service: 'blog', type: 'post', id: 'pst_gus' }, gusOld.subject_id);
    await alerts.alertTopicItem({ db, notifications, now: NOW, item: { source: { service: 'tools', type: 'guide', id: 'r1' }, url: 'https://openvibe.tools/r1', topics: ['robots'], title: 'Robots', visibility: 'public', at: iso(NOW) } });
    assert.deepStrictEqual([await count(gus.id, 'robots'), await count(gusOld.id, 'robots')], [1, 1]);
    const part = await accountData.networkPart(db, gus.id);
    const exported = (part.files.find((f) => f.name === 'topic-alerts.json') || {}).content;
    assert.ok(exported, 'the export has the topic alerts');
    assert.deepStrictEqual(exported.follows.map((r) => [r.user_id, r.topic]).sort(), [[gus.id, 'robots'], [gusOld.id, 'robots']].sort(), 'follows of the person and the folded account');
    assert.deepStrictEqual(exported.alerted.map((r) => r.user_id).sort(), [gus.id, gusOld.id].sort(), 'and the once-per-item claims');
    assert.deepStrictEqual(exported.daily_counts.map((r) => [r.user_id, r.topic, Number(r.sent)]).sort(), [[gus.id, 'robots', 1], [gusOld.id, 'robots', 1]].sort(), 'and the day\'s counts');
    assert.deepStrictEqual(exported.authored.map((r) => r.source_id), ['pst_gus'], 'and the authorship a service recorded');
    const delId = `del_${ids.ulid()}`;
    await db.prepare('INSERT INTO account_deletions (id, user_id, subject, requested_at, delete_after) VALUES (?, ?, ?, ?, ?)')
        .run(delId, gus.id, gus.subject_id, iso(NOW - 31 * 86400000), iso(NOW - 86400000));
    const erased = await accountData.erase(db, { id: delId, user_id: gus.id }, { now: NOW });
    assert.ok(erased, 'erased');
    for (const t of ['topic_follows', 'topic_alert_sent', 'topic_alert_daily']) {
        assert.strictEqual((await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id IN (?, ?)`).get(gus.id, gusOld.id)).n, 0, `${t} erased for the person and the folded account`);
    }
    assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM feed_item_authors WHERE actor_subject IN (?, ?)').get(gus.subject_id, gusOld.subject_id)).n, 0, 'recorded authorship erased');
    await alerts.alertTopicItem({ db, notifications, now: NOW, item: { source: { service: 'tools', type: 'guide', id: 'r2' }, url: 'https://openvibe.tools/r2', topics: ['robots'], title: 'More robots', visibility: 'public', at: iso(NOW) } });
    assert.deepStrictEqual([await count(gus.id), await count(gusOld.id)], [0, 0], 'an erased account gets no new notice');

    // ── (5) Shared addresses: one source key in every collector ──────────────────────────────
    await alerts.followTopic(db, 4, 'speedruns');
    const stream = (id, at = NOW - 60000) => ({ id: String(id), type: 'stream', kind: 'live', title: 'Ann went live', url: 'https://openvibe.live/@ann', at: iso(at), tags: ['speedruns'] });
    const started = (id) => envelope('live.stream.started', { stream_id: id, title: 'Any%', started_at: iso(NOW - 60000), tags: ['speedruns'],
        channel: { username: 'ann', url: 'https://openvibe.live/@ann' } }, { subject: { type: 'stream', id: String(id) } });
    const liveList = siteReader({ id: 'live', name: 'Live', url: 'https://openvibe.live' }, [stream(501)]);
    await liveList.run();
    assert.strictEqual(await count(4, 'speedruns'), 1, 'a stream on the site list alerts');
    await applyEvent(started(501));
    assert.strictEqual(await count(4, 'speedruns'), 1, 'the same stream from the events pull is the same item');
    liveList.set([stream(501), stream(502)]);
    await liveList.run();
    assert.strictEqual(await count(4, 'speedruns'), 2, 'a second stream on the same channel page is a new item on the site path');
    await applyEvent(started(503));
    assert.strictEqual(await count(4, 'speedruns'), 3, 'events first');
    liveList.set([stream(501), stream(502), stream(503)]);
    await liveList.run();
    assert.strictEqual(await count(4, 'speedruns'), 3, 'then the site list: still one alert for that stream');

    // ── (6) The hand-written readers alert like every other collector ────────────────────────
    const { createFeedSources } = require('../server/feed/sources');
    const hand = (routes) => createFeedSources({ db, now: () => NOW, log: quiet, notifications,
        config: { feed: { sites: [], newsUrl: 'https://openvibe.news', liveUrl: 'https://openvibe.live' } },
        fetchImpl: async (url) => {
            const hit = Object.keys(routes).find((k) => String(url).includes(k));
            return hit ? new Response(JSON.stringify(routes[hit]), { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 404 });
        } });
    await alerts.followTopic(db, 2, 'rivers');
    await hand({ '/api/v1/stories': { stories: [{ id: 'sty_9', title: 'The dam opens', url: 'https://openvibe.news/s/sty_9', status: 'published', published_at: iso(NOW - 60000), topic: 'rivers' }] } }).newsStories();
    assert.strictEqual(await count(2, 'rivers'), 1, 'a story seen only on News\'s list alerts its topic');
    await applyEvent(envelope('news.story.published', { canonical_url: 'https://openvibe.news/s/sty_9', publication_state: 'published',
        indexability: { decision: 'index', reasons: [] }, topic: 'rivers' }, { subject: { type: 'story', id: 'sty_9' } }));
    assert.strictEqual(await count(2, 'rivers'), 1, 'and its publish event is the same item');
    for (const id of [2, 3]) await alerts.followTopic(db, id, 'cooking');
    const live = hand({
        '/api/streams': { streams: [{ id: 601, username: 'cat', display_name: 'Cat', creator_subject_id: CAT, title: 'Pasta', started_at: iso(NOW - 120000), tags: ['cooking'] }] },
        '/api/content/feed': { items: [{ kind: 'clip', id: 'clp_9', href: 'https://openvibe.live/clip/clp_9', title: 'The fold', created_at: iso(NOW - 60000),
            channel: { username: 'cat', display_name: 'Cat' }, channel_subject_id: CAT, tags: ['cooking'] }], next: null },
    });
    await live.publicContent();
    assert.deepStrictEqual([await count(2, 'cooking'), await count(3, 'cooking')], [2, 0], 'Live\'s stream and clip alert bob; cat is their author');
    await applyEvent(envelope('live.stream.started', { stream_id: 601, title: 'Pasta', started_at: iso(NOW - 120000), tags: ['cooking'],
        channel: { username: 'cat', url: 'https://openvibe.live/@cat', subject: { type: 'user', id: CAT } } }, { actor: { type: 'user', id: CAT }, subject: { type: 'stream', id: '601' } }));
    await live.publicContent();
    assert.strictEqual(await count(2, 'cooking'), 2, 'the stream from the events pull and a re-read are the same items');

    // ── (8) An erased account's things alert nobody (main's #1791: the store keeps no card for them) ──
    // An account erased earlier: its users row is a tombstone (no username, deleted_at set), as erase() leaves it.
    const hal = { subject_id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPH' };
    await db.prepare("INSERT INTO users (username, display_name, password_hash, subject_id, deleted_at) VALUES ('deleted-hal', NULL, '!deleted', ?, ?)").run(hal.subject_id, iso(NOW - 86400000));
    for (const id of [2, 3]) await alerts.followTopic(db, id, 'kites');
    await applyEvent(envelope('blog.post.published', { canonical_url: 'https://openvibe.blog/hal/pst_hal', publication_state: 'published',
        indexability: { decision: 'index', reasons: [] }, visibility: 'public', tags: ['kites'] },
    { actor: { type: 'user', id: hal.subject_id }, subject: { type: 'post', id: 'pst_hal', revision: 1 } }));
    await siteReader({ id: 'tools', name: 'Tools', url: 'https://openvibe.tools' }, [
        { id: 'kite-guide', type: 'guide', kind: 'page', title: 'Kites', url: 'https://openvibe.tools/kites', at: iso(NOW - 60000), tags: ['kites'], actor: { subject: hal.subject_id, name: 'Hal' } },
    ]).run();
    await hand({ '/api/streams': { streams: [{ id: 701, username: 'hal', display_name: 'Hal', creator_subject_id: hal.subject_id, title: 'Kites', started_at: iso(NOW - 60000), tags: ['kites'] }] },
        '/api/content/feed': { items: [], next: null } }).publicContent();
    assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM feed_items WHERE actor_subject = ?').get(hal.subject_id)).n, 0, 'no card is stored for an erased account');
    assert.deepStrictEqual([await count(2, 'kites'), await count(3, 'kites')], [0, 0], 'and no follower is alerted about one, from any collector');

    // ── (9) Main's consumer acknowledgement (#1633): a failed ack still alerts what the read committed ──
    for (const id of [2, 3]) await alerts.followTopic(db, id, 'anchors');
    const ackCalls = [];
    const acking = createSiteFeeds({ db, log: quiet, now: () => NOW, notifications, sites: [{ id: 'tools', name: 'Tools', url: 'https://openvibe.tools' }],
        fetchImpl: async (url, opts = {}) => {
            ackCalls.push(opts.method || 'GET');
            if ((opts.method || 'GET') !== 'GET') return new Response('{"error":"temporarily unavailable"}', { status: 503 });
            return new Response(JSON.stringify({ site: 'tools', site_name: 'Tools', ack: 'c'.repeat(32), withdrawn: [], restored: [],
                items: [{ id: 'anchor-guide', type: 'guide', kind: 'page', title: 'Anchors', url: 'https://openvibe.tools/anchors', at: iso(NOW - 60000), tags: ['anchors'] }] }),
            { status: 200, headers: { 'content-type': 'application/json', etag: '"anchors1"' } });
        } });
    await acking.run();
    assert.deepStrictEqual(ackCalls, ['GET', 'POST'], 'the read asked for an acknowledgement, and it failed');
    assert.deepStrictEqual([await count(2, 'anchors'), await count(3, 'anchors')], [1, 1], 'the committed rows alert although the ack failed');
    await acking.run();
    assert.deepStrictEqual([await count(2, 'anchors'), await count(3, 'anchors')], [1, 1], 'the re-read after the failed ack alerts nobody twice');

    // ── (10) Main's partial updates and sticky withdrawals (#1595) ─────────────────────────────
    // A delayed public event older than the producer's withdrawal stores nothing (store.relistItem), so it alerts nobody;
    // a newer one lists the card again and alerts once.
    for (const id of [2, 3]) await alerts.followTopic(db, id, 'canals');
    const canalPost = (type, at, over = {}) => envelope(type, { canonical_url: 'https://openvibe.blog/ann/pst_canal', publication_state: 'published',
        indexability: { decision: 'index', reasons: [] }, visibility: 'public', tags: ['canals'], title: 'Canals at night' },
    { actor: { type: 'user', id: EDITOR }, subject: { type: 'post', id: 'pst_canal', revision: 1 }, timestamp: iso(at), ...over });
    await applyEvent(canalPost('blog.post.unpublished', NOW - 30000, { visibility: 'internal' }));
    await applyEvent(canalPost('blog.post.published', NOW - 90000));
    assert.strictEqual((await db.prepare("SELECT COUNT(*) AS n FROM feed_items WHERE source_service = 'blog' AND source_id = 'pst_canal'").get()).n, 0, 'the withdrawal holds against an older publish');
    assert.deepStrictEqual([await count(2, 'canals'), await count(3, 'canals')], [0, 0], 'and a card the feed does not show alerts nobody');
    await applyEvent(canalPost('blog.post.published', NOW - 10000));
    assert.deepStrictEqual([await count(2, 'canals'), await count(3, 'canals')], [1, 1], 'published again after the withdrawal: one notice each');
    // An update that leaves its title out keeps the card's own; its notice names that title, not the stand-in ("A deal").
    await alerts.followTopic(db, 2, 'kettles');
    const kettle = (type, payload, at) => envelope(type, { offer_id: 'off_kettle', url: 'https://openvibe.deals/o/off_kettle', ...payload },
        { subject: { type: 'offer', id: 'off_kettle' }, timestamp: iso(at) });
    await applyEvent(kettle('deals.offer.created', { title: 'Blue kettle, half off', description: 'Two days only' }, NOW - 120000));
    assert.strictEqual(await count(2, 'kettles'), 0, 'no topics yet, no notice');
    await applyEvent(kettle('deals.offer.updated', { counts: { likes: 3 }, tags: ['kettles'] }, NOW - 60000));
    assert.strictEqual((await db.prepare("SELECT title FROM feed_items WHERE source_service = 'deals' AND source_id = 'off_kettle'").get()).title, 'Blue kettle, half off', 'the card keeps its title');
    const kettleNotes = await topicNotifs(2, 'kettles');
    assert.deepStrictEqual(kettleNotes.map((x) => x.message), ['Blue kettle, half off'], 'the notice names the card\'s title');

    // ── (11) Main's recording news (#1903) and topic alerts in one events pull ────────────────────
    // createEventsPull takes main's onDocument (a recording made public is news to the sources) and this PR's
    // notifications: the same page alerts a story's followers once and still tells the sources about the recording.
    for (const id of [2, 3]) await alerts.followTopic(db, id, 'tides');
    const { privateKey: pullKey } = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    await db.prepare(`INSERT INTO feed_state (key, value, updated_at) VALUES ('events_cursor', ?, now())
        ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({ cursor: 'c1' }));
    const tideStory = envelope('news.story.published', { canonical_url: 'https://openvibe.news/s/sty_tide', publication_state: 'published',
        indexability: { decision: 'index', reasons: [] }, topic: 'tides' }, { subject: { type: 'story', id: 'sty_tide' } });
    const vodPublic = envelope('live.index_document.upserted', {}, { subject: { type: 'vod', id: '31' } });
    const pages = { c1: { events: [{ event: tideStory }, { event: vodPublic }], next_cursor: 'c2' }, c2: { events: [], next_cursor: null } };
    const heardNews = [];
    const pull = events.createEventsPull({ db, eventsUrl: 'http://events.test', privateKey: pullKey, issuer: 'https://openvibe.network', log: quiet, now: () => NOW,
        notifications, onDocument: async (x) => { heardNews.push(x); },
        fetchImpl: async (url) => new Response(JSON.stringify(pages[new URL(url).searchParams.get('after')]), { status: 200, headers: { 'content-type': 'application/json' } }) });
    await pull.pullOnce();
    assert.deepStrictEqual([await count(2, 'tides'), await count(3, 'tides')], [1, 1], 'the pull alerts the story\'s topic followers');
    assert.deepStrictEqual(heardNews, [{ type: 'recording', id: '31', listed: true }], 'and tells the sources a recording became public');
    await db.prepare("UPDATE feed_state SET value = ? WHERE key = 'events_cursor'").run(JSON.stringify({ cursor: 'c1' }));
    await pull.pullOnce();
    assert.deepStrictEqual([await count(2, 'tides'), await count(3, 'tides')], [1, 1], 'a replayed page alerts nobody twice');

    // ── (7) Tracking parameters, retries past freshness, undated items, the sweep ────────────
    assert.strictEqual(alerts.canonicalUrl('https://openvibe.video/watch/v9/?utm_source=feed&b=2&fbclid=x&a=1#t'), '//openvibe.video/watch/v9?a=1&b=2', 'tracking dropped, the rest ordered');
    assert.notStrictEqual(alerts.identityOf({ url: 'https://openvibe.video/watch?v=1' }), alerts.identityOf({ url: 'https://openvibe.video/watch?v=2' }), 'a meaningful query still tells items apart');
    await alerts.followTopic(db, 4, 'harbours');
    video.set([{ id: 'clip-v9', type: 'clip', kind: 'clip', title: 'Harbour', url: 'https://openvibe.video/watch/v9?utm_source=feed&utm_medium=card', at: iso(NOW - 60000), tags: ['harbours'] }]);
    await video.run();
    await applyEvent(envelope('mediahub.video.published', { video_id: 'v9', title: 'Harbour', canonical_url: 'https://openvibe.video/watch/v9', tags: ['harbours'] }));
    assert.strictEqual(await count(4, 'harbours'), 1, 'a tracking-param site link and the event\'s canonical_url are one item');

    for (const id of [2, 3]) await alerts.followTopic(db, id, 'lighthouses');
    const HOUR = 3600000;
    const lit = (id, at) => ({ source: { service: 'tools', type: 'guide', id }, url: `https://openvibe.tools/${id}`, topics: ['lighthouses'], title: 'Lighthouses', visibility: 'public', at: iso(at) });
    await alerts.alertTopicItem({ db, notifications: flaky, item: lit('lh1', NOW - 47 * HOUR), now: NOW });
    assert.deepStrictEqual([await count(2, 'lighthouses'), await count(3, 'lighthouses')], [0, 1], 'bob failed near the end of the freshness window');
    const late = await alerts.alertTopicItem({ db, notifications, item: lit('lh1', NOW - 47 * HOUR), now: NOW + 3 * HOUR });
    assert.strictEqual(late.alerted, 1, `the retry runs although the item is now 50 hours old (${JSON.stringify(late)})`);
    assert.deepStrictEqual([await count(2, 'lighthouses'), await count(3, 'lighthouses')], [1, 1], 'bob recovered, cat not duplicated');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: lit('lh2', NOW - 50 * HOUR), now: NOW })).reason, 'stale', 'never failed: history stays history');
    await alerts.alertTopicItem({ db, notifications: flaky, item: lit('lh3', NOW - 47 * HOUR), now: NOW });
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: lit('lh3', NOW - 47 * HOUR), now: NOW + alerts.RETRY_MS + HOUR })).reason, 'stale', 'the retry has its own bound');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: { ...lit('lh4', NOW), at: undefined }, now: NOW })).reason, 'undated', 'no time, no alert');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: lit('lh5', NOW + 3 * 86400000), now: NOW })).reason, 'undated', 'a far-future time is not news either');

    const rowsOf = async (t) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).n;
    assert.ok(await rowsOf('topic_alert_sent') > 0 && await rowsOf('topic_alert_done') > 0 && await rowsOf('topic_alert_retry') > 0, 'there is something to sweep');
    assert.deepStrictEqual(await alerts.sweep(db, { now: NOW + 3 * HOUR }), { claims: 0, done: 0, retries: 0, days: 0 }, 'nothing within its retention is forgotten');
    const sweptOut = await alerts.sweep(db, { now: NOW + alerts.RETAIN_MS + 86400000 });
    assert.ok(sweptOut.claims > 0 && sweptOut.done > 0 && sweptOut.retries > 0, `old claims, done topics and retries are forgotten (${JSON.stringify(sweptOut)})`);
    assert.deepStrictEqual([await rowsOf('topic_alert_sent'), await rowsOf('topic_alert_done'), await rowsOf('topic_alert_retry')], [0, 0, 0]);
    assert.ok(alerts.RETAIN_MS > 2 * alerts.FRESH_MS + alerts.RETRY_MS, 'a claim outlives every window in which its item can alert');
    await alerts.alertTopicItem({ db, notifications, item: lit('lh6', Date.now()), now: Date.now() });
    await db.prepare("UPDATE topic_alert_sent SET created_at = now() - interval '15 days'").run();
    await db.prepare("UPDATE topic_alert_done SET done_at = now() - interval '15 days'").run();
    console.log = () => {};
    await notifications.maintenance();
    console.log = log;
    assert.deepStrictEqual([await rowsOf('topic_alert_sent'), await rowsOf('topic_alert_done')], [0, 0], 'the hourly notification maintenance runs the sweep');

    // ── (12) Limits: topics one person follows, notices one topic sends a day, and why each came ──────────────
    await db.prepare("INSERT INTO users (id, username, display_name, password_hash, subject_id) VALUES (5, 'eve', 'Eve', 'x', ?)").run(EVE);
    for (let i = 0; i < alerts.MAX_FOLLOWED; i++) assert.strictEqual(await alerts.followTopic(db, 5, `t${i}`), true);
    assert.strictEqual(await alerts.followTopic(db, 5, 'one-more'), 'limit', 'past the limit nothing is written');
    assert.strictEqual(await alerts.followTopic(db, 5, 't0'), true, 'a topic already followed stays followed at the limit');
    assert.strictEqual((await alerts.listTopics(db, 5)).length, alerts.MAX_FOLLOWED);
    await alerts.unfollowTopic(db, 5, 't1');
    assert.strictEqual(await alerts.followTopic(db, 5, 'busy'), true, 'stopping one makes room');
    const DAY = Date.parse('2026-12-30T09:00:00Z');
    const busy = (i, at) => ({ source: { service: 'tools', type: 'guide', id: `busy${at}-${i}` }, url: `https://openvibe.tools/busy/${at}/${i}`, topics: ['busy'], title: `Busy ${i}`, visibility: 'public', at: iso(at) });
    for (let i = 0; i < alerts.DAILY_PER_TOPIC + 3; i++) await alerts.alertTopicItem({ db, notifications, item: busy(i, DAY + i * 60000), now: DAY + i * 60000 });
    const eveRows = async () => await db.prepare("SELECT title, message, rich_content FROM notifications WHERE user_id = 5 AND type = 'TOPIC_NEW' ORDER BY created_at, id").all();
    let got = await eveRows();
    const titles = (rows) => rows.map((r) => r.title).sort();
    assert.deepStrictEqual(titles(got), ['More on busy today', ...Array(alerts.DAILY_PER_TOPIC).fill('New on busy')], 'a busy topic: the daily notices, then one summary line, then nothing');
    assert.strictEqual(got.find((r) => r.title === 'More on busy today').message, 'busy is busy today. No more alerts for it until tomorrow.');
    assert.ok(got.every((r) => JSON.parse(r.rich_content).chips[0] === 'You follow busy'), 'every notice says why it came');
    await alerts.alertTopicItem({ db, notifications, item: busy(0, DAY + 86400000), now: DAY + 86400000 });
    got = await eveRows();
    assert.deepStrictEqual(titles(got), ['More on busy today', ...Array(alerts.DAILY_PER_TOPIC + 1).fill('New on busy')], 'the next day it alerts again');
    assert.ok((await alerts.sweep(db, { now: DAY + 2 * 86400000 })).days >= 1, 'a day that is over is forgotten');

    console.log('topic-alerts: News topic and site tags alert; one identity per address across collectors in both orders; replay retries failures; suppression holds; scheduled Blog uses its verified author (held without one); export and erasure cover follows and claims for folded accounts; shared addresses key by source in every collector; hand-written readers alert; tracking params, late retries, undated items and the sweep; follow and daily limits with a summary line and a reason row: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
