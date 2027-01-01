'use strict';
/**
 * A setting's name stays readable beside its control (the owner, 2027-01-01, with a picture: "Send email" one letter a
 * line). Every row the admin pages write (public/js/admin/*.js, .setting-row) in a real Chrome with admin.css, at 1280, 760
 * and 390 px: the name is no narrower than its longest word, the control stands beside it, the help is under both. And every
 * form of admin.html whose labels stand over their fields: no field is taller than what is in it (Service grants had 150 px
 * of nothing under each one).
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
const forms = [...fs.readFileSync(path.join(ROOT, 'public/admin.html'), 'utf8').matchAll(/<form\b[\s\S]*?<\/form>/g)].map((m) => m[0]).filter((f) => /<label[^>]*>[^<]*<span class="admin-field">/.test(f));
assert.ok(forms.length, 'admin.html has forms with their labels over the fields');
const css = fs.readFileSync(path.join(ROOT, 'public/css/admin.css'), 'utf8');
const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body class="admin-clarity">${forms.map((f) => `<div class="admin-clarity stacked">${f}</div>`).join('')}<div class="admin-clarity" style="max-width:600px">${rows.map((r, i) => `<section data-i="${i}">${r.html}</section>`).join('')}</div></body></html>`;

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
            const empty = await p.evaluate(`[...document.querySelectorAll('.stacked .admin-field')].map((f) => { const used = Math.max(...[...f.children].map((c) => c.getBoundingClientRect().bottom)); const spare = Math.round(f.getBoundingClientRect().bottom - used); return spare > 12 ? f.parentElement.firstChild.data.trim() + ': ' + spare + ' px of nothing' : null; }).filter(Boolean)`);
            assert.deepStrictEqual(empty, [], `${width} px: no field is taller than what is in it`);
            if (width === 1280) assert.ok(await p.evaluate(`new Set([...document.querySelectorAll('.stacked form')][0].querySelectorAll('label').length > 2 ? [...[...document.querySelectorAll('.stacked form')][0].querySelectorAll(':scope > label')].map((l) => Math.round(l.getBoundingClientRect().top)) : [1]).size < 3`), 'on a computer the fields stand beside each other');
            assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'), `${width} px: nothing sideways`);
            await p.close();
        }
        console.log(`admin-setting-row-chrome: ${rows.length} rows, every name readable at 1280, 760 and 390 px`);
    } finally { await browser.close(); http.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
