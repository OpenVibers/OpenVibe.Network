'use strict';
/**
 * The Membership sheet asked again after a lost answer. Network gives up on Billing after its timeout and says 502,
 * but Billing may have charged; Billing charges the same plan again for a new key (it adds a month). So "Join Plus"
 * asked again keeps its key until Billing answers, and only while the membership is as it was when the key was made:
 * once it moved (the lost join landed, a stop or a switch in another tab) a press is a new join with a new key, since
 * Billing answers a known key with the membership as it is and changes nothing. "Welcome" is said only when Billing's
 * answer shows the plan on. The "Your plan" button stays off after a failure.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'wallet', 'membership.js'), 'utf8');
const commonSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'wallet', 'common.js'), 'utf8');
/** The wallet's real account() (common.js) over a token the test sets: the token's subject, as a page reads it. */
function accountOf(token) {
    const store = { getItem: (k) => (k === 'ov_token' ? token() : null) };
    const window = { location: { origin: 'https://openvibe.network' }, atob };
    vm.runInNewContext(commonSource, { window, localStorage: store, document: { cookie: '' }, atob, URL });
    return window.OVWallet.account;
}
const tick = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const PLANS = [{ plan: 'plus', price_cents: 500, vibes: 5 }, { plan: 'pro', price_cents: 1000, vibes: 10 }];

