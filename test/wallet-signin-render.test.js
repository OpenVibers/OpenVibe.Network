'use strict';
const assert = require('assert');
const { signInPage, loginReturnTarget, loginPurpose } = require('../server/auth/providers/page');
(async () => {
    const wallet = await signInPage({ providers: false, path: '/login', returnTo: '/wallet' });
    assert.match(wallet.html, /Sign in to open your Wallet and see your balance\./, 'login with wallet return explains why');
    const other = await signInPage({ providers: false, path: '/login', returnTo: '/my' });
    assert.ok(!other.html.includes('Sign in to open your Wallet'), 'other targets keep the generic line');
    const lookalike = await signInPage({ providers: false, path: '/login', returnTo: '/wallet-export' });
    assert.ok(!lookalike.html.includes('Sign in to open your Wallet'), 'wallet lookalikes keep the generic line');
    const reset = await signInPage({ providers: false, path: '/reset-password', returnTo: '/wallet' });
    assert.ok(!reset.html.includes('Sign in to open your Wallet'), 'only /login gets the purpose line');

    // A guest opening a Vibes Pay link from another site is told what it is, and that signing in pays nothing.
    const PAY = 'Sign in to see this payment. Nothing is paid until you confirm it.';
    const pay = await signInPage({ providers: false, path: '/login', returnTo: '/pay/vch_01JABCDEFGHJKMNPQRSTVWXYZ0' });
    assert.ok(pay.html.includes(`<p class="login-purpose" id="login-purpose">${PAY}</p>`), 'login with a pay-link return explains why, shown');
    for (const returnTo of ['/pay', '/pay/', '/payments', '/pay/vch_1/extra', '//evil.example/pay/vch_1', 'https://evil.example/pay/vch_1']) {
        const page = await signInPage({ providers: false, path: '/login', returnTo });
        assert.ok(!page.html.includes(PAY), `${returnTo} keeps the generic line`);
        assert.ok(page.html.includes('<p class="login-purpose" id="login-purpose" hidden></p>'), `${returnTo} keeps the line hidden`);
    }
    assert.ok(!(await signInPage({ providers: false, path: '/reset-password', returnTo: '/pay/vch_1' })).html.includes(PAY), 'only /login names a payment');

    // One target (review of cdf8d4a9): the sentence is chosen from where login.js really returns, read the same way as
    // its requestedReturn(): the first ?return=, else the first ?next=. A next-only pay link is named and kept; a
    // ?return= elsewhere wins over ?next=; a target login.js would send to / (backslash, control character) is not named.
    for (const [url, want] of [
        ['/login?next=%2Fpay%2Fvch_1', '/pay/vch_1'],
        ['/login?return=&next=%2Fpay%2Fvch_1', '/pay/vch_1'],
        ['/login?return=%2Fmy&next=%2Fpay%2Fvch_1', '/my'],
        ['/login?return=%2Fpay%2Fvch_1&return=%2Fmy', '/pay/vch_1'],
        ['/login?return%5B0%5D=%2Fmy&next=%2Fpay%2Fvch_1', '/pay/vch_1'],
        ['/login', ''],
    ]) assert.strictEqual(loginReturnTarget(url), want, `${url} returns to ${want}`);
    for (const to of ['/pay/vch_1\\x', '/pay/vch_1\u0000', '/wallet\u007f']) assert.strictEqual(loginPurpose(to), '', `${JSON.stringify(to)} is not named`);

    // landing-path (review of f72d41fc): a return is named by the page the browser really opens, dot segments (plain or
    // percent-encoded) applied: /pay/%2e%2e is the home page, so it is not "this payment"; /x/../pay/vch_1 is one.
    for (const to of ['/pay/..', '/pay/%2e%2e', '/pay/.%2E/', '/pay/vch_1/..', '/wallet/..', '/wallet/%2e%2e/my', '/wallet/../my?x=1']) {
        assert.strictEqual(loginPurpose(to), '', `${to} opens another page and is not named`);
        const page = await signInPage({ providers: false, path: '/login', returnTo: to });
        assert.ok(page.html.includes('<p class="login-purpose" id="login-purpose" hidden></p>'), `${to} keeps the line hidden`);
    }
    assert.strictEqual(loginPurpose('/x/../pay/vch_1'), PAY, 'a path that resolves to a pay link is named');
    assert.strictEqual(loginPurpose('/my/%2e%2e/wallet?tab=history'), 'Sign in to open your Wallet and see your balance.', 'and one that resolves to the Wallet');
    // An app's sign-in (client_id and redirect_uri) finishes at the app, never at ?return=: no page is named for it.
    for (const url of ['/login?client_id=live&redirect_uri=https%3A%2F%2Fopenvibe.live%2Fcb&return=%2Fpay%2Fvch_1',
        '/login?client_id=live&redirect_uri=https%3A%2F%2Fopenvibe.live%2Fcb&next=%2Fwallet']) {
        assert.strictEqual(loginReturnTarget(url), '', `${url} is an app's sign-in`);
        const page = await signInPage({ providers: false, path: '/login', returnTo: loginReturnTarget(url), url });
        assert.ok(page.html.includes('<p class="login-purpose" id="login-purpose" hidden></p>'), `${url} names no page`);
    }

    // first-paint-return (review of 1a85668e): the provider links the server draws are what a person can press before
    // login.js refreshes the list, and all they have when that refresh fails. Each carries the same validated target as
    // login.js providerStartUrl(): the one return (?return=, else ?next=) checked by the start route's safeReturn, an
    // app's authorize query as ?app=, and everywhere=1. /reset-password draws no provider links at all.
    const config = require('../server/auth/providers/config');
    config.forDb = async () => ({ get: async () => ({}) });
    config.enabledProviders = () => [
        { id: 'google', name: 'Google', icon: { brand: 'google' } },
        { id: 'discord', name: 'Discord', icon: { brand: 'discord' } },
    ];
    const hrefs = (html) => [...html.matchAll(/<a class="provider-btn" href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
    for (const [url, want] of [
        ['/login?next=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0', '?return=%2Fpay%2Fvch_01JABCDEFGHJKMNPQRSTVWXYZ0'],
        ['/login?return=&next=%2Fpay%2Fvch_1', '?return=%2Fpay%2Fvch_1'],
        ['/login?return=%2Fpay%2Fvch_1', '?return=%2Fpay%2Fvch_1'],
        ['/login?return=%2Fmy&next=%2Fpay%2Fvch_1', '?return=%2Fmy'],
        ['/login?return=%2Fwallet&everywhere=1', '?return=%2Fwallet&everywhere=1'],
        ['/login?next=%2F%2Fevil.example%2Fpay%2Fvch_1', '?return=%2Fmy'],
        ['/login?next=https%3A%2F%2Fevil.example%2Fpay%2Fvch_1', '?return=%2Fmy'],
        ['/login?return=javascript%3Aalert(1)', '?return=%2Fmy'],
        ['/login?return=%2Fpay%2Fvch_1%5Cx', '?return=%2Fmy'],
        ['/login?client_id=live&redirect_uri=https%3A%2F%2Fopenvibe.live%2Fcb&state=s1', `?app=${encodeURIComponent('client_id=live&redirect_uri=https%3A%2F%2Fopenvibe.live%2Fcb&state=s1')}`],
        ['/login', ''],
    ]) {
        const page = await signInPage({ path: '/login', returnTo: loginReturnTarget(url), url });
        assert.deepStrictEqual(hrefs(page.html), [`/api/auth/connect/google${want}`, `/api/auth/connect/discord${want}`], `first paint of ${url} signs in back to ${want || 'the default'}`);
        assert.ok(!page.html.includes('evil.example'), `${url} never draws another host`);
    }
    const resetPage = await signInPage({ providers: false, path: '/reset-password', returnTo: '', url: '/reset-password?return=%2Fpay%2Fvch_1' });
    assert.deepStrictEqual(hrefs(resetPage.html), [], 'the reset page draws no provider links');
})().catch((e) => { console.error(e); process.exit(1); });
