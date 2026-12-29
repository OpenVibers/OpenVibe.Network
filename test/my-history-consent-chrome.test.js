'use strict';
/**
 * My Account's history settings (review of #1621, stale-and-failed-settings-reads): what the page says about history
 * and agent access follows the newest answer. A read sent before a newer read or before a settings change never puts
 * the older settings back, and a read that fails says the settings are unknown instead of leaving the last ones in view.
 * Real Chrome runs the real history code of public/js/my/security.js on the real markup of public/my.html; the API is
 * a stub whose answers the test releases in the order it chooses. Dummy settings only, no network.
 * Skipped (exit 0) without Chrome.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'public', 'js', 'my', 'security.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public', 'my.html'), 'utf8');
const block = src.slice(src.indexOf('// ── History across the network ──'), src.indexOf('\nasync function historySummary'));
const section = html.slice(html.indexOf('<!-- History Section -->'), html.indexOf('<!-- AI & Data Section'));
assert.ok(block.includes('async function loadHistory') && block.includes('function histAgentsNote'), 'the history code is found');
assert.ok(section.includes('id="hist-agents"') && section.includes('id="hist-agents-note"'), 'the history markup is found');

const STUBS = `
window.__calls = [];
window.apiFetch = (url, opts = {}) => new Promise((resolve, reject) => __calls.push({ url, method: opts.method || 'GET', body: opts.body || null, resolve, reject }));
window.__toasts = [];
window.toast = (m, k) => __toasts.push([m, k || '']);
window.esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
window.isAnonSession = () => false;
window.__flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
window.__state = () => {
    const cb = (id) => { const e = document.getElementById(id); return { checked: e.checked, unknown: e.indeterminate }; };
    const note = document.getElementById('hist-agents-note');
    return { pause: cb('hist-pause'), agents: cb('hist-agents'), private: cb('hist-private'), mature: cb('hist-mature'),
        note: note.hidden ? null : note.textContent, noteState: note.dataset.state || '', list: document.getElementById('hist-list').textContent.trim(),
        calls: __calls.map((c) => c.method + ' ' + c.url.split('?')[0] + (c.body ? ' ' + c.body : '')) };
};`;
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>history settings</title></head><body>${section}
<script src="/stubs.js"></script><script src="/history.js"></script></body></html>`;

// A list answer with dummy settings; a settings answer is the same shape as PUT /api/history/settings.
const read = (o = {}) => ({ items: [], total: 0, services: [], paused: false, keep_history: true, agents_allowed: false, keep_private: false, keep_mature: false, agents_last_read: null, next_cursor: null, ...o });
const saved = (o = {}) => { const r = { ok: true, paused: false, agents_allowed: false, keep_private: false, keep_mature: false, ...o }; r.keep_history = !r.paused; return r; };

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('my-history-consent-chrome: skipped (no Chrome)'); process.exit(0); }
    const server = http.createServer((req, res) => {
        const body = { '/': [PAGE, 'text/html'], '/stubs.js': [STUBS, 'text/javascript'], '/history.js': [block, 'text/javascript'] }[req.url];
        if (!body) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': body[1] + '; charset=utf-8' });
        res.end(body[0]);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'my-history-consent-'));
    const browser = await h.launch({ tmpDir: tmp });
    let page = null;
    const fresh = async () => {
        if (page) await page.close();
        page = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await page.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 15000 });
    };
    const run = async (js) => JSON.parse(await page.evaluate(`(async () => { ${js}; await __flush(); return JSON.stringify(__state()); })()`));
    const load = () => run('loadHistory(false)');
    const click = (id) => run(`document.getElementById(${JSON.stringify(id)}).click()`);
    const answer = (i, value) => run(`__calls[${i}].resolve(${JSON.stringify(value)})`);
    const fail = (i) => run(`__calls[${i}].reject(new Error('offline'))`);
    try {
        // 1. A read sent before the agents change, answered while the change is out: the old "off" stays out of view.
        await fresh();
        await load();
        let s = await answer(0, read());
        assert.deepStrictEqual([s.agents.checked, s.note], [false, null], 'agents start off, nothing to say');
        await load();                                     // a search: read 1 goes out with the old settings
        s = await click('hist-agents');                   // the change: call 2
        assert.deepStrictEqual(s.calls.slice(1), ['GET /api/history', 'PUT /api/history/settings {"agents_allowed":true}']);
        s = await answer(1, read());
        assert.strictEqual(s.agents.checked, true, 'an older read does not turn the agents back off while the change is out');
        s = await answer(2, saved({ agents_allowed: true }));
        assert.strictEqual(s.agents.checked, true, 'the change is acknowledged');
        assert.strictEqual(s.calls[3], 'GET /api/history', 'and the list is read again');
        s = await answer(3, read({ agents_allowed: true }));
        assert.deepStrictEqual([s.agents.checked, s.note], [true, 'No agent has read your history yet.']);

        // 2. A read sent before a pause, answered after the pause was acknowledged: the pause and its note stay.
        await fresh();
        await load();
        await answer(0, read({ agents_allowed: true }));
        await load();                                     // read 1 goes out unpaused
        await click('hist-pause');                        // pause: call 2
        s = await answer(2, saved({ paused: true, agents_allowed: true }));
        assert.deepStrictEqual([s.pause.checked, s.note], [false, 'History is paused, so your agents can\'t read it.'], 'the acknowledged pause shows at once');
        s = await answer(1, read({ agents_allowed: true }));
        assert.deepStrictEqual([s.pause.checked, s.note], [false, 'History is paused, so your agents can\'t read it.'], 'the older read does not unpause the page');
        s = await answer(3, read({ paused: true, keep_history: false, agents_allowed: true }));
        assert.deepStrictEqual([s.pause.checked, s.agents.checked, s.note], [false, true, 'History is paused, so your agents can\'t read it.']);

        // 3. Two reads answered out of order: the newest one's settings stay.
        await fresh();
        await load();
        await load();
        await answer(1, read({ paused: true, keep_history: false, agents_allowed: true, keep_private: true }));
        s = await answer(0, read());
        assert.deepStrictEqual([s.pause.checked, s.agents.checked, s.private.checked], [false, true, true], 'the older read is dropped');
        assert.strictEqual(s.note, 'History is paused, so your agents can\'t read it.');

        // 4. The read after a change fails: the settings are unknown, not the last ones seen.
        await fresh();
        await load();
        s = await answer(0, read({ agents_allowed: true, agents_last_read: { at: '2026-12-20T10:00:00.000Z', items: 3, reads: 2 } }));
        assert.match(s.note, /^An agent last read 3 items on .+ \(2 reads in all\)\.$/);
        await click('hist-pause');
        s = await answer(1, saved({ paused: true, agents_allowed: true }));
        assert.match(s.note, /^History is paused, so your agents can't read it\. An agent last read 3 items/, 'the acknowledged change keeps the last read in view');
        s = await fail(2);
        assert.strictEqual(s.noteState, 'unknown', 'the failed read says so');
        assert.match(s.note, /unknown/);
        assert.deepStrictEqual([s.pause.unknown, s.agents.unknown, s.private.unknown, s.mature.unknown], [true, true, true, true], 'every setting shows as unknown');
        assert.match(s.list, /Could not load history: offline/);
        await load();
        s = await answer(3, read({ paused: true, keep_history: false, agents_allowed: true }));
        assert.deepStrictEqual([s.noteState, s.agents.unknown, s.agents.checked, s.pause.checked], ['', false, true, false], 'a read that works makes them known again');

        // 5. The first read fails: unknown, not the markup's unchecked boxes ("agents off", "not kept").
        await fresh();
        await load();
        s = await fail(0);
        assert.deepStrictEqual([s.noteState, s.agents.unknown, s.pause.unknown], ['unknown', true, true]);

        // 6. An older read that fails after a newer one worked changes nothing.
        await fresh();
        await load();
        await load();
        await answer(1, read({ agents_allowed: true }));
        s = await fail(0);
        assert.deepStrictEqual([s.noteState, s.agents.unknown, s.agents.checked, s.note], ['', false, true, 'No agent has read your history yet.']);
        assert.ok(!/Could not load/.test(s.list), 'the list stays');

        // 7. A refused change is undone and the stored settings are read again.
        await fresh();
        await load();
        await answer(0, read());
        s = await click('hist-agents');
        s = await fail(1);
        assert.strictEqual(s.agents.checked, false, 'the refused change is undone');
        assert.strictEqual(s.calls[2], 'GET /api/history', 'and the stored settings are read again');
        s = await answer(2, read());
        assert.deepStrictEqual([s.agents.checked, s.agents.unknown, s.note], [false, false, null]);

        // 8. The forget signal (plan 372): turning agents off says agents were told to forget what they read.
        await fresh();
        await load();
        s = await answer(0, read({ agents_allowed: true, agents_last_read: { at: '2026-12-20T10:00:00.000Z', items: 3, reads: 2 } }));
        assert.ok(!/forget/.test(s.note), 'nothing to forget yet');
        await click('hist-agents');
        s = await answer(1, saved({ agents_allowed: false, agents_forgot_at: '2026-12-21T09:00:00Z' }));
        assert.match(s.note, /^Agents are off\. An agent last read 3 items .+ Agents were told to forget what they read on .+\.$/, 'the stop shows at once');
        s = await answer(2, read({ agents_allowed: false, agents_last_read: { at: '2026-12-20T10:00:00.000Z', items: 3, reads: 2 }, agents_forgot_at: '2026-12-21T09:00:00Z' }));
        assert.match(s.note, /Agents were told to forget what they read on /, 'and stays after the list is read again');
        console.log('my-history-consent-chrome: older reads never replace newer settings; a failed read shows them as unknown');
    } finally {
        await browser.close();
        await new Promise((resolve) => server.close(resolve));
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
    }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
