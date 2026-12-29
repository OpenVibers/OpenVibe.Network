'use strict';
/**
 * My Account's last AI look at the visits (plan 372): /my shows when AI last looked and how many titles it saw, from
 * `ai_last_read` on GET /api/history, to review like the agents note. The note follows the newest answer only, keeps
 * a past look in view when the choice is off, says "unknown" when a read fails instead of dropping it, and shows
 * nothing when the server sends no AI fields (the release that runs now).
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
const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'my.css'), 'utf8');
const block = src.slice(src.indexOf('// ── History across the network ──'), src.indexOf('\nasync function clearHistory'));
const section = html.slice(html.indexOf('<!-- History Section -->'), html.indexOf('<!-- AI & Data Section'));
assert.ok(block.includes('async function loadHistory'), 'the history code is found');
assert.ok(section.includes('id="hist-agents-note"'), 'the history markup is found');

const STUBS = `
window.__calls = [];
window.apiFetch = (url, opts = {}) => new Promise((resolve, reject) => __calls.push({ url, method: opts.method || 'GET', body: opts.body || null, resolve, reject }));
window.toast = () => {};
window.esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
window.isAnonSession = () => false;
window.__flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
window.__state = () => {
    const note = document.getElementById('hist-ai-note');
    return { ai: !note || note.hidden ? null : note.textContent, aiState: note ? note.dataset.state || '' : '',
        agents: document.getElementById('hist-agents-note').hidden ? null : document.getElementById('hist-agents-note').textContent,
        sideways: document.documentElement.scrollWidth > window.innerWidth };
};`;
const PAGE = (scheme) => `<!doctype html><html data-theme="${scheme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>history AI note</title>
<style>:root{--text-muted:#666;--text-secondary:#444;--border:#ccc;--bg-input:#fff;--text:#111}${css}</style></head><body>${section}
<script src="/stubs.js"></script><script src="/history.js"></script></body></html>`;

// A list answer with dummy settings; a settings answer is the shape of PUT /api/history/settings.
const read = (o = {}) => ({ items: [], total: 0, services: [], paused: false, keep_history: true, agents_allowed: false, keep_private: false, keep_mature: false, agents_last_read: null, next_cursor: null, ...o });
const aiRead = (o = {}) => read({ ai_analysis: true, ai_allowed: true, ai_last_read: null, ...o });
const saved = (o = {}) => { const r = { ok: true, paused: false, agents_allowed: false, keep_private: false, keep_mature: false, ...o }; r.keep_history = !r.paused; return r; };
const look = (items, at = '2026-12-20T10:00:00Z') => ({ at, items });

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('my-history-ai-note-chrome: skipped (no Chrome)'); process.exit(0); }
    const server = http.createServer((req, res) => {
        const body = { '/light': [PAGE('light'), 'text/html'], '/dark': [PAGE('dark'), 'text/html'], '/stubs.js': [STUBS, 'text/javascript'], '/history.js': [block, 'text/javascript'] }[req.url];
        if (!body) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'content-type': body[1] + '; charset=utf-8' });
        res.end(body[0]);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'my-history-ai-note-'));
    const browser = await h.launch({ tmpDir: tmp });
    let page = null;
    const fresh = async (width = 390, scheme = 'light') => {
        if (page) await page.close();
        page = await h.openPage(browser, await browser.newContext(), { width, height: 844 });
        await page.goto(`http://127.0.0.1:${server.address().port}/${scheme}`, { maxMs: 15000 });
    };
    const run = async (js) => JSON.parse(await page.evaluate(`(async () => { ${js}; await __flush(); return JSON.stringify(__state()); })()`));
    const load = () => run('loadHistory(false)');
    const click = (id) => run(`document.getElementById(${JSON.stringify(id)}).click()`);
    const answer = (i, value) => run(`__calls[${i}].resolve(${JSON.stringify(value)})`);
    const fail = (i) => run(`__calls[${i}].reject(new Error('offline'))`);
    const SAW3 = /^AI last looked on .+ and saw 3 titles\.$/;
    try {
        // 1. Born before: the release that runs now sends no AI fields, so nothing about AI shows, and a failed read
        // says nothing about AI either.
        await fresh();
        await load();
        let s = await answer(0, read({ ai_last_read: undefined }));
        assert.strictEqual(s.ai, null, 'no AI fields, no AI note');
        await load();
        s = await fail(1);
        assert.strictEqual(s.ai, null, 'a failed read with no AI before it adds no AI note');

        // 2. The last look shows when it ran and how many titles it saw, in one or many.
        await fresh();
        await load();
        s = await answer(0, aiRead({ ai_last_read: look(3) }));
        assert.match(s.ai, SAW3, 'when and how many titles');
        assert.ok(s.ai.includes(new Date('2026-12-20T10:00:00Z').toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })), 'the time is the person\'s local time of the UTC mark');
        assert.strictEqual(s.sideways, false, 'no sideways scroll at 390 px');
        await load();
        s = await answer(1, aiRead({ ai_last_read: look(1) }));
        assert.match(s.ai, /saw 1 title\.$/);

        // 3. Turned on, no look yet; turned off with a past look: it stays to review.
        await fresh();
        await load();
        s = await answer(0, aiRead());
        assert.strictEqual(s.ai, 'AI hasn\'t looked at your visits yet.');
        await load();
        s = await answer(1, aiRead({ ai_allowed: false, ai_last_read: look(3) }));
        assert.match(s.ai, /^AI can't look at your visits now\. It last looked on .+ and saw 3 titles\.$/, 'a past look stays in view when the choice is off');
        await load();
        s = await answer(2, aiRead({ ai_analysis: false, ai_allowed: false, ai_last_read: look(2) }));
        assert.match(s.ai, /It last looked on .+ and saw 2 titles\.$/, 'and when the server no longer offers AI looks');
        // The server switched off while the person's choice stays on (GET /api/history sends ai_allowed from the
        // stored choice either way): AI can't look now, and the note does not say otherwise.
        await load();
        s = await answer(3, aiRead({ ai_analysis: false, ai_allowed: true, ai_last_read: look(2) }));
        assert.match(s.ai, /^AI can't look at your visits now\. It last looked on .+ and saw 2 titles\.$/, 'the server off with the choice on');
        await load();
        s = await answer(4, aiRead({ ai_analysis: false, ai_allowed: true, paused: true, keep_history: false, ai_last_read: look(2) }));
        assert.match(s.ai, /^AI can't look at your visits now\. It last looked/, 'the server off and paused');

        // 4. Changed while it waited: a pause acknowledged while a read is out. The settings answer (no AI fields)
        // keeps the person's choice and the last look; the older read does not unpause the note.
        await fresh();
        await load();
        await answer(0, aiRead({ ai_last_read: look(3) }));
        await load();                                     // read 1 goes out unpaused
        await click('hist-pause');                        // pause: call 2
        s = await answer(2, saved({ paused: true }));
        assert.match(s.ai, /^History is paused, so AI can't look at it\. It last looked on .+ and saw 3 titles\.$/, 'the pause shows at once, the choice stays on');
        s = await answer(1, aiRead({ ai_last_read: look(3) }));
        assert.match(s.ai, /^History is paused/, 'the older read does not unpause the note');
        s = await answer(3, aiRead({ paused: true, keep_history: false, ai_last_read: look(3) }));
        assert.match(s.ai, /^History is paused/);

        // 4b. A read sent while a settings change is still out may carry what was stored before the change: it does
        // not replace the note; the change's answer and the read after it do.
        await fresh();
        await load();
        await answer(0, aiRead({ ai_last_read: look(3) }));
        await click('hist-pause');                        // pause: call 1, not answered yet
        await load();                                     // a search: read 2 goes out while the change is out
        s = await answer(2, aiRead({ ai_last_read: null }));
        assert.match(s.ai, SAW3, 'a read sent during a change does not replace the note');
        s = await answer(1, saved({ paused: true }));
        assert.match(s.ai, /^History is paused, so AI can't look at it\. It last looked/);

        // 4c. A settings answer that carries the choice (the release with AI looks) is followed: turned off, the past
        // look stays to review; a later answer without the choice keeps the one it last said, not the older read's.
        await fresh();
        await load();
        await answer(0, aiRead({ ai_last_read: look(3) }));
        await click('hist-private');                      // call 1
        s = await answer(1, saved({ keep_private: true, ai_allowed: false }));
        assert.match(s.ai, /^AI can't look at your visits now\. It last looked on .+ and saw 3 titles\.$/, 'the choice off from the settings answer');
        await click('hist-mature');                       // call 2 is the read after call 1; call 3 is this change
        s = await answer(3, saved({ keep_private: true, keep_mature: true }));
        assert.match(s.ai, /^AI can't look at your visits now\./, 'an answer without the choice keeps the last one said');

        // 5. Late: two reads answered out of order, the newest look stays.
        await fresh();
        await load();
        await load();
        await answer(1, aiRead({ ai_last_read: look(3) }));
        s = await answer(0, aiRead({ ai_last_read: null }));
        assert.match(s.ai, SAW3, 'the older read does not hide the newer look');

        // 6. An error is not "none": a failed read says the last look is unknown instead of hiding it; a read that
        // works makes it known again; a read after the history was cleared (server: no look) hides it.
        await fresh();
        await load();
        await answer(0, aiRead({ ai_last_read: look(3) }));
        await load();
        s = await fail(1);
        assert.deepStrictEqual([s.ai, s.aiState], ['Could not check when AI last looked at your visits.', 'unknown']);
        await load();
        s = await answer(2, aiRead({ ai_last_read: look(3) }));
        assert.deepStrictEqual([SAW3.test(s.ai), s.aiState], [true, '']);
        await load();
        s = await answer(3, read({ ai_analysis: true, ai_allowed: false, ai_last_read: null }));
        assert.strictEqual(s.ai, null, 'no look and the choice off: nothing to say');

        // 7. A time that cannot be read does not print "Invalid Date".
        await fresh();
        await load();
        s = await answer(0, aiRead({ ai_last_read: look(4, 'not a time') }));
        assert.strictEqual(s.ai, 'AI last looked at a time we could not read and saw 4 titles.');

        // 7b. Asking AI reads the history again, so the note shows the look just made, not "hasn't looked yet".
        await fresh();
        await load();
        s = await answer(0, aiRead());
        assert.strictEqual(s.ai, 'AI hasn\'t looked at your visits yet.');
        await click('hist-ai-go');                        // call 1: the ask
        await answer(1, { period: 'day', items: [{}, {}], text: 'Mostly games.' });
        s = await run('const c = __calls[2]; if (!c || c.method !== "GET" || !c.url.startsWith("/api/history?")) throw new Error("no read after the ask")');
        s = await answer(2, aiRead({ ai_last_read: look(2) }));
        assert.match(s.ai, /^AI last looked on .+ and saw 2 titles\.$/, 'the new look shows after asking');

        // 8. Wide and dark: no sideways scroll at 1280 px.
        await fresh(1280, 'dark');
        await load();
        s = await answer(0, aiRead({ ai_last_read: look(12) }));
        assert.match(s.ai, /saw 12 titles\.$/);
        assert.strictEqual(s.sideways, false, 'no sideways scroll at 1280 px');
        console.log('my-history-ai-note-chrome: the last AI look shows when and how many titles, follows the newest answer, and an error is not "none"');
    } finally {
        await browser.close();
        await new Promise((resolve) => server.close(resolve));
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
    }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
