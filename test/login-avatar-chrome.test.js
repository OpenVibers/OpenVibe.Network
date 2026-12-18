'use strict';
// The saved-account chooser picture and the profile photo refresh (audit B round 2):
//   - a provider photo URL reaches the <img> through the DOM (property assignment),
//     never interpolated into a quoted attribute: quote-breakout and non-http(s)
//     values fall back to the initial mark;
//   - replacing or removing the profile photo refreshes the saved chooser photo
//     (localStorage openvibe_accounts) for the same account.
// Real /login and a minimal profile page in Chrome (openvibe-shared browser-harness),
// served statically like login-chooser-keys-chrome.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('login-avatar-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const ACCOUNTS = [
    { id: 7, username: 'ana', display_name: 'Ana', token: 't1', avatar_url: 'http://127.0.0.1:{PORT}/ana.png' },
    { id: 8, username: 'bo', display_name: 'Bo', token: 't2', avatar_url: 'https://cdn.example.test/b.png" onerror="alert(1)' },
    { id: 9, username: 'cy', display_name: 'Cy', token: 't3', avatar_url: 'javascript:alert(1)' },
    { id: 10, username: 'di', display_name: 'Di', token: 't4' },
    { id: 11, username: 'eve', display_name: 'Eve', token: 't5', avatar_url: 'https://tracker.example.test/p.png' },
];
const loginTemplate = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
const loginHtmlFor = (port) => loginTemplate.replace('<head>', `<head><script>localStorage.setItem('openvibe_accounts', ${JSON.stringify(JSON.stringify(ACCOUNTS).replaceAll('{PORT}', String(port)))})</script>`);
const PNG_1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');

const profileHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="user-name"></div><div id="user-subtitle"></div><div id="user-badges"></div><div id="user-avatar"></div>
<header id="page-header"></header><div id="delete-body"></div>
<input id="pf-bio"><input id="pf-email"><input id="pf-color"><input id="pf-public" type="checkbox">
<input id="public-page-bio"><textarea id="public-page-links"></textarea>
<input id="public-place-live" type="checkbox"><input id="public-place-media" type="checkbox">
<input id="public-place-space" type="checkbox"><input id="public-place-community" type="checkbox">
<input id="public-page-preview-toggle" type="checkbox"><button id="public-page-save"></button><span id="public-page-msg"></span>
<img id="avatar-preview" alt="">
<input id="avatar-source"><button id="avatar-save"></button><button id="avatar-clear"></button><span id="avatar-msg"></span>
<button id="avatar-pick"></button><input id="avatar-file" type="file"><img id="avatar-face" alt="">
<script>
window.STORAGE_BRIDGE_URL = '__BRIDGE_ORIGIN__/storage-bridge.html';
window.currentUser = { id: 7, username: 'ana', display_name: 'Ana', avatar_url: 'https://cdn.example.test/old.png' };
window.renderHeader = () => {};
window.avatarSrc = (u) => (u && u.avatar_url) || '';
window.avatarPlaceholder = () => '';
window.apiFetch = async (path, opts) => ({ avatar_url: opts && opts.method === 'PUT' ? 'https://cdn.example.test/new.png' : null });
localStorage.setItem('openvibe_accounts', JSON.stringify([{ id: 7, username: 'ana', token: 't1', avatar_url: 'https://cdn.example.test/old.png' }, { id: 8, username: 'bo', token: 't2', avatar_url: 'https://cdn.example.test/bo.png' }]));
</script>
<script>const MY_HOST = 'openvibe.my';</script>
<script>window.__errs=[];window.addEventListener('error',(e)=>{window.__errs.push(String(e.message||e.error));});</script>
<script src="/js/my/profile.js"></script>
</body></html>`;

const type = (f) => (f.endsWith('.css') ? 'text/css' : f.endsWith('.js') ? 'application/javascript' : f.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream');
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u.startsWith('/api/')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}'); }
    let f = null;
    if (u.startsWith('/shared/')) f = path.join(shared, u.slice(8));
    else if (u.startsWith('/js/') || u.startsWith('/css/')) f = path.join(root, 'public', u);
    if (f && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': type(f) }); return res.end(fs.readFileSync(f)); }
    if (u === '/ana.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG_1); }
    if (u === '/login') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(loginHtmlFor(server.address().port)); }
    if (u === '/profile-test') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(profileHtml.replaceAll('__BRIDGE_ORIGIN__', bridgeBase)); }
    res.writeHead(404); res.end();
});

const bridgeServer = http.createServer((req, res) => {
    if (req.url.split('?')[0] === '/storage-bridge.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(fs.readFileSync(path.join(root, 'public/storage-bridge.html'))); }
    res.writeHead(404); res.end();
});
let bridgeBase = '';

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    await new Promise((ok) => bridgeServer.listen(0, '127.0.0.1', ok));
    bridgeBase = `http://127.0.0.1:${bridgeServer.address().port}`;
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-login-avatar-')) });
    const ctx = await browser.newContext();
    try {
        const p = await h.openPage(browser, ctx, { width: 1280, height: 900 });
        const p2 = await h.openPage(browser, ctx, { width: 800, height: 600 });
        // ── Chooser: provider URLs through the DOM, validated ──
        await p.goto(`${base}/login`, { maxMs: 8000 });
        await h.eventually(async () => assert.strictEqual(await p.evaluate("document.querySelectorAll('.account-item').length"), 5, 'five saved accounts drawn'));
        const faces = await p.evaluate(`(() => [...document.querySelectorAll('.account-item')].map((item) => {
            const img = item.querySelector('.avatar img');
            return { user: item.querySelector('.name')?.textContent || '', src: img ? img.src : null, mark: !!item.querySelector('.avatar .ov-mark, .avatar .avatar-initial'), onerror: img ? img.getAttribute('onerror') : null };
        }))()`);
        const byUser = Object.fromEntries(faces.map((f) => [f.user, f]));
        assert.strictEqual(byUser.Ana.src, `http://127.0.0.1:${server.address().port}/ana.png`, 'a valid provider photo is set as the img property');
        assert.strictEqual(byUser.Ana.onerror, null, 'no inline handler attribute');
        assert.strictEqual(byUser.Bo.src, null, 'a quote-breakout provider URL never becomes an img src');
        assert.ok(byUser.Bo.mark, 'the breakout attempt falls back to the initial mark');
        assert.strictEqual(byUser.Cy.src, null, 'a javascript: URL is rejected');
        assert.ok(byUser.Cy.mark, 'a rejected URL falls back to the initial mark');
        assert.strictEqual(byUser.Eve.src, null, 'an unapproved provider host is not contacted before an account is picked');
        assert.ok(byUser.Eve.mark, 'an unapproved provider falls back to initials');
        assert.strictEqual(byUser.Di.src, null, 'no saved photo: no img');
        assert.ok(byUser.Di.mark, 'no saved photo: initial mark');
        const injected = await p.evaluate("[...document.querySelectorAll('[onerror]')].length");
        assert.strictEqual(injected, 0, 'no onerror attribute anywhere in the chooser');

        // ── Profile photo replacement/removal refreshes the saved chooser photo ──
        // The chooser reads the OTHER origin's storage: seed it there (bridge origin),
        // then act on the hub origin and read the result back through the bridge page.
        await p2.goto(`${bridgeBase}/storage-bridge.html`, { maxMs: 8000 });
        await p2.evaluate("localStorage.setItem('openvibe_accounts', JSON.stringify([{ id: 7, username: 'ana', token: 't1', avatar_url: 'https://cdn.example.test/old.png' }, { id: 8, username: 'bo', token: 't2', avatar_url: 'https://cdn.example.test/bo.png' }])); 1");
        await p.goto(`${base}/profile-test`, { maxMs: 8000 });
        await h.eventually(async () => assert.ok(await p.evaluate("typeof document.getElementById('avatar-save').click === 'function'"), 'profile avatar controls are live'));
        await p.evaluate("document.getElementById('avatar-source').value = 'https://cdn.example.test/picked.png'; document.getElementById('avatar-save').click(); 1");
        await h.eventually(async () => {
            const saved = await p2.evaluate("JSON.parse(localStorage.getItem('openvibe_accounts') || '[]')");
            assert.strictEqual(saved.find((a) => a.id === 7).avatar_url, 'https://cdn.example.test/new.png', 'replacement refreshes the chooser-origin saved photo through the bridge');
            assert.strictEqual(saved.find((a) => a.id === 8).avatar_url, 'https://cdn.example.test/bo.png', 'other saved accounts are untouched');
        });
        await p.evaluate("document.getElementById('avatar-clear').click(); 1");
        await h.eventually(async () => {
            const saved = await p2.evaluate("JSON.parse(localStorage.getItem('openvibe_accounts') || '[]')");
            assert.strictEqual(saved.find((a) => a.id === 7).avatar_url, null, 'removal clears the chooser-origin saved photo (initials)');
        });
        console.log('login-avatar-chrome: provider URLs are DOM-set and validated; photo replace/remove refreshes the saved chooser photo');
    } finally {
        await browser.close().catch(() => {});
        server.close();
        bridgeServer.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
