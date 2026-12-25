'use strict';
/**
 * The wallet's Membership card (public/js/wallet/page.js) shows one account's plan, never another's. Two accounts on
 * one browser share the token (another tab signs in to another account): A is on Pro, B has no membership. The card
 * that showed A's "Pro · Renews Jan 22" must not keep it for B, whether B's read finds no membership, fails, or is
 * still out; a read that went out for A and answers after B was signed in is dropped. The review's point 2 (12-23).
 *
 * The same for the page's money (the review's point 4, 12-23): A's Vibes, activity and open money sheets are gone the
 * moment B is signed in, and a wallet read that went out for A is never painted for B.
 *
 * The real wallet.html and wallet scripts run in linkedom; only fetch (Network's API) and localStorage are the test's.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'wallet.html'), 'utf8');
const script = (f) => fs.readFileSync(path.join(ROOT, 'public', 'js', 'wallet', f), 'utf8');
const tick = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const jwt = (sub, n) => `h.${Buffer.from(JSON.stringify({ sub, iat: n })).toString('base64url')}.s${n}`;
const PRO = { plan: 'pro', status: 'active', period_end: '2027-01-22T12:00:00Z' };

/**
 * A wallet page signed in as A; `members` is each account's membership as Billing has it, `money` each account's
 * wallet (Network's /api/wallet answer). Each wallet read is held too, until the test answers it.
 */
async function wallet(members, money = {}) {
    const dom = parseHTML(html);
    const { document } = dom;
    // A dialog as a browser has it (linkedom has none): shown or not.
    dom.window.HTMLElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    dom.window.HTMLElement.prototype.close = function () { this.removeAttribute('open'); };
    Object.defineProperty(dom.window.HTMLElement.prototype, 'open', { configurable: true, get() { return this.hasAttribute('open'); } });
    const store = { ov_token: jwt('usr_a', 1) };
    const listeners = {};
    // The page's window: what the wallet scripts use of it (linkedom keeps one window for every document).
    const window = {
        document, atob,
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        location: { origin: 'https://openvibe.network', pathname: '/wallet', search: '', replace() {}, assign() {} },
        OVWalletMoney: require('../public/js/wallet/money.js'),
    };
    // Each membership read is held until the test answers it, so what the card shows meanwhile is seen.
    const reads = [];
    const wallets = [];
    const fetch = async (url, options = {}) => {
        const p = new URL(url).pathname;
        const sub = JSON.parse(Buffer.from(String(options.headers.authorization).split('.')[1], 'base64url').toString()).sub;
        const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
        if (p === '/api/auth/me') return answer(200, { user: { id: 1, username: sub } });
        if (p === '/api/wallet/membership') {
            return new Promise((resolve) => reads.push({
                who: sub,
                answer: () => resolve(answer(200, { membership: members[sub] || null, plans: [] })),
                fail: () => resolve(answer(502, { error: 'billing.unavailable' })),
            }));
        }
        if (p === '/api/wallet') {
            return new Promise((resolve) => wallets.push({
                who: sub,
                answer: () => resolve(answer(200, money[sub])),
                fail: () => resolve(answer(502, { error: 'billing.unavailable' })),
            }));
        }
        return answer(404, { error: 'not_found' });
    };
    window.fetch = fetch;
    // A timer the page plans is kept, never run on a clock: the test runs the planned ones when it says so.
    const timers = new Map();
    let timerId = 0;
    const ctx = vm.createContext({
        window, document, fetch, atob, URL, Intl, Date, Math, Number, String, JSON, BigInt, AbortSignal, console,
        // A retry the page plans is noted, never run by itself: no test waits on a clock.
        setTimeout: (fn) => { timers.set(++timerId, fn); return timerId; }, clearTimeout: (id) => { timers.delete(id); },
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    });
    for (const f of ['common.js', 'sheets.js', 'membership.js', 'page.js']) vm.runInContext(script(f), ctx, { filename: f });
    await tick();
    const card = () => `${document.getElementById('w-member-amount').textContent} · ${document.getElementById('w-member-line').textContent} · ${document.getElementById('w-member-open').textContent}`;
    return {
        reads, wallets, card, document,
        async answerWallet(i = wallets.length - 1) { wallets[i].answer(); await tick(); },
        async failWallet(i = wallets.length - 1) { wallets[i].fail(); await tick(); },
        /** The time the page waits before its planned retries has passed: they run now. */
        async timePasses() { const due = [...timers.values()]; timers.clear(); for (const fn of due) fn(); await tick(); },
        /** Another tab signs in to `sub`: the shared token changes and the browser says so with a storage event. */
        async signIn(sub, n) { store.ov_token = jwt(sub, n); for (const fn of listeners.storage || []) fn({ key: 'ov_token' }); await tick(); },
        /** The same change seen only when the person comes back to this tab. */
        async signInQuietly(sub, n) { store.ov_token = jwt(sub, n); },
        async focus() { for (const fn of listeners.focus || []) fn({}); await tick(); },
        async answer(i = reads.length - 1) { reads[i].answer(); await tick(); },
        async fail(i = reads.length - 1) { reads[i].fail(); await tick(); },
    };
}