function sheet(answer) {
    const { document, window } = parseHTML('<!doctype html><html><body></body></html>');
    window.HTMLElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    window.HTMLElement.prototype.close = function () { this.removeAttribute('open'); };
    const posts = [];
    let membership = null;
    window.OVWallet = {
        token: () => `h.${Buffer.from(JSON.stringify({ sub: 'usr_a' })).toString('base64url')}.s`,
        account: accountOf(() => `h.${Buffer.from(JSON.stringify({ sub: 'usr_a' })).toString('base64url')}.s`),
        api: async (url, options = {}) => {
            if (options.method !== 'POST') return { membership, credit_bits: 5000, plans: PLANS };
            posts.push({ url, ...options.body });
            const out = answer(posts.length);
            if (out instanceof Error) throw out;
            // Billing answers with the membership as it now is (ops/memberships.js present()).
            if (options.body.plan) membership = { plan: options.body.plan, status: 'active', period_end: '2027-01-22T00:00:00Z' };
            return { ...out, membership };
        },
    };
    window.atob = atob;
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

    // A fake Billing like api/me.js + ops/memberships.js: the ledger key is the account's own (me-membership:<sub>:<key>);
    // a known key is replayed with the membership as it is now (no charge, no change, a stopped one stays stopped);
    // the same plan again extends and renews; another plan replaces. One Billing serves every tab of the person.
    // loseNext(true) charges and then loses the answer; loseNext(false) loses it before any charge.
    function billing() {
        const ledger = new Set();
        const members = {};
        const posts = [];
        let lose = null;
        let onPost = null;
        let onRead = null;
        let months = 0;
        const end = () => new Date(Date.UTC(2027, months++, 22)).toISOString();
        const lost = () => Object.assign(new Error('That part of your wallet could not load just now. Try again in a moment.'), { status: 502 });
        const server = {
            members, posts, charges: 0, charged: [], refused: [],
            plans: PLANS.map((p) => ({ ...p })),
            // One account's own price (a promotion on a list, a locked price): { [who]: { [plan]: { price_cents, vibes } } }.
            own: {},
            price(plan, cents, vibes, who) {
                if (who) { server.own[who] = { ...server.own[who], [plan]: { plan, price_cents: cents, vibes } }; return; }
                const p = server.plans.find((x) => x.plan === plan); p.price_cents = cents; p.vibes = vibes;
            },
            plansOf(me) { return server.plans.map((p) => ({ ...p, ...((server.own[me] || {})[p.plan] || {}) })); },
            loseNext(charged = true) { lose = charged; },
            beforeNextPost(fn) { onPost = fn; },
            afterNextRead(fn) { onRead = fn; },
            join(me, plan, k) {
                const lk = `me-membership:${me}:${k}`;
                if (ledger.has(lk)) return { membership: members[me] || null };
                ledger.add(lk);
                server.charges++;
                server.charged.push({ who: me, plan, cents: server.plansOf(me).find((x) => x.plan === plan).price_cents });
                const open = members[me];
                members[me] = open && open.plan === plan ? { ...open, status: 'active', period_end: end() } : { plan, status: 'active', period_end: end() };
                return { membership: members[me] };
            },
            cancel(me) { members[me] = { ...members[me], status: 'cancelled' }; return { membership: members[me] }; },
            async handle(me, url, options = {}) {
                if (options.method !== 'POST') {
                    const out = { membership: members[me] || null, credit_bits: 5000, plans: server.plansOf(me) };
                    if (onRead) { const f = onRead; onRead = null; f(); }
                    return out;
                }
                if (onPost) { const f = onPost; onPost = null; f(); }
                posts.push({ url, who: me, ...options.body });
                if (url.endsWith('/cancel')) return server.cancel(me);
                if (!url.endsWith('/cancel') && options.body.plan) {
                    // Billing prices the join again when it charges and, inside that transaction, refuses a price or
                    // Vibes above the limits the join carries (the contract Network sends a join on: routes.js
                    // JOIN_LIMITS); the refusal says that account's price.
                    const at = server.plansOf(me).find((x) => x.plan === options.body.plan);
                    if (at.price_cents > options.body.max_price_cents || Math.round(at.vibes * 100) > Math.round(options.body.max_vibes * 100)) {
                        server.refused.push({ who: me, ...options.body });
                        throw Object.assign(new Error(`The price of this plan is now $${at.price_cents / 100} a month (${at.vibes} Vibes). Nothing was charged.`), { status: 409 });
                    }
                }
                const l = lose; lose = null;
                if (l === false) throw lost();
                const out = server.join(me, options.body.plan, options.body.idempotency_key);
                if (l === true) throw lost();
                return out;
            },
        };
        return server;
    }
    /** One wallet tab on a Billing, signed in as `sub`. */
    function tab(server, sub = 'usr_a') {
        let tokenNow = jwt(sub, 1);
        const who = () => JSON.parse(Buffer.from(tokenNow.split('.')[1], 'base64url').toString()).sub;
        const page = parseHTML('<!doctype html><html><body></body></html>');
        const { document } = page;
        page.window.HTMLElement.prototype.showModal = function () { this.setAttribute('open', ''); };
        page.window.HTMLElement.prototype.close = function () { this.removeAttribute('open'); };
        // A dialog's `open` as a browser has it (linkedom has none): whether it is shown.
        Object.defineProperty(page.window.HTMLElement.prototype, 'open', { configurable: true, get() { return this.hasAttribute('open'); } });
        // linkedom keeps a window's own properties in one place for every document, so each tab has its own window.
        const listeners = {};
        const window = {
            atob, OVWallet: { token: () => tokenNow, account: accountOf(() => tokenNow), api: async (url, options) => server.handle(who(), url, options) },
            addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        };
        vm.runInNewContext(source, { window, document, Intl, Date, Math, Number, String, atob });
        const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent === text);
        const open = async () => { window.OVWalletMembership.close(); window.OVWalletMembership.open(); await tick(); };
        const press = async (text) => { const b = button(text); assert.ok(b, `a "${text}" button`); b.click(); await tick(); };
        return {
            window, document, button, open, press, reopen: open,
            signIn(s, n) { tokenNow = jwt(s, n); },
            // Another tab wrote the shared token: the browser tells this one with a storage event.
            async storage() { for (const fn of listeners.storage || []) fn({ key: 'ov_token' }); await tick(); },
            state: () => document.querySelector('#w-member-state').textContent,
        };
    }
    /** The sheet's own × (build(): aria-label Close). */
    function closeButton(t) { return t.document.querySelector('#w-member-sheet button[aria-label="Close"]'); }
    function jwt(sub, n) { return `h.${Buffer.from(JSON.stringify({ sub, iat: n })).toString('base64url')}.s${n}`; }

    // A lost Plus join that Billing did charge, then a switch to Pro, then Plus again: that last press is a new join.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.loseNext();
        await t.press('Join Plus');
        await t.reopen();
        assert.equal(t.button('Your plan').disabled, true, 'the lost join did land');
        await t.press('Switch to Pro');
        assert.equal(b.members.usr_a.plan, 'pro');
        await t.press('Switch to Plus');
        assert.notEqual(b.posts[2].idempotency_key, b.posts[0].idempotency_key, 'Plus again after Pro is a new ask, not the lost one replayed');
        assert.equal(b.members.usr_a.plan, 'plus', 'the person asked for Plus and the sheet said so: Billing must have made it Plus');
    }

    // A lost Plus join that Billing did charge, then "Stop renewing", then Plus again: that press is a new join too.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.loseNext();
        await t.press('Join Plus');
        await t.reopen();
        await t.press('Stop renewing');
        assert.equal(b.members.usr_a.status, 'cancelled');
        await t.press('Switch to Plus');
        assert.notEqual(b.posts[2].idempotency_key, b.posts[0].idempotency_key, 'Plus after a cancel is a new ask');
        assert.equal(b.members.usr_a.status, 'active', 'Plus asked again after a cancel renews again');
    }

    // The review's case: the lost Plus join did charge; renewal is stopped in a second tab; the first tab is opened
    // again and shows the stopped Plus with "Switch to Plus". That press is a new join: it renews, and only then the
    // sheet says Welcome. The old key would be replayed (the stopped membership, unchanged) under "Welcome to Plus."
    {
        const b = billing();
        const one = tab(b);
        const two = tab(b);
        await one.open();
        b.loseNext();
        await one.press('Join Plus');
        await two.open();
        await two.press('Stop renewing');
        assert.equal(b.members.usr_a.status, 'cancelled');
        await one.reopen();
        await one.press('Switch to Plus');
        const joins = b.posts.filter((x) => x.plan);
        assert.equal(joins.length, 2);
        assert.notEqual(joins[1].idempotency_key, joins[0].idempotency_key, 'the key from before the stop is not sent again');
        assert.equal(b.members.usr_a.status, 'active', 'Plus pressed after the stop renews again');
        assert.equal(one.state(), 'Welcome to Plus.');
        assert.equal(b.charges, 2, 'the lost join and the rejoin: two months, each charged once');
    }

    // The same, but the first tab is not reopened: it still shows "Join Plus" from before. Pressing it reads the
    // membership first, sees it moved since the key was made, shows where it stands and charges nothing; the next
    // press is a new join.
    {
        const b = billing();
        const one = tab(b);
        const two = tab(b);
        await one.open();
        b.loseNext();
        await one.press('Join Plus');
        await two.open();
        await two.press('Stop renewing');
        await one.press('Join Plus');
        assert.equal(b.posts.filter((x) => x.plan).length, 1, 'nothing is sent with a key made before the membership moved');
        assert.doesNotMatch(one.state(), /Welcome/);
        assert.match(one.state(), /changed since you last asked/);
        assert.equal(b.members.usr_a.status, 'cancelled');
        await one.press('Switch to Plus');
        const joins = b.posts.filter((x) => x.plan);
        assert.notEqual(joins[1].idempotency_key, joins[0].idempotency_key);
        assert.equal(b.members.usr_a.status, 'active');
        assert.equal(one.state(), 'Welcome to Plus.');
    }

    // A lost join already on: pressed again it says so and sends nothing (Billing would add a month for a new key).
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.loseNext();
        await t.press('Join Plus');
        await t.press('Join Plus');
        assert.equal(b.posts.length, 1);
        assert.equal(b.charges, 1);
        assert.equal(t.state(), 'You are on Plus. Nothing more was charged.');
        assert.equal(t.button('Your plan').disabled, true);
    }

    // Success is confirmed from Billing's answer: the lost join lands late and is stopped elsewhere between the read and
    // the ask again, so the kept key is replayed with the stopped membership. The sheet does not say Welcome, the key is
    // spent, and the next press is a new join that does renew.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.loseNext(false);
        await t.press('Join Plus');
        const first = b.posts[0].idempotency_key;
        b.beforeNextPost(() => { b.join('usr_a', 'plus', first); b.cancel('usr_a'); });
        await t.press('Join Plus');
        assert.equal(b.posts[1].idempotency_key, first, 'asked again from the same state: the same key');
        assert.doesNotMatch(t.state(), /Welcome/, 'a replay answering with a stopped membership is not a welcome');
        assert.match(t.state(), /did not start/);
        assert.equal(b.members.usr_a.status, 'cancelled');
        await t.press('Switch to Plus');
        assert.notEqual(b.posts[2].idempotency_key, first, 'the answered key is spent');
        assert.equal(b.members.usr_a.status, 'active');
        assert.equal(t.state(), 'Welcome to Plus.');
    }

    // The key belongs to the account that asked: a lost join for one account is never another account's key. A
    // refreshed token for the same account keeps the key.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.loseNext(false);
        await t.press('Join Plus');
        t.signIn('usr_a', 2);
        await t.press('Join Plus');
        assert.equal(b.posts[1].idempotency_key, b.posts[0].idempotency_key, 'the same account with a refreshed token asks again with the same key');
        assert.equal(t.state(), 'Welcome to Plus.');

        const c = billing();
        const u = tab(c);
        await u.open();
        c.loseNext();
        await u.press('Join Plus');
        u.signIn('usr_b', 3);
        // The sheet was read for usr_a: that press shows usr_b's own membership and sends nothing.
        await u.press('Join Plus');
        assert.equal(c.posts.length, 1, "a press on the first account's sheet sends nothing for the account signed in now");
        assert.match(u.state(), /another account/);
        // A fresh press on usr_b's own sheet is usr_b's own join.
        await u.press('Join Plus');
        assert.equal(c.posts[1].who, 'usr_b');
        assert.notEqual(c.posts[1].idempotency_key, c.posts[0].idempotency_key, 'another account gets its own key');
        assert.equal(c.members.usr_b && c.members.usr_b.plan, 'plus', 'the sheet said Welcome to Plus: the other account must be on Plus');

        // Back to the first account, whose lost join never reached Billing: it is still asked with its own key.
        const d = billing();
        const v = tab(d);
        await v.open();
        d.loseNext(false);
        await v.press('Join Plus');
        v.signIn('usr_b', 4);
        await v.press('Join Pro');
        assert.equal(d.posts.length, 1, "usr_a's sheet sends nothing for usr_b");
        await v.press('Join Pro');
        assert.equal(d.members.usr_b.plan, 'pro');
        v.signIn('usr_a', 5);
        // The sheet still shows the other account's Pro: that press shows this account's own state and sends nothing.
        await v.press('Switch to Plus');
        assert.equal(d.posts.length, 2, 'a press on a sheet showing another membership sends nothing');
        await v.press('Join Plus');
        assert.equal(d.posts[2].who, 'usr_a');
        assert.equal(d.posts[2].idempotency_key, d.posts[0].idempotency_key, "the first account's lost join keeps its key across another account's join");
        assert.equal(d.members.usr_a.plan, 'plus');
    }
    // A lost Plus join that Billing did charge, then "Join Pro" on the same sheet (it still shows no membership): Billing
    // would end the paid Plus month at once and charge Pro. The sheet shows Plus is on and sends nothing.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.loseNext();
        await t.press('Join Plus');
        await t.press('Join Pro');
        assert.equal(b.posts.length, 1, 'nothing is sent from a sheet that no longer shows the membership as it is');
        assert.equal(b.charges, 1, 'the lost Plus month is not ended and replaced by a Pro charge');
        assert.equal(b.members.usr_a.plan, 'plus');
        assert.match(t.state(), /changed since you last asked/);
        assert.equal(t.button('Your plan').disabled, true, 'the sheet now shows Plus');
        await t.press('Switch to Pro');
        assert.equal(b.members.usr_a.plan, 'pro', 'pressed again from what the sheet shows, it switches');
    }

    // Another account is signed in (another tab) while the press reads the membership: the read was this account's, so
    // nothing goes out with the other account's token. Here the other account is already on Plus, and Billing would
    // add a month to it.
    {
        const b = billing();
        b.join('usr_b', 'plus', 'earlier');
        const t = tab(b);
        await t.open();
        b.afterNextRead(() => t.signIn('usr_b', 2));
        await t.press('Join Plus');
        assert.equal(b.posts.length, 0, 'nothing is sent for an account the press did not read');
        assert.equal(b.charges, 1);
        assert.match(t.state(), /another account/);
        assert.equal(t.button('Your plan').disabled, true, "the sheet now shows the signed-in account's Plus");
    }

    // The review's case (12-22, point 2): A's sheet is open with a lost join; B is signed in from another tab (the token
    // is shared); both have no membership, so A's sheet and B's look alike. "Join Plus" on A's sheet must not charge B:
    // it shows B's own sheet and sends nothing; B's own fresh press is B's join with B's own key.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.loseNext(false);
        await t.press('Join Plus');
        t.signIn('usr_b', 2);
        await t.press('Join Plus');
        assert.equal(b.posts.length, 1, "nothing is sent for B from the sheet read for A");
        assert.equal(b.members.usr_b, undefined, 'B was not charged');
        assert.match(t.state(), /another account/);
        await t.press('Join Plus');
        assert.equal(b.posts[1].who, 'usr_b');
        assert.notEqual(b.posts[1].idempotency_key, b.posts[0].idempotency_key, "B's join is not A's lost key");
        assert.equal(t.state(), 'Welcome to Plus.');
    }

    // The same without any lost join: A's sheet, B signed in, one press sends nothing.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        t.signIn('usr_b', 2);
        await t.press('Join Pro');
        assert.equal(b.posts.length, 0);
        assert.equal(b.charges, 0);
    }

    // The twin path: "Stop renewing" on A's sheet after B is signed in elsewhere stops nothing of B's.
    {
        const b = billing();
        b.join('usr_a', 'plus', 'a1');
        b.join('usr_b', 'plus', 'b1');
        const t = tab(b);
        await t.open();
        t.signIn('usr_b', 2);
        await t.press('Stop renewing');
        assert.equal(b.posts.length, 0, "A's Stop sends nothing for B");
        assert.equal(b.members.usr_b.status, 'active');
        assert.match(t.state(), /another account/);
        await t.press('Stop renewing');
        assert.equal(b.members.usr_b.status, 'cancelled', "B's own fresh press stops B's");
        assert.equal(b.members.usr_a.status, 'active');
    }

    // B is signed in while the sheet's own read is out: that read is dropped and the sheet is read again for B, so
    // the first press is B's own join from B's own sheet.
    {
        const b = billing();
        const t = tab(b);
        b.afterNextRead(() => t.signIn('usr_b', 2));
        await t.open();
        await t.press('Join Plus');
        assert.equal(b.posts.length, 1);
        assert.equal(b.posts[0].who, 'usr_b');
        assert.equal(b.members.usr_b.plan, 'plus');
        assert.equal(t.state(), 'Welcome to Plus.');
    }

    // The review's point 2 (12-23): A is on Pro, B has no membership. B is signed in while A's first read is out. A's
    // Pro and its renewal date must never be shown to B: the read is dropped and B's own membership is shown.
    {
        const b = billing();
        b.join('usr_a', 'pro', 'a1');
        const t = tab(b);
        let reads = 0;
        const handle = b.handle;
        b.handle = async (me, url, options = {}) => { if (options.method !== 'POST') reads++; return handle(me, url, options); };
        b.afterNextRead(() => t.signIn('usr_b', 2));
        await t.open();
        assert.equal(reads, 2, "A's answer is dropped and the membership is read again for B");
        const now = t.document.querySelector('#w-member-now').textContent;
        assert.doesNotMatch(now, /Pro|renews|ends/, "A's plan and renewal date are not shown while B is signed in");
        assert.equal(t.button('Stop renewing'), undefined, "no Stop for A's membership on B's sheet");
        assert.ok(t.button('Join Plus') && t.button('Join Pro'), "B's own sheet: no membership, both plans to join");
        assert.equal(t.state(), '');
    }

    // The same after an answered ask: B is signed in while the read after A's join is out. A's new Plus is not shown.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.beforeNextPost(() => b.afterNextRead(() => t.signIn('usr_b', 2)));
        await t.press('Join Plus');
        assert.equal(b.members.usr_a.plan, 'plus');
        assert.doesNotMatch(t.document.querySelector('#w-member-now').textContent, /Plus|renews/, "A's Plus is not shown to B");
        assert.ok(t.button('Join Plus'), "B's own sheet");
        assert.match(t.state(), /signed in to another account now/);
    }

    // An account that keeps changing while it is read: nothing of any account is shown.
    {
        const b = billing();
        b.join('usr_a', 'pro', 'a1');
        const t = tab(b);
        let n = 1;
        const handle = b.handle;
        b.handle = async (me, url, options = {}) => { const out = await handle(me, url, options); t.signIn(n % 2 ? 'usr_b' : 'usr_a', ++n); return out; };
        await t.open();
        assert.equal(t.document.querySelector('#w-member-now').textContent, '');
        assert.equal(t.document.querySelectorAll('.w-plan').length, 0);
        assert.match(t.state(), /account changed while this was loading/);
    }

    // The review's point 3: the sheet shows Plus at $5; the promotion ends while it is open and Plus is $7 now. The press
    // shows $7 and charges nothing; pressed again on $7, it charges $7.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        assert.ok(t.button('Join Plus'));
        b.price('plus', 700, 7);
        await t.press('Join Plus');
        assert.equal(b.posts.length, 0, 'nothing is charged at a price the sheet did not show');
        assert.match(t.state(), /price of Plus changed to \$7 a month \(7 Vibes\)/);
        assert.match(t.document.querySelector('.w-plan .w-plan-price').textContent, /^\$7 a month/, 'the sheet shows the new price');
        await t.press('Join Plus');
        assert.deepEqual(b.charged, [{ who: 'usr_a', plan: 'plus', cents: 700 }], 'the charge is the price the person pressed on');
        assert.equal(t.state(), 'Welcome to Plus.');
    }

    // The same for the Vibes a plan takes (the rate moved) and for a switch: a changed offer is shown, never charged.
    {
        const b = billing();
        b.join('usr_a', 'plus', 'a1');
        const t = tab(b);
        await t.open();
        b.price('pro', 1000, 12);
        await t.press('Switch to Pro');
        assert.equal(b.posts.length, 0);
        assert.equal(b.members.usr_a.plan, 'plus');
        assert.match(t.state(), /price of Pro changed to \$10 a month \(12 Vibes\)/);
    }

    // A lost join, then the price goes up: the press shows the new price; pressed again it is the same ask (the same
    // key), so a lost join still in flight at Billing and this one are one charge, never two.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.loseNext(false);
        await t.press('Join Plus');
        b.price('plus', 700, 7);
        await t.press('Join Plus');
        assert.equal(b.posts.length, 1);
        await t.press('Join Plus');
        assert.equal(b.posts[1].idempotency_key, b.posts[0].idempotency_key);
        assert.equal(b.charges, 1);
    }

    // The review's point 3 (12-23): the sheet and the read before the ask both say Plus is $5; the promotion ends
    // between that read and the join. The ask carries the $5 (5 Vibes) the person approved; Billing prices the join at
    // $7 when it charges and refuses it against those limits, nothing is debited, and the sheet shows $7 for a new
    // press.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.beforeNextPost(() => b.price('plus', 700, 7));
        await t.press('Join Plus');
        assert.equal(b.posts.length, 1);
        assert.equal(b.posts[0].max_price_cents, 500, 'the join carries the price the person approved');
        assert.equal(b.posts[0].max_vibes, 5, 'and the Vibes it takes');
        assert.deepEqual(b.charged, [], 'nothing is debited above the approved price');
        assert.equal(b.refused.length, 1, 'Billing refused the join against the approved limits');
        assert.match(t.state(), /Nothing was charged/);
        assert.match(t.document.querySelector('.w-plan .w-plan-price').textContent, /^\$7 a month/, 'the sheet now shows $7');
        await t.press('Join Plus');
        assert.equal(b.posts[1].max_price_cents, 700);
        assert.deepEqual(b.charged, [{ who: 'usr_a', plan: 'plus', cents: 700 }], 'pressed again on $7, $7 is charged');
        assert.equal(t.state(), 'Welcome to Plus.');
    }

    // The review's point 2 (12-23): A is on Pro and has the sheet open; B is signed in from another tab. Reopened (or
    // told by the browser that the account changed) the sheet must not show A's Pro and renewal date while B's read is
    // out: it is empty until B's own membership is read.
    for (const how of ['reopen', 'storage']) {
        const b = billing();
        b.join('usr_a', 'pro', 'a1');
        const t = tab(b);
        await t.open();
        assert.match(t.document.querySelector('#w-member-now').textContent, /Pro/, "A's own sheet shows A's Pro");
        // B's read is held until the test lets it go, so what is on screen meanwhile is seen.
        let release;
        const held = new Promise((r) => { release = r; });
        const handle = b.handle;
        let during = null;
        b.handle = async (me, url, options = {}) => {
            if (options.method !== 'POST' && me === 'usr_b' && during == null) {
                during = { now: t.document.querySelector('#w-member-now').textContent, plans: t.document.querySelectorAll('.w-plan').length, stop: Boolean(t.button('Stop renewing')) };
                await held;
            }
            return handle(me, url, options);
        };
        t.signIn('usr_b', 2);
        if (how === 'reopen') { t.window.OVWalletMembership.close(); t.window.OVWalletMembership.open(); await tick(); } else await t.storage();
        assert.ok(during, `${how}: B's membership is read`);
        assert.equal(during.now, '', `${how}: A's Pro and renewal date are not shown while B's read is out`);
        assert.equal(during.plans, 0, `${how}: none of A's buttons are left`);
        assert.equal(during.stop, false, `${how}: no Stop for A's membership`);
        release();
        await tick();
        assert.doesNotMatch(t.document.querySelector('#w-member-now').textContent, /Pro|Renews|renews/, `${how}: B's own sheet`);
        assert.ok(t.button('Join Plus') && t.button('Join Pro'), `${how}: B has no membership: both plans to join`);
    }

    // The review's point 3 (12-23, the regression): A presses Join Plus at A's own $5; A's price rises to $7 and B is
    // signed in (another tab) before Billing refuses A's join with A's $7. The sheet shows B's own membership, and A's
    // refusal and A's price are not said on it.
    {
        const b = billing();
        b.price('plus', 500, 5, 'usr_a');
        b.price('plus', 900, 9);
        const t = tab(b);
        await t.open();
        assert.match(t.document.querySelector('.w-plan .w-plan-price').textContent, /^\$5 a month/, "A's own price");
        b.beforeNextPost(() => { b.price('plus', 700, 7, 'usr_a'); t.signIn('usr_b', 2); });
        await t.press('Join Plus');
        assert.equal(b.refused.length, 1, "Billing refused A's join");
        assert.equal(b.refused[0].who, 'usr_a');
        assert.deepEqual(b.charged, []);
        assert.doesNotMatch(t.state(), /\$7|7 Vibes|price/, "A's refusal and A's price are not said on B's sheet");
        assert.match(t.state(), /signed in to another account now/);
        assert.match(t.document.querySelector('.w-plan .w-plan-price').textContent, /^\$9 a month/, "the sheet is B's own, at B's price");
        assert.doesNotMatch(t.document.body.textContent, /\$7|\$5 a month/, "nothing of A's price is left on the sheet");
        // The review's point 3 (12-23, second round): that early return still turns the sheet's × back on, so B can close it.
        assert.equal(closeButton(t).disabled, false, "B can close the sheet with × after A's late refusal");
        closeButton(t).click();
        assert.equal(t.document.querySelector('#w-member-sheet').open, false, '× closes it');
    }

    // The twin path, "Stop renewing": A's stop fails with A's own words after B is signed in; they are not said to B.
    {
        const b = billing();
        b.join('usr_a', 'plus', 'a1');
        b.join('usr_b', 'pro', 'b1');
        const t = tab(b);
        await t.open();
        const handle = b.handle;
        b.handle = async (me, url, options = {}) => {
            if (options.method === 'POST' && url.endsWith('/cancel')) {
                t.signIn('usr_b', 2);
                throw Object.assign(new Error('Your Plus renews Jan 22: it could not be stopped just now.'), { status: 409 });
            }
            return handle(me, url, options);
        };
        await t.press('Stop renewing');
        assert.doesNotMatch(t.state(), /Plus renews|could not be stopped/, "A's failure is not said on B's sheet");
        assert.match(t.state(), /signed in to another account now/);
        assert.match(t.document.querySelector('#w-member-now').textContent, /^Pro/, "B's own membership");
        assert.equal(closeButton(t).disabled, false, "B can close the sheet with × after A's failed stop");
    }

    // Every other way an ask ends turns × back on too: a join that went through, a refusal for the same account, and a
    // press on a sheet read for another account (nothing sent).
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        await t.press('Join Plus');
        assert.equal(t.state(), 'Welcome to Plus.');
        assert.equal(closeButton(t).disabled, false, 'after a join that went through');
        b.beforeNextPost(() => b.price('pro', 1200, 12));
        await t.press('Switch to Pro');
        assert.match(t.state(), /now \$12 a month/);
        assert.equal(closeButton(t).disabled, false, 'after a refused switch');
        t.signIn('usr_b', 2);
        await t.press('Stop renewing');
        assert.deepEqual(b.posts.filter((p) => p.who === 'usr_b'), [], "nothing is sent for A's sheet pressed as B");
        assert.equal(closeButton(t).disabled, false, "after a press on another account's sheet");
    }

    // The same refusal with no change of account still says its own words to the account that pressed.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        b.beforeNextPost(() => b.price('plus', 700, 7));
        await t.press('Join Plus');
        assert.match(t.state(), /now \$7 a month \(7 Vibes\)\. Nothing was charged\./);
    }

    // Joining is paused (Network's 503 wallet.membership_join_closed: Billing does not yet hold a join to the approved
    // price): the sheet says why, not only "could not load", and nothing is charged.
    {
        const b = billing();
        const t = tab(b);
        await t.open();
        const handle = b.handle;
        b.handle = async (me, url, options = {}) => {
            if (options.method === 'POST' && options.body && options.body.plan) {
                const detail = 'Joining a membership from the wallet is paused until Billing holds each join to the price you approved. Nothing was charged.';
                throw Object.assign(new Error('That part of your wallet could not load just now. Try again in a moment.'),
                    { status: 503, code: 'wallet.membership_join_closed', body: { error: 'wallet.membership_join_closed', detail } });
            }
            return handle(me, url, options);
        };
        await t.press('Join Plus');
        assert.match(t.state(), /paused until Billing holds each join to the price you approved\. Nothing was charged\./);
        assert.deepEqual(b.charged, []);
    }

    console.log('wallet-membership-retry: a join asked again keeps its key only from the state it was made from; Welcome only when Billing shows the plan on; another account gets its own key');
})().catch((e) => { console.error(e); process.exit(1); });
