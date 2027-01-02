'use strict';
/**
 * The admin sections are one grouped list with a search (the owner, 2027-01-01: thirty-three tabs in a bar scrolled
 * sideways). The real admin page, its scripts and styles, with made-up answers only, in Chrome at 1280 and 390 px:
 * on a computer the list stands on the left in its seven groups, nothing scrolls sideways, "/" finds a section and Enter
 * opens it, and every tab keeps its address; on a phone the Sections button names the open section and opens the same
 * list as a sheet; an admin who is not the owner never sees the owner's tabs, nor a group left empty by them.
 * OV_ADMIN_SHOTS=<dir> also keeps a picture of each width there.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('admin-nav-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
const ROOT = path.join(__dirname, '..');
const pub = path.join(ROOT, 'public');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const GROUPS = ['People', 'Streams and content', 'Safety', 'Money', 'AI', 'Mail and notices', 'System'];
let owner = true;
let writes = 0;
const answer = (p) => {
    if (p === '/api/auth/me') return { user: { id: 1, username: 'fixtureonly', role: 'admin', is_owner: owner, display_name: 'Fixtureonly' } };
    if (p === '/api/admin/users') return { users: [{ id: 4, username: 'fixturemember', role: 'user' }], total: 1 };
    return {};
};
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://fixture');
    res.setHeader('Cache-Control', 'no-store');
    if (u.pathname.startsWith('/api/') || u.pathname === '/auth/me') {
        if (req.method !== 'GET') { writes++; res.writeHead(405); return res.end('{}'); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(answer(u.pathname)));
    }
    if (u.pathname.startsWith('/admin')) {
        const html = fs.readFileSync(path.join(pub, 'admin.html'), 'utf8').replace(/<script\b[^>]*\bsrc="https?:\/\/[^"]+"[^>]*><\/script>/g, '');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
    }
    const file = u.pathname.startsWith('/shared/') ? path.join(shared, u.pathname.slice(8)) : path.join(pub, u.pathname);
    if ((!file.startsWith(pub + path.sep) && !file.startsWith(shared + path.sep)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(204); return res.end(); }
    const type = { js: 'application/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp', woff2: 'font/woff2' }[path.extname(file).slice(1)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type });
    res.end(fs.readFileSync(file));
});
const key = (p, k) => p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, text: k.length === 1 ? k : undefined, windowsVirtualKeyCode: k === 'Enter' ? 13 : k === 'Escape' ? 27 : 0 }).then(() => p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k }));
const type = async (p, text) => { await p.evaluate("(()=>{const s=document.getElementById('admin-nav-search');s.focus();s.value='';s.dispatchEvent(new Event('input'));})()"); await p.send('Input.insertText', { text }); };
// The names of the tabs a person can see and press right now.
const SHOWN = "[...document.querySelectorAll('#main-tabs .admin-tab-btn')].filter((b)=>b.getClientRects().length).map((b)=>[...b.childNodes].filter((n)=>n.nodeType===3).map((n)=>n.textContent).join('').trim())";
const SIDEWAYS = 'document.documentElement.scrollWidth > innerWidth';

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-admin-nav-'));
    const browser = await h.launch({ tmpDir, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage', '--disable-gpu'] });
    const shot = async (p, name) => {
        if (!process.env.OV_ADMIN_SHOTS) return;
        fs.mkdirSync(process.env.OV_ADMIN_SHOTS, { recursive: true });
        const r = await p.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(process.env.OV_ADMIN_SHOTS, name + '.png'), Buffer.from(r.data, 'base64'));
    };
    const open = async (width, where) => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height: 844, block: ['*://*.openvibe.*/*', '*://cdn.jsdelivr.net/*'] });
        await p.send('Page.addScriptToEvaluateOnNewDocument', { source: "try{localStorage.setItem('ov_token','fixture-token')}catch{}" });
        await p.send('Page.navigate', { url: origin + where });
        await h.eventually(async () => assert.ok(await p.evaluate("document.documentElement.dataset.adminBoot==='ready' && !!document.querySelector('#main-tabs .admin-tab-btn.active')")), { timeout: 20000 });
        return p;
    };
    try {
        // ── A computer: the list on the left, in groups, nothing sideways ──
        let p = await open(1280, '/admin/users');
        const desk = await p.evaluate(`(()=>{
            const nav=document.getElementById('admin-nav').getBoundingClientRect(), main=document.querySelector('.admin-main').getBoundingClientRect(), list=document.getElementById('main-tabs');
            const tabs=[...list.querySelectorAll('.admin-tab-btn:not([data-off])')], off=[...list.querySelectorAll('.admin-tab-btn[data-off]')];
            return {nav:[nav.left,nav.right,nav.width], main:main.left, heads:[...list.querySelectorAll('.admin-nav-head')].map((x)=>x.textContent),
                grouped:tabs.every((b)=>b.parentElement.classList.contains('admin-nav-group')), tabs:tabs.length, off:off.map((b)=>[b.textContent.trim(), b.hidden]),
                squeezed:tabs.filter((b)=>b.getBoundingClientRect().height>60).map((b)=>b.textContent.trim()), inner:list.scrollWidth>list.clientWidth+1,
                active:document.querySelector('#main-tabs .admin-tab-btn.active').textContent.trim(), button:getComputedStyle(document.getElementById('admin-sections-btn')).display};
        })()`);
        assert.ok(desk.nav[2] > 180 && desk.nav[2] < 300 && desk.nav[1] <= desk.main, 'the list stands on the left of the page: ' + JSON.stringify(desk));
        assert.deepStrictEqual(desk.heads, GROUPS, 'the seven groups, in order');
        assert.ok(desk.grouped && desk.tabs === 33, 'every one of the 33 tabs sits in a group');
        // Routes (js/admin/routes.js) joins the list only where GET /api/v1/admin/routes answers with routes: not here.
        assert.deepStrictEqual(desk.off, [['Routes', true]], 'a tab whose part is off is not listed');
        assert.deepStrictEqual(desk.squeezed, [], 'every name on one or two lines');
        assert.ok(!desk.inner && !(await p.evaluate(SIDEWAYS)), 'nothing scrolls sideways');
        assert.strictEqual(desk.active, 'Users', 'the address opened its tab');
        assert.strictEqual(desk.button, 'none', 'a computer needs no Sections button');
        await shot(p, 'nav-1280');
        // "/" finds a section; Enter opens the first one found; a group's name finds its tabs.
        await p.evaluate('document.activeElement && document.activeElement.blur && document.activeElement.blur()');
        await key(p, '/');
        assert.strictEqual(await p.evaluate('document.activeElement.id'), 'admin-nav-search', '"/" opens the search');
        assert.strictEqual(await p.evaluate("document.getElementById('admin-nav-search').value"), '', 'the "/" is not typed into it');
        await type(p, 'ban');
        assert.deepStrictEqual(await p.evaluate(SHOWN), ['Bans'], 'a word finds its section');
        await key(p, 'Enter');
        await h.eventually(async () => assert.strictEqual(await p.evaluate('location.pathname'), '/admin/bans'));
        assert.strictEqual((await p.evaluate(SHOWN)).length, 33, 'once chosen, the whole list is back');
        await type(p, 'money');
        assert.deepStrictEqual(await p.evaluate(SHOWN), ['Payments', 'Cashouts'], 'a group\'s name finds its tabs');
        await type(p, 'zzzz');
        assert.deepStrictEqual(await p.evaluate(SHOWN), [], 'nothing found');
        assert.ok(await p.evaluate("!document.getElementById('admin-nav-none').hidden"), 'and it says so');
        await key(p, 'Escape');
        assert.strictEqual((await p.evaluate(SHOWN)).length, 33, 'Escape clears the search');
        // notifications-by-role: the owner finds Notifications and Enter opens it.
        await type(p, 'notifications');
        assert.deepStrictEqual(await p.evaluate(SHOWN), ['Notifications'], 'the owner finds Notifications');
        await key(p, 'Enter');
        await h.eventually(async () => assert.strictEqual(await p.evaluate('location.pathname'), '/admin/notifications'));
        assert.strictEqual(await p.evaluate("document.querySelector('#main-tabs .admin-tab-btn.active').textContent.trim()"), 'Notifications');
        // Every tab keeps its address.
        const ids = await p.evaluate("[...document.querySelectorAll('#main-tabs .admin-tab-btn:not([data-off])[onclick^=\"showTab\"]')].map((b)=>b.getAttribute('onclick').match(/showTab\\('([^']+)'/)[1])");
        assert.ok(ids.length === 31, 'the tabs of this page (Review queue and Crawlers are their own pages)');
        for (const id of ids) {
            await p.evaluate(`document.querySelector('#main-tabs .admin-tab-btn[onclick^="showTab(\\'${id}\\'"]').click()`);
            assert.strictEqual(await p.evaluate('location.pathname'), { dashboard: '/admin', analytics: '/admin/analytics/overview' }[id] || '/admin/' + id, id + ' keeps its address');
            assert.ok(await p.evaluate(`document.getElementById('sec-${id}').classList.contains('active')`), id + ' opens');
        }
        await p.close();

        // ── A phone: the Sections button names the section and opens the same list as a sheet ──
        p = await open(390, '/admin/users');
        const phone = await p.evaluate(`(()=>{const b=document.getElementById('admin-sections-btn').getBoundingClientRect();return {nav:document.getElementById('admin-nav').getClientRects().length, h:b.height, right:b.right, say:document.getElementById('admin-sections-current').textContent, label:document.getElementById('admin-sections-btn').getAttribute('aria-label')}})()`);
        assert.strictEqual(phone.nav, 0, 'no list beside the page on a phone');
        assert.ok(phone.h >= 44 && phone.right <= 390, 'the Sections button is a 44 px press, on the screen');
        assert.strictEqual(phone.say, 'Users', 'it names the open section');
        assert.strictEqual(phone.label, 'Sections: Users');
        assert.ok(!(await p.evaluate(SIDEWAYS)), 'nothing sideways on a phone');
        await p.evaluate("document.getElementById('admin-sections-btn').click()");
        await new Promise((ok) => setTimeout(ok, 400)); // its entrance (0.18 s) is over
        const sheet = await p.evaluate(`(()=>{const d=document.getElementById('admin-sections'),r=d.getBoundingClientRect(),tabs=[...d.querySelectorAll('.admin-tab-btn')].filter((b)=>b.getClientRects().length);
            return {open:d.open, inside:!!d.querySelector('#admin-nav'), bottom:Math.round(r.bottom), width:r.width, small:tabs.filter((b)=>b.getBoundingClientRect().height<44).length, tabs:tabs.length,
                heads:[...d.querySelectorAll('.admin-nav-head')].map((x)=>x.textContent)}})()`);
        assert.ok(sheet.open && sheet.inside, 'the sheet holds the list');
        assert.ok(sheet.bottom === 844 && sheet.width <= 390, 'a sheet from the bottom, as wide as the screen at most: ' + JSON.stringify(sheet));
        assert.deepStrictEqual(sheet.heads, GROUPS, 'the same groups');
        assert.ok(sheet.tabs === 33 && sheet.small === 0, 'every tab a 44 px press');
        await shot(p, 'nav-390-sheet');
        await p.evaluate("document.getElementById('admin-sections-close').click()");
        // The list goes back on the dialog's close event, which the browser sends a moment after it closed.
        await h.eventually(async () => assert.ok(await p.evaluate("!document.getElementById('admin-sections').open && document.getElementById('admin-nav').parentElement.classList.contains('admin-layout')"), 'Close puts the list back'), { timeout: 4000 });
        await key(p, '/');
        assert.ok(await p.evaluate("document.getElementById('admin-sections').open && document.activeElement.id==='admin-nav-search'"), '"/" opens the sheet at its search');
        await type(p, 'pay');
        assert.deepStrictEqual(await p.evaluate(SHOWN), ['Payments'], 'the search on a phone');
        await p.evaluate("[...document.querySelectorAll('#main-tabs .admin-tab-btn')].find((b)=>b.getClientRects().length).click()");
        assert.strictEqual(await p.evaluate('location.pathname'), '/admin/payments', 'a tap opens the tab at its address');
        assert.ok(await p.evaluate("!document.getElementById('admin-sections').open && document.getElementById('admin-sections-current').textContent==='Payments'"), 'the sheet closes and the button says where you are');
        assert.strictEqual(await p.evaluate("document.getElementById('admin-nav-search').value"), '', 'the search is done');
        await shot(p, 'nav-390');
        await p.close();

        // ── Another admin: the owner's tabs are not there, nor Money or Mail and notices, all of whose tabs are the owner's ──
        owner = false;
        p = await open(1280, '/admin');
        const other = await p.evaluate(`({shown:${SHOWN}, heads:[...document.querySelectorAll('#main-tabs .admin-nav-head')].filter((x)=>x.getClientRects().length).map((x)=>x.textContent)})`);
        assert.ok(!other.shown.includes('Setup') && !other.shown.includes('Payments') && !other.shown.includes('Users'), 'no owner tab: ' + other.shown);
        assert.ok(!other.shown.includes('Notifications'), 'Notifications is the owner\'s');
        assert.deepStrictEqual(other.heads, GROUPS.filter((g) => g !== 'Money' && g !== 'Mail and notices'), 'no empty group (Money and Mail and notices are all the owner\'s)');
        await type(p, 'payments');
        assert.deepStrictEqual(await p.evaluate(SHOWN), [], 'the search never finds an owner tab');
        // notifications-by-role: Notifications is the owner's; Enter on nothing found leaves the Dashboard named Dashboard.
        await type(p, 'notifications');
        assert.deepStrictEqual(await p.evaluate(SHOWN), [], 'another admin never finds Notifications');
        await key(p, 'Enter');
        const stay = await p.evaluate("({path:location.pathname, active:[...document.querySelectorAll('#main-tabs .admin-tab-btn.active')].map((b)=>b.textContent.trim()), say:document.getElementById('admin-sections-current').textContent, aria:document.getElementById('admin-sections-btn').getAttribute('aria-label')})");
        assert.deepStrictEqual(stay, { path: '/admin', active: ['Dashboard'], say: 'Dashboard', aria: 'Sections: Dashboard' }, 'the Dashboard stays, and is named');
        await type(p, 'ban');
        assert.deepStrictEqual(await p.evaluate(SHOWN), ['Bans'], 'another admin finds Bans');
        await key(p, 'Enter');
        await h.eventually(async () => assert.strictEqual(await p.evaluate('location.pathname'), '/admin/bans'));
        assert.strictEqual(await p.evaluate("document.getElementById('admin-sections-current').textContent"), 'Bans');
        await p.close();
        assert.strictEqual(writes, 0, 'looking around changes nothing');
        console.log('admin-nav-chrome: 33 tabs in 7 groups on the left at 1280, a sheet at 390, "/" finds, every address kept');
    } finally { await browser.close(); server.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
