'use strict';
// Topic feed alerts (media brain, R1220-0931-3): a person follows a topic slug; a public feed
// item carrying it alerts each follower once through the notification service (preferences and
// blocks still apply). Privacy rails: non-public items never alert, the author never alerts
// themselves, and several matched topics still produce one alert per person per item.
//   node test/topic-alerts.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getDb } = require('../server/db/database');

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-topic-alerts-'));
    const log = console.log;
    console.log = () => {};
    const db = await getDb();
    console.log = log;
    require('../server/identity/blocks').ensureSchema(db);

    const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    const BOB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB';
    const CAT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPC';
    await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, avatar_url) VALUES
        (1, 'ann', 'Ann', 'x', ?, NULL), (2, 'bob', 'Bob', 'x', ?, NULL), (3, 'cat', 'Cat', 'x', ?, NULL)`).run(ANN, BOB, CAT);

    const { NotificationService } = require('../server/notifications/notification-service');
    const notifications = new NotificationService(db);
    const alerts = require('../server/notifications/topic-alerts');
    // No ensureSchema call: the tables are migrations/0115+0116, applied by getDb (review round
    // on #1555 — request-time DDL fails for the non-owner app role).

    const topicNotifs = async (userId) => await db.prepare(
        "SELECT * FROM notifications WHERE user_id = ? AND type = 'TOPIC_NEW' ORDER BY created_at, id").all(userId);

    // Topic slugs: canonical form or refused.
    assert.strictEqual(alerts.normalizeTopic(' OpenVibe-Live '), 'openvibe-live');
    assert.strictEqual(alerts.normalizeTopic('two words'), null);
    assert.strictEqual(alerts.normalizeTopic(''), null);
    assert.strictEqual(alerts.normalizeTopic(42), null);
    assert.strictEqual(await alerts.followTopic(db, 2, 'two words'), false, 'invalid topic refused');
    assert.strictEqual(await alerts.followTopic(db, 2, 'OpenVibe-Live'), true);
    assert.strictEqual(await alerts.followTopic(db, 2, 'openvibe-live'), true, 're-follow is idempotent');
    assert.deepStrictEqual(await alerts.listTopics(db, 2), ['openvibe-live']);
    await alerts.followTopic(db, 2, 'trains');
    await alerts.followTopic(db, 3, 'trains');

    // A public item on a followed topic alerts each follower once, naming the first matched topic.
    const item = { key: 'media:video:1', topics: ['trains', 'openvibe-live'], title: 'Night trains return', url: 'https://openvibe.media/watch/1', service: 'media', visibility: 'public', authorId: 1 };
    const r1 = await alerts.alertTopicItem({ db, notifications, item });
    assert.deepStrictEqual(r1, { alerted: 2, topics: ['trains', 'openvibe-live'] }, `both followers alerted (${JSON.stringify(r1)})`);
    const bob = await topicNotifs(2);
    assert.strictEqual(bob.length, 1, 'two matched topics still alert bob once');
    assert.strictEqual(bob[0].title, 'New on trains');
    assert.strictEqual(bob[0].message, 'Night trains return');
    assert.strictEqual(bob[0].url, 'https://openvibe.media/watch/1');
    assert.strictEqual(bob[0].sender_id, null, 'the notice carries no author identity');
    assert.strictEqual((await topicNotifs(3)).length, 1);
    assert.strictEqual((await topicNotifs(1)).length, 0, 'the author is not a recipient');

    // Exactly once per canonical item (review round on #1555): replay and concurrent publishers
    // cannot duplicate, whatever topics match.
    const replay = await alerts.alertTopicItem({ db, notifications, item });
    assert.strictEqual(replay.alerted, 0, 'replaying the same canonical item alerts nobody again');
    const concurrentItem = { ...item, key: 'media:video:race', title: 'Race' };
    const [c1, c2] = await Promise.all([
        alerts.alertTopicItem({ db, notifications, item: concurrentItem }),
        alerts.alertTopicItem({ db, notifications, item: concurrentItem }),
    ]);
    assert.strictEqual(c1.alerted + c2.alerted, 2, 'two concurrent publishers alert each follower once in total');
    assert.strictEqual((await topicNotifs(2)).length, 2);
    assert.strictEqual((await topicNotifs(3)).length, 2);

    // Privacy rails: non-public items never alert; self-authored items skip the author; an item
    // without its canonical key never alerts (exactly-once could not be promised).
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: { ...item, visibility: 'private', title: 'secret' } })).reason, 'not-public');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: { ...item, visibility: 'members', title: 'members only' } })).alerted, 0);
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: { ...item, visibility: 'hidden', title: 'moderated away' } })).reason, 'not-public', 'moderated-hidden items are silent');
    const { key: _drop, ...keyless } = item;
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: keyless })).reason, 'no-item-key');
    const self = await alerts.alertTopicItem({ db, notifications, item: { ...item, key: 'media:video:2', title: 'bob posts', authorId: 2 } });
    assert.strictEqual(self.alerted, 1, 'only cat alerts when bob is the author');
    assert.strictEqual((await topicNotifs(2)).length, 2, 'bob gained no self alert');

    // Partial failure: a creation that throws releases its claim (retry re-alerts that
    // recipient) while the others keep exactly one notice.
    const flaky = { create: async (d) => { if (d.user_id === 2) throw new Error('boom'); return notifications.create(d); } };
    const partialItem = { ...item, key: 'media:video:3', title: 'Flaky publish' };
    const partial = await alerts.alertTopicItem({ db, notifications: flaky, item: partialItem });
    assert.deepStrictEqual([partial.alerted, partial.failed], [1, 1], `cat alerted, bob failed (${JSON.stringify(partial)})`);
    const retry = await alerts.alertTopicItem({ db, notifications, item: partialItem });
    assert.strictEqual(retry.alerted, 1, 'retry alerts only the recipient whose claim was released');
    assert.strictEqual((await topicNotifs(2)).length, 3);
    assert.strictEqual((await topicNotifs(3)).length, 4, 'cat was not duplicated by the retry');

    // The verified author drives block checks without being exposed: bob blocked ann, so ann's
    // item stores no notice for bob (and never names her anywhere); cat still gets it.
    await db.prepare('INSERT INTO user_blocks (blocker_subject, blocked_subject) VALUES (?, ?)').run(BOB, ANN);
    const blocked = await alerts.alertTopicItem({ db, notifications, item: { ...item, key: 'media:video:4', title: 'ann posts', authorId: null, authorSubject: ANN } });
    assert.strictEqual(blocked.alerted, 1, 'only cat is alerted: bob blocked the verified author');
    assert.strictEqual((await topicNotifs(2)).length, 3, 'bob gained no notice from a blocked author');
    const catNotifs = await topicNotifs(3);
    assert.strictEqual(catNotifs[catNotifs.length - 1].sender_id, null, 'the notice does not expose the author');
    assert.strictEqual(catNotifs[catNotifs.length - 1].sender_name, null);

    // Author-by-verified-subject self-skip (no numeric authorId supplied).
    const bySubject = await alerts.alertTopicItem({ db, notifications, item: { ...item, key: 'media:video:5', title: 'cat posts', authorId: null, authorSubject: CAT } });
    assert.strictEqual((await topicNotifs(3)).length, catNotifs.length, 'cat is not alerted about her own item');
    assert.strictEqual(bySubject.alerted, 1, 'bob still alerts');

    // Unfollow stops future alerts.
    await alerts.unfollowTopic(db, 3, 'trains');
    const after = await alerts.alertTopicItem({ db, notifications, item: { ...item, key: 'media:video:6', title: 'Third post' } });
    assert.strictEqual(after.alerted, 1, 'only bob remains on trains/openvibe-live');
    assert.strictEqual((await topicNotifs(3)).length, catNotifs.length, 'cat kept only the earlier alerts');

    console.log('topic-alerts: follows canonical, exactly-once per canonical item (replay/concurrency/partial failure), verified-author blocks unexposed, private/members/moderated silent, unfollow stops alerts: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
