'use strict';

// Exercise the actual SSR /stats and JSON/CSV routes with a fixed UTC clock.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const { createOpenStats } = require('../server/stats/open');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('open-stats-pace-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const noon = Date.parse('2026-12-19T12:00:00Z');
const early = Date.parse('2026-12-19T04:59:58Z');
let clock = noon;
const hits = [{ day: '2026-12-17', host: 'openvibe.network', n: 60 },
    { day: '2026-12-18', host: 'openvibe.network', n: 80 },
    { day: '2026-12-19', host: 'openvibe.network', n: 40 }];
const db = { prepare(sql) { return { all: async () => sql.includes('FROM frame_hits') ? hits : [],
    get: async () => undefined }; } };
const stats = createOpenStats({ db, now: () => clock, fetchImpl: async () => ({ ok: false }), toolsOf: () => ({ tools: [] }) });
const app = express();
app.use(stats.router);
const root = path.dirname(require.resolve('openvibe-shared/package.json'));
app.get(/^\/shared\/theme-loader\.(js|css)$/, (req, res) => res.sendFile(path.join(root, path.basename(req.path))));
const evaluate = `(() => {
    const block = document.querySelector('[aria-labelledby=h-pv]');
    const spark = document.querySelector('.os-tiles .os-spark');
    const pace = block.querySelector('.os-bar-pace');
    const actual = block.querySelector('.os-bar-actual');
    const yesterday = block.querySelector('rect[data-day="2026-12-18"]');
    const dot = spark.querySelector('.os-spark-pace circle');
    const dashed = spark.querySelector('.os-spark-pace line');
    const end = spark.querySelector('polyline').getAttribute('points').split(' ').at(-1).split(',').map(Number);
    const desired = dashed && [...['x1','y1','y2']].map((k) => Number(dashed.getAttribute(k)));
    const styled = (e, prop) => getComputedStyle(e)[prop];
    const rectHeight = el => el && el.getBoundingClientRect().height;
    return {
        width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth,
        todayCount: block.querySelector('.os-table tbody td:nth-child(2)').textContent,
        paceText: block.querySelector('.os-bar-today title')?.textContent ?? null,
        accessible: block.querySelector('svg').getAttribute('aria-label'),
        actual: rectHeight(actual), pace: rectHeight(pace), yesterday: rectHeight(yesterday),
        dash: dashed && styled(dashed, 'strokeDasharray'), stroke: pace && styled(pace, 'strokeDasharray'),
        solid: styled(spark.querySelector('polyline'), 'strokeDasharray'),
        outline: pace && styled(pace, 'fill'), actualFill: actual && styled(actual, 'fill'),
        dot: !!dot, dotFill: dot && styled(dot, 'fill'), dotStroke: dot && styled(dot, 'stroke'),
        note: block.querySelector('.os-pace-note')?.textContent ?? null,
        ends: desired && end[0] === desired[0] && end[1] === desired[1] && desired[1] === desired[2],
    };
})()`;

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'network-stats-pace-'));
    const server = app.listen(0, '127.0.0.1');
    let browser;
    try {
        if (!server.listening) await new Promise((ok, bad) => server.once('listening', ok).once('error', bad));
        const base = 'http://127.0.0.1:' + server.address().port;
        browser = await h.launch({ tmpDir: dir, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 900 });
            try {
                clock = noon;
                await p.goto(base + '/stats?days=7&fixture=noon', { minMs: 25, quietMs: 50, maxMs: 2500 });
                assert.equal(p.state.doc?.status, 200);
                const m = await p.evaluate(evaluate);
                const phrase = 'today so far 40, on pace for 80';
                assert.deepEqual([m.todayCount, m.paceText, m.note], ['40', phrase, phrase]);
                assert.ok(m.accessible.includes('180 in all, the busiest day 2026-12-18 with 80; ' + phrase));
                assert.ok(m.ends && m.dot && m.dash !== 'none' && m.solid === 'none', 'solid ends at yesterday; dashed flat to projected noon pace');
                assert.ok(m.dotFill !== m.dotStroke && m.dotStroke !== 'none', 'the endpoint is hollow and outlined');
                assert.ok(m.outline === 'none' && m.actualFill !== 'none' && m.stroke !== 'none');
                assert.ok(m.pace > 0 && Math.abs(m.pace - m.yesterday) < 0.5 && Math.abs(m.pace - 2 * m.actual) < 0.5, 'same height as yesterday; real fill is half');
                assert.ok(m.scrollWidth <= m.width + 1, width + ' has no horizontal overflow');
                clock = early;
                await p.goto(base + '/stats?days=7&fixture=early', { minMs: 25, quietMs: 50, maxMs: 2500 });
                assert.equal(p.state.doc?.status, 200);
                const hidden = await p.evaluate(evaluate);
                assert.deepEqual([hidden.todayCount, hidden.paceText, hidden.dot, hidden.note], ['40', null, false, null]);
                assert.ok(hidden.accessible.includes('180 in all'), 'chart-cutoff does not change the aggregate');
                // The widest row of range tabs: the page's three and the year the Report overview asked for.
                clock = noon;
                await p.goto(base + '/stats?days=365&fixture=year', { minMs: 25, quietMs: 50, maxMs: 2500 });
                const year = await p.evaluate(`({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth, tabs: document.querySelectorAll('.os-tabs a').length })`);
                assert.ok(year.tabs === 4 && year.scrollWidth <= year.width + 1, width + ' has no horizontal overflow with a fourth tab');
                clock = early;
            } finally { await p.close(); await context.dispose(); }
        }
        assert.equal((await fetch(base + '/stats?days=7&fixture=cut-cache')).headers.get('cache-control'), 'public, max-age=2');
        const api = await (await fetch(base + '/api/v1/stats?days=7')).json();
        assert.equal(api.totals.pageviews, 180);
        assert.deepEqual(api.pageviews_daily.slice(-2), [{ day: '2026-12-18', n: 80 }, { day: '2026-12-19', n: 40 }]);
        const csv = await (await fetch(base + '/api/v1/stats/pageviews.csv?days=7')).text();
        assert.match(csv, /^2026-12-19,openvibe\.network,40$/m);
        clock = Date.parse('2026-12-19T23:59:59.001Z');
        assert.equal((await fetch(base + '/stats?days=7&fixture=midnight-cache')).headers.get('cache-control'), 'public, max-age=0');
        console.log('open-stats-pace-chrome: 390/1280 real /stats, dashed noon extension, early omission, raw table/JSON/CSV');
    } finally {
        if (browser) await browser.close();
        await new Promise((ok) => server.close(ok));
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
