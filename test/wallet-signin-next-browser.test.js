'use strict';
// Plan card 89 (PRODUCT-04): a signed-out person who follows a Wallet link is sent to sign in with a local ?next=
// and, once signed in, comes back to the Wallet page. Before: the Wallet sent ?return=, and /login?next=/wallet
// said "Sign in to open your Wallet" but went to the home page after sign-in, because login.js read only ?return=.
// login.js reads one target, requestedReturn() (?return=, else ?next=; #1603): a ?next= is held to exactly the rules
// of ?return=, so it opens no place a ?return= could not, and the start route's safeReturn checks it again.
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootServer } = require('./helpers/boot-server');
if (!h.findChrome()) throw new Error('Chrome is required for wallet-signin-next-browser');
const WALLET = 'Sign in to open your Wallet and see your balance.';

async function loginReady(page) {
    await page.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
            if (location.pathname === '/login' && typeof window.getReturnUrl === 'function' && document.readyState === 'complete') return resolve();
            if (Date.now() - started > 15000) return reject(new Error('the served login.js did not load at ' + location.href));
            setTimeout(wait, 25);
        };
        wait();
    })`);
}

(async () => {
    const srv = await bootServer({ child: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-wallet-next-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        // 1. A guest opening a Wallet link (phone and desktop; the Wallet and a nested Pay link) lands on sign-in
        //    with a local ?next= back to that page, sees why, and nothing private was asked for on the way.
        for (const [width, height, from, next] of [
            [390, 844, '/wallet', '/wallet'],
            [1280, 900, '/wallet', '/wallet'],
            [390, 844, '/wallet?tab=activity', '/wallet?tab=activity'],
            [390, 844, '/pay/vch_test123', '/pay/vch_test123'],
        ]) {
            const page = await h.openPage(browser, await browser.newContext(), { width, height });
            try {
                await page.goto(`${srv.base}${from}`, { maxMs: 30000 });
                await h.eventually(async () => assert.strictEqual(await page.evaluate('location.pathname'), '/login'), { timeout: 15000 });
                await loginReady(page);
                const got = JSON.parse(await page.evaluate(`JSON.stringify({
                    search: location.search,
                    back: getReturnUrl(),
                    purpose: (document.getElementById('login-purpose') || {}).textContent || '',
                })`));
                assert.strictEqual(got.search, `?next=${encodeURIComponent(next)}`, `${width}px ${from}: sign-in carries a local next`);
                assert.strictEqual(got.back, next, `${width}px ${from}: after sign-in, back to ${next}`);
                if (from.startsWith('/wallet')) assert.strictEqual(got.purpose.trim(), WALLET, `${width}px ${from}: says why`);
                const asked = page.state.urls.filter((u) => /\/api\/(wallet|coins)\b/.test(u));
                assert.deepStrictEqual(asked, [], `${width}px ${from}: no wallet data is asked for signed out`);
                const wide = await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth');
                assert.strictEqual(wide, true, `${width}px ${from}: no sideways scroll`);
            } finally { await page.close().catch(() => {}); }
        }

        // 2. Where the sign-in page sends the person back (requestedReturn(): ?return=, else ?next=). A local ?next= comes
        //    back and rides on the provider button; ?return= wins when it has a value. Any other ?next= gets exactly
        //    what the same ?return= gets: the same place after sign-in and the same provider link, never more.
        const cases = [
            ['?next=%2Fwallet', '/wallet', 'return=%2Fwallet'],
            ['?next=%2Fwallet%3Ftab%3Dactivity', '/wallet?tab=activity', 'return=%2Fwallet%3Ftab%3Dactivity'],
            ['?return=%2Fmy&next=%2Fwallet', '/my', 'return=%2Fmy'],
            ['?return=&next=%2Fwallet', '/wallet', 'return=%2Fwallet'],
            ['?next=https%3A%2F%2Fevil.example%2Fwallet', '/'],
            ['?next=https%3A%2F%2Fopenvibe.live%2Fwallet', 'https://openvibe.live/wallet'],
            ['?next=%2F%2Fevil.example%2Fwallet', '/'],
            ['?next=%2F%5Cevil.example%2Fwallet', '/'],
            ['?next=javascript%3Aalert(1)', '/'],
            ['?next=%2Fwallet%0Aevil', '/'],
            ['', '/', null],
        ];
        const page = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        const read = async (query) => {
            await page.goto(`${srv.base}/login${query}`, { maxMs: 30000 });
            await loginReady(page);
            return JSON.parse(await page.evaluate(`JSON.stringify({
                back: getReturnUrl(),
                provider: new URL(providerStartUrl('google')).searchParams.get('return'),
            })`));
        };
        try {
            for (const [query, back, provider] of cases) {
                const got = await read(query);
                assert.strictEqual(got.back, back, `/login${query} returns to ${back}`);
                if (provider === null) assert.strictEqual(got.provider, null, `/login${query}: the provider button carries no return`);
                else if (provider) assert.strictEqual(`return=${encodeURIComponent(got.provider)}`, provider, `/login${query}: the provider button keeps ${provider}`);
                else {
                    const asReturn = await read(query.replace(/^\?next=/, '?return='));
                    assert.deepStrictEqual(got, asReturn, `/login${query} is held to the rules of the same ?return=`);
                }
            }
        } finally { await page.close().catch(() => {}); }
    } finally {
        await browser.close().catch(() => {});
        await srv.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
