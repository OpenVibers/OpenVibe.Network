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

    // A fake Billing that keeps its keys like ops/memberships.js join(): one table of keys for every account (a known
    // key is replayed: no charge, no change), the membership per account. `lose` charges and then loses the answer.
    function billing() {
        const keys = new Map();
        const members = {};
        let lose = false;
        let tokenNow = jwt('usr_a', 1);
        const who = () => JSON.parse(Buffer.from(tokenNow.split('.')[1], 'base64url').toString()).sub;
        const { document, window } = parseHTML('<!doctype html><html><body></body></html>');
        window.HTMLElement.prototype.showModal = function () { this.setAttribute('open', ''); };
        window.HTMLElement.prototype.close = function () { this.removeAttribute('open'); };
        const posts = [];
        window.OVWallet = {
            token: () => tokenNow,
            api: async (url, options = {}) => {
                const me = who();
                if (options.method !== 'POST') return { membership: members[me] || null, credit_bits: 5000, plans: PLANS };
                posts.push({ url, who: me, ...options.body });
                if (url.endsWith('/cancel')) { members[me].status = 'cancelled'; return { membership: members[me] }; }
                if (keys.has(options.body.idempotency_key)) return { membership: members[me] || null, replay: true };
                keys.set(options.body.idempotency_key, me);
                members[me] = { plan: options.body.plan, status: 'active', period_end: '2027-01-22T00:00:00Z' };
                if (lose) { lose = false; throw Object.assign(new Error('That part of your wallet could not load just now. Try again in a moment.'), { status: 502 }); }
                return { membership: members[me], replay: false };
            },
        };
        vm.runInNewContext(source, { window, document, Intl, Date, Math, Number, String, atob });
        const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent === text);
        const reopen = async () => { window.OVWalletMembership.close(); window.OVWalletMembership.open(); await tick(); };
        return {
            window, posts, members, button, reopen,
            loseNext() { lose = true; },
            signIn(sub, n) { tokenNow = jwt(sub, n); },
            state: () => document.querySelector('#w-member-state').textContent,
        };
    }
    function jwt(sub, n) { return `h.${Buffer.from(JSON.stringify({ sub, iat: n })).toString('base64url')}.s${n}`; }

    // A lost Plus join that Billing did charge, then a switch to Pro, then Plus again: that last press is a new join.
    {
        const b = billing();
        b.window.OVWalletMembership.open();
        await tick();
        b.loseNext();
        b.button('Join Plus').click();
        await tick();
        await b.reopen();
        assert.equal(b.button('Your plan').disabled, true, 'the lost join did land');
        b.button('Switch to Pro').click();
        await tick();
        assert.equal(b.members.usr_a.plan, 'pro');
        b.button('Switch to Plus').click();
        await tick();
        assert.notEqual(b.posts[2].idempotency_key, b.posts[0].idempotency_key, 'Plus again after Pro is a new ask, not the lost one replayed');
        assert.equal(b.members.usr_a.plan, 'plus', 'the person asked for Plus and the sheet said so: Billing must have made it Plus');
    }

    // A lost Plus join that Billing did charge, then "Stop renewing", then Plus again: that press is a new join too.
    {
        const b = billing();
        b.window.OVWalletMembership.open();
        await tick();
        b.loseNext();
        b.button('Join Plus').click();
        await tick();
        await b.reopen();
        b.button('Stop renewing').click();
        await tick();
        assert.equal(b.members.usr_a.status, 'cancelled');
        b.button('Switch to Plus').click();
        await tick();
        assert.notEqual(b.posts[2].idempotency_key, b.posts[0].idempotency_key, 'Plus after a cancel is a new ask');
        assert.equal(b.members.usr_a.status, 'active', 'Plus asked again after a cancel renews again');
    }

    // The key belongs to the account that asked: a lost join for one account is never another account's key (Billing
    // replays any key it knows, whoever sends it). A refreshed token for the same account keeps the key.
    {
        const b = billing();
        b.window.OVWalletMembership.open();
        await tick();
        b.loseNext();
        b.button('Join Plus').click();
        await tick();
        b.signIn('usr_a', 2);
        b.button('Join Plus').click();
        await tick();
        assert.equal(b.posts[1].idempotency_key, b.posts[0].idempotency_key, 'the same account with a refreshed token asks again with the same key');

        const c = billing();
        c.window.OVWalletMembership.open();
        await tick();
        c.loseNext();
        c.button('Join Plus').click();
        await tick();
        c.signIn('usr_b', 3);
        c.button('Join Plus').click();
        await tick();
        assert.equal(c.posts[1].who, 'usr_b');
        assert.notEqual(c.posts[1].idempotency_key, c.posts[0].idempotency_key, 'another account gets its own key');
        assert.equal(c.members.usr_b && c.members.usr_b.plan, 'plus', 'the sheet said Welcome to Plus: the other account must be on Plus');

        // Back to the first account: its lost join is still asked with its own key, so Billing replays it.
        const d = billing();
        d.window.OVWalletMembership.open();
        await tick();
        d.loseNext();
        d.button('Join Plus').click();
        await tick();
        d.signIn('usr_b', 4);
        d.button('Join Pro').click();
        await tick();
        assert.equal(d.members.usr_b.plan, 'pro');
        d.signIn('usr_a', 5);
        d.button('Switch to Plus').click();
        await tick();
        assert.equal(d.posts[2].who, 'usr_a');
        assert.equal(d.posts[2].idempotency_key, d.posts[0].idempotency_key, "the first account's lost join keeps its key across another account's join");
    }
    console.log('wallet-membership-retry: a join asked again keeps its key; a failure leaves Your plan off; a new ask or another account gets a new key');
})().catch((e) => { console.error(e); process.exit(1); });
