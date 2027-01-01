'use strict';
// The dealt name cards fit where they are shown (public/css/login.css, public/js/names-first.js, item 124), on the real
// /login page in Chrome, the API answered by a stand-in, the front card the longest name there is (16 letters):
//   - the first sign-in's cards, at 390 x 844, in the 420 x 640 sign-in popup and at 1280, dark and light: the mark and
//     "One account. All of OpenVibe." are one small line, and in the popup the cards, "I'm …", "Deal again" and
//     "Type my own" are all seen without scrolling;
//   - "I'm ShimmeryMushroom" is one line, never cut: the button takes the row, and where it is narrow "Say it" is the
//     speaker sign alone (its name stays "Say … aloud"); with room (the first sign-in at 1280) it keeps its words;
//   - sign-up by e-mail: the same button on one line, and the rule for letters under the name field is said only once
//     somebody types a name of their own (back on a card it goes again); with the switch off it is there as before.
// NAMES_SHOTS=<dir> keeps the pictures there as fit-*.png.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome() || !fs.existsSync(path.join(shared, 'name-cards.js'))) {
    console.log('names-fit-chrome: skipped (no Chrome, or an openvibe-shared without name-cards.js)');
    process.exit(0);
}
const N = require('openvibe-shared/names');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
const type = (f) => (f.endsWith('.css') ? 'text/css' : f.endsWith('.js') ? 'application/javascript' : 'application/octet-stream');
// The longest names a deal can hold (names.js: two words, at most 16 letters), the widest of them first.
const LONG = ['ShimmeryMushroom', 'WoodlandMushroom'];
for (const name of LONG) assert.ok(name.length === 16 && N.read(name), `${name} is a name a deal can hold`);
const card = (name) => { const r = N.read(name); return { name, words: [r.first.word, r.second.word], family: r.second.family, from: 'anywhere' }; };
let round = 0;
const deal = () => [...LONG.map(card), N.deal({ site: 'live', at: Date.UTC(2026, 11, 31, 23, 30), seed: 'names-fit-' + (round++) })[0]];
const seen = { dealt: true };
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/api/auth/names/first') return json(200, { cards: deal(), subject_id: 'usr_1', identity_version: 1 });
    if (u.pathname === '/api/auth/names/deal') return json(200, { names: deal() });
    if (u.pathname === '/api/auth/username/policy') return json(200, { min_length: 3, max_length: 24, ...(seen.dealt ? { names_dealt: true } : {}) });
    if (u.pathname === '/api/auth/username/availability') return json(200, { available: true, kind: 'rename' });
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

