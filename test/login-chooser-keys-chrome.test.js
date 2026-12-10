'use strict';
// The saved-account chooser from the keyboard (12-09, Codex's keyboard walk, UI note #368: on "Choose an account" the
// saved account was a div, so Tab went past it to "Use another account", "Create a new account" … and cycled). The real
// /login page in Chrome at 1280, two accounts saved on this device, real key presses:
//   - Tab reaches each saved account, named for a screen reader ("Continue as …");
//   - Enter on one signs in as that account (selectAccount, once);
//   - its Remove button is reachable and shows while the row has focus.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('login-chooser-keys-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const ACCOUNTS = [
    { id: 7, username: 'ana', display_name: 'Ana', token: 't1' },
    { id: 8, username: 'bo', display_name: 'Bo', token: 't2' },
];
let html = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
html = html.replace('<head>', `<head><script>localStorage.setItem('openvibe_accounts', ${JSON.stringify(JSON.stringify(ACCOUNTS))})</script>`);
const type = (f) => (f.endsWith('.css') ? 'text/css' : f.endsWith('.js') ? 'application/javascript' : f.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream');
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u.startsWith('/api/')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}'); }
    let f = null;
    if (u.startsWith('/shared/')) f = path.join(shared, u.slice(8));
    else if (u.startsWith('/js/') || u.startsWith('/css/')) f = path.join(root, 'public', u);
    if (f && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': type(f) }); return res.end(fs.readFileSync(f)); }
    if (u === '/login') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    res.writeHead(404); res.end();
});
const KEY = { Tab: 9, Enter: 13 };

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-login-keys-')) });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await p.goto(`http://127.0.0.1:${server.address().port}/login`, { maxMs: 8000 });
        await h.eventually(async () => assert.strictEqual(await p.evaluate("document.querySelectorAll('.account-item .account-pick').length"), 2, 'both saved accounts are drawn as buttons'));
        // selectAccount leaves the page; record it instead.
        await p.evaluate("window.__picked = []; window.selectAccount = (a) => { window.__picked.push(a.username); }; 1");
        const press = async (key) => {
            const k = { key, code: key, windowsVirtualKeyCode: KEY[key] };
            await p.send('Input.dispatchKeyEvent', { type: 'keyDown', ...k, ...(key === 'Enter' ? { text: '\r' } : {}) });
            await p.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
        };
        const focused = "(() => { const a = document.activeElement; return { label: a.getAttribute('aria-label') || (a.textContent || '').trim().slice(0, 40), cls: a.className || '' }; })()";
        // Tab until the first saved account has focus (whatever the page puts before it), at most 12 presses.
        let f = null;
        for (let i = 0; i < 12; i++) {
            await press('Tab');
            f = await p.evaluate(focused);
            if (/account-pick/.test(f.cls)) break;
        }
        assert.ok(/account-pick/.test(f.cls), `Tab reaches a saved account (last focus: ${JSON.stringify(f)})`);
        assert.strictEqual(f.label, 'Continue as Ana (ana)', 'named for a screen reader');
        assert.strictEqual(await p.evaluate("getComputedStyle(document.activeElement.closest('.account-item').querySelector('.remove-btn')).display"), 'flex', 'Remove shows while the row has focus');
        await press('Tab');
        assert.strictEqual((await p.evaluate(focused)).label, 'Remove Ana from this device', 'Remove is the next stop');
        await press('Tab');
        assert.strictEqual((await p.evaluate(focused)).label, 'Continue as Bo (bo)', 'then the next account');
        await press('Enter');
        await h.eventually(async () => assert.deepStrictEqual(JSON.parse(await p.evaluate('JSON.stringify(window.__picked)')), ['bo'], 'Enter signs in as that account, once'));
        console.log('login-chooser-keys-chrome: Tab reaches each saved account and its Remove; Enter signs in: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
