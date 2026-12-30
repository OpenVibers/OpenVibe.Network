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
    const gapPage = render(data, 7, { now });
    assert.ok(!gapPage.includes('▲ 75%') && !gapPage.includes('▼ 75%'), 'the page shows neither growth nor a fall across the gap');
    // tool-counter-gap: a tool on the same daily counter (50 now, 200 before, across the outage).
    const catalog = { tools: [{ id: 'yt', name: 'YouTube', url: 'https://yt.openvibe.tools/', icon: 'yt', hosts: { canonical: 'yt.openvibe.tools', short: 'yt', aliases: [] } }] };
    const toolRows = async (rows) => {
        await db.prepare('DELETE FROM frame_hits').run();
        for (const [d, host, n] of rows) await hit.run(d, host, n);
    };
    const toolAt = async (at) => (await createOpenStats({ db, now: () => at, toolsOf: () => catalog, statusRows: () => [], selfToken: () => null,
        fetchImpl: async () => ({ ok: false, json: async () => ({}) }) }).collect(7)).tools.find((t) => t.id === 'yt');
    await toolRows([['2026-12-20', 'yt.openvibe.tools', 200], ['2026-12-26', 'yt.openvibe.tools', 20], ['2026-12-27', 'yt.openvibe.tools', 30]]);
    const gapTool = await toolAt(now);
    assert.deepStrictEqual([gapTool.opens_7d, gapTool.opens_prev_7d], [50, 200], 'the recorded opens remain');
    assert.deepStrictEqual([gapTool.change_pct, gapTool.growth_7d_pct], [null, null], 'no comparison across the outage');
    assert.deepStrictEqual(gapTool.daily.find((p) => p.day === '2026-12-26'), { day: '2026-12-26', n: null, gap: true }, 'the outage day is a gap, not 20 or 0');
    // The window before the one with the outage is withheld too, and the same numbers on a clear date are a real fall.
    const prevGap = await toolAt(Date.parse('2027-01-02T12:00:00Z'));
    assert.deepStrictEqual([prevGap.change_pct, prevGap.growth_7d_pct], [null, null], 'a window before that spans the outage is withheld');
    const shift = 31 * 86400000;
    await toolRows([['2026-12-20', 'yt.openvibe.tools', 200], ['2026-12-27', 'yt.openvibe.tools', 50]].map(([d, h, n]) => [new Date(Date.parse(d) + shift).toISOString().slice(0, 10), h, n]));
    const clearTool = await toolAt(now + shift);
    assert.deepStrictEqual([clearTool.opens_7d, clearTool.opens_prev_7d, clearTool.change_pct, clearTool.growth_7d_pct], [50, 200, -75, -75], 'clear of the outage, a real fall');
    assert.ok(clearTool.daily.every((p) => p.n !== null || p.gap === undefined) && !clearTool.daily.some((p) => p.gap), 'no gap marker on a clear date');
    process.stdout.write('stats-counter-gap: ok\n');
})().catch((error) => { console.error(error); process.exitCode = 1; });
