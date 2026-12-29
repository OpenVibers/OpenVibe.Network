'use strict';
/**
 * Move money (public/js/wallet/page.js) keeps its key for each account and project until a move under it is known to be
 * made. A move whose answer never came is sent again with the same key, also after the dialog is closed and opened
 * again, so Billing replays it and nothing moves twice. Once a move is known to be made (its answer, or Billing saying
 * the key went through already), the next move gets a new key. Another project, or another account, has its own key.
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
const P1 = 'prj_01JAB2C3D4E5F6G7H8J9K0MNP1';
const P2 = 'prj_01JAB2C3D4E5F6G7H8J9K0MNP2';
const WALLET = {
    state: { balance: 'open', vibes: 'open' }, vibes: { credit: 1000, scale: 2, bits_per_usd: 100 }, opencoins: 0,
    balance: { personal: { balance_nano_usd: '50000000000', available_nano_usd: '50000000000' } },
    projects: [
        { id: P1, name: 'Alpha', url: 'https://openvibe.services/p/1', balance_nano_usd: '0', available_nano_usd: '0' },
        { id: P2, name: 'Beta', url: 'https://openvibe.services/p/2', balance_nano_usd: '0', available_nano_usd: '0' },
    ],
    activity: [],
};

/** A wallet page signed in as usr_a. `answers` says, in order, how each transfer is answered: a status and a body. */
async function wallet(answers) {
    const dom = parseHTML(html);
    const { document } = dom;
    dom.window.HTMLElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    dom.window.HTMLElement.prototype.close = function () { this.removeAttribute('open'); };
    Object.defineProperty(dom.window.HTMLElement.prototype, 'open', { configurable: true, get() { return this.hasAttribute('open'); } });
    // A select as a browser has it (linkedom's has no setter): the value is the chosen option's.
    const select = document.getElementById('w-transfer-project');
    let chosen = '';
    Object.defineProperty(select, 'value', { configurable: true, get() { return chosen; }, set(v) { chosen = String(v); } });
    const store = { ov_token: jwt('usr_a', 1) };
    const listeners = {};
    const window = {
        document, atob,
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        location: { origin: 'https://openvibe.network', pathname: '/wallet', search: '', replace() {}, assign() {} },
        OVWalletMoney: require('../public/js/wallet/money.js'),
    };
    const sent = [];
    const fetch = async (url, options = {}) => {
        const p = new URL(url).pathname;
        const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
        if (p === '/api/auth/me') return answer(200, { user: { id: 1, username: 'a' } });
        if (p === '/api/wallet') return answer(200, WALLET);
        if (p === '/api/wallet/membership') return answer(200, { membership: null, plans: [] });
        if (p === '/api/wallet/transfers') {
            const sub = JSON.parse(Buffer.from(String(options.headers.authorization).split('.')[1], 'base64url').toString()).sub;
            sent.push({ who: sub, ...JSON.parse(options.body) });
            const next = answers.shift();
            if (!next) throw new Error('no transfer answer planned');
            if (next === 'no answer') throw new TypeError('Failed to fetch');
            return answer(next[0], next[1]);
        }
        return answer(404, { error: 'not_found' });
    };
    window.fetch = fetch;
    const ctx = vm.createContext({
        window, document, fetch, atob, URL, Intl, Date, Math, Number, String, JSON, BigInt, AbortSignal, console,
        setTimeout: () => 0, clearTimeout: () => {},
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    });
    for (const f of ['common.js', 'sheets.js', 'membership.js', 'page.js']) vm.runInContext(script(f), ctx, { filename: f });
    await tick();
    const $ = (id) => document.getElementById(id);
    const click = (el) => el.dispatchEvent(new dom.window.Event('click'));
    return {
        sent, $,
        /** Opens Move money from the project's own Add button, types the dollars and presses Move. */
        async move(projectIndex, dollars) {
            click(document.querySelectorAll('#w-projects button')[projectIndex]);
            await tick();
            assert.equal($('w-transfer-dialog').open, true, 'the Move money dialog is open');
            $('w-transfer-amount').value = dollars;
            $('w-transfer-amount').dispatchEvent(new dom.window.Event('input'));
            click($('w-transfer-go'));
            await tick();
        },
        /** The person presses Move again in the dialog still open. */
        async again() { click($('w-transfer-go')); await tick(); },
        close() { $('w-transfer-dialog').close(); },
        async signIn(sub, n) { store.ov_token = jwt(sub, n); for (const fn of listeners.storage || []) fn({ key: 'ov_token' }); await tick(); },
    };
}

