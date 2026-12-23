'use strict';
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootServer } = require('./helpers/boot-server');
if (!h.findChrome()) throw new Error('Chrome is required for wallet-signin-browser');
const WALLET = 'Sign in to open your Wallet and see your balance.';
const PAY = 'Sign in to see this payment. Nothing is paid until you confirm it.';

/**
 * Runs `fn` over `items` with at most `limit` in flight, and waits for every started item to
 * settle (success or failure) before returning: the first failure is rethrown only after all
 * workers finish, so teardown (browser close) never runs under a case still in flight.
 */
async function runBounded(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            try { await fn(items[i], i); results[i] = { ok: true }; }
            catch (e) { results[i] = { ok: false, error: e }; }
        }
    }));
    const bad = results.find((r) => r && !r.ok);
    if (bad) throw bad.error;
}
(async () => {
    const srv = await bootServer({ child: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-wallet-login-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        // Each case is an independent read-only login page: run them on separate contexts, at
        // most three pages in flight (same gotos, waits and assertions as the sequential loop).
        // The server's own HTML picks its sentence from the same target login.js returns to (loginReturnTarget):
        // a ?next=-only pay link is named, a target login.js would send to / (a backslash) is not.
        for (const [query, named] of [
            ['?next=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', true],
            ['?return=&next=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', true],
            ['?return=%2Fmy&next=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', false],
            ['?return=%2Fpay%2Fvch_1%5Cx', false],
            // landing-path (review of f72d41fc): /pay/%2e%2e opens the home page; an app's sign-in finishes at the app.
            ['?return=%2Fpay%2F%252e%252e', false],
            ['?next=%2Fx%2F..%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', true],
            ['?client_id=nope&redirect_uri=https%3A%2F%2Fopenvibe.live%2Fcb&return=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', false],
        ]) {
            const html = await (await fetch(`${srv.base}/login${query}`)).text();
            assert.strictEqual(html.includes(PAY), named, `server /login${query} names the payment: ${named}`);
        }
        // Each case is an independent read-only login page: run them on separate contexts, at
        // most three pages in flight (same gotos, waits and assertions as the sequential loop).
        // back: where every non-app sign-in finishes (getReturnUrl) and what a sign-in app carries back; guest: whether
        // Continue as a guest is offered (an account-only page would send a guest straight back to sign in).
        const PAY_LINK = '/pay/vch_01JABCDEFGHJKMNPQRSTVWXYZ0';
        await runBounded([
            ['/login', '?return=%2Fwallet', false, WALLET, '/wallet', false],
            ['/login', '?next=%2Fwallet', false, WALLET, '/wallet', false],
            ['/login', '?next=%2Fwallet%2Fwithdraw', false, WALLET, '/wallet/withdraw', true],
            ['/login', '?return=%2Fmy', true, '', '/my', true],
            ['/login', '?return=%2Fwallet-export', true, '', '/wallet-export', true],
            ['/login', '?next=%2Fwallet-export', true, '', '/wallet-export', true],
            ['/reset-password', '?return=%2Fwallet', true, ''],
            ['/login', '?return=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', false, PAY, PAY_LINK, false],
            ['/login', '?next=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', false, PAY, PAY_LINK, false],
            ['/login', '?return=&next=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', false, PAY, PAY_LINK, false],
            ['/login', '?return=%2Fmy&next=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', true, '', '/my', true],
            ['/login', '?return=%2Fpay%2Fvch_1%5Cx', true, '', '/', true],
            ['/login', '?next=%2Fsaved', true, '', '/saved', false],
            ['/login', '?return=%2Fpayments', true, '', '/payments', true],
            ['/login', '?return=%2Fpay%2Fvch_1%2Fextra', true, '', '/pay/vch_1/extra', true],
            ['/login', '', true, '', '/', true],
            ['/reset-password', '?return=%2Fpay%2Fvch_1', true, ''],
            // landing-path (review of f72d41fc): named by the page the browser really opens, dot segments applied.
            ['/login', '?return=%2Fpay%2F%252e%252e', true, '', '/pay/%2e%2e', true],
            ['/login', '?return=%2Fwallet%2F..%2Fmy', true, '', '/wallet/../my', true],
            ['/login', '?next=%2Fx%2F..%2Fpay%2Fvch_1', false, PAY, '/x/../pay/vch_1', false],
            // An app's sign-in finishes at the app, never at ?return=: no payment is named for it.
            ['/login', '?client_id=nope&redirect_uri=https%3A%2F%2Fopenvibe.live%2Fcb&return=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', true, ''],
        ], 3, async ([pathname, query, hidden, text, back, guest]) => {
            const ctx = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
            try {
                await ctx.goto(`${srv.base}${pathname}${query}`, { maxMs: 30000 });
                await ctx.evaluate(`new Promise((resolve, reject) => {
                const started = Date.now();
                const wait = () => {
                    if (typeof window.showLoginPurpose === 'function' && document.readyState === 'complete') return resolve();
                    if (Date.now() - started > 15000) return reject(new Error('the served login.js did not load'));
                    setTimeout(wait, 25);
                };
                wait();
            })`);
                const got = JSON.parse(await ctx.evaluate(`(() => {
                const el = document.getElementById('login-purpose');
                el.hidden = true; el.textContent = '';
                window.showLoginPurpose();
                const anon = document.getElementById('anon-btn');
                const shown = (n) => !!n && getComputedStyle(n).display !== 'none' && n.getClientRects().length > 0;
                const app = new URL(window.providerStartUrl('google'));
                return JSON.stringify({ hidden: el.hidden, text: el.textContent.trim(), back: window.getReturnUrl(),
                    appBack: app.searchParams.get('return'), guest: shown(anon),
                    divider: shown(anon && anon.previousElementSibling) });
            })()`));
                assert.strictEqual(got.hidden, hidden, `${pathname}${query} hidden`);
                assert.strictEqual(got.text, text, `${pathname}${query} wording`);
                if (back === undefined) return;
                assert.strictEqual(got.back, back, `${pathname}${query} sign-in finishes at ${back}`);
                assert.strictEqual(got.appBack, back === '/' && !query ? null : new URLSearchParams(query).get('return') || new URLSearchParams(query).get('next'),
                    `${pathname}${query} a sign-in app carries the same target`);
                assert.strictEqual(got.guest, guest, `${pathname}${query} Continue as a guest offered: ${guest}`);
                assert.strictEqual(got.divider, guest, `${pathname}${query} the guest divider follows the button`);
            } finally { await ctx.close().catch(() => {}); }
        });

        // panel-transitions (review of 1a85668e): every panel change goes through setActivePanel, which showed the
        // extras again. On a return into a page that needs an account, Continue as a guest and its divider must stay
        // hidden on sign in, create account, the chooser and back from recovery; on any other return they come back as
        // before. At phone and desktop width, in a light (Paper) and a dark (Vibe) theme.
        const STEPS = [
            ['create account', `switchTab('register')`, true],
            ['back to sign in', `switchTab('login')`, true],
            ['the chooser', `hasAccounts = true; showChooser()`, true],
            ['use another account', `showAuthForm('login')`, true],
            ['recovery', `showForgotForm()`, false],
            ['back from recovery to the chooser', `returnFromRecovery()`, true],
            ['recovery again', `hasAccounts = false; showForgotForm()`, false],
            ['back from recovery to sign in', `returnFromRecovery()`, true],
        ];
        const cases = [];
        for (const width of [390, 1280]) {
            for (const theme of ['paper', 'vibe']) {
                for (const [query, accountOnly] of [
                    ['?return=%2Fwallet', true],
                    [`?next=${encodeURIComponent(PAY_LINK)}`, true],
                    ['?return=%2Fmy', false],
                    ['', false],
                ]) cases.push([width, theme, query, accountOnly]);
            }
        }
        await runBounded(cases, 3, async ([width, theme, query, accountOnly]) => {
            const ctx = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
            try {
                await ctx.send('Network.setCookie', { name: 'ov_theme_id', value: theme, url: srv.base });
                await ctx.goto(`${srv.base}/login${query}`, { maxMs: 30000 });
                await ctx.evaluate(`new Promise((resolve, reject) => {
                const started = Date.now();
                const wait = () => {
                    if (typeof window.setActivePanel === 'function' && document.readyState === 'complete') return resolve();
                    if (Date.now() - started > 15000) return reject(new Error('the served login.js did not load'));
                    setTimeout(wait, 25);
                };
                wait();
            })`);
                const seen = JSON.parse(await ctx.evaluate(`(() => {
                const shown = (n) => !!n && getComputedStyle(n).display !== 'none' && n.getClientRects().length > 0;
                const look = () => { const anon = document.getElementById('anon-btn');
                    return { guest: shown(anon), divider: shown(anon && anon.previousElementSibling) }; };
                const out = [look()];
                for (const step of ${JSON.stringify(STEPS.map((x) => x[1]))}) { (0, eval)(step); out.push(look()); }
                return JSON.stringify(out);
            })()`));
                const label = `${width}px ${theme} /login${query}`;
                assert.strictEqual(seen[0].guest, !accountOnly, `${label} first open: guest offered ${!accountOnly}`);
                STEPS.forEach(([name, , extras], i) => {
                    const want = extras && !accountOnly;
                    assert.strictEqual(seen[i + 1].guest, want, `${label} ${name}: Continue as a guest offered ${want}`);
                    assert.strictEqual(seen[i + 1].divider, want, `${label} ${name}: its divider follows the button`);
                });
            } finally { await ctx.close().catch(() => {}); }
        });
    } finally {
        await browser.close().catch(() => {});   // drained by now; a close error must not mask a case failure
        await srv.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
