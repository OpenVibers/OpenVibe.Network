'use strict';
const assert = require('assert');
const { ids, validate } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const { eventToItems, apply } = require('../server/feed/events');
const { cardOf, foldCards } = require('../server/feed/card');
const { achievementReply } = require('../server/notifications/achievement-replies');
const { NotificationService } = require('../server/notifications/notification-service');
const { createFeedSources } = require('../server/feed/sources');
(async () => {
    const db = getDb(), person = ids.newId('user'), sender = ids.newId('user');
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, is_anon) VALUES (1, 'quester', 'x', ?, 0), (2, 'replyer', 'x', ?, 0)").run(person, sender);
    const at = new Date().toISOString(), group = `${person}~${Math.floor(Date.parse(at) / 3600000)}`;
    const make = (n) => {
        const completion = `qcp_${ids.ulid()}`;
        return { event_id: ids.newId('event'), event_type: 'quest.completed', source: 'quest', visibility: 'public', timestamp: at,
            payload: { person, group_id: group, completion_id: completion, completed_at: at,
                achievement: { id: completion, kind: 'quest', title: `Quest ${n}`, url: `https://openvibe.quest/quests/q${n}?achievement=${group}`, image: null, rewards: ['25 XP', `Badge ${n}`] } } };
    };
    const first = make(1), second = make(2);
    await apply(db, eventToItems(first));
    const row = () => db.prepare("SELECT * FROM feed_items WHERE source_service = 'quest' AND source_type = 'achievement'").get();
    const before = cardOf(await row(), null);
    await apply(db, eventToItems(second));
    await apply(db, eventToItems(first));
    const after = cardOf(await row(), null);
    assert.strictEqual(after.id, before.id, 'growing the group keeps its thread ref');
    assert.strictEqual(after.achievements.length, 2, 'replay does not duplicate a quest');
    assert.strictEqual(after.text, '');
    assert.strictEqual((await row()).origin, 'user', 'the payload person owns the activity without an envelope actor');
    assert.strictEqual(validate('feed.item', after).valid, true);
    assert.strictEqual(foldCards([after])[0].id, after.id, 'generic time folding cannot rename the group');
    const svc = new NotificationService(db);
    const reply = { source: 'community', timestamp: at, payload: { ref: { service: 'quest', type: 'achievement', id: group },
        visibility: 'public', author: { type: 'user', id: sender }, thread_access_id: `cth_${'a'.repeat(22)}` } };
    await achievementReply(db, svc, reply);
    await achievementReply(db, svc, reply);
    const notifications = await db.prepare("SELECT * FROM notifications WHERE user_id = 1 AND service = 'community'").all();
    assert.strictEqual(notifications.length, 1, 'a burst updates one normal notification');
    assert.strictEqual(Number(notifications[0].count), 2);
    assert.match(notifications[0].url, /openvibe\.community\/c\/cth_/);
    assert.match(await achievementReply(db, svc, { ...reply, payload: { ...reply.payload, author: { type: 'user', id: person } } }), /^ignored:/);
    const legacy = cardOf({ source_service: 'games', source_type: 'achievement', source_id: 'x'.repeat(150), kind: 'game',
        title: 'A'.repeat(250), url: 'https://play.openvibe.network/title', text: 'A reward', occurred_at: at }, null);
    assert.strictEqual(validate('feed.achievement@1', legacy.achievements[0]).valid, true, 'long existing titles and ids fit the rich item contract');
    assert.strictEqual(cardOf({ source_service: 'inventory', source_type: 'item', source_id: 'old', kind: 'item', title: 'Old item', url: 'http://old.example/item' }, null).achievements, undefined, 'an old non-HTTPS row stays readable without invalid rich data');
    for (const mode of ['missing', 'offline', 'invalid', 'rich']) {
        await db.prepare('DELETE FROM feed_quest_people').run();
        let groupReads = 0;
        const sources = createFeedSources({ db, now: () => Date.parse(at), config: { feed: {} }, log: { warn() {} }, fetchImpl: async (url) => {
            if (String(url).endsWith('/badges')) return { ok: true, json: async () => ({ badges: [1, 2].map((n) => ({ id: `old-${n}`, name: `Old quest ${n}`, awarded_at: at })) }) };
            groupReads++;
            if (mode === 'offline') throw new Error('Quest unavailable');
            return { ok: mode !== 'missing', json: async () => ({ item: mode === 'invalid' ? { ...after, achievements: [{}] } : after }) };
        } });
        await sources.questBadges();
        assert.strictEqual(groupReads, 1, `${mode}: one group read for two badges in the hour`);
        const oldRows = await db.prepare("SELECT id FROM feed_items WHERE source_service = 'quest' AND source_type = 'badge'").all();
        assert.strictEqual(oldRows.length, mode === 'rich' ? 0 : 2, `${mode}: retain both legacy badges until a valid rich group replaces them`);
    }
    for (const [service, type] of [['games', 'level'], ['games', 'achievement'], ['inventory', 'item']]) {
        await require('../server/feed/store').upsertItem(db, { source_service: service, source_type: type, source_id: 'existing-public-item',
            kind: 'game', title: 'Reached level 2', url: 'https://openvibe.games/level', actor_subject: person, visibility: 'public', occurred_at: at });
        const otherReply = { ...reply, payload: { ...reply.payload, ref: { service, type, id: 'existing-public-item' } } };
        assert.strictEqual(await achievementReply(db, svc, otherReply), 'notified:achievement_reply');
        assert.strictEqual(await achievementReply(db, svc, otherReply), 'notified:achievement_reply');
    }
    assert.strictEqual(Number((await db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 1 AND service = 'community'").get()).n), 4, 'each existing achievement has one burst notification');
    console.log('achievement-feed-stable-thread: one durable group, unique completions, one reply notification per burst');
})().catch((e) => { console.error(e); process.exit(1); });
