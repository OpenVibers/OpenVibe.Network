'use strict';
// Sign in with your phone in real Chrome, two browsers (two contexts: no cookie or storage in common). The big screen
// at 1280 shows the panel beside the form and makes a code once it is seen. The phone at 390 opens the link signed out:
// it says so and keeps the request; signed in, it comes back to the same request, and the person picks the number and
// says yes with the keyboard. The big screen is then signed in. Also: at 390 the panel is one line under the buttons,
// 44 px tall, that opens the code; a code that ran out is renewed by itself; no sideways scroll in light or dark.
//   node test/qr-page-signin-chrome.test.js
const assert = require('assert');
const chrome = require('./helpers/chrome');
chrome.needChrome('qr-page-signin-chrome');
const h = require('openvibe-shared/browser-harness');
const { bootServer } = require('./helpers/boot-server');
const { signToken } = require('../server/auth/routes');
const subjects = require('../server/identity/subjects');

// The link the big screen's code carries, read from its own answer: a test cannot point a camera at the QR.
const RECORD = `(() => { const f = window.fetch; window.fetch = async (...a) => { const r = await f(...a);
    if (String(a[0]).includes('/auth/qr/page/start') && r.ok) r.clone().json().then((d) => { window.__qrUrls = (window.__qrUrls || []).concat(d.url); });
    return r; }; })()`;
const KEY = { Tab: 9, Enter: 13 };
const press = async (p, key) => {
    const k = { key, code: key, windowsVirtualKeyCode: KEY[key] };
    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', ...k, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
};
const theme = (p, value) => p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
const noSideways = 'document.documentElement.scrollWidth <= window.innerWidth';