// What a person sees of the cards in `box`: every part's place on screen, and the button's lines.
const LOOK = (box) => `(() => {
    const q = (s) => document.querySelector(${JSON.stringify(box)} + ' ' + s), r = (e) => e && e.getBoundingClientRect();
    const seenAt = (e) => { const b = r(e); return !!b && b.height > 0 && b.top >= 0 && b.bottom <= innerHeight + 0.5; };
    // The words a button shows: its own text, only as far as any of it takes room on screen.
    const words = (b) => [...b.childNodes].filter((n) => n.nodeType === 3).map((n) => {
        const t = document.createRange(); t.selectNodeContents(n);
        return [...t.getClientRects()].some((x) => x.width > 1) ? n.textContent.trim() : '';
    }).join('');
    const go = q('.ovnc-go'), say = q('.ovnc-say'), range = document.createRange();
    range.selectNodeContents(go);
    const lines = new Set([...range.getClientRects()].map((x) => Math.round(x.top))).size;
    const small = [...document.querySelectorAll(${JSON.stringify(box)} + ' button, ' + ${JSON.stringify(box)} + ' [role=radio]')]
        .filter((b) => b.offsetParent && !b.hidden).map(r).filter((b) => b.height < 44 || b.width < 44).length;
    const mark = r(document.querySelector('.logo .flame')), tag = r(document.querySelector('.logo p')), logo = r(document.querySelector('.logo'));
    return { go: go.textContent, lines, cut: go.scrollWidth > go.clientWidth + 1, goW: r(go).width, rowW: r(go.parentElement).width,
        say: !say || say.hidden ? null : { w: r(say).width, top: Math.round(r(say).top), words: words(say), label: say.getAttribute('aria-label') },
        goTop: Math.round(r(go).top), small, sideways: document.documentElement.scrollWidth > innerWidth, scrolled: scrollY,
        logo: { h: logo.height, oneLine: Math.abs((mark.top + mark.bottom) / 2 - (tag.top + tag.bottom) / 2) < 6 && mark.height <= 28 },
        seen: { card: seenAt(q('.ovnc-card[aria-checked="true"]')), go: seenAt(go), again: seenAt(q('.ovnc-again')), own: seenAt(q('.ovnc-own')) },
        rule: (() => { const e = document.getElementById('register-username-rule'); return !!e && !!e.offsetParent && !e.hidden; })(),
        front: (q('.ovnc-card[aria-checked="true"] .ovnc-name') || {}).textContent };
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const shots = process.env.NAMES_SHOTS || '';
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-names-fit-')) });
    const open = async (width, height, url, scheme, ready) => {
        const p = await h.openPage(browser, await browser.newContext(), { width, height });
        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
        await p.send('Network.setCookie', { name: 'ov_token', value: 'tok', url: origin });
        await p.send('Network.setCookie', { name: 'ov_theme_id', value: scheme === 'light' ? 'cloud' : 'vibe', url: origin });
        await p.goto(url, { maxMs: 10000 });
        await h.eventually(async () => assert.strictEqual(await p.evaluate(ready), 3, 'three cards'), { timeout: 8000 });
        // The deal has landed and the figures are awake: what is measured is what stays.
        await new Promise((r) => setTimeout(r, 900));
        return p;
    };
    const shot = async (p, name) => {
        if (!shots) return;
        const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(shots, `fit-${name}.png`), Buffer.from(data, 'base64'));
    };
    const SIZES = [['390', 390, 844], ['popup', 420, 640], ['1280', 1280, 900]];
    // The button and its speaker, the same at every place the cards are.
    const button = (l, where, wide) => {
        assert.strictEqual(l.front, LONG[0], `${where}: the longest name is in front`);
        assert.strictEqual(l.go, "I'm " + LONG[0]);
        assert.strictEqual(l.lines, 1, `${where}: "I'm ${LONG[0]}" is one line`);
        assert.ok(!l.cut, `${where}: and none of it is cut`);
        assert.ok(!l.sideways, `${where}: no sideways scroll`);
        assert.strictEqual(l.small, 0, `${where}: every target is 44 px`);
        if (!l.say) return;
        assert.strictEqual(l.say.top, l.goTop, `${where}: the speaker is on the button's row`);
        assert.match(l.say.label, /^Say ShimmeryMushroom aloud$/, `${where}: and says what it does`);
        if (wide) assert.strictEqual(l.say.words, 'Say it', `${where}: with room, "Say it" keeps its words`);
        else {
            assert.strictEqual(l.say.words, '', `${where}: narrow, "Say it" is the speaker sign alone`);
            assert.ok(l.say.w <= 52, `${where}: a round 44 px button (${l.say.w})`);
            assert.ok(l.goW >= l.rowW - l.say.w - 48, `${where}: the button takes the row`);
        }
    };
    try {
        // ── The cards after a first sign-in: in the page and in an app's popup ──
        const first = `${origin}/login?names=first&return=${encodeURIComponent(origin + '/done')}`;
        const app = `${origin}/login?client_id=openvibe.live&redirect_uri=${encodeURIComponent('https://openvibe.live/auth/callback')}&response_type=code&state=s&signed_in=1&names=first`;
        for (const [where, width, height] of SIZES) {
            for (const scheme of ['dark', 'light']) {
                const p = await open(width, height, where === 'popup' ? app : first, scheme, "document.querySelectorAll('#names-cards .ovnc-card.is-awake').length");
                const l = await p.evaluate(LOOK('#names-cards'));
                button(l, `sign-in ${where} ${scheme}`, width >= 1000);
                assert.ok(l.logo.oneLine && l.logo.h <= 40, `sign-in ${where} ${scheme}: the mark and its line are one small line (${JSON.stringify(l.logo)})`);
                assert.strictEqual(l.scrolled, 0);
                if (where !== '1280') {
                    assert.deepStrictEqual(l.seen, { card: true, go: true, again: true, own: true },
                        `sign-in ${where} ${scheme}: the card, "I'm …", "Deal again" and "Type my own" without scrolling`);
                }
                await shot(p, `signin-${where}-${scheme}`);
                await p.close();
            }
        }

        // ── Sign-up by e-mail: the button on one line, the rule said once a name of one's own is typed ──
        const signup = `${origin}/login?tab=register`;
        const ready = "document.querySelectorAll('#signup-names .ovnc-card.is-awake').length";
        for (const [where, width, height] of SIZES) {
            const p = await open(width, height, signup, 'dark', ready);
            let l = await p.evaluate(LOOK('#signup-names'));
            // The form's card is 420 px wide even at 1280: little room, the speaker sign alone.
            button(l, `sign-up ${where}`, false);
            assert.strictEqual(l.rule, false, `sign-up ${where}: a dealt name in the field, no rule for letters`);
            await shot(p, `signup-${where}`);
            await p.evaluate(`(() => { const f = document.getElementById('register-username'); f.focus(); f.value = 'moon_otter'; f.dispatchEvent(new Event('input', { bubbles: true })); })()`);
            l = await p.evaluate(LOOK('#signup-names'));
            assert.strictEqual(l.rule, true, `sign-up ${where}: a name of one's own, and the rule is said`);
            assert.match(await p.evaluate("document.getElementById('register-username-rule').textContent"), /3 to 24/);
            if (where === '390') {
                await p.evaluate("document.querySelector('#signup-names .ovnc-go').click(); 1");
                l = await p.evaluate(LOOK('#signup-names'));
                assert.strictEqual(await p.evaluate("document.getElementById('register-username').value"), LONG[0], 'back on a card');
                assert.strictEqual(l.rule, false, 'and the rule goes again');
            }
            await p.close();
        }
        // The switch off: no cards, and the rule is there from the start, as before.
        seen.dealt = false;
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(signup, { maxMs: 10000 });
        await h.eventually(async () => assert.match(await p.evaluate("document.getElementById('register-username-rule').textContent"), /3 to 24/), { timeout: 8000 });
        assert.strictEqual(await p.evaluate("!!document.getElementById('register-username-rule').offsetParent"), true, 'off: the rule is said, as before');
        assert.strictEqual(await p.evaluate("document.querySelectorAll('.ovnc-card').length"), 0);
        await p.close();
        console.log('names-fit-chrome: the longest name at 390, in the popup and at 1280; sign-in and sign-up: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
