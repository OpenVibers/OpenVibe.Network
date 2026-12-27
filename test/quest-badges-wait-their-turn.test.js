'use strict';
// The feed's Quest reading when Quest answers 429 (12-27: nine of nineteen people were refused in one run and marked as
// read, so their quest cards stayed plain for a day): whoever was refused, and everyone after them, is read by the next
// run; the first person of a run, who had the whole allowance, is not asked for again and again.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createFeedSources } = require('../server/feed/sources');

(async () => {
    const db = getDb();
    const now = Date.now(), at = new Date(now - 60000).toISOString();
    const people = [ids.newId('user'), ids.newId('user'), ids.newId('user')].sort();
    await Promise.all(people.map((who) => store.upsertItem(db, { source_service: 'community', source_type: 'thread', source_id: `t-${who}`, kind: 'post',
        title: 'Hello', url: 'https://openvibe.community/t', actor_subject: who, origin: 'user', visibility: 'public', occurred_at: at })));
    const checked = async () => (await db.prepare('SELECT subject FROM feed_quest_people ORDER BY subject').all()).map((r) => r.subject);

    let left = 0;
    const asked = [];
    const sources = createFeedSources({ db, now: () => now, config: { feed: {} }, log: { warn() {} }, fetchImpl: async (url) => {
        const who = people.find((p) => String(url).includes(p));
        if (left <= 0) return { ok: false, status: 429, json: async () => ({}) };
        left--;
        asked.push(who);
        if (!String(url).endsWith('/badges')) return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ badges: [{ id: 'first', name: 'First', site: 'openvibe.live', awarded_at: at }] }) };
    } });

    await sources.questBadges();
    assert.deepStrictEqual(await checked(), [], 'refused at once: nobody counts as read');

    left = 3;   // one person's two reads and the next one's first
    await sources.questBadges();
    assert.deepStrictEqual(await checked(), [people[0]], 'the refused person is not marked as read');

    asked.length = 0; left = 100;
    await sources.questBadges();
    assert.deepStrictEqual([...new Set(asked)], [people[1], people[2]], 'the next run begins with the one who was refused');
    assert.deepStrictEqual(await checked(), people);

    // The first of a run spends the whole allowance alone: read as far as it went, and the others get their turn.
    await db.prepare('DELETE FROM feed_quest_people').run();
    left = 1;
    await sources.questBadges();
    assert.deepStrictEqual(await checked(), [people[0]], 'the first one never holds the others up');

    // Quest refuses the achievement group of the first one's badges: they are read now, so their badges are sentences
    // at once (as when the group cannot be read), not nothing for a day. Whoever comes after waits whole for the next run.
    await db.prepare('DELETE FROM feed_quest_people').run();
    await db.prepare("DELETE FROM feed_items WHERE source_service = 'quest'").run();
    const groupBusy = createFeedSources({ db, now: () => now, config: { feed: {} }, log: { warn() {} }, fetchImpl: async (url) => {
        if (!String(url).endsWith('/badges')) return { ok: false, status: 429, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ badges: [{ id: 'first', name: 'First', site: 'openvibe.live', awarded_at: at }] }) };
    } });
    await groupBusy.questBadges();
    const sentences = async () => (await db.prepare("SELECT actor_subject FROM feed_items WHERE source_service = 'quest' AND source_type = 'badge' ORDER BY actor_subject").all()).map((r) => r.actor_subject);
    assert.deepStrictEqual(await checked(), [people[0]], 'the first one is read; the next one waits');
    assert.deepStrictEqual(await sentences(), [people[0]], 'the first one read has its badge as a sentence');
    console.log('quest-badges-wait-their-turn: a refused reading waits for the next run, and nobody blocks the rest');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
