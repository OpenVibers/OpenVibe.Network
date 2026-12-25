'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('account-switch-rows-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
(async () => {
    const root = path.join(__dirname, '..');
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const html = fs.readFileSync(path.join(root, 'public', 'my.html'), 'utf8')
        .replace('</head>', '<link rel="stylesheet" href="/shared/kit.css"><link rel="stylesheet" href="/shared/ov-forms.css"><link rel="stylesheet" href="/css/my.css"></head>')
        .replace(/<script\b[^>]*src=[^>]*><\/script>/g, '');
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html); }
        const file = u.pathname.startsWith('/shared/') ? path.join(shared, path.basename(u.pathname)) : u.pathname === '/css/my.css' ? path.join(root, 'public', 'css', 'my.css') : null;
        if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(file)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-account-switch-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const page = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        // Static page with scripts stripped: a short settle is enough (the evaluate below forces layout).
        await page.goto(`http://127.0.0.1:${server.address().port}/`, { quietMs: 150, minMs: 50, maxMs: 10000 });
        // The Profile section's three rows; the AI training row in AI & Data has its own test (my-ai-training-switch-chrome).
        const got = JSON.parse(await page.evaluate(`JSON.stringify((() => {
            const rows = [...document.querySelectorAll('#sec-profile label.ovk-set-row.ovk-set-switch')].map((row) => {
                const cs = getComputedStyle(row), inp = row.querySelector('input'), r = row.getBoundingClientRect(), ir = inp.getBoundingClientRect();
                return { display: cs.display, textTransform: cs.textTransform, marginBottom: cs.marginBottom, width: r.width, input: [ir.width, ir.height], href: row.querySelector('a') ? row.querySelector('a').href : null };
            });
            const save = document.querySelector('.btn-row .ovk-icon-btn'); const sr = save.getBoundingClientRect();
            return { rows, save: { name: save.getAttribute('aria-label'), w: sr.width, h: sr.height, left: sr.left, right: sr.right }, vw: innerWidth, sw: document.documentElement.scrollWidth };
        })())`));
        assert.strictEqual(got.vw, 390);
        assert.strictEqual(got.rows.length, 3, 'three switch rows');
        assert.strictEqual(got.sw, 390, 'no horizontal overflow');
        for (const row of got.rows) {
            assert.strictEqual(row.display, 'flex', 'Shared switch row stays flex');
            assert.strictEqual(row.textTransform, 'none', 'label CSS does not uppercase the row');
            assert.strictEqual(row.marginBottom, '0px');
            assert.ok(row.width > 250 && row.width <= 390, 'row fits the phone');
            assert.ok(row.input[0] >= 40 && row.input[0] <= 60 && row.input[1] >= 24 && row.input[1] <= 32, 'switch keeps its box');
        }
        assert.strictEqual(got.save.name, 'Save changes');
        assert.ok(got.save.w >= 24 && got.save.h >= 24 && got.save.left >= 0 && got.save.right <= 390, 'save action fits');
        // Real keyboard order through the three switches to the save button; Space toggles the focused switch.
        await page.evaluate("document.querySelector('#pf-color').focus()");
        const key = async (k, code, vk) => { await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk }); await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }); };
        await key('Tab', 'Tab', 9);
        assert.strictEqual(await page.evaluate('document.activeElement.id'), 'pf-public', 'Tab reaches Public profile switch before its description link');
        const before = await page.evaluate("document.querySelector('#pf-public').checked");
        await key(' ', 'Space', 32);
        assert.strictEqual(await page.evaluate("document.querySelector('#pf-public').checked"), !before, 'Space toggles the switch');
        await key('Tab', 'Tab', 9);
        assert.strictEqual(await page.evaluate('document.activeElement.id'), 'pf-public-link', 'Tab still reaches the public-profile link');
        await key('Tab', 'Tab', 9);
        assert.strictEqual(await page.evaluate('document.activeElement.id'), 'pf-online-listed', 'Tab reaches the Who\'s online switch');
        assert.strictEqual(await page.evaluate("document.querySelector('#pf-online-listed').checked"), false, 'Who\'s online starts off');
        await key(' ', 'Space', 32);
        assert.strictEqual(await page.evaluate("document.querySelector('#pf-online-listed').checked"), true, 'Space turns it on');
        await key('Tab', 'Tab', 9);
        assert.strictEqual(await page.evaluate('document.activeElement.id'), 'levels-board', 'Tab reaches leaderboard switch');
        await key('Tab', 'Tab', 9);
        assert.strictEqual(await page.evaluate("document.activeElement.getAttribute('aria-label')"), 'Save changes', 'Tab reaches save');
        await page.close();
        console.log('account-switch-rows-chrome: 390x844 rows, keyboard and save');
    } finally { await browser.close(); await server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
