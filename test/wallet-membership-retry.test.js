'use strict';
/**
 * The Membership sheet asked again after a lost answer. Network gives up on Billing after its timeout and says 502,
 * but Billing may have charged; Billing charges the same plan again for a new key (it adds a month). So "Join Plus"
 * asked again keeps its key until Billing says yes, and a new join after that gets a new key. The "Your plan" button
 * stays off after a failure.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'wallet', 'membership.js'), 'utf8');
const tick = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const PLANS = [{ plan: 'plus', price_cents: 500, vibes: 5 }, { plan: 'pro', price_cents: 1000, vibes: 10 }];

function sheet(answer) {
    const { document, window } = parseHTML('<!doctype html><html><body></body></html>');
    window.HTMLElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    window.HTMLElement.prototype.close = function () { this.removeAttribute('open'); };
    const posts = [];
    let membership = null;
    window.OVWallet = {
        api: async (url, options = {}) => {
            if (options.method !== 'POST') return { membership, credit_bits: 5000, plans: PLANS };
            posts.push({ url, ...options.body });
            const out = answer(posts.length);
            if (out instanceof Error) throw out;
            if (options.body.plan) membership = { plan: options.body.plan, status: 'active', period_end: '2027-01-22T00:00:00Z' };
            return out;
        },
    };
    vm.runInNewContext(source, { window, document, Intl, Date, Math, Number, String });
    const button = (text) => [...document.querySelectorAll('.w-plan button')].find((b) => b.textContent === text);
    const state = () => document.querySelector('#w-member-state').textContent;
    return { window, posts, button, state };
}

(async () => {
    // A lost answer, then the same click: the second ask carries the first key.
    {
        const lost = Object.assign(new Error('That part of your wallet could not load just now. Try again in a moment.'), { status: 502 });
        const s = sheet((n) => (n === 1 ? lost : { membership: { plan: 'plus' } }));
        s.window.OVWalletMembership.open();
        await tick();
        s.button('Join Plus').click();
        await tick();
        assert.equal(s.posts.length, 1);
        assert.match(s.state(), /could not load just now/);
        assert.equal(s.button('Join Plus').disabled, false, 'the person can ask again');
        s.button('Join Plus').click();
        await tick();
        assert.equal(s.posts.length, 2);
        assert.equal(s.posts[1].idempotency_key, s.posts[0].idempotency_key, 'asked again with the same key, so Billing replays it');
        assert.equal(s.state(), 'Welcome to Plus.');

        // After Billing said yes, another plan (or another month) is a new ask with a new key.
        s.button('Switch to Pro').click();
        await tick();
        assert.equal(s.posts.length, 3);
        assert.notEqual(s.posts[2].idempotency_key, s.posts[0].idempotency_key, 'a new join gets a new key');
    }

    // A failure leaves "Your plan" off and every other button as it was.
    {
        const s = sheet((n) => (n === 1 ? { membership: { plan: 'plus' } } : Object.assign(new Error('Busy for a moment. Try again in a minute.'), { status: 429 })));
        s.window.OVWalletMembership.open();
        await tick();
        s.button('Join Plus').click();
        await tick();
        assert.equal(s.button('Your plan').disabled, true);
        s.button('Switch to Pro').click();
        await tick();
        assert.match(s.state(), /Busy for a moment/);
        assert.equal(s.button('Your plan').disabled, true, 'your own plan stays off after a failure');
        assert.equal(s.button('Switch to Pro').disabled, false);
    }
    console.log('wallet-membership-retry: a join asked again keeps its key; a failure leaves Your plan off');
})().catch((e) => { console.error(e); process.exit(1); });
