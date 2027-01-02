'use strict';
/**
 * My's shortcut row at 360 px (12-13, Codex's UI note #779, a recheck of #417): "Notifications" was 76 px in a 72 px box
 * and lost its end to an ellipsis. Since ask 152 Home has four actions in one row (Go live, Messages, Ask Actor, Your
 * files). my.css itself is loaded in real Chrome and every label must fit its tile at 360 and 390 px, the four in one
 * row. And the first Tab reaches "Skip to content" (note #778): the page is the Shared navbar's #main target.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'public', 'my.html'), 'utf8');
assert.strictEqual((page.match(/ id="main"/g) || []).length, 1, 'one #main, so the Shared navbar puts Skip to content first (note #778)');
assert.ok(/<div class="page" id="main">/.test(page), 'the page itself is the target');

let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('my-shortcuts-fit-chrome: skipped (no Chrome)'); process.exit(0); }

const css = fs.readFileSync(path.join(root, 'public', 'css', 'my.css'), 'utf8');
// As today.js draws them (ask 152: four, one row).
const LABELS = ['Go live', 'Messages', 'Ask Actor', 'Your files'];
const today = fs.readFileSync(path.join(root, 'public', 'js', 'my', 'today.js'), 'utf8');
for (const l of LABELS) assert.ok(today.includes(`['${l}', `), `today.js draws ${l}`);
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/my.css"><style>body{margin:0;font-family:"DejaVu Sans",Verdana,system-ui,sans-serif}/* a wide font: CI's measured 83 px */</style></head><body>
<div class="page" id="main"><nav class="me-acts">${LABELS.map((l) => `<a class="me-act" href="#"><span class="me-act-ic"></span><span class="me-act-t">${l}</span></a>`).join('')}</nav>
<a class="me-agents" href="#"><span class="me-agents-ic"></span><span class="me-agents-t"><b>Agents</b><small>${['running', 'waiting', 'scheduled', 'done', 'failed'].map((b) => `<span class="me-agents-c" data-b="${b}"><b>12</b> ${b}</span>`).join('')}</small></span><i class="me-agents-go"></i></a></div></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/my.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(css); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
});
// Cut: wider than its box, or more than two lines.
const cut = `[...document.querySelectorAll('.me-act-t')].filter((t) => t.scrollWidth > t.clientWidth + 0.5 || t.getBoundingClientRect().height > 2 * parseFloat(getComputedStyle(t).lineHeight) + 2)
    .map((t) => [t.textContent, t.scrollWidth, t.clientWidth, Math.round(t.getBoundingClientRect().height)])`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'my-fit-')) });
    try {
        for (const width of [360, 390]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 800 });
            await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
            assert.deepStrictEqual(await p.evaluate(cut), [], `${width} px: every label fits its tile`);
            assert.strictEqual(await p.evaluate(`new Set([...document.querySelectorAll('.me-act')].map((a) => Math.round(a.getBoundingClientRect().top))).size`), 1, `${width} px: the four in one row`);
            assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), `${width} px: no sideways scroll`);
            // Plan 61: the Agents row, every count showing, is one tap target of at least 44 px and stays inside the page.
            const row = await p.evaluate(`(() => { const r = document.querySelector('.me-agents').getBoundingClientRect(); return [Math.round(r.height), r.right <= innerWidth, document.querySelectorAll('.me-agents-c').length]; })()`);
            assert.ok(row[0] >= 44 && row[1] && row[2] === 5, `${width} px: the Agents row fits (${row})`);
        }
        console.log('my-shortcuts-fit-chrome: every shortcut label fits at 360 and 390 px; the page is #main: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
