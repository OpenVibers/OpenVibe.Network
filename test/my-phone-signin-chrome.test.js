'use strict';
// Sign in on your phone from the front of openvibe.my (public/my.html #td-phone, public/js/my/security.js) in real
// Chrome, at 390 and 1280 px, dark and light: the card stands before Your sites on a phone and beside it on a computer,
// carries the words people search for, shows only when /api/auth/me says the feature is on, and opens the same sheet by
// keyboard; openvibe.my/#phone opens the sheet by itself (and loses the hash when it closes); a code nobody scanned is
// replaced by itself twice, then waits for New code; the code is larger on a computer. No sideways scroll, 44 px
// targets on touch, theme colours only. Skipped (exit 0) without Chrome.
//   node test/my-phone-signin-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { canonicalNext } = require('../server/my/routes');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'my.html'), 'utf8');
const security = fs.readFileSync(path.join(root, 'public', 'js', 'my', 'security.js'), 'utf8');
const profile = fs.readFileSync(path.join(root, 'public', 'js', 'my', 'profile.js'), 'utf8');
const qrScript = security.slice(security.indexOf('/* ── Sign in on another device'));

(async () => {
    // ── The page itself: the card first in the grid, its words, and a signed-out visit keeps #phone through sign-in ──
    const grid = html.slice(html.indexOf('<div class="td-grid">'));
    assert.ok(grid.indexOf('id="td-phone"') > 0 && grid.indexOf('id="td-phone"') < grid.indexOf('id="td-sites"'), 'the card comes before Your sites');
    const card = grid.slice(grid.indexOf('id="td-phone"'), grid.indexOf('id="td-sites"'));
    const words = card.replace(/<[^>]+>/g, ' ');
    for (const w of ['Sign in on your phone', 'phone', 'TV', 'another device', 'QR', 'code', 'No password to type']) assert.ok(words.includes(w), `the card says "${w}"`);
    assert.ok(/onclick="qrSigninOpen\(\)"/.test(card), 'the card opens the sheet itself, not Security');
    assert.ok(/id="td-phone"[^>]*\bhidden\b/.test(card) && /data-qr-entry/.test(card), 'hidden until the feature is on');
    assert.strictEqual(canonicalNext('/#phone'), '/#phone', 'sign-in comes back to /#phone');
    assert.ok(/const next = `\$\{here\.pathname\}\$\{here\.search\}\$\{here\.hash\}`/.test(profile), 'the signed-out sign-in link keeps the hash');

    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('my-phone-signin-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((t) => t.slug === 'paper');
    const page0 = html.replace('<html', '<html data-ov-motion="off"').replace(/<script\b[^>]*src=[^>]*><\/script>/g, '');
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page0); }
        const file = u.pathname.startsWith('/shared/') ? path.join(shared, path.basename(u.pathname)) : u.pathname === '/css/my.css' ? path.join(root, 'public', 'css', 'my.css') : null;
        if (file && /\.css$/.test(file) && fs.existsSync(file)) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(file)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-my-phone-signin-'));
    const browser = await h.launch({ tmpDir: tmp });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    // The page's own globals and a fake Network: each code lives `ttl` ms (the real one 120 s), polls answer "waiting".
    const setup = (theme, ttl) => `(() => {
        ${theme === 'light' ? `const v = ${JSON.stringify(paper.variables)}; for (const k in v) document.documentElement.style.setProperty(k, v[k]); document.documentElement.setAttribute('data-theme', 'paper');` : ''}
        window.API = '/api'; window.API_CREDENTIALS = 'include'; window.getAuthToken = () => 'tok';
        window.__starts = 0; window.__calls = []; window.__ttl = ${ttl};
        window.fetch = (url, o = {}) => {
            window.__calls.push([o.method || 'GET', url]);
            const json = (status, body) => new Promise((r) => setTimeout(() => r({ ok: status < 300, status, json: () => Promise.resolve(body) }), window.__delay || 0));
            if (url === '/api/auth/qr/start') {
                window.__starts += 1;
                if (window.__fail) return json(429, { error: 'too_many_codes', error_description: 'You have asked for 10 codes this hour. Try again later.' });
                return json(201, { id: 'qr' + window.__starts, expires_at: new Date(Date.now() + window.__ttl).toISOString(), qr_svg: '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>' });
            }
            return json(200, { state: 'waiting' });
        };
        document.getElementById('td-sites').hidden = false;
        document.getElementById('td-sites-grid').innerHTML = '<a class="td-site" href="/x"><span class="td-site-ic"></span><span>Live</span></a>';
        const el = document.createElement('script'); el.textContent = ${JSON.stringify(qrScript)}; document.body.append(el);
    })()`;
    try {
        for (const width of [390, 1280]) {
            for (const theme of ['dark', 'light']) {
                const at = `${width} ${theme}`;
                const page = await h.openPage(browser, await browser.newContext(), { width, height: 860 });
                if (width === 390) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                await page.goto(`http://127.0.0.1:${server.address().port}/`, { quietMs: 150, minMs: 50, maxMs: 10000 });
                const ev = async (js) => { const v = await page.evaluate(`JSON.stringify((() => { ${js} })())`); return v === undefined ? undefined : JSON.parse(v); };
                const key = async (k) => {
                    const vk = { Enter: 13, Tab: 9, Escape: 27 }[k];
                    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: vk, ...(k === 'Enter' ? { text: '\r' } : {}) });
                    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, windowsVirtualKeyCode: vk });
                    await wait(40);
                };
                await page.evaluate(setup(theme, 60000));

                // ── Off: no card anywhere; on: both ways in ──
                let got = await ev(`return [document.getElementById('td-phone').offsetParent === null, document.getElementById('qr-signin-card').hidden];`);
                assert.deepStrictEqual(got, [true, true], `${at}: hidden while the feature is off`);
                await ev(`loadQrSignin({ qr_signin: false });`);
                assert.strictEqual(await ev(`return document.getElementById('td-phone').offsetParent === null;`), true, `${at}: off says off`);
                await ev(`loadQrSignin({ qr_signin: true });`);
                got = await ev(`const b = (el) => { const r = el.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), h: Math.round(r.height) }; };
                    const c = document.getElementById('td-phone'), cs = getComputedStyle(c);
                    return { phone: b(c), sites: b(document.getElementById('td-sites')), go: b(document.getElementById('td-phone-go')), open: document.getElementById('qr-dialog').open,
                        security: document.getElementById('qr-signin-card').hidden, scroll: document.documentElement.scrollWidth - innerWidth,
                        colors: [cs.color, cs.backgroundColor], coarse: matchMedia('(pointer:coarse)').matches, calls: window.__calls.length };`);
                assert.strictEqual(got.security, false, `${at}: Security's card shows too`);
                assert.strictEqual(got.open, false, `${at}: no sheet without being asked`);
                assert.strictEqual(got.calls, 0, `${at}: no code is made before the button`);
                if (width === 390) {
                    assert.ok(got.phone.b <= got.sites.t, `${at}: before Your sites on a phone ${JSON.stringify(got)}`);
                    assert.ok(got.coarse, 'touch emulated');
                    assert.ok(got.go.h >= 44, `${at}: a 44 px button (${got.go.h})`);
                } else {
                    assert.ok(got.phone.l >= got.sites.r && Math.abs(got.phone.t - got.sites.t) <= 1, `${at}: beside Your sites on a computer ${JSON.stringify(got)}`);
                }
                assert.ok(got.phone.l >= 0 && got.phone.r <= width && got.go.r <= width, `${at}: inside the screen`);
                assert.ok(got.scroll <= 0, `${at}: no sideways scroll (${got.scroll})`);
                assert.notStrictEqual(got.colors[0], got.colors[1], `${at}: theme colours`);

                // ── By keyboard: the button opens the same sheet and makes one code ──
                await ev(`document.getElementById('td-phone-go').focus();`);
                await key('Enter');
                await wait(60);
                got = await ev(`const d = document.getElementById('qr-dialog'), r = d.getBoundingClientRect(), t = document.getElementById('qr-tile').getBoundingClientRect();
                    return { open: d.open, focus: document.activeElement.id, starts: window.__starts, svg: !!document.querySelector('#qr-code svg'), timer: document.getElementById('qr-timer').textContent,
                        box: [Math.round(r.left), Math.round(r.right), Math.round(r.top), Math.round(r.bottom)], tile: Math.round(t.width), overflow: d.scrollWidth - d.clientWidth,
                        steps: [...document.querySelectorAll('#qr-steps .qr-step-text')].map((s) => s.textContent), scroll: document.documentElement.scrollWidth - innerWidth,
                        targets: [...d.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => Math.round(b.getBoundingClientRect().height)) };`);
                assert.deepStrictEqual([got.open, got.focus, got.starts, got.svg], [true, 'qr-title', 1, true], `${at}: the sheet opens with a code`);
                assert.match(got.timer, /^Code expires in [12]:\d\d$/, `${at}: time left`);
                assert.strictEqual(got.steps.length, 3, `${at}: three steps`);
                assert.ok(got.box[0] >= 0 && got.box[1] <= width && got.box[3] <= 860, `${at}: the sheet fits ${JSON.stringify(got.box)}`);
                assert.ok(got.overflow <= 0 && got.scroll <= 0, `${at}: nothing wider than the screen`);
                assert.strictEqual(got.tile, width === 390 ? 232 : 280, `${at}: the code is ${width === 390 ? 232 : 280} px`);
                if (width === 390) for (const t of got.targets) assert.ok(t >= 44, `${at}: 44 px targets in the sheet (${got.targets})`);
                await key('Escape');
                assert.strictEqual(await ev(`return document.getElementById('qr-dialog').open;`), false, `${at}: Escape closes it`);

                // ── A code nobody scanned is replaced by itself, twice, then the sheet waits for New code ──
                await ev(`window.__ttl = 250; window.__starts = 0; qrSigninOpen();`);
                await wait(1100);
                got = await ev(`return { starts: window.__starts, expired: !document.getElementById('qr-expired').hidden, timer: document.getElementById('qr-timer').textContent };`);
                assert.deepStrictEqual(got, { starts: 3, expired: true, timer: 'Code expired' }, `${at}: two new codes by themselves, then New code`);
                await ev(`window.__ttl = 1500; document.querySelector('#qr-expired .btn').focus();`);   // long enough to close it in time on a busy machine
                await key('Enter');
                await wait(20);
                assert.deepStrictEqual(await ev(`return [window.__starts, document.getElementById('qr-expired').hidden];`), [4, true], `${at}: New code makes one`);
                await ev(`qrSigninClose();`);
                await wait(1700);
                assert.strictEqual(await ev(`return window.__starts;`), 4, `${at}: a closed sheet makes no more codes`);

                // ── A code that cannot be made says why on the tile, with New code under it ──
                await ev(`window.__ttl = 60000; window.__fail = true; qrSigninOpen();`);
                await wait(40);
                got = await ev(`const x = document.getElementById('qr-expired'), b = x.querySelector('.btn'); return [!x.hidden, x.querySelector('p').textContent, !!b.offsetParent, document.getElementById('qr-timer').textContent];`);
                assert.deepStrictEqual(got, [true, 'You have asked for 10 codes this hour. Try again later.', true, 'No code'], `${at}: the reason, and New code`);
                // ── A code that arrives after the sheet closed is not drawn, and nothing polls for it ──
                await ev(`window.__fail = false; window.__delay = 150; qrSigninNewCode(); qrSigninClose(); window.__calls = [];`);
                await wait(300);
                got = await ev(`return [!!document.querySelector('#qr-code svg'), window.__calls.length];`);
                assert.deepStrictEqual(got, [false, 0], `${at}: a late code after closing is dropped`);
                await ev(`window.__delay = 0;`);
                assert.deepStrictEqual(page.state.errors.filter((e) => e.source === 'exception'), [], `${at}: no script errors`);
                await page.close();
            }

            // ── openvibe.my/#phone: the sheet is open once the account answers, and closing it drops the hash ──
            const page = await h.openPage(browser, await browser.newContext(), { width, height: 860 });
            await page.goto(`http://127.0.0.1:${server.address().port}/#phone`, { quietMs: 150, minMs: 50, maxMs: 10000 });
            const ev = async (js) => { const v = await page.evaluate(`JSON.stringify((() => { ${js} })())`); return v === undefined ? undefined : JSON.parse(v); };
            await page.evaluate(setup('dark', 60000));
            assert.deepStrictEqual(await ev(`return [document.getElementById('qr-dialog').open, window.__starts];`), [false, 0], `${width}: nothing before /api/auth/me answers`);
            await ev(`loadQrSignin({ qr_signin: true });`);
            await wait(40);
            assert.deepStrictEqual(await ev(`return [document.getElementById('qr-dialog').open, window.__starts];`), [true, 1], `${width}: #phone opens the sheet`);
            await ev(`document.getElementById('qr-dialog').querySelector('.qr-close').click();`);
            await wait(40); // the dialog's close event comes a task later
            assert.deepStrictEqual(await ev(`return [document.getElementById('qr-dialog').open, location.hash];`), [false, ''], `${width}: closed, the address loses #phone`);
            await ev(`loadQrSignin({ qr_signin: true });`);
            assert.strictEqual(await ev(`return document.getElementById('qr-dialog').open;`), false, `${width}: #phone opens it once`);
            await ev(`location.hash = 'phone';`);
            await wait(60);
            assert.strictEqual(await ev(`return document.getElementById('qr-dialog').open;`), true, `${width}: a later #phone link opens it`);
            await page.close();
        }
        console.log('my-phone-signin-chrome: the front card, #phone, new codes by themselves, at 390 and 1280, dark and light');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
