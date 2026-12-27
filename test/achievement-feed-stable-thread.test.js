'use strict';
// Achievement cards (docs/achievement-cards.md): one stable Quest group per person and hour, Games levels and unlocks
// and Inventory items as rich cards, and one reply notification per card and hour for the owner.
//
// The rich wire shape enters with the Contracts release that defines feed.achievement@1, the feed.item@1 achievements
// field and quest.completed@1 (OpenVibe.Contracts #637). Part one holds at any pin: the store, the reply notifications,
// the item lookup's caching, and at an older pin the feed keeps working exactly as before (12-27: the first version
// asked the pinned library about those contracts and every feed page holding a Games or Inventory row failed). Part
// two is the rich path itself and runs whenever the pinned Contracts define it.
const assert = require('assert');
const express = require('express');
const contracts = require('openvibe-contracts');
const { ids, validate } = contracts;
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { eventToItems, apply } = require('../server/feed/events');
const { cardOf, foldCards } = require('../server/feed/card');
const { achievementReply } = require('../server/notifications/achievement-replies');
const { NotificationService } = require('../server/notifications/notification-service');
const { createFeedSources } = require('../server/feed/sources');
const { createFeedApi } = require('../server/feed/api');

const knows = (name) => { try { return !!contracts.schema(name); } catch { return false; } };
const richKnown = knows('feed.achievement@1') && knows('quest.completed@1') && !!contracts.schema('feed.item@1').properties.achievements;