(async () => {
    const srv = await bootServer({ env: { NETWORK_QR_SIGNIN: '1', NETWORK_QR_SIGNIN_PAGE: '1' } });
    const db = srv.app.locals.db;
    // The test's own origin (http://127.0.0.1:<port>) on the first-party list, as an admin adds one.
    srv.app.locals.urlRegistry.ALLOWED_EXTRA_ORIGINS = { value: [srv.base] };
    const config = srv.app.locals.config;
    const name = `qc${Math.random().toString(36).slice(2, 8)}`;
    const id = (await db.prepare('INSERT INTO users (username, email, password_hash, display_name, subject_id) VALUES (?, ?, ?, ?, ?) RETURNING id')
        .run(name, `${name}@example.com`, 'x', 'Ada', subjects.newUserSubjectId())).lastInsertRowid;
    const owner = await db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    const phoneSession = signToken(owner, srv.app.locals.privateKey, config);
    const onHere = (url) => { const u = new URL(url); return `${srv.base}${u.pathname}${u.hash}`; };
    const browser = await chrome.start();
    try {
        // ── The big screen, 1280, dark ──
        const big = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await big.send('Page.addScriptToEvaluateOnNewDocument', { source: RECORD });
        await theme(big, 'dark');
        await big.goto(`${srv.base}/login`, { maxMs: 30000 });
        await chrome.until(big, "document.querySelector('#phone-signin-qr svg') && /^\\d\\d$/.test(document.getElementById('phone-signin-digits').textContent)", { why: 'the panel made a code' })
            .catch(async (e) => { throw new Error(`${e.message}: ${await big.evaluate("JSON.stringify({ panel: !!document.getElementById('phone-signin'), text: (document.getElementById('phone-signin') || {}).innerText, urls: window.__qrUrls, ready: document.readyState })")}`); });
        const layout = await big.evaluate(`JSON.stringify((() => {
            const card = document.querySelector('.login-card').getBoundingClientRect(), panel = document.getElementById('phone-signin').getBoundingClientRect();
            const open = document.getElementById('phone-signin-open');
            return { beside: panel.left >= card.right, line: getComputedStyle(open).display, sideways: ${noSideways},
                text: document.getElementById('phone-signin').innerText };
        })())`);
        const l = JSON.parse(layout);
        assert.ok(l.beside, 'at 1280 the panel sits beside the form');
        assert.strictEqual(l.line, 'none', 'and the phone line is not there');
        assert.ok(l.sideways, 'no sideways scroll at 1280');
        assert.match(l.text, /Or sign in with your phone[\s\S]*Scan it with the camera of a phone where you are signed in/);
        const digits = await big.evaluate("document.getElementById('phone-signin-digits').textContent");
        const link = onHere(await chrome.until(big, 'window.__qrUrls && window.__qrUrls[0]'));

        // ── The phone, 390, light: signed out first ──
        const phone = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await theme(phone, 'light');
        await phone.goto(link, { maxMs: 30000 });
        await chrome.until(phone, "!document.getElementById('page-signin').hidden", { why: 'signed out, the phone says so' });
        assert.match(await phone.evaluate("document.getElementById('page-signin').innerText"), /You are not signed in on this phone[\s\S]*Sign in first/);
        assert.strictEqual(await phone.evaluate('location.hash'), '', 'the secret left the address bar');
        assert.strictEqual(await phone.evaluate("new URL(document.getElementById('page-signin-go').href).search"), '?return=%2Fq', 'the sign-in link carries no secret');

        // Signed in now (the cookie a sign-in sets), back at /q as the sign-in sends it: the same request.
        await phone.send('Network.setCookie', { name: 'ov_token', value: phoneSession, url: srv.base, path: '/' });
        await phone.goto(`${srv.base}/q`, { maxMs: 30000 });
        await chrome.until(phone, "document.querySelectorAll('#page-picks .pick').length === 3", { why: 'the phone offers three numbers' });
        const asked = await phone.evaluate("document.getElementById('page-what').textContent");
        assert.match(asked, /^Chrome on \w+ asks to sign in to your account, at .+\.$/, asked);
        assert.strictEqual(await phone.evaluate("document.getElementById('page-yes').disabled"), true, 'no yes before a number is picked');
        assert.ok(await phone.evaluate(noSideways), 'no sideways scroll at 390');
        assert.ok(await phone.evaluate("[...document.querySelectorAll('.pick, .btn')].filter((b) => b.getClientRects().length).every((b) => b.getBoundingClientRect().height >= 44)"), '44 px targets');

        // The keyboard: Tab to the right number, Enter, Tab to "Yes, sign it in", Enter.
        const focused = "document.activeElement && document.activeElement.textContent.trim()";
        for (let i = 0; i < 8 && (await phone.evaluate(focused)) !== digits; i++) await press(phone, 'Tab');
        assert.strictEqual(await phone.evaluate(focused), digits, 'the right number takes focus by Tab');
        await press(phone, 'Enter');
        for (let i = 0; i < 6 && (await phone.evaluate(focused)) !== 'Yes, sign it in'; i++) await press(phone, 'Tab');
        await press(phone, 'Enter');
        await chrome.until(phone, "!document.getElementById('state-done').hidden", { why: 'the phone says yes was sent' });

        // ── The big screen is signed in as the phone's person ──
        await chrome.until(big, "localStorage.getItem('ov_token') && location.pathname !== '/login'", { timeout: 20000, why: 'the big screen signed in and moved on' });
        const saved = JSON.parse(await big.evaluate("localStorage.getItem('openvibe_accounts') || '[]'"));
        assert.ok(saved.some((a) => String(a.id) === String(owner.id)), 'the account is saved like a password sign-in');

        // ── 390 without a phone line opened: no code is made; opened, it is; ran out, it renews ──
        const small = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await small.send('Page.addScriptToEvaluateOnNewDocument', { source: RECORD });
        await theme(small, 'light');
        await small.goto(`${srv.base}/login`, { maxMs: 30000 });
        await chrome.until(small, "document.readyState === 'complete'");
        const line = JSON.parse(await small.evaluate(`JSON.stringify((() => { const b = document.getElementById('phone-signin-open').getBoundingClientRect();
            return { h: b.height, panel: getComputedStyle(document.getElementById('phone-signin')).display, sideways: ${noSideways} }; })())`));
        assert.ok(line.h >= 44, 'the phone line is a 44 px target');
        assert.strictEqual(line.panel, 'none', 'the panel stays out of the way');
        assert.ok(line.sideways, 'no sideways scroll at 390 in light');
        assert.strictEqual(await small.evaluate('(window.__qrUrls || []).length'), 0, 'no code until it is seen');
        await small.evaluate("document.getElementById('phone-signin-open').scrollIntoView({ block: 'center' })");
        const at = JSON.parse(await small.evaluate("JSON.stringify((() => { const b = document.getElementById('phone-signin-open').getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; })())"));
        await chrome.tapAt(small, at[0], at[1]);
        const first = await chrome.until(small, 'window.__qrUrls && window.__qrUrls[0]', { why: 'opened and seen, it makes a code' });
        const firstId = new URL(first).hash.split('.')[1];
        await db.prepare('UPDATE qr_page_requests SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), firstId);
        await chrome.until(small, 'window.__qrUrls.length === 2', { why: 'a code that ran out renews itself' });
        chrome.say('qr-page-signin-chrome: ok');
    } finally {
        await browser.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
