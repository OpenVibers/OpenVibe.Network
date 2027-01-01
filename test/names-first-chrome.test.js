'use strict';
// The cards after a first sign-in on the real /login page in Chrome (public/js/names-first.js, item 124), the API
// answered by a stand-in. At 390 x 844, in the 420 x 640 sign-in popup and at 1280, dark and light:
//   - the three cards with "Hello! Which name is you?" in one line, the quiet line with the sign-in's name, no sideways
//     scroll, 44 px targets;
//   - tapping a card renames through POST /api/auth/username, then the page goes on to its return, exactly that address;
//     a name taken meanwhile (409) says so and stays;
//   - Close sends nothing and goes on; in an app's sign-in (the popup) the app's confirm starts only after the cards;
//   - /admin/names-preview draws the same screen and changes nothing; a crafted link without a session is the sign-in.
// NAMES_SHOTS=<dir> keeps the pictures there as signin-*.png.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome() || !fs.existsSync(path.join(shared, 'name-cards.js'))) {
    console.log('names-first-chrome: skipped (no Chrome, or an openvibe-shared without name-cards.js)');
    process.exit(0);
}
const N = require('openvibe-shared/names');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
const type = (f) => (f.endsWith('.css') ? 'text/css' : f.endsWith('.js') ? 'application/javascript' : 'application/octet-stream');
const seen = { renames: [], me: 0, answer: 200 };
let round = 0;
const deal = () => N.deal({ site: 'live', at: Date.UTC(2026, 11, 31, 23, 30), seed: 'names-first-' + (round++) });
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/api/auth/names/first') return json(200, { cards: deal(), suggested: { name: 'rosq_handle', from: 'GitHub' }, subject_id: 'usr_1', identity_version: 1 });
    if (u.pathname === '/api/auth/names/preview') return json(200, { cards: deal(), suggested: { name: 'owner', from: 'Google' } });
    if (u.pathname === '/api/auth/names/deal') return json(200, { names: deal() });
    if (u.pathname === '/api/auth/username/availability') return json(200, { available: true, kind: 'rename' });
    if (u.pathname === '/api/auth/username' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        return req.on('end', () => {
            const b = JSON.parse(body);
            seen.renames.push(b.username);
            json(seen.answer, seen.answer === 200 ? { display_name: b.username, identity_version: 2 } : { error: 'taken' });
        });
    }
    if (u.pathname === '/api/auth/me') { seen.me++; return json(401, {}); }
    if (u.pathname === '/api/auth/return-origins') return json(200, { origins: [] });
    if (u.pathname.startsWith('/api/')) return json(200, {});
    let f = null;
    if (u.pathname.startsWith('/shared/')) f = path.join(shared, u.pathname.slice(8));
    else if (u.pathname.startsWith('/js/') || u.pathname.startsWith('/css/')) f = path.join(root, 'public', u.pathname);
    if (f && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': type(f) }); return res.end(fs.readFileSync(f)); }
    if (u.pathname === '/login' || u.pathname === '/admin/names-preview') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    if (u.pathname === '/done') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>done</title>'); }
    res.writeHead(404); res.end();
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const back = origin + '/done?welcome=1';
    const shots = process.env.NAMES_SHOTS || '';
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-names-first-')) });
    const open = async (width, height, url, scheme = 'dark') => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height });
        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        await p.send('Network.setCookie', { name: 'ov_token', value: 'tok', url: origin });
        // Light is the default theme's pair, Cloud (openvibe-shared theme-loader reads the ov_theme_id cookie).
        await p.send('Network.setCookie', { name: 'ov_theme_id', value: scheme === 'light' ? 'cloud' : 'vibe', url: origin });
        await p.goto(url, { maxMs: 10000 });
        await h.eventually(async () => assert.strictEqual(await p.evaluate("document.querySelectorAll('#names-cards .ovnc-card.is-awake').length"), 3, 'three cards'), { timeout: 8000 });
        return p;
    };
    const shot = async (p, name) => {
        if (!shots) return;
        await new Promise((r) => setTimeout(r, 900));
        const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(shots, `signin-${name}.png`), Buffer.from(data, 'base64'));
    };
    const look = (p) => p.evaluate(`(() => {
        const r = (s) => { const e = document.querySelector(s); return e ? e.getBoundingClientRect() : null; };
        const hello = document.querySelector('.ovnc-hello');
        const line = parseFloat(getComputedStyle(hello).lineHeight);
        const small = [...document.querySelectorAll('#panel-names button, #panel-names [role=radio]')].filter((b) => b.offsetParent && !b.hidden)
            .map((b) => b.getBoundingClientRect()).filter((b) => b.height < 44 || b.width < 44).length;
        return { hello: hello.textContent, lines: Math.round(hello.getBoundingClientRect().height / line), sideways: document.documentElement.scrollWidth > innerWidth,
            quiet: (document.querySelector('.ovnc-sign') || {}).textContent || '', small, tabs: getComputedStyle(document.getElementById('auth-tabs')).display,
            tops: [...document.querySelectorAll('.ovnc-card')].map((c) => Math.round(c.getBoundingClientRect().top)), go: r('.ovnc-go') && r('.ovnc-go').height,
            cards: [...document.querySelectorAll('.ovnc-card .ovnc-name')].map((e) => e.textContent) };
    })()`);
    const landed = async (p, where) => h.eventually(async () => assert.strictEqual(await p.evaluate('location.href'), where), { timeout: 5000 });
    try {
        const first = `${origin}/login?names=first&return=${encodeURIComponent(back)}`;
        // ── The phone, dark and light: how it looks ──
        for (const scheme of ['dark', 'light']) {
            const p = await open(390, 844, first, scheme);
            const l = await look(p);
            assert.strictEqual(l.hello, 'Hello! Which name is you?');
            assert.strictEqual(l.lines, 1, 'hello in one line');
            assert.ok(!l.sideways, 'no sideways scroll at 390');
            assert.match(l.quiet, /Or use the name from GitHub: rosq_handle/);
            assert.match(l.quiet, /only you see this/);
            assert.strictEqual(l.small, 0, 'every target is 44 px');
            assert.strictEqual(l.tabs, 'none', 'nothing of the sign-in form under the cards');
            await shot(p, `390-${scheme}`);
            await p.close();
        }
        // ── Tapping a name: set at once, then on to exactly the return; a name taken meanwhile says so ──
        let p = await open(390, 844, first);
        const names = (await look(p)).cards;
        seen.answer = 409;
        await p.evaluate("document.querySelectorAll('.ovnc-card')[1].click(); document.querySelector('.ovnc-go').click(); 1");
        await h.eventually(async () => assert.match(await p.evaluate("document.getElementById('names-note').textContent"), /was just taken/));
        assert.deepStrictEqual(seen.renames, [names[1]], 'the tapped name is asked for');
        assert.strictEqual(await p.evaluate('location.pathname'), '/login', 'a taken name stays on the cards');
        seen.answer = 200;
        await p.evaluate("document.querySelector('.ovnc-go').click(); 1");
        await landed(p, back);
        assert.deepStrictEqual(seen.renames, [names[1], names[1]]);
        await p.close();
        // ── Closing: nothing is sent, the first stays, on to the return ──
        p = await open(1280, 900, first);
        const wide = await look(p);
        assert.strictEqual(new Set(wide.tops.map((t) => Math.round(t / 20))).size <= 2, true, 'side by side at 1280');
        assert.ok(!wide.sideways);
        await shot(p, '1280-dark');
        await p.evaluate("document.getElementById('names-close').click(); 1");
        await landed(p, back);
        assert.strictEqual(seen.renames.length, 2, 'closing sends no rename');
        await p.close();
        p = await open(1280, 900, first, 'light');
        await shot(p, '1280-light');
        await p.close();
        // ── An app's sign-in in the popup: the app's confirm starts after the cards, not before ──
        const app = `${origin}/login?client_id=openvibe.live&redirect_uri=${encodeURIComponent('https://openvibe.live/auth/callback')}&response_type=code&state=s&signed_in=1&names=first`;
        for (const scheme of ['dark', 'light']) {
            seen.me = 0;
            p = await open(420, 640, app, scheme);
            assert.ok(!(await look(p)).sideways, 'no sideways scroll in the popup');
            assert.strictEqual(seen.me, 0, 'the app is not confirmed while the cards are up');
            await shot(p, `popup-${scheme}`);
            await p.evaluate("document.getElementById('names-close').click(); 1");
            await h.eventually(async () => assert.strictEqual(seen.me, 1, 'closing goes on to the app\'s confirm, as today'));
            assert.ok(!/names=|signed_in=/.test(await p.evaluate('location.search')), 'and the cards are off the address');
            await p.close();
        }
        // ── A crafted link without a session: the ordinary sign-in, no cards and no bounce to the return ──
        p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(first, { maxMs: 10000 });
        await h.eventually(async () => assert.ok(await p.evaluate("document.getElementById('panel-login').classList.contains('active')"), 'the sign-in form'));
        await new Promise((r) => setTimeout(r, 600));
        assert.strictEqual(await p.evaluate('location.pathname'), '/login', 'it stays on the sign-in');
        assert.strictEqual(await p.evaluate("document.querySelectorAll('.ovnc-card').length"), 0);
        await p.close();
        // ── The staff preview: the same screen, nothing changed ──
        p = await open(390, 844, `${origin}/admin/names-preview`);
        await p.evaluate("document.querySelector('.ovnc-go').click(); 1");
        await h.eventually(async () => assert.match(await p.evaluate("document.getElementById('names-note').textContent"), /This is a preview/));
        assert.strictEqual(seen.renames.length, 2, 'the preview renames nobody');
        await shot(p, 'preview-390-dark');
        await p.close();
        console.log('names-first-chrome: cards at 390, in the popup and at 1280; tap, taken, close, app confirm and preview: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
