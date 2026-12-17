'use strict';
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootServer } = require('./helpers/boot-server');
if (!h.findChrome()) throw new Error('Chrome is required for wallet-signin-browser');
const WALLET = 'Sign in to open your Wallet and see your balance.';
(async () => {
    const srv = await bootServer({ child: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-wallet-login-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const ctx = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        for (const [pathname, query, hidden, text] of [
            ['/login', '?return=%2Fwallet', false, WALLET],
            ['/login', '?next=%2Fwallet', false, WALLET],
            ['/login', '?next=%2Fwallet%2Fwithdraw', false, WALLET],
            ['/login', '?return=%2Fmy', true, ''],
            ['/login', '?return=%2Fwallet-export', true, ''],
            ['/login', '?next=%2Fwallet-export', true, ''],
            ['/reset-password', '?return=%2Fwallet', true, ''],
        ]) {
            await ctx.goto(`${srv.base}${pathname}${query}`, { maxMs: 30000 });
            await ctx.evaluate('new Promise((r) => setTimeout(r, 250))');
            const got = JSON.parse(await ctx.evaluate(`JSON.stringify({ hidden: document.getElementById('login-purpose').hidden, text: document.getElementById('login-purpose').textContent.trim() })`));
            assert.strictEqual(got.hidden, hidden, `${pathname}${query} hidden`);
            assert.strictEqual(got.text, text, `${pathname}${query} wording`);
        }
        await ctx.close();
    } finally {
        await browser.close();
        await srv.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
