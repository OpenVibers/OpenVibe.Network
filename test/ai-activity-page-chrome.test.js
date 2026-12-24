'use strict';

// Real /ai shell and client in Chrome; only the closed-hour JSON and SSE sources
// are synthetic. No Network, external service, account, or DB is contacted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const { mount } = require('../server/ai-activity-page');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('ai-activity-page-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const app = express();
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
mount(app);
app.use('/shared', express.static(shared));
app.use(express.static(path.join(__dirname, '..', 'public')));
const end = '2026-12-19T12:00:00.000Z';
const hour = '2026-12-19T11:00:00.000Z';
const small = { site: 'live', kind: 'chat_summary', hour, count: 'a few' };
const big = { site: 'codes', kind: 'coding_task', hour, count: 1234567 };
const data = (buckets) => ({ as_of: end, window_hours: 24, timezone: 'UTC', buckets });
let mode = 'live';
let seenCookies = [];
const clients = new Set();
const frame = (res, buckets) => res.write('event: activity\ndata: ' + JSON.stringify(data(buckets)) + '\n\n');
app.get('/api/v1/ai/activity', (req, res) => {
    seenCookies.push(req.headers.cookie);
    if (mode === 'missing') return res.status(404).json({ error: 'not installed' });
    if (mode === 'invalid') return res.json(data([{ ...small, actor: 'must never render' }]));
    return res.json(data(mode === 'empty' ? [] : [small, big]));
});
app.get('/api/v1/ai/activity/stream', (req, res) => {
    seenCookies.push(req.headers.cookie);
    if (mode === 'empty') return res.status(503).end(); // valid JSON still says empty, not unavailable
    res.type('text/event-stream');
    clients.add(res);
    res.once('close', () => clients.delete(res));
    frame(res, [small, big]);
});

function listen(server) {
    if (server.listening) return Promise.resolve();
    return new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
}
const query = `(() => {
    const status = document.querySelector('#aia-status');
    const width = document.documentElement.clientWidth;
    return [
        status.dataset.state,
        status.textContent,
        [...document.querySelectorAll('.aia-count')].map(x => x.textContent),
        document.querySelector('#aia-window').textContent,
        document.documentElement.scrollWidth <= width + 1,
        matchMedia('(prefers-color-scheme: dark)').matches,
        getComputedStyle(document.body).backgroundColor,
        Math.min(...[...document.querySelectorAll('.aia-nav a')].map(a => a.getBoundingClientRect().height))
    ];
})()`;

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'network-ai-activity-page-'));
    const server = app.listen(0, '127.0.0.1');
    let browser;
    try {
        await listen(server);
        const base = 'http://127.0.0.1:' + server.address().port;
        browser = await h.launch({ tmpDir: dir, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        const backgrounds = new Map();
        for (const width of [390, 1280]) {
            for (const colorScheme of ['light', 'dark']) {
                const context = await browser.newContext();
                const page = await h.openPage(browser, context, { width, height: 850 });
                const visit = async () => {
                    await page.goto(base + '/ai', { minMs: 25, quietMs: 50, maxMs: 2000 });
                    assert.equal(page.state.doc?.status, 200);
                };
                const untilState = (value) => h.eventually(async () => {
                    const got = await page.evaluate(query);
                    assert.equal(got[0], value, JSON.stringify(got));
                    return got;
                });
                try {
                    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: colorScheme }] });
                    await page.send('Page.addScriptToEvaluateOnNewDocument', {
                        source: "localStorage.setItem('ov_display',JSON.stringify({scheme:'auto',at:Date.now()}));",
                    });
                    const cookie = await page.send('Network.setCookie', { name: 'synthetic_test_cookie', value: 'not-needed', url: base });
                    assert.equal(cookie.success, true);
                    assert.ok((await page.send('Network.getCookies', { urls: [base] })).cookies.some(x => x.name === 'synthetic_test_cookie'));
                    mode = 'live';
                    await visit();
                    await untilState('ready');
                    await h.eventually(() => assert.equal(clients.size, 1));
                    const got = await page.evaluate(query);
                    assert.deepEqual(got[2], ['1,234,567', 'a few']);
                    assert.match(got[3], /UTC$/);
                    assert.equal(got[4], true, width + ' has no horizontal overflow');
                    assert.equal(got[5], colorScheme === 'dark');
                    assert.ok(got[7] >= 44, 'nav links are 44 px touch targets, got ' + got[7]);
                    backgrounds.set(colorScheme, got[6]);

                    if (width === 1280 && colorScheme === 'dark') {
                        // The server ends every stream after its lifetime (5 minutes). A normal end is not
                        // an outage: the counts stay on screen, polling keeps them, and the stream reopens.
                        // Every status and board change from the end until the reopen is recorded in the page.
                        await page.evaluate(`(() => {
                            const status = document.querySelector('#aia-status');
                            const board = document.querySelector('#aia-buckets');
                            window.aiaSeen = [];
                            new MutationObserver(() => window.aiaSeen.push([status.dataset.state, board.querySelectorAll('.aia-count').length]))
                                .observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
                        })()`);
                        for (const client of clients) client.end();
                        await h.eventually(() => assert.equal(clients.size, 0));
                        await h.eventually(() => assert.equal(clients.size, 1), { timeout: 25000 });
                        const seen = await page.evaluate('window.aiaSeen');
                        assert.deepEqual(seen.filter(([state, cards]) => state !== 'ready' || cards !== 2), [], 'a planned end never empties the board');
                        const afterEnd = await page.evaluate(query);
                        assert.equal(afterEnd[0], 'ready', JSON.stringify(afterEnd));
                        assert.deepEqual(afterEnd[2], ['1,234,567', 'a few']);
                    }

                    // Replacing the whole validated snapshot removes the withdrawn bucket.
                    for (const client of clients) frame(client, [small]);
                    await h.eventually(async () => assert.deepEqual((await page.evaluate(query))[2], ['a few']));
                    await page.evaluate('window.dispatchEvent(new Event("pagehide"))');
                    await h.eventually(() => assert.equal(clients.size, 0));
                    assert.deepEqual((await page.evaluate(query))[2], []);

                    if (width === 390 && colorScheme === 'light') {
                        mode = 'empty';
                        await visit();
                        await untilState('empty');
                        const empty = await page.evaluate(query);
                        assert.match(empty[1], /No public counts were published/);
                        assert.deepEqual(empty[2], []);
                        assert.match(empty[3], /UTC$/);
                        mode = 'missing';
                        await visit();
                        await untilState('unavailable');
                        assert.deepEqual((await page.evaluate(query)).slice(2, 4), [[], '']);
                        mode = 'invalid';
                        await visit();
                        await untilState('unavailable');
                        assert.doesNotMatch(await page.evaluate('document.body.textContent'), /must never render/);
                    }
                } finally {
                    await page.close();
                    await context.dispose();
                }
            }
        }
        assert.notEqual(backgrounds.get('light'), backgrounds.get('dark'), 'light and dark paint differently');
        assert.ok(seenCookies.length > 0 && seenCookies.every(x => x === undefined), 'same-origin requests omit cookies');
        console.log('AI activity Chrome: 390/1280 × light/dark, published/suppressed, withdrawal, empty, missing and invalid, stream teardown, anonymous requests');
    } finally {
        for (const client of clients) client.end();
        if (browser) await browser.close();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
