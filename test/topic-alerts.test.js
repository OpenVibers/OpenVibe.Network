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
    alerts.ensureSchema(db);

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
    const item = { topics: ['trains', 'openvibe-live'], title: 'Night trains return', url: 'https://openvibe.media/watch/1', service: 'media', visibility: 'public', authorId: 1 };
    const r1 = await alerts.alertTopicItem({ db, notifications, item });
    assert.deepStrictEqual(r1, { alerted: 2, topics: ['trains', 'openvibe-live'] }, `both followers alerted (${JSON.stringify(r1)})`);
    const bob = await topicNotifs(2);
    assert.strictEqual(bob.length, 1, 'two matched topics still alert bob once');
    assert.strictEqual(bob[0].title, 'New on trains');
    assert.strictEqual(bob[0].message, 'Night trains return');
    assert.strictEqual(bob[0].url, 'https://openvibe.media/watch/1');
    assert.strictEqual((await topicNotifs(3)).length, 1);
    assert.strictEqual((await topicNotifs(1)).length, 0, 'the author is not a recipient');

    // Privacy rails: non-public items never alert; self-authored items skip the author.
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: { ...item, visibility: 'private', title: 'secret' } })).reason, 'not-public');
    assert.strictEqual((await alerts.alertTopicItem({ db, notifications, item: { ...item, visibility: 'members', title: 'members only' } })).alerted, 0);
    const self = await alerts.alertTopicItem({ db, notifications, item: { ...item, title: 'bob posts', authorId: 2 } });
    assert.strictEqual(self.alerted, 1, 'only cat alerts when bob is the author');
    assert.strictEqual((await topicNotifs(2)).length, 1, 'bob gained no self alert');

    // Unfollow stops future alerts.
    await alerts.unfollowTopic(db, 3, 'trains');
    const after = await alerts.alertTopicItem({ db, notifications, item: { ...item, title: 'Third post' } });
    assert.strictEqual(after.alerted, 1, 'only bob remains on trains/openvibe-live');
    assert.strictEqual((await topicNotifs(3)).length, 2, 'cat kept only the earlier alerts');

    console.log('topic-alerts: follows stored canonically, public items alert followers once, private/members items silent, author skipped, unfollow stops alerts: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
