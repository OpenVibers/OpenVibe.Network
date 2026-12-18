'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { render } = require('../server/stats/open');
if (!h.findChrome()) throw new Error('stats-grid-chrome requires Chrome');
const data = {
    totals: { pageviews: 1234, change_pct: 4, accounts: 56, services: { up: 3, checked: 4 }, requests_24h: 789, sites_open: 4 },
    accounts: { new: 2, prev: 1 }, live: { live_now: 1, watching: 3 }, coins: { earned: 500, earned_window: 25, earned_prev: 20 },
    pageviews_daily: [{ day: '2026-12-16', n: 12 }, { day: '2026-12-17', n: 13 }], sites: [],
};
(async () => {
    const html = render(data, 30);
    const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(req.url === '/' ? html : 'not found'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-grid-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const [width, cols] of [[1024, 3], [600, 2], [601, 3]]) {
            const page = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await page.goto(base + '/', { maxMs: 30000 });
            const got = JSON.parse(await page.evaluate(`JSON.stringify({
                tiles: [...document.querySelectorAll('.os-tile')].map(e => { const r=e.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width}; }),
                overflow: document.documentElement.scrollWidth - innerWidth
            })`));
            assert.strictEqual(got.tiles.length, 6, 'six overview tiles');
            const rows = [...new Set(got.tiles.map(t => Math.round(t.y)))];
            assert.strictEqual(got.tiles.filter(t => Math.round(t.y) === rows[0]).length, cols, `${width}px first row has ${cols} columns`);
            assert.ok(got.overflow <= 1, `${width}px has no horizontal overflow`);
            await page.close();
        }
        console.log('stats grid chrome: six tiles, 3 columns at 1024/601, 2 at 600, no overflow');
    } finally {
        await browser.close();
        await new Promise((resolve) => server.close(resolve));
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows lock */ }
    }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
