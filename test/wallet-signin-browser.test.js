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
        await runBounded([
            ['/login', '?return=%2Fwallet', false, WALLET],
            ['/login', '?next=%2Fwallet', false, WALLET],
            ['/login', '?next=%2Fwallet%2Fwithdraw', false, WALLET],
            ['/login', '?return=%2Fmy', true, ''],
            ['/login', '?return=%2Fwallet-export', true, ''],
            ['/login', '?next=%2Fwallet-export', true, ''],
            ['/reset-password', '?return=%2Fwallet', true, ''],
            ['/login', '?return=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', false, PAY],
            ['/login', '?next=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', false, PAY],
            ['/login', '?return=%2Fpayments', true, ''],
            ['/login', '?return=%2Fpay%2Fvch_1%2Fextra', true, ''],
            ['/reset-password', '?return=%2Fpay%2Fvch_1', true, ''],
        ], 3, async ([pathname, query, hidden, text]) => {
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
                return JSON.stringify({ hidden: el.hidden, text: el.textContent.trim() });
            })()`));
                assert.strictEqual(got.hidden, hidden, `${pathname}${query} hidden`);
                assert.strictEqual(got.text, text, `${pathname}${query} wording`);
            } finally { await ctx.close().catch(() => {}); }
        });
    } finally {
        await browser.close().catch(() => {});   // drained by now; a close error must not mask a case failure
        await srv.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
