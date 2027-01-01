'use strict';
// Names dealt at sign-up by e-mail on the real /login page in Chrome (public/js/names-first.js signupNames, item 124),
// the API answered by a stand-in. At 390 x 844 and 1280, dark and light:
//   - off (the policy without names_dealt): nothing of the cards is loaded (not even names-first.js) or asked for, and
//     the form is as before;
//   - on: three cards above the form, the name field holds the front card's name and its picture, no sideways scroll,
//     44 px targets; bringing another card forward fills the field with it, typing over draws the typed name and the
//     cards then leave the field alone; "I'm …" fills it and goes on to the e-mail field;
//   - the form is as before: its fields in the same order with the same autofill names, and its errors.
// NAMES_SHOTS=<dir> keeps the pictures there as signup-*.png.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome() || !fs.existsSync(path.join(shared, 'name-cards.js'))) {
    console.log('names-signup-chrome: skipped (no Chrome, or an openvibe-shared without name-cards.js)');
    process.exit(0);
}
const N = require('openvibe-shared/names');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
const type = (f) => (f.endsWith('.css') ? 'text/css' : f.endsWith('.js') ? 'application/javascript' : 'application/octet-stream');
const seen = { dealt: false, deals: 0, names: [], registered: [] };
let round = 0;
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (/^\/(shared\/name|api\/auth\/names|js\/names-first)/.test(u.pathname)) seen.names.push(u.pathname);
    if (u.pathname === '/api/auth/username/policy') {
        return json(200, { min_length: 3, max_length: 24, ...(seen.dealt ? { names_dealt: true } : {}) });
    }
    if (u.pathname === '/api/auth/names/deal' && req.method === 'POST') {
        seen.deals++;
        return json(200, { names: N.deal({ site: 'live', at: Date.UTC(2026, 11, 31, 23, 30), seed: 'signup-' + (round++) }) });
    }
    if (u.pathname === '/api/auth/register' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        return req.on('end', () => { seen.registered.push(JSON.parse(body)); json(409, { error: 'Username already taken' }); });
    }
    if (u.pathname === '/api/auth/me') return json(401, {});
    if (u.pathname === '/api/auth/return-origins') return json(200, { origins: [] });
    if (u.pathname.startsWith('/api/')) return json(200, {});
    let f = null;
    if (u.pathname.startsWith('/shared/')) f = path.join(shared, u.pathname.slice(8));
    else if (u.pathname.startsWith('/js/') || u.pathname.startsWith('/css/')) f = path.join(root, 'public', u.pathname);
    if (f && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': type(f) }); return res.end(fs.readFileSync(f)); }
    if (u.pathname === '/login') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    res.writeHead(404); res.end();
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const signup = origin + '/login?tab=register';
    const shots = process.env.NAMES_SHOTS || '';
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-names-signup-')) });
    const open = async (width, height, scheme = 'dark') => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height });
        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        await p.send('Network.setCookie', { name: 'ov_theme_id', value: scheme === 'light' ? 'cloud' : 'vibe', url: origin });
        await p.goto(signup, { maxMs: 10000 });
        await h.eventually(async () => assert.ok(await p.evaluate("document.getElementById('panel-register').classList.contains('active')"), 'the sign-up form'), { timeout: 8000 });
        return p;
    };
    const awake = (p) => h.eventually(async () => assert.strictEqual(await p.evaluate("document.querySelectorAll('#signup-names .ovnc-card.is-awake').length"), 3, 'three cards'), { timeout: 8000 });
    const shot = async (p, name) => {
        if (!shots) return;
        await new Promise((r) => setTimeout(r, 900));
        const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(shots, `signup-${name}.png`), Buffer.from(data, 'base64'));
    };
    const look = (p) => p.evaluate(`(() => {
        const field = document.getElementById('register-username'), face = document.getElementById('register-face');
        const small = [...document.querySelectorAll('#signup-names button, #signup-names [role=radio]')].filter((b) => b.offsetParent && !b.hidden)
            .map((b) => b.getBoundingClientRect()).filter((b) => b.height < 44 || b.width < 44).length;
        const front = document.querySelector('#signup-names .ovnc-card[aria-checked="true"] .ovnc-name');
        return { value: field.value, face: face.hidden ? '' : face.innerHTML, front: front ? front.textContent : '', small,
            sideways: document.documentElement.scrollWidth > innerWidth, above: !!document.querySelector('#signup-names .ovnc-card') &&
                document.querySelector('#signup-names').getBoundingClientRect().bottom <= document.getElementById('register-form').getBoundingClientRect().top + 1,
            form: [...document.querySelectorAll('#register-form input')].map((i) => i.name + ':' + i.autocomplete),
            cards: [...document.querySelectorAll('#signup-names .ovnc-name')].map((e) => e.textContent) };
    })()`);
    // A real press (pointerdown, then click) in the middle of what the selector finds.
    // A card behind the front one is pressed where it peeps out (its outer edge), as a finger would.
    const press = async (p, sel, i = 0) => {
        const at = await p.evaluate(`(() => {
            const e = document.querySelectorAll(${JSON.stringify(sel)})[${i}], r = e.getBoundingClientRect(), pos = e.dataset.pos;
            return { x: pos === '1' ? r.right - 10 : pos === '-1' ? r.left + 10 : r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`);
        for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
    };
    const FORM = ['username:username', 'email:email', 'password:new-password', 'password_confirm:new-password'];
    try {
        // ── Off: the form exactly as before, and nothing of the cards loaded ──
        let p = await open(390, 844);
        await h.eventually(async () => assert.ok(await p.evaluate("!!document.getElementById('register-username-rule').textContent.match(/3 to 24/)"), 'the policy was read'));
        await new Promise((r) => setTimeout(r, 500));
        let l = await look(p);
        assert.deepStrictEqual(seen.names, [], 'off: no names script (ours or Shared\'s), style or deal is asked for');
        assert.strictEqual(await p.evaluate("document.getElementById('signup-names').hidden"), true);
        assert.strictEqual(l.value, '', 'the name field is empty, as before');
        assert.strictEqual(l.face, '');
        assert.deepStrictEqual(l.form, FORM);
        await p.close();

        // ── On: the phone, dark and light ──
        seen.dealt = true;
        for (const scheme of ['dark', 'light']) {
            p = await open(390, 844, scheme);
            await awake(p);
            l = await look(p);
            assert.strictEqual(l.value, l.cards[0], 'the field holds the front card\'s name');
            assert.match(l.face, /<svg/, 'and its picture');
            assert.ok(l.above, 'the cards are above the form');
            assert.ok(!l.sideways, 'no sideways scroll at 390');
            assert.strictEqual(l.small, 0, 'every target is 44 px');
            assert.deepStrictEqual(l.form, FORM, 'the same fields in the same order, the same autofill names');
            await shot(p, `390-${scheme}`);
            await p.close();
        }

        // ── Another card forward, typing over, "I'm …", the form's own error ──
        p = await open(390, 844);
        await awake(p);
        const names = (await look(p)).cards;
        await press(p, '#signup-names .ovnc-card', 1);
        await h.eventually(async () => assert.strictEqual((await look(p)).value, names[1], 'a card brought forward fills the field'));
        const faceOf = (await look(p)).face;
        const typeOver = (name) => p.evaluate(`(() => { const f = document.getElementById('register-username'); f.focus(); f.value = ${JSON.stringify(name)}; f.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await typeOver('moon_otter');
        l = await look(p);
        assert.strictEqual(l.value, 'moon_otter');
        assert.match(l.face, /<svg/);
        assert.notStrictEqual(l.face, faceOf, 'typing draws the typed name');
        await new Promise((r) => setTimeout(r, 400));
        assert.strictEqual((await look(p)).value, 'moon_otter', 'a typed name stays while the cards are left alone');
        // A card pressed after typing is a choice: it fills the field again; so does a new deal.
        await press(p, '#signup-names .ovnc-card', 2);
        await h.eventually(async () => assert.strictEqual((await look(p)).value, (await look(p)).front));
        const dealsBefore = seen.deals;
        await press(p, '#signup-names .ovnc-again');
        await h.eventually(async () => assert.notDeepStrictEqual((await look(p)).cards, names, 'three others'), { timeout: 5000 });
        await h.eventually(async () => { const n = await look(p); assert.strictEqual(n.value, n.cards[0], 'the field takes the new front card'); });
        assert.strictEqual(seen.deals, dealsBefore + 1);
        await typeOver('moon_otter');
        // The form's submit and its error, as before: the name in the field is the one asked for.
        await p.evaluate(`(() => {
            const f = document.getElementById('register-form');
            f.password.value = f.password_confirm.value = 'a long password';
            document.getElementById('register-submit').click();
        })()`);
        await h.eventually(async () => assert.match(await p.evaluate("document.getElementById('register-msg').textContent"), /Username already taken/));
        assert.strictEqual(seen.registered.at(-1).username, 'moon_otter');
        // "I'm …": that name into the field, and on to the e-mail.
        const again = (await look(p)).cards;
        await p.evaluate("document.querySelector('#signup-names .ovnc-go').click(); 1");
        l = await look(p);
        assert.strictEqual(l.value, again[0]);
        assert.strictEqual(await p.evaluate('document.activeElement.id'), 'register-email');
        await p.evaluate("document.getElementById('register-submit').click(); 1");
        await h.eventually(async () => assert.strictEqual(seen.registered.at(-1).username, again[0]));
        assert.strictEqual(seen.registered.length, 2);
        await p.close();

        // ── The computer, dark and light ──
        for (const scheme of ['dark', 'light']) {
            p = await open(1280, 900, scheme);
            await awake(p);
            l = await look(p);
            assert.ok(!l.sideways && l.small === 0 && l.above);
            await shot(p, `1280-${scheme}`);
            await p.close();
        }
        console.log('names-signup-chrome: off loads nothing; on at 390 and 1280, follow, type over, deal again, I\'m and the form\'s error: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
