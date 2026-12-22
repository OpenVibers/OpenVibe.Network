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
})().catch((e) => { console.error(e); process.exit(1); });