(async () => {
    const db = getDb(), person = ids.newId('user'), sender = ids.newId('user');
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, is_anon) VALUES (1, 'quester', 'x', ?, 0), (2, 'replyer', 'x', ?, 0)").run(person, sender);
    const at = new Date().toISOString(), hour = Math.floor(Date.parse(at) / 3600000), group = `${person}~${hour}`;
    const achievement = (n) => {
        const completion = `qcp_${ids.ulid()}`;
        return { id: completion, kind: 'quest', title: `Quest ${n}`, url: `https://openvibe.quest/quests/q${n}?achievement=${group}`, image: null, rewards: ['25 XP', `Badge ${n}`] };
    };
    const questEvent = (a) => ({ event_id: ids.newId('event'), event_type: 'quest.completed', source: 'quest', visibility: 'public', timestamp: at,
        payload: { person, group_id: group, completion_id: a.id, completed_at: at, achievement: a } });
    const questRow = () => db.prepare("SELECT * FROM feed_items WHERE source_service = 'quest' AND source_type = 'achievement'").get();

    // ══ Part one, at any pin ══

    // Existing Games levels and unlocks and Inventory items: a card at every pin, and the feed answers with them.
    for (const [service, type] of [['games', 'level'], ['games', 'achievement'], ['inventory', 'item']]) {
        await store.upsertItem(db, { source_service: service, source_type: type, source_id: 'existing-public-item', kind: service === 'inventory' ? 'item' : 'game',
            title: `${service} ${type}`, url: `https://openvibe.${service}/${type}`, text: 'A reward', actor_subject: person, origin: 'user', visibility: 'public', occurred_at: at });
    }
    const legacy = cardOf({ source_service: 'games', source_type: 'achievement', source_id: 'x'.repeat(150), kind: 'game',
        title: 'A'.repeat(250), url: 'https://play.openvibe.network/title', text: 'A reward', occurred_at: at }, null);
    assert.strictEqual(validate('feed.item@1', legacy).valid, true, 'an existing Games unlock is a valid card at this pin');
    if (!richKnown) assert.strictEqual(legacy.achievements, undefined, 'and keeps the old wire shape while the pin has no achievement cards');
    assert.strictEqual(cardOf({ source_service: 'inventory', source_type: 'item', source_id: 'old', kind: 'item', title: 'Old item', url: 'http://old.example/item' }, null).achievements, undefined,
        'an old non-HTTPS row stays readable without invalid rich data');

    const api = createFeedApi({ db, config: { jwt: { issuer: 'network.test' } }, publicKey: 'x', startCollectors: false });
    const app = express();
    app.use('/api/v1/feed', api.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        for (const q of ['?limit=20', '?sites=games,inventory&limit=20', '?site=inventory&limit=20']) {
            const r = await fetch(`${base}/api/v1/feed${q}`);
            assert.strictEqual(r.status, 200, `the feed${q} answers while it holds Games and Inventory rows`);
            const titles = (await r.json()).items.map((x) => x.title);
            assert.ok(titles.some((t) => /inventory item/i.test(t)), `and shows the Inventory item (${q})`);
        }

        // A quest.completed at a pin without quest.completed@1 maps to nothing; it never throws.
        if (!richKnown) assert.deepStrictEqual(eventToItems(questEvent(achievement(0))), { items: [], remove: [] }, 'an unknown quest.completed is ignored');

        // The store: a group grows under one source reference, a replay adds nothing, and it replaces the hour's badge sentences.
        await store.upsertItem(db, { source_service: 'quest', source_type: 'badge', source_id: `${person}:old`, kind: 'quest', title: 'Finished a quest: Old',
            url: 'https://openvibe.quest/', site: 'quest', site_name: 'Quest', actor_subject: person, origin: 'user', occurred_at: at, text: '' });
        const first = achievement(1), second = achievement(2);
        const groupRow = (a) => ({ source_service: 'quest', source_type: 'achievement', source_id: group, kind: 'quest', title: 'Finished a quest',
            url: `https://openvibe.quest/achievements/${encodeURIComponent(group)}`, site: 'quest', site_name: 'Quest', actor_subject: person,
            origin: 'user', visibility: 'public', occurred_at: at, achievements: [a] });
        await store.upsertAchievement(db, groupRow(first));
        const before = await questRow();
        await store.upsertAchievement(db, groupRow(second));
        await store.upsertAchievement(db, groupRow(first));
        const grown = await questRow();
        assert.strictEqual(grown.id, before.id, 'growing the group keeps its row and so its thread ref');
        const stored = typeof grown.achievements === 'string' ? JSON.parse(grown.achievements) : grown.achievements;
        assert.strictEqual(stored.length, 2, 'replay does not duplicate a quest');
        assert.strictEqual(grown.title, 'Finished 2 quests');
        assert.strictEqual((await db.prepare("SELECT COUNT(*) AS n FROM feed_items WHERE source_service = 'quest' AND source_type = 'badge'").get()).n, 0,
            'the hour\'s badge sentence gives way to the group');

        // The item lookup Community shows over a thread: never cached for an achievement card, a minute for anything else.
        for (const [service, type, id] of [['quest', 'achievement', group], ['games', 'level', 'existing-public-item'], ['games', 'achievement', 'existing-public-item'], ['inventory', 'item', 'existing-public-item'], ['quest', 'achievement', `${person}~1`]]) {
            const r = await fetch(`${base}/api/v1/feed/items/ref?service=${service}&type=${type}&id=${encodeURIComponent(id)}`);
            assert.strictEqual(r.headers.get('cache-control'), 'no-store', `${service}/${type}/${id} (${r.status}) is not cached`);
        }
        await store.upsertItem(db, { source_service: 'community', source_type: 'thread', source_id: 'cth_plain', kind: 'thread', title: 'A plain thread',
            url: 'https://openvibe.community/t/plain', actor_subject: person, origin: 'user', visibility: 'public', occurred_at: at });
        const plain = await fetch(`${base}/api/v1/feed/items/ref?service=community&type=thread&id=cth_plain`);
        assert.strictEqual(plain.status, 200);
        assert.strictEqual(plain.headers.get('cache-control'), 'public, max-age=60', 'an ordinary item stays cached a minute');
    } finally { server.close(); }

    // Replies: one ordinary notification per card and hour for the owner; never for their own reply.
    const svc = new NotificationService(db);
    const reply = { source: 'community', timestamp: at, payload: { ref: { service: 'quest', type: 'achievement', id: group },
        visibility: 'public', author: { type: 'user', id: sender }, thread_access_id: `cth_${'a'.repeat(22)}` } };
    assert.strictEqual(await achievementReply(db, svc, reply), 'notified:achievement_reply');
    assert.strictEqual(await achievementReply(db, svc, reply), 'notified:achievement_reply');
    const notifications = await db.prepare("SELECT * FROM notifications WHERE user_id = 1 AND service = 'community'").all();
    assert.strictEqual(notifications.length, 1, 'a burst updates one normal notification');
    assert.strictEqual(Number(notifications[0].count), 2);
    assert.match(notifications[0].url, /openvibe\.community\/c\/cth_/);
    assert.match(await achievementReply(db, svc, { ...reply, payload: { ...reply.payload, author: { type: 'user', id: person } } }), /^ignored:/, 'a self-reply notifies nobody');
    assert.match(await achievementReply(db, svc, { ...reply, payload: { ...reply.payload, ref: { service: 'community', type: 'thread', id: 'cth_plain' } } }), /^ignored:/,
        'a reply to an ordinary item is not an achievement reply');
    for (const [service, type] of [['games', 'level'], ['games', 'achievement'], ['inventory', 'item']]) {
        const otherReply = { ...reply, payload: { ...reply.payload, ref: { service, type, id: 'existing-public-item' } } };
        assert.strictEqual(await achievementReply(db, svc, otherReply), 'notified:achievement_reply');
        assert.strictEqual(await achievementReply(db, svc, otherReply), 'notified:achievement_reply');
    }
    assert.strictEqual(Number((await db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = 1 AND service = 'community'").get()).n), 4, 'each existing achievement has one burst notification');

    // Quest badge polling at a pin without achievement cards: no group read, the two newest badges as before.
    const badges = [1, 2, 3].map((n) => ({ id: `old-${n}`, name: `Old quest ${n}`, awarded_at: new Date(Date.parse(at) - n * 1000).toISOString() }));
    const poll = async (mode) => {
        await db.prepare('DELETE FROM feed_quest_people').run();
        await db.prepare("DELETE FROM feed_items WHERE source_service = 'quest' AND source_type = 'badge'").run();
        let groupReads = 0;
        const sources = createFeedSources({ db, now: () => Date.parse(at), config: { feed: {} }, log: { warn() {} }, fetchImpl: async (url) => {
            if (String(url).endsWith('/badges')) return { ok: true, json: async () => ({ badges }) };
            groupReads++;
            if (mode === 'offline') throw new Error('Quest unavailable');
            const card = cardOf(await questRow(), null);
            return { ok: mode !== 'missing', json: async () => ({ item: mode === 'invalid' ? { ...card, achievements: [{}] } : card }) };
        } });
        await sources.questBadges();
        const rows = await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'quest' AND source_type = 'badge' ORDER BY source_id").all();
        return { groupReads, badges: rows.map((r) => r.source_id) };
    };
    if (!richKnown) {
        assert.deepStrictEqual(await poll('rich'), { groupReads: 0, badges: [`${person}:old-1`, `${person}:old-2`] },
            'Quest is never asked for a group the pinned Contracts cannot check, and the two newest badges stay');
    }

    // ══ Part two, the rich path, whenever the pinned Contracts define it ══
    if (richKnown) {
        await db.prepare("DELETE FROM feed_items WHERE source_service = 'quest'").run();
        const first = achievement(1), second = achievement(2);
        await apply(db, eventToItems(questEvent(first)));
        const before = cardOf(await questRow(), null);
        await apply(db, eventToItems(questEvent(second)));
        await apply(db, eventToItems(questEvent(first)));
        const after = cardOf(await questRow(), null);
        assert.strictEqual(after.id, before.id, 'growing the group keeps its thread ref');
        assert.strictEqual(after.achievements.length, 2, 'replay does not duplicate a quest');
        assert.strictEqual(after.text, '');
        assert.strictEqual((await questRow()).origin, 'user', 'the payload person owns the activity without an envelope actor');
        assert.strictEqual(validate('feed.item@1', after).valid, true);
        assert.strictEqual(foldCards([after])[0].id, after.id, 'generic time folding cannot rename the group');
        assert.strictEqual(validate('feed.achievement@1', legacy.achievements[0]).valid, true, 'long existing titles and ids fit the rich item contract');
        for (const mode of ['missing', 'offline', 'invalid', 'rich']) {
            const r = await poll(mode);
            assert.strictEqual(r.groupReads, 1, `${mode}: one group read for the badges in the hour`);
            assert.strictEqual(r.badges.length, mode === 'rich' ? 0 : 3, `${mode}: retain the legacy badges until a valid rich group replaces them`);
        }
    }
    console.log(`achievement-feed-stable-thread: one durable group, unique completions, one reply notification per burst; ${richKnown
        ? 'rich cards checked against the pinned Contracts' : 'the pinned Contracts have no achievement cards yet, and the feed keeps its old shape'}`);
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
