'use strict';
// A streamer's go-live (live.stream.started through the Events consumer):
//   - reaches no one with a block between them and the streamer, either way: neither a follower nor a person who
//     asked for every go-live gets the bell notice, the browser push or the email;
//   - sends each browser push only once the delivery's notices are committed: a delivery that fails partway pushes
//     nobody, and its redelivery pushes each follower once.
//   node --import ./test/helpers/pg-preload.mjs test/go-live-blocks-push.test.js
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { createEventsConsumer } = require('../server/notifications/events-consumer');
const pushService = require('../server/push/push-service');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    const pushes = [];
    pushService.sendPush = async (userId, payload) => { pushes.push({ userId, title: payload.title }); };

    const subject = {};
    const people = [
        [30, 'sam'],                       // the streamer
        [31, 'ada'], [32, 'bo'], [33, 'cy'],   // followers: Sam blocked Ada, Bo blocked Sam, Cy is fine
        [34, 'dee'], [35, 'eli'], [36, 'fay'], // every-go-live: Sam blocked Dee, Eli blocked Sam, Fay is fine
        [40, 'tia'],                       // a second streamer
        [41, 'uma'], [42, 'vic'], [43, 'wes'], // Tia's followers
    ];
    for (const [id, name] of people) {
        subject[name] = ids.newId('user');
        await db.prepare('INSERT INTO users (id, username, password_hash, subject_id, email, email_verified) VALUES (?, ?, ?, ?, ?, 1)')
            .run(id, name, 'x', subject[name], `${name}@example.test`);
    }
    const follow = (follower, target) => db.prepare("INSERT INTO user_follows (follower_subject, target_type, target_id, active) VALUES (?, 'channel', ?, 1)").run(subject[follower], subject[target]);
    // A follow that outlived a block (made before a block ended follows, or by a path that does not end it).
    const block = (blocker, blocked) => db.prepare('INSERT INTO user_blocks (blocker_subject, blocked_subject, active) VALUES (?, ?, 1)').run(subject[blocker], subject[blocked]);
    for (const f of ['ada', 'bo', 'cy']) await follow(f, 'sam');
    for (const f of ['uma', 'vic', 'wes']) await follow(f, 'tia');
    await block('sam', 'ada'); await block('bo', 'sam'); await block('sam', 'dee'); await block('eli', 'sam');

    const notifications = new NotificationService(db);
    for (const uid of [34, 35, 36]) await notifications.setPreference(uid, 'stream_live_all', { enabled: true });
    const consumer = await createEventsConsumer({ db, notifications, secrets: 's'.repeat(40), log: { log() {}, warn() {}, error() {} } });

    const started = (name, streamId) => ({
        event_id: ids.newId('event'), event_type: 'live.stream.started', version: 1, source: 'live',
        actor: { type: 'user', id: subject[name] }, subject: { type: 'stream', id: String(streamId), revision: 1 }, visibility: 'public', priority: 'important',
        occurred_at: new Date().toISOString(),
        payload: { stream_id: streamId, channel: { username: name, display_name: name, url: `https://openvibe.live/@${name}`, subject: { type: 'user', id: subject[name] } },
            title: 'On air', category: null, protocol: 'whip', is_nsfw: false, started_at: new Date().toISOString() },
    });
    const told = async (sender) => (await db.prepare("SELECT user_id FROM notifications WHERE type = 'STREAM_LIVE' AND sender_id = ? ORDER BY user_id").all(sender)).map((r) => Number(r.user_id));
    const pushedTo = (title) => pushes.filter((p) => p.title === title).map((p) => Number(p.userId)).sort((a, b) => a - b);

    // ── A block either way keeps the go-live away ──
    let out = await consumer.apply(started('sam', 901));
    assert.strictEqual(out.outcome, 'notified', JSON.stringify(out));
    assert.deepStrictEqual(await told(30), [33, 36], 'only the follower and the every-go-live subscriber with no block are told');
    assert.deepStrictEqual(out.detail, { followers: 3, unresolved: 0, targets: 2, notified: 2 });
    assert.deepStrictEqual(pushedTo('sam is live!'), [33, 36], 'no push to anyone with a block either way');
    const mail = await db.prepare("SELECT n.user_id FROM notifications n WHERE n.type = 'STREAM_LIVE' AND n.is_emailed = 0 AND n.user_id IN (31, 32, 34, 35)").all();
    assert.deepStrictEqual(mail, [], 'nothing waits in the email queue for them either');

    // ── Pushes wait for the commit ──
    // The third follower's notice cannot be written: the delivery fails and rolls back (Events delivers it again).
    // Owner DDL (on the containers the runtime role may not create a trigger).
    const ddl = globalThis.__ovNetworkDdl || ((q) => db.exec(q));
    await ddl(`CREATE FUNCTION ov_test_refuse_wes() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.user_id = 43 THEN RAISE EXCEPTION 'insert refused for the test'; END IF; RETURN NEW; END $$`);
    await ddl('CREATE TRIGGER ov_test_refuse_wes BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION ov_test_refuse_wes()');
    const first = started('tia', 902);
    await assert.rejects(consumer.apply(first), /insert refused/);
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(await told(40), [], 'the failed delivery left no notices');
    assert.deepStrictEqual(pushedTo('tia is live!'), [], 'and pushed nobody, not even the followers whose notices were written before the failure');

    // The redelivery commits: each follower is pushed once, for a notice that is in their bell.
    await ddl('DROP TRIGGER ov_test_refuse_wes ON notifications');
    out = await consumer.apply(first);
    assert.strictEqual(out.outcome, 'notified', JSON.stringify(out));
    await new Promise((r) => setImmediate(r));
    // (Dee, Eli and Fay asked for every go-live and have no block with Tia.)
    assert.deepStrictEqual(await told(40), [34, 35, 36, 41, 42, 43]);
    assert.deepStrictEqual(pushedTo('tia is live!'), [34, 35, 36, 41, 42, 43], 'one push per person after the commit');

    // A notice made outside any transaction still pushes at once.
    pushes.length = 0;
    await notifications.create({ user_id: 41, type: 'GENERIC', category: 'social', title: 'Hello there' });
    assert.deepStrictEqual(pushedTo('Hello there'), [41]);
    // Inside a transaction that rolls back: no push.
    await assert.rejects(db.tx(async () => {
        await notifications.create({ user_id: 41, type: 'GENERIC', category: 'social', title: 'Never saved' });
        throw new Error('rolled back');
    }), /rolled back/);
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(pushedTo('Never saved'), [], 'a rolled-back notice is never pushed');

    console.log('go-live blocks and pushes: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
