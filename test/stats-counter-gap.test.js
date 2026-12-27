'use strict';
// The December 26 page counter outage leaves a gap in the chart and withholds changes.
const assert = require('assert');
const { getDb, initDb } = require('../server/db/database');
const { createOpenStats, render } = require('../server/stats/open');

(async () => {
    const db = await getDb();
    await initDb();
    const hit = db.prepare('INSERT INTO frame_hits (day, host, hits) VALUES (?, ?, ?)');
    await hit.run('2026-12-20', 'openvibe.tools', 200);
    await hit.run('2026-12-26', 'openvibe.tools', 20);
    await hit.run('2026-12-27', 'openvibe.tools', 30);
    const now = Date.parse('2026-12-27T12:00:00Z');
    const stats = createOpenStats({ db, now: () => now, statusRows: () => [], selfToken: () => null,
        fetchImpl: async () => ({ ok: false, json: async () => ({}) }) });
    const data = await stats.collect(7);
    const tools = data.sites.find((site) => site.id === 'tools');
    assert.strictEqual(tools.pageviews, 50, 'actual recorded counts remain available');
    assert.deepStrictEqual(tools.daily.find((point) => point.day === '2026-12-26'),
        { day: '2026-12-26', n: null, gap: true }, 'the outage day is a gap, not a fall');
    assert.strictEqual(tools.change_pct, null, 'a window spanning the gap has no percentage');
    assert.strictEqual(data.totals.change_pct, null, 'the total also has no percentage');
    assert.ok(!render(data, 7, { now }).includes('▲ 75%'), 'the page never calls the gap growth');
    process.stdout.write('stats-counter-gap: ok\n');
})().catch((error) => { console.error(error); process.exitCode = 1; });