const OFFER = /^Not a member · Plus \$5 or Pro \$10 a month.* · See plans$/;

(async () => {
    // A's card shows A's Pro. B is signed in: at once the card shows no plan while B is read, and B's own read (no
    // membership) leaves the offer, never A's "Pro · Renews Jan 22".
    {
        const w = await wallet({ usr_a: PRO });
        assert.equal(w.reads.length, 1);
        assert.equal(w.reads[0].who, 'usr_a');
        await w.answer(0);
        assert.match(w.card(), /^Pro · Renews Jan 22 · Manage$/, "A's own card");
        await w.signIn('usr_b', 2);
        assert.equal(w.reads.length, 2, 'the card reads the account signed in now');
        assert.equal(w.reads[1].who, 'usr_b');
        assert.match(w.card(), OFFER, "while B's read is out, A's plan is not on the card");
        await w.answer(1);
        assert.match(w.card(), OFFER, "B has no membership: the card offers the plans, not A's Pro");
    }

    // The same read failing for B: the card keeps nobody's plan but B's own (here none).
    {
        const w = await wallet({ usr_a: PRO });
        await w.answer(0);
        await w.signIn('usr_b', 2);
        await w.fail(1);
        assert.match(w.card(), OFFER, "a failed read for B does not leave A's Pro");
    }

    // A tab that missed the storage event learns of B when the person comes back to it.
    {
        const w = await wallet({ usr_a: PRO });
        await w.answer(0);
        await w.signInQuietly('usr_b', 2);
        await w.focus();
        assert.match(w.card(), OFFER);
        assert.equal(w.reads[1].who, 'usr_b');
        await w.answer(1);
        assert.match(w.card(), OFFER);
    }

    // A's read is out when B is signed in: A's answer is dropped (it is not painted for B), and B's own read is shown.
    {
        const w = await wallet({ usr_a: PRO });
        await w.signInQuietly('usr_b', 2);
        await w.answer(0);
        assert.match(w.card(), OFFER, "A's Pro, answered after B was signed in, is not shown");
        assert.equal(w.reads.length, 2, 'read again for B');
        assert.equal(w.reads[1].who, 'usr_b');
        await w.answer(1);
        assert.match(w.card(), OFFER);
    }

    // Two reads out for the same card: the later one wins, an earlier answer arriving last does not paint over it.
    {
        const members = { usr_a: PRO, usr_b: null };
        const w = await wallet(members);
        await w.answer(0);
        await w.signIn('usr_b', 2);
        await w.signIn('usr_a', 3);
        assert.equal(w.reads.length, 3);
        assert.equal(w.reads[2].who, 'usr_a');
        await w.answer(2);
        assert.match(w.card(), /^Pro · Renews Jan 22 · Manage$/, "A is signed in again: A's own Pro");
        await w.answer(1);
        assert.match(w.card(), /^Pro · Renews Jan 22 · Manage$/, "B's late answer does not paint over A's card");
    }

    // A refreshed token for the same account is the same account: the card keeps its plan and reads nothing more.
    {
        const w = await wallet({ usr_a: PRO });
        await w.answer(0);
        await w.signIn('usr_a', 9);
        assert.equal(w.reads.length, 1);
        assert.match(w.card(), /^Pro · Renews Jan 22 · Manage$/);
    }

    // The review's point 4 (12-23): the page's own money is one account's too. A's Vibes and activity are on the page;
    // B is signed in (a storage event, or the person comes back to the tab): at once nothing of A's is left, the
    // money sheet that shows A's Balance is closed, and B's own wallet is read and shown.
    const MONEY = {
        usr_a: { state: { balance: 'closed', vibes: 'open' }, vibes: { credit: 123456, scale: 2, bits_per_usd: 100 }, opencoins: 77, balance: null, projects: [],
            activity: [{ id: 'txn_a', at: '2026-12-20T10:00:00.000Z', kind: 'vibes', label: 'Tip to carol_private', amount: -500 }] },
        usr_b: { state: { balance: 'closed', vibes: 'open' }, vibes: { credit: 250, scale: 2, bits_per_usd: 100 }, opencoins: 3, balance: null, projects: [],
            activity: [{ id: 'txn_b', at: '2026-12-21T10:00:00.000Z', kind: 'vibes', label: 'Bought Vibes', amount: 250 }] },
    };
    const A_SEEN = /1,234\.56|Tip to carol_private|\$1,234/;
    for (const how of ['storage', 'focus']) {
        const w = await wallet({ usr_a: PRO }, MONEY);
        assert.equal(w.wallets.length, 1);
        assert.equal(w.wallets[0].who, 'usr_a');
        await w.answerWallet(0);
        assert.match(w.document.getElementById('w-vibes-amount').textContent, /1,234\.56/, "A's own Vibes");
        assert.match(w.document.getElementById('w-activity').textContent, /Tip to carol_private/, "A's own activity");
        w.document.getElementById('w-transfer-dialog').showModal();
        if (how === 'storage') await w.signIn('usr_b', 2);
        else { await w.signInQuietly('usr_b', 2); await w.focus(); }
        assert.doesNotMatch(w.document.body.textContent, A_SEEN, `${how}: nothing of A's money is on the page while B's is read`);
        assert.equal(w.document.getElementById('w-vibes-amount').textContent, '—', `${how}: no Vibes shown until B's are read`);
        assert.equal(w.document.getElementById('w-activity').children.length, 0, `${how}: A's activity is gone`);
        assert.equal(w.document.getElementById('w-transfer-dialog').open, false, `${how}: the money sheet with A's Balance is closed`);
        assert.equal(w.wallets.length, 2, `${how}: the wallet is read for B`);
        assert.equal(w.wallets[1].who, 'usr_b');
        await w.answerWallet(1);
        assert.match(w.document.getElementById('w-vibes-amount').textContent, /^2\.50/, `${how}: B's own Vibes`);
        assert.match(w.document.getElementById('w-activity').textContent, /Bought Vibes/, `${how}: B's own activity`);
        assert.doesNotMatch(w.document.body.textContent, A_SEEN);
    }

    // A's wallet read is out when B is signed in (no event yet): A's answer is dropped, never painted for B, and the
    // wallet is read again for B.
    {
        const w = await wallet({ usr_a: PRO }, MONEY);
        await w.signInQuietly('usr_b', 2);
        await w.answerWallet(0);
        assert.doesNotMatch(w.document.body.textContent, A_SEEN, "A's money, answered after B was signed in, is not shown");
        assert.equal(w.wallets.length, 2, 'read again for B');
        assert.equal(w.wallets[1].who, 'usr_b');
        await w.answerWallet(1);
        assert.match(w.document.getElementById('w-vibes-amount').textContent, /^2\.50/);
    }

    // The review's point 4 (12-23, second round): B's wallet read fails every time, so the page shows B's error. C is then
    // signed in (a storage event, or the person comes back to the tab): the page reads C's wallet at once and shows
    // it, instead of leaving C on B's error until a manual retry.
    for (const how of ['storage', 'focus']) {
        const usrC = { state: { balance: 'closed', vibes: 'open' }, vibes: { credit: 4200, scale: 2, bits_per_usd: 100 }, opencoins: 9, balance: null, projects: [],
            activity: [{ id: 'txn_c', at: '2026-12-22T10:00:00.000Z', kind: 'vibes', label: 'Bought more Vibes', amount: 4200 }] };
        const w = await wallet({ usr_a: PRO }, { ...MONEY, usr_c: usrC });
        await w.answerWallet(0);
        await w.signIn('usr_b', 2);
        assert.equal(w.wallets.length, 2);
        assert.equal(w.wallets[1].who, 'usr_b');
        await w.failWallet(1);
        await w.timePasses();
        assert.equal(w.wallets.length, 3, `${how}: B's read is tried again`);
        await w.failWallet(2);
        await w.timePasses();
        assert.equal(w.wallets.length, 4, `${how}: and once more`);
        await w.failWallet(3);
        await w.timePasses();
        assert.equal(w.wallets.length, 4, `${how}: B's retries are spent`);
        assert.match(w.document.getElementById('w-banner').textContent, /couldn't load/, `${how}: B's error is shown`);
        if (how === 'storage') await w.signIn('usr_c', 3);
        else { await w.signInQuietly('usr_c', 3); await w.focus(); }
        assert.equal(w.wallets.length, 5, `${how}: the wallet is read for C at once, not left on B's error`);
        assert.equal(w.wallets[4].who, 'usr_c');
        assert.doesNotMatch(w.document.getElementById('w-banner').textContent, /couldn't load/, `${how}: B's error is not C's`);
        await w.answerWallet(4);
        assert.match(w.document.getElementById('w-vibes-amount').textContent, /^42(\.00)?/, `${how}: C's own Vibes`);
        assert.match(w.document.getElementById('w-activity').textContent, /Bought more Vibes/, `${how}: C's own activity`);
    }

    // The same account with a refreshed token keeps its numbers and reads nothing more.
    {
        const w = await wallet({ usr_a: PRO }, MONEY);
        await w.answerWallet(0);
        await w.signIn('usr_a', 9);
        assert.equal(w.wallets.length, 1);
        assert.match(w.document.getElementById('w-vibes-amount').textContent, /1,234\.56/);
    }

    console.log('wallet-member-card: the card shows one account\'s plan, never another\'s, across a change of account');
})().catch((e) => { console.error(e); process.exit(1); });
