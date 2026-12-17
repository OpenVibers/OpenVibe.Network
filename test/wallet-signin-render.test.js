'use strict';
const assert = require('assert');
const { signInPage } = require('../server/auth/providers/page');
(async () => {
    const wallet = await signInPage({ providers: false, path: '/login', returnTo: '/wallet' });
    assert.match(wallet.html, /Sign in to open your Wallet and see your balance\./, 'login with wallet return explains why');
    const other = await signInPage({ providers: false, path: '/login', returnTo: '/my' });
    assert.ok(!other.html.includes('Sign in to open your Wallet'), 'other targets keep the generic line');
    const lookalike = await signInPage({ providers: false, path: '/login', returnTo: '/wallet-export' });
    assert.ok(!lookalike.html.includes('Sign in to open your Wallet'), 'wallet lookalikes keep the generic line');
    const reset = await signInPage({ providers: false, path: '/reset-password', returnTo: '/wallet' });
    assert.ok(!reset.html.includes('Sign in to open your Wallet'), 'only /login gets the purpose line');
})().catch((e) => { console.error(e); process.exit(1); });
