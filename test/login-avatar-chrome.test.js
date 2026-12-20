'use strict';
// The saved-account chooser picture (audit B round 3):
//   - provider URLs reach the <img> through the DOM, validated: quote-breakout,
//     javascript: and unapproved hosts fall back to the initial mark, and a
//     loopback URL is rejected by default (only a page's own test configuration
//     may allow-list a host);
//   - the chooser (top-level on the Network origin) refreshes each saved photo
//     authoritatively from /api/auth/saved-avatar (cookie-less, non-renewing)
//     with the account's saved token when the
//     returned immutable id matches -- nothing writes across origins, so a
//     photo changed or removed on the account hub (a different site) reaches
//     the chooser from the server, never from a racing cross-origin write.
// Two different sites: openvibe-network.test and openvibe-my.test both resolve
// to loopback (host-resolver-rules), so their storage is genuinely separate.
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
const BREAKOUT = 'https://cdn.example.test/b.png" onerror="alert(1)';
const ACCOUNTS = (port) => JSON.stringify([
    { id: 7, username: 'ana', display_name: 'Ana', token: 't1', avatar_url: `http://127.0.0.1:${port}/ana.png` },
    { id: 8, username: 'bo', display_name: 'Bo', token: 't2', avatar_url: BREAKOUT },
    { id: 9, username: 'cy', display_name: 'Cy', token: 't3', avatar_url: 'javascript:alert(1)' },
    { id: 10, username: 'di', display_name: 'Di', token: 't4' },
    { id: 11, username: 'eve', display_name: 'Eve', token: 't5', avatar_url: 'https://tracker.example.test/p.png' },
    { id: 12, username: 'fi', display_name: 'Fi', token: 't6', avatar_url: 'https://avatars.githubusercontent.com/fi.png' },
    { id: 13, username: 'gi', display_name: 'Gi', token: 't7', avatar_url: 'https://cdn.example.test/gi-old.png' },
    { id: 14, username: 'he', display_name: 'He', token: 't8', avatar_url: 'https://cdn.example.test/he-old.png' },
]);
const FLAG_ACCOUNTS = (port) => JSON.stringify([
    { id: 7, username: 'ana', display_name: 'Ana', token: 't1', avatar_url: `http://127.0.0.1:${port}/ana.png` },
    { id: 8, username: 'bo', display_name: 'Bo', token: 't2', avatar_url: null },
]);
const loginTemplate = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
const loginHtmlFor = (accountsJson, testHosts) => loginTemplate.replace('<head>', `<head><script>localStorage.setItem('openvibe_accounts', ${JSON.stringify(accountsJson)})</script>${testHosts ? "<script>window.OV_TEST_AVATAR_HOSTS = ['127.0.0.1'];</script>" : ''}`);
const PNG_1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');