(async () => {
    // No answer came: the dialog is closed and opened again, and the move goes again under the same key.
    {
        const w = await wallet(['no answer', [201, { transfer_id: 'btr_1', replay: true }], [201, { transfer_id: 'btr_2', replay: false }]]);
        await w.move(0, '5');
        assert.equal(w.sent.length, 1);
        assert.equal(w.sent[0].to_project_id, P1);
        assert.equal(w.sent[0].amount_nano_usd, '5000000000');
        assert.match(w.$('w-transfer-state').textContent, /won't move twice/, 'an unknown outcome says a retry is safe');
        assert.equal(w.$('w-transfer-dialog').open, true);
        w.close();
        await w.move(0, '5');
        assert.equal(w.sent.length, 2);
        assert.equal(w.sent[1].idempotency_key, w.sent[0].idempotency_key, 'reopened after no answer: the same key');
        assert.equal(w.$('w-transfer-dialog').open, false, 'the replayed move is done');
        assert.match(w.$('w-banner').textContent, /Moved \$5\.00 to Alpha/);
        // Known to be made now: the next move is a new one, with a new key.
        await w.move(0, '5');
        assert.equal(w.sent.length, 3);
        assert.notEqual(w.sent[2].idempotency_key, w.sent[0].idempotency_key, 'after a made move, a new key');
    }

    // A Billing outage (502) is not known either: the key stays, also for another amount typed after reopening.
    // Billing then says the key went through already: the page says so, and the next move gets a new key.
    {
        const w = await wallet([[502, { error: 'billing.unavailable' }], [409, { code: 'billing.idempotency_key_reused', error: 'billing.idempotency_key_reused' }], [201, { transfer_id: 'btr_3' }]]);
        await w.move(0, '5');
        w.close();
        await w.move(0, '7');
        assert.equal(w.sent[1].idempotency_key, w.sent[0].idempotency_key, 'another amount after no known answer: the same key');
        assert.equal(w.$('w-transfer-dialog').open, false, 'the earlier move went through: the dialog closes');
        assert.match(w.$('w-banner').textContent, /Your last move to Alpha went through/);
        await w.move(0, '7');
        assert.notEqual(w.sent[2].idempotency_key, w.sent[0].idempotency_key, 'then a new key');
    }

    // Each project has its own key: a pending move to Alpha does not lend its key to a move to Beta.
    {
        const w = await wallet(['no answer', [201, { transfer_id: 'btr_4' }], [201, { transfer_id: 'btr_5' }]]);
        await w.move(0, '5');
        w.close();
        await w.move(1, '5');
        assert.equal(w.sent[1].to_project_id, P2);
        assert.notEqual(w.sent[1].idempotency_key, w.sent[0].idempotency_key, 'another project: its own key');
        await w.move(0, '5');
        assert.equal(w.sent[2].idempotency_key, w.sent[0].idempotency_key, "Alpha's unknown move keeps its key");
    }

    // A plain refusal (not enough Balance) keeps the dialog and its words; pressing Move again in it works as before.
    {
        const w = await wallet([[402, { code: 'billing.insufficient_funds', error: 'billing.insufficient_funds' }], [201, { transfer_id: 'btr_6' }]]);
        await w.move(0, '5');
        assert.match(w.$('w-transfer-state').textContent, /isn't enough Balance/);
        await w.again();
        assert.equal(w.sent.length, 2);
        assert.equal(w.$('w-transfer-dialog').open, false);
    }

    // Another account signed in has its own key: A's unknown move is never sent under B's name with A's key.
    {
        const w = await wallet(['no answer', [201, { transfer_id: 'btr_7' }]]);
        await w.move(0, '5');
        await w.signIn('usr_b', 2);
        await w.move(0, '5');
        assert.equal(w.sent[1].who, 'usr_b');
        assert.notEqual(w.sent[1].idempotency_key, w.sent[0].idempotency_key, "B's move: B's own key");
    }

    console.log('wallet-transfer-key: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
