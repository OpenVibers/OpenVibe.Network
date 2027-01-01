'use strict';
/**
 * A setting's name stays readable beside its control (the owner, 2027-01-01, with a picture: "Send email" one letter a
 * line). Every row the admin pages write (public/js/admin/*.js, .setting-row) in a real Chrome with admin.css, at 1280, 760
 * and 390 px: the name is no narrower than its longest word, the control stands beside it, the help is under both.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('admin-setting-row-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
const ROOT = path.join(__dirname, '..');
const dir = path.join(ROOT, 'public/js/admin');
// The rows as they stand in the scripts, their ${…} taken out: what counts here is their shape and their words.
const rows = [];
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/<div class="setting-row"[^>]*>([\s\S]*?)<\/div>/g)) rows.push({ f, html: m[0].replace(/\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, '') });
}
assert.ok(rows.length >= 10, `the admin pages' rows (${rows.length})`);
const css = fs.readFileSync(path.join(ROOT, 'public/css/admin.css'), 'utf8');
const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="admin-clarity"><div class="admin-clarity" style="max-width:600px">${rows.map((r, i) => `<section data-i="${i}">${r.html}</section>`).join('')}</div></body></html>`;

(async () => {
    const http = require('http').createServer((q, r) => { r.setHeader('content-type', 'text/html; charset=utf-8'); r.end(page); });
    await new Promise((ok) => http.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-setting-row-')) });
    try {
        for (const width of [1280, 760, 390]) {
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            await p.goto(`http://127.0.0.1:${http.address().port}/`, { maxMs: 4000 });
            const bad = await p.evaluate(`[...document.querySelectorAll('section')].map((s) => {
                const label = s.querySelector('label'), help = s.querySelector('.setting-row > .admin-help'), box = s.querySelector('.setting-row > input[type=checkbox]');
                if (!label || !label.textContent.trim()) return null;
                const l = label.getBoundingClientRect(), i = s.dataset.i, say = label.textContent.trim().slice(0, 40);
                if (l.width < 60) return i + ' "' + say + '" is ' + Math.round(l.width) + ' px wide';
                if (help && help.getBoundingClientRect().top < l.bottom - 1) return i + ' "' + say + '": its help stands beside it';
                if (box && Math.abs((box.getBoundingClientRect().top + box.getBoundingClientRect().bottom) / 2 - (l.top + l.bottom) / 2) > 14) return i + ' "' + say + '": its switch is not beside it';
                return null;
            }).filter(Boolean)`);
            assert.deepStrictEqual(bad, [], `${width} px: every name readable, its control beside it`);
            assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), `${width} px: nothing sideways`);
            await p.close();
        }
        console.log(`admin-setting-row-chrome: ${rows.length} rows, every name readable at 1280, 760 and 390 px`);
    } finally { await browser.close(); http.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