// Server-side truth for /api/auth/me, by saved token. Ana's photo path moves
// when the profile page test acts; the rest are fixed.
const srv = { anaPath: '/ana.png' };
const meFor = (token, port) => {
    const ana = { id: 7, username: 'ana', display_name: 'Ana', avatar_url: srv.anaPath ? `http://127.0.0.1:${port}${srv.anaPath}` : null };
    const fixed = {
        t1: ana,
        t2: { id: 8, username: 'bo', display_name: 'Bo', avatar_url: BREAKOUT },
        t3: { id: 9, username: 'cy', display_name: 'Cy', avatar_url: 'javascript:alert(1)' },
        t4: { id: 10, username: 'di', display_name: 'Di', avatar_url: null },
        t5: { id: 11, username: 'eve', display_name: 'Eve', avatar_url: 'https://tracker.example.test/p.png' },
        t6: { id: 99, username: 'fi', display_name: 'Fi', avatar_url: 'https://avatars.githubusercontent.com/other.png' },
        t7: { id: 13, username: 'gi', display_name: 'Gi', avatar_url: null },
        t8: { id: 14, username: 'he', display_name: 'He', avatar_url: 'https://cdn.example.test/he-new.png' },
    };
    return fixed[token] || null;
};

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
window.currentUser = { id: 7, username: 'ana', display_name: 'Ana', avatar_url: 'https://cdn.example.test/old.png' };
window.renderHeader = () => {};
window.avatarSrc = (u) => (u && u.avatar_url) || '';
window.avatarPlaceholder = () => '';
window.apiFetch = async (path, opts) => { const r = await fetch('/__test/ana?m=' + ((opts && opts.method) || 'GET')); return r.json(); };
localStorage.setItem('openvibe_accounts', JSON.stringify([{ id: 7, username: 'ana', token: 't1', avatar_url: 'https://cdn.example.test/old.png' }, { id: 8, username: 'bo', token: 't2', avatar_url: 'https://cdn.example.test/bo.png' }]));
</script>
<script>const MY_HOST = 'openvibe.my';</script>
<script>window.__errs=[];window.addEventListener('error',(e)=>{window.__errs.push(String(e.message||e.error));});</script>
<script src="/js/my/profile.js"></script>
</body></html>`;

const type = (f) => (f.endsWith('.css') ? 'text/css' : f.endsWith('.js') ? 'application/javascript' : f.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream');
// Round 4 races: ana's saved-avatar answer can be held while the page changes
// storage underneath it (account removed, token rotated).
const seen = { savedAvatarCookie: undefined };
let holdAna = false;
const holdWaiters = [];
let anaSeen = 0, anaDone = 0;
const releaseAna = () => { holdAna = false; holdWaiters.splice(0).forEach((done) => done()); };
const server = http.createServer(async (req, res) => {
    const port = server.address().port;
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const json = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); return res.end(JSON.stringify(obj)); };
    if (p === '/api/auth/saved-avatar') {
        seen.savedAvatarCookie = req.headers.cookie || null;
        const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
        if (m && m[1] === 't1') {
            anaSeen += 1;
            if (holdAna) await new Promise((done) => holdWaiters.push(done));
            anaDone += 1;
        }
        const user = m ? meFor(m[1], port) : null;
        return user ? json({ user }) : json({ error: 'unauthorized' }, 401);
    }
    if (p === '/__test/ana') {
        if (u.searchParams.get('m') === 'PUT') srv.anaPath = '/ana2.png';
        if (u.searchParams.get('m') === 'DELETE') srv.anaPath = null;
        return json({ avatar_url: srv.anaPath ? `http://127.0.0.1:${port}${srv.anaPath}` : null });
    }
    if (p.startsWith('/api/')) return json({});
    let f = null;
    if (p.startsWith('/shared/')) f = path.join(shared, p.slice(8));
    else if (p.startsWith('/js/') || p.startsWith('/css/')) f = path.join(root, 'public', p);
    if (f && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': type(f) }); return res.end(fs.readFileSync(f)); }
    if (p === '/ana.png' || p === '/ana2.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG_1); }
    if (p === '/login') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(loginHtmlFor(ACCOUNTS(port), false)); }
    if (p === '/login-flag') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(loginHtmlFor(FLAG_ACCOUNTS(port), true)); }
    if (p === '/profile-test') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(profileHtml); }
    res.writeHead(404); res.end();
});

