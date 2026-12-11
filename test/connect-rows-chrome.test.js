'use strict';
/**
 * Apps → Connected on a phone (12-11, UI notes #481-#484, Codex's walk after Notion and Linear sign-in went live): each
 * credential row names its app ("Linear", not "linear" and a "1 SCOPES" badge), says what it is and when it was last
 * used, and its Revoke sits under the words at its own size, inside the screen. Real Chrome at 390 px on the real page
 * (renderPage) with the shared kit's own stylesheet. A call that works marks the app's credentials used.
 * Skipped (exit 0) without Chrome.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { getDb } = require('../server/db/database');
const subjects = require('../server/identity/subjects');
const vault = require('../server/connect/vault');

(async () => {
    const quiet = console.log;
    console.log = () => {};
    const db = getDb();
    await db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (70, 'rows', 'x', 'user')`).run();
    const person = await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = 70').get());
    const config = { baseUrl: 'https://openvibe.network', secrets: { key: crypto.randomBytes(32).toString('base64') } };
    await vault.store(db, person, 'linear', 'default', 'Bearer lin_x', { scopes: ['Signed in with Linear', 'Workspace: OpenVibe Network'], config });
    await vault.store(db, person, 'notion', 'default', 'ntn_x', { scopes: ['Signed in with Notion', 'Workspace: OpenVibe'], config });
    await vault.store(db, person, 'notion', 'oauth.refresh', 'r', { scopes: ['refresh'], config });
    // A call that worked: the app's credentials are marked used (UI note #484).
    await vault.touchApp(db, person, 'linear');
    const listed = await vault.list(db, person);
    assert.ok(listed.find((c) => c.app === 'linear').last_used_at, 'Linear marked used');
    assert.strictEqual(listed.find((c) => c.app === 'notion' && c.label === 'default').last_used_at, null, 'Notion not');

    const { renderPage } = require('../server/connect/page');
    const html = await renderPage({ db, config, gateway: { listLog: async () => [] }, query: { tab: 'connected' } }, { subject_id: person });
    console.log = quiet;
    assert.match(html, /<strong>Linear<\/strong>/, 'the app by its name');
    assert.match(html, /Signed in with Linear · Workspace: OpenVibe Network · last used/);
    assert.ok(!/\d scopes/i.test(html), 'no scopes badge');
    assert.strictEqual((html.match(/data-ovk-credential="notion"/g) || []).length, 1, 'the refresh token is not a row of its own');

    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('connect-rows-chrome: markup checked; browser skipped (no Chrome)'); process.exit(0); }
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname.startsWith('/shared/')) {
            const f = path.join(shared, path.basename(u.pathname));
            if (fs.existsSync(f) && /\.css$/.test(f)) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(f)); }
            res.writeHead(404); return res.end();
        }
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html.replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-rows-'));
    const browser = await h.launch({ tmpDir });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
        const m = await p.evaluate(`(() => [...document.querySelectorAll('[data-ovk-credential]')].map((row) => {
            const t = row.querySelector('.ovk-row-top strong').getBoundingClientRect();
            const b = row.querySelector('[data-ovk-revoke]').getBoundingClientRect();
            const sub = row.querySelector('.ovk-row-sub > span');
            return { app: row.getAttribute('data-ovk-credential'), title: t.width, revoke: [b.left, b.right, b.width], vw: innerWidth,
                sub: sub ? { sw: sub.scrollWidth, cw: sub.clientWidth, sh: sub.scrollHeight, ch: sub.clientHeight, text: sub.textContent.length } : null };
        }))()`);
        const sw = await p.evaluate('document.documentElement.scrollWidth');
        assert.strictEqual(m.length, 2, 'two credentials');
        for (const r of m) {
            assert.ok(r.title > 30, `${r.app}: its name shows (${Math.round(r.title)} px)`);
            assert.ok(r.revoke[0] >= 0 && r.revoke[1] <= r.vw, `${r.app}: Revoke inside the screen (${Math.round(r.revoke[0])}-${Math.round(r.revoke[1])})`);
            assert.ok(r.revoke[2] < r.vw * 0.6, `${r.app}: Revoke at its own size (${Math.round(r.revoke[2])} px)`);
            // UI note #490 (12-11): what the app may do was one cut line on a phone; it wraps, whole (three lines at most).
            assert.ok(r.sub && r.sub.sw <= r.sub.cw + 1 && r.sub.sh <= r.sub.ch + 1, `${r.app}: its sub line is whole (${JSON.stringify(r.sub)})`);
        }
        assert.ok(sw <= 390, `no sideways scroll (${sw})`);
        console.log('connect-rows-chrome: each app named, Revoke under its words inside a 390 px screen, use recorded');
    } finally { await browser.close(); server.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
