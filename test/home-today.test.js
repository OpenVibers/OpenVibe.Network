'use strict';
const assert = require('assert');
const { createHomeScreen } = require('../server/home-screen');
const { createToday } = require('../server/frame/today');

(async () => {
    const rows = new Map();
    const db = { prepare(sql) { return {
        get: async (id) => ({ home_screen: rows.get(id) || null }),
        run: async (id, json) => { rows.set(id, json); },
    }; } };
    const home = createHomeScreen({ db, now: () => Date.parse('2026-11-09T12:00:00Z') });
    assert.deepStrictEqual(await home.read(1), { home: [], folders: [], updated_at: null });
    const layout = { home: ['live', 'folder:tools'], folders: [{ id: 'tools', name: 'Tools', apps: ['tools:qr'] }] };
    assert.deepStrictEqual((await home.write(1, layout)).home, layout.home);
    assert.deepStrictEqual((await home.read(1)).folders, layout.folders);
    assert.deepStrictEqual(await home.read(2), { home: [], folders: [], updated_at: null });
    for (const invalid of [
        { home: ['folder:missing'], folders: [] },
        { home: Array(41).fill('live'), folders: [] },
        { home: ['live'], folders: [{ id: 'tools', name: 'Tools', apps: [] }, { id: 'tools', name: 'Tools', apps: [] }] },
    ]) await assert.rejects(home.write(1, invalid), (err) => err.status === 400);
    assert.deepStrictEqual((await home.read(1)).home, layout.home);

    let requests = 0;
    // People are the footer's reading (frame/people-counts.js); Report's daily new accounts are joined_today (12-27: the
    // menu said "2 People" for two new accounts while the footer said 165 people today).
    const people = { read: async () => ({ day: '2026-11-09', here_now: { n: 7 }, today: { n: 165 } }), daily: async () => new Map([['2026-11-08', 140]]) };
    const today = createToday({ reportUrl: 'https://report.test', now: () => Date.parse('2026-11-09T12:00:00Z'), people, fetchImpl: async (url) => {
        requests++;
        return { ok: true, json: async () => ({ accounts: { daily: [{ day: '2026-11-09', n: 3 }] } }) };
    } });
    const result = await today.get();
    assert.strictEqual(result.series.length, 14);
    assert.strictEqual(result.people_today, 165, "the day's people, not its new accounts");
    assert.strictEqual(result.people_here_now, 7);
    assert.strictEqual(result.joined_today, 3, 'new accounts under their own name');
    assert.deepStrictEqual(result.series.slice(-2).map((d) => d.people), [140, 165], 'each day as it ended, today as now');
    assert.strictEqual(result.series[0].people, null, 'a day with no reading is no number, never a zero');
    const alone = await createToday({ reportUrl: 'https://report.test', now: () => Date.parse('2026-11-09T12:00:00Z'),
        fetchImpl: async () => ({ ok: true, json: async () => ({ accounts: { daily: [{ day: '2026-11-09', n: 3 }] } }) }) }).get();
    assert.strictEqual(alone.people_today, null, 'without the reading there is no people number, never the new accounts');
    assert.strictEqual(result.streams_today, null);
    assert.strictEqual(result.posts_today, null);
    assert.strictEqual(result.new_videos_today, null);
    await today.get();
    assert.strictEqual(requests, 1, 'cached for five minutes');
    console.log('home and today: passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