const accountsOn = (page) => page.evaluate("JSON.parse(localStorage.getItem('openvibe_accounts') || '[]')");
const faceOf = (page, name) => page.evaluate(`(() => { const item = [...document.querySelectorAll('.account-item')].find((i) => i.querySelector('.name')?.textContent === ${JSON.stringify(name)}); if (!item) return null; const img = item.querySelector('.avatar img'); return { src: img ? img.src : null, initial: !!item.querySelector('.avatar .avatar-initial, .avatar .ov-mark') }; })()`);

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const port = server.address().port;
    const net = `http://openvibe-network.test:${port}`;
    const my = `http://openvibe-my.test:${port}`;
    const browser = await h.launch({
        tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-login-avatar-')),
        args: ['--host-resolver-rules=MAP openvibe-network.test 127.0.0.1,MAP openvibe-my.test 127.0.0.1'],
    });
    const ctx = await browser.newContext();
    try {
        const p = await h.openPage(browser, ctx, { width: 1280, height: 900 });
        const p2 = await h.openPage(browser, ctx, { width: 800, height: 600 });

        // ── Default chooser: nothing loopback, no breakout, no unapproved host ──
        // Short goto settles throughout (vs the harness 600ms/300ms defaults): every goto below is
        // followed by h.eventually(...) on the exact condition asserted, so settling longer here
        // only adds dead time. The held-response races poll server-side counters (anaSeen), not the settle.
        await p.goto(`${net}/login`, { quietMs: 200, minMs: 100, maxMs: 8000 });
        await h.eventually(async () => assert.strictEqual(await p.evaluate("document.querySelectorAll('.account-item').length"), 8, 'eight saved accounts drawn'));
        await h.eventually(async () => {
            const saved = await accountsOn(p);
            assert.strictEqual(saved.find((a) => a.id === 13).avatar_url, null, 'authoritative refresh clears a removed photo (gi)');
            assert.strictEqual(saved.find((a) => a.id === 14).avatar_url, 'https://cdn.example.test/he-new.png', 'authoritative refresh updates a replaced photo (he)');
        });
        const savedA = await accountsOn(p);
        assert.strictEqual(savedA.find((a) => a.id === 12).avatar_url, 'https://avatars.githubusercontent.com/fi.png', 'an id-mismatched /api/auth/me answer writes nothing (fi)');
        assert.strictEqual(savedA.find((a) => a.id === 7).avatar_url, `http://127.0.0.1:${port}/ana.png`, 'ana saved photo unchanged by an equal answer');
        for (const name of ['Ana', 'Bo', 'Cy', 'Di', 'Eve']) {
            const face = await faceOf(p, name);
            assert.ok(face, `${name} row drawn`);
            assert.strictEqual(face.src, null, `${name}: no img src (loopback/breakout/javascript/unapproved/none all refused by default)`);
        }
        assert.strictEqual(await p.evaluate("[...document.querySelectorAll('[onerror]')].length"), 0, 'no onerror attribute anywhere in the chooser');

        // ── Test configuration only: the flag page may show the loopback photo ──
        await p.goto(`${net}/login-flag`, { quietMs: 200, minMs: 100, maxMs: 8000 });
        await h.eventually(async () => {
            const face = await faceOf(p, 'Ana');
            assert.strictEqual(face && face.src, `http://127.0.0.1:${port}/ana.png`, 'test-configured loopback host loads in the chooser');
        });

        // ── Hub photo change: no cross-origin write; the chooser pulls server truth ──
        await p2.goto(`${my}/profile-test`, { quietMs: 200, minMs: 100, maxMs: 8000 });
        await h.eventually(async () => assert.ok(await p2.evaluate("typeof document.getElementById('avatar-save').click === 'function'"), 'profile avatar controls are live'));
        await p2.evaluate("document.getElementById('avatar-source').value = 'https://cdn.example.test/picked.png'; document.getElementById('avatar-save').click(); 1");
        await h.eventually(async () => {
            const mine = await accountsOn(p2);
            assert.strictEqual(mine.find((a) => a.id === 7).avatar_url, `http://127.0.0.1:${port}/ana2.png`, 'hub page keeps its own storage up to date');
            assert.strictEqual(mine.find((a) => a.id === 8).avatar_url, 'https://cdn.example.test/bo.png', 'other hub accounts untouched');
        });
        const netAfterPut = await accountsOn(p);
        assert.strictEqual(netAfterPut.find((a) => a.id === 7).avatar_url, `http://127.0.0.1:${port}/ana.png`, 'the hub write did not reach chooser storage across sites');
        await p.goto(`${net}/login-flag`, { quietMs: 200, minMs: 100, maxMs: 8000 });
        await h.eventually(async () => {
            const saved = await accountsOn(p);
            assert.strictEqual(saved.find((a) => a.id === 7).avatar_url, `http://127.0.0.1:${port}/ana2.png`, 'chooser refresh pulls the replaced photo from the server');
            const face = await faceOf(p, 'Ana');
            assert.strictEqual(face && face.src, `http://127.0.0.1:${port}/ana2.png`, 'chooser shows the replaced photo');
        });

        // ── Removal: a late local save cannot resurrect it in the chooser ──
        await p2.evaluate("document.getElementById('avatar-clear').click(); 1");
        await h.eventually(async () => {
            const mine = await accountsOn(p2);
            assert.strictEqual(mine.find((a) => a.id === 7).avatar_url, null, 'hub removal clears its own storage');
        });
        await p.goto(`${net}/login-flag`, { quietMs: 200, minMs: 100, maxMs: 8000 });
        await h.eventually(async () => {
            const saved = await accountsOn(p);
            assert.strictEqual(saved.find((a) => a.id === 7).avatar_url, null, 'chooser refresh clears the removed photo');
            const face = await faceOf(p, 'Ana');
            assert.strictEqual(face && face.src, null, 'chooser falls back to the initial after removal');
            assert.ok(face && face.initial, 'initial mark after removal');
        });

        // ── Late answers patch only a still-present account with the same token ──
        holdAna = true;
        const seenBefore = anaSeen;
        await p.goto(`${net}/login-flag`, { quietMs: 200, minMs: 100, maxMs: 8000 });
        await h.eventually(async () => assert.ok(anaSeen > seenBefore, 'ana refresh in flight'));
        await p.evaluate("localStorage.setItem('openvibe_accounts', JSON.stringify(JSON.parse(localStorage.getItem('openvibe_accounts') || '[]').filter((a) => String(a.id) !== '7'))); 1");
        releaseAna();
        await h.eventually(async () => {
            assert.ok(anaDone > seenBefore, 'ana answer landed');
            const saved = await accountsOn(p);
            assert.strictEqual(saved.find((a) => String(a.id) === '7'), undefined, 'a removed account is not restored by a late answer');
        });
        holdAna = true;
        const seenBefore2 = anaSeen;
        await p.goto(`${net}/login-flag`, { quietMs: 200, minMs: 100, maxMs: 8000 });
        await h.eventually(async () => assert.ok(anaSeen > seenBefore2, 'ana refresh in flight again'));
        await p.evaluate("const all = JSON.parse(localStorage.getItem('openvibe_accounts') || '[]'); const e = all.find((a) => String(a.id) === '7'); e.token = 't1-rotated'; localStorage.setItem('openvibe_accounts', JSON.stringify(all)); 1");
        releaseAna();
        await h.eventually(async () => {
            assert.ok(anaDone > seenBefore2, 'second ana answer landed');
            const saved = await accountsOn(p);
            const entry = saved.find((a) => String(a.id) === '7');
            assert.strictEqual(entry.token, 't1-rotated', 'rotated token untouched');
            assert.strictEqual(entry.avatar_url, `http://127.0.0.1:${port}/ana.png`, 'late answer for the old token patched nothing');
        });
        assert.strictEqual(seen.savedAvatarCookie, null, 'chooser refresh sends no cookie');

        const bridgeStatus = await p.evaluate(`fetch(${JSON.stringify(net + '/storage-bridge.html')}).then((r) => r.status)`);
        assert.strictEqual(bridgeStatus, 404, 'the cross-origin storage bridge route is gone');
        console.log('login-avatar-chrome: validated DOM photos; authoritative chooser refresh across two sites; no bridge, no default loopback');
    } finally {
        await browser.close().catch(() => {});
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
