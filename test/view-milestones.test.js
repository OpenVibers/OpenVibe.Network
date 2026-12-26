'use strict';
// views.milestone@1 → notifications (Task 9, 12-16): a creator hears when their item passes 10, 100, 1,000 or 10,000
// real people — "Your clip 'Title' passed 100 people" with the title from Network's feed_items when it has the item,
// else a generic phrase; links to the item; never names a viewer.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { createEventsConsumer, TOPICS } = require('../server/notifications/events-consumer');
const { topicsFrom } = require('../scripts/subscribe-events');

(async () => {
    const db = getDb();
    const ALICE = ids.newId('user'), BOB = ids.newId('user'), NOBODY = ids.newId('user');
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, email, email_verified) VALUES (7, 'alice', 'x', ?, 'alice@example.test', 1), (8, 'bob', 'x', ?, NULL, 0)").run(ALICE, BOB);
    await db.prepare("INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name, actor_subject) VALUES ('media', 'clip', 'c1', 'clip', 'Skate tricks', 'https://openvibe.video/c/c1', 'video', 'Video', ?)").run(ALICE);
    const notifications = new NotificationService(db);
    const consumer = await createEventsConsumer({ db, notifications, secrets: 'a'.repeat(40) });
    const post = (event) => consumer.apply(event);
    const rows = async (uid) => await db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY seq').all(uid);
    const milestone = (over = {}, payload = {}) => ({
        event_id: ids.newId('event'), event_type: 'views.milestone', version: 1, source: 'media',
        actor: { type: 'service', id: 'media' }, subject: { type: 'clip', id: 'c1' }, visibility: 'internal',
        occurred_at: new Date().toISOString(),
        payload: {
            ref: { service: 'media', kind: 'clip', id: 'c1', site: 'media', creator: ALICE },
            people: 100, milestone: 100, occurred_at: new Date().toISOString(), ...payload,
        },
        ...over,
    });

    // Subscribed, and the subscribe script covers it.
    assert.ok(TOPICS.includes('views.milestone'), 'the consumer subscribes views.milestone');
    // Every topic but ai.activity, which is subscribed only once its ingestion is on (NETWORK_AI_ACTIVITY, off by default).
    assert.ok(topicsFrom([]).includes('views.milestone'), 'the subscribe script subscribes views.milestone');
    assert.deepStrictEqual(topicsFrom([]), TOPICS.filter((t) => t !== 'ai.activity'));
    assert.deepStrictEqual(topicsFrom([], { aiActivity: true }), TOPICS);

    // Title from Network's item, link to it, one notice for the creator; never a viewer.
    const first = milestone();
    let out = await post(first);
    assert.deepStrictEqual(out, { duplicate: false, outcome: 'notified' });
    let mine = await rows(7);
    assert.strictEqual(mine.length, 1);
    assert.strictEqual(mine[0].type, 'VIEW_MILESTONE');
    assert.strictEqual(mine[0].category, 'service');
    assert.strictEqual(mine[0].service, 'media');
    assert.strictEqual(mine[0].title, "Your clip 'Skate tricks' passed 100 people");
    assert.strictEqual(mine[0].url, 'https://openvibe.video/c/c1', 'links to the item');
    assert.ok(!/viewer|watcher|anon/i.test(`${mine[0].title} ${mine[0].message || ''} ${mine[0].rich_content || ''}`), 'never names the viewers');
    assert.strictEqual((await rows(8)).length, 0, 'only the creator');
    assert.strictEqual((await post(first)).duplicate, true, 'a redelivery is a duplicate');
    assert.strictEqual((await rows(7)).length, 1);

    // Generic phrase when Network has no title for the item; the media link falls back to Video's canonical page.
    out = await post(milestone({ subject: { type: 'vod', id: 'v9' } }, { ref: { service: 'media', kind: 'vod', id: 'v9', site: 'media', creator: BOB }, people: 10, milestone: 10 }));
    assert.strictEqual(out.outcome, 'notified');
    const bobs = await rows(8);
    assert.strictEqual(bobs.length, 1);
    assert.strictEqual(bobs[0].title, 'Your video passed 10 people');
    assert.strictEqual(bobs[0].url, 'https://openvibe.video/v/v9');

    // A delayed creator name is not proof of ownership, even when the name is currently held.
    out = await post(milestone({ payload: { ref: { service: 'media', kind: 'clip', id: 'c2', creator: 'alice' }, people: 1000, milestone: 1000, occurred_at: new Date().toISOString() } }));
    assert.strictEqual(out.outcome, 'ignored:recipient');
    assert.strictEqual((await rows(7)).length, 1);
    out = await post(milestone({}, { ref: { service: 'media', kind: 'clip', id: 'c2', creator: ALICE }, people: 1000, milestone: 1000 }));
    assert.strictEqual(out.outcome, 'notified');
    assert.strictEqual((await rows(7))[1].title, 'Your clip passed 1,000 people');

    // Muted service category: nothing created, still handled.
    await notifications.setPreference(7, 'service', { enabled: false });
    out = await post(milestone({ payload: { ref: { service: 'media', kind: 'clip', id: 'c3', creator: ALICE }, people: 10000, milestone: 10000, occurred_at: new Date().toISOString() } }));
    assert.strictEqual(out.outcome, 'suppressed:preference');
    assert.strictEqual((await rows(7)).length, 2);

    // Bad envelopes are ignored, not crashes.
    for (const [label, event, outcome] of [
        ['another source', milestone({ source: 'live' }), 'ignored:source'],
        ['unknown milestone', milestone({}, { milestone: 50, people: 50 }), 'ignored:payload'],
        ['people below milestone', milestone({}, { people: 5, milestone: 10 }), 'ignored:payload'],
        ['missing creator', milestone({}, { ref: { service: 'media', kind: 'clip', id: 'c1' } }), 'ignored:payload'],
        ['unknown creator', milestone({}, { ref: { service: 'media', kind: 'clip', id: 'c1', creator: NOBODY } }), 'ignored:recipient'],
        ['bad kind', milestone({}, { ref: { service: 'media', kind: 'Bad Kind', id: 'c1', creator: ALICE } }), 'ignored:payload'],
    ]) {
        assert.strictEqual((await post(event)).outcome, outcome, label);
    }
    console.log('view milestones: ok');
})().catch((err) => { console.error(err); process.exit(1); });
