'use strict';
/**
 * The wallet's activity when Billing's history cannot be read (Billing's /api/me/activity slow, failing or giving
 * nothing usable, and the journal fallback not granted or refused): /api/wallet says state.activity 'unavailable',
 * apart from the answered empty list of a person with no history ('open', no rows). The page says "Your activity
 * couldn't load right now" for it, not "No activity yet", and a later read that could not get the history keeps the
 * list already on screen.
 *
 * The server part runs server/wallet/routes.js against a stand-in Billing; the page part runs the real wallet.html and
 * wallet scripts in linkedom, with only fetch (Network's API), timers and localStorage the test's.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { parseHTML } = require('linkedom');
const { getDb } = require('../server/db/database');
const createWalletRoutes = require('../server/wallet/routes');

const ROOT = path.join(__dirname, '..');
const SUBJECT = 'usr_01JAB2C3D4E5F6G7H8J9K0WXYZ';
const ROW = { id: 'txn_buy', at: '2026-12-20T10:00:00.000Z', kind: 'vibes', label: 'Bought Vibes for the stream', amount: 500 };

async function serverPart() {
    const db = getDb();
    await db.prepare("INSERT INTO users (username, email, password_hash, role) VALUES ('activityuser', 'activity@example.test', 'x', 'user') ON CONFLICT DO NOTHING").run();
    const user = await db.prepare("SELECT * FROM users WHERE username = 'activityuser'").get();

    let activityMode = 'error';
    let journalMode = 'refused';
    const billing = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://billing.test');
        res.setHeader('content-type', 'application/json');
        if (url.pathname === '/api/me/activity') {
            if (activityMode === 'slow') { setTimeout(() => { res.end(JSON.stringify({ activity: [ROW] })); }, 4000).unref(); return undefined; }
            if (activityMode === 'error') { res.statusCode = 503; return res.end(JSON.stringify({ error: 'billing.unavailable' })); }
            if (activityMode === 'garbled') return res.end(JSON.stringify({ nothing: true }));
            if (activityMode === 'empty') return res.end(JSON.stringify({ activity: [] }));
            return res.end(JSON.stringify({ activity: [ROW] }));
        }
        if (url.pathname === '/api/v1/transactions') {
            if (journalMode === 'refused') { res.statusCode = 403; return res.end(JSON.stringify({ error: 'auth.capability_missing' })); }
            if (journalMode === 'garbled') return res.end(JSON.stringify({ rows: 'no' }));
            return res.end(JSON.stringify({ transactions: [], next_cursor: null }));
        }
        if (url.pathname === '/api/v1/rates') return res.end(JSON.stringify({ bits_per_usd: 100, packages: [] }));
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: 'billing.not_found' }));
    });
    await new Promise((r) => billing.listen(0, '127.0.0.1', r));
    let selfToken = null;
    const app = express();
    app.use('/api/wallet', createWalletRoutes(db, (req, _res, next) => { req.user = { id: Number(user.id), subject_id: SUBJECT }; next(); }, {
        billingUrl: `http://127.0.0.1:${billing.address().port}`,
        selfToken: (...a) => (selfToken ? selfToken(...a) : null),
    }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const read = async () => (await fetch(`http://127.0.0.1:${server.address().port}/api/wallet`, { headers: { authorization: 'Bearer person-token' } })).json();
    try {
        const cases = [
            ['Billing errors, no fallback grant', 'error', null, 'refused'],
            ['Billing gives no usable rows, no fallback grant', 'garbled', null, 'refused'],
            ['Billing errors, the fallback is refused', 'error', () => 'network-service-token', 'refused'],
            ['Billing errors, the fallback gives no usable rows', 'error', () => 'network-service-token', 'garbled'],
            ['Billing is slower than the wait', 'slow', null, 'refused'],
        ];
        for (const [why, mode, token, journal] of cases) {
            activityMode = mode; selfToken = token; journalMode = journal;
            const w = await read();
            assert.equal(w.state.activity, 'unavailable', why);
            assert.deepEqual(w.activity, [], why);
        }
        activityMode = 'empty'; selfToken = null;
        const none = await read();
        assert.equal(none.state.activity, 'open', 'a person with no history: Billing answered, with no rows');
        assert.deepEqual(none.activity, []);
        activityMode = 'ok';
        const some = await read();
        assert.equal(some.state.activity, 'open');
        assert.equal(some.activity.length, 1);
        activityMode = 'error'; selfToken = () => 'network-service-token'; journalMode = 'ok';
        const journal = await read();
        assert.equal(journal.state.activity, 'open', 'the journal fallback answered (an empty history)');
        assert.equal(journal.activity_source, 'journal');
    } finally {
        server.close();
        billing.close();
    }
}

/** The wallet page signed in; each /api/wallet read is held until the test answers it with a body. */
async function walletPage() {
    const html = fs.readFileSync(path.join(ROOT, 'public', 'wallet.html'), 'utf8');
    const script = (f) => fs.readFileSync(path.join(ROOT, 'public', 'js', 'wallet', f), 'utf8');
    const tick = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
    const dom = parseHTML(html);
    const { document } = dom;
    dom.window.HTMLElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    dom.window.HTMLElement.prototype.close = function () { this.removeAttribute('open'); };
    const store = { ov_token: `h.${Buffer.from(JSON.stringify({ sub: 'usr_a', iat: 1 })).toString('base64url')}.s1` };
    const listeners = {};
    const window = {
        document, atob,
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        location: { origin: 'https://openvibe.network', pathname: '/wallet', search: '', replace() {}, assign() {} },
        OVWalletMoney: require('../public/js/wallet/money.js'),
    };
    const wallets = [];
    const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
    const fetch = async (url) => {
        const p = new URL(url).pathname;
        if (p === '/api/auth/me') return answer(200, { user: { id: 1, username: 'usr_a' } });
        if (p === '/api/wallet/membership') return answer(200, { membership: null, plans: [] });
        if (p === '/api/wallet') return new Promise((resolve) => wallets.push((body) => resolve(answer(200, body))));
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
    const empty = document.getElementById('w-activity-empty');
    return {
        wallets,
        async answer(body) { wallets[wallets.length - 1](body); await tick(); },
        /** The page is shown again from the browser's page cache (Back): it reads the wallet again. */
        async shownAgain() { for (const fn of listeners.pageshow || []) fn({ persisted: true }); await tick(); },
        list: () => document.getElementById('w-activity').textContent,
        emptyText: () => (empty.hidden ? '' : empty.textContent),
    };
}

const wallet = (activity, state) => ({ state: { balance: 'closed', vibes: 'open', ...(state ? { activity: state } : {}) }, vibes: { credit: 1250, scale: 2, bits_per_usd: 100 },
    opencoins: 0, balance: null, projects: [], activity });

async function pagePart() {
    // History that could not be read: said so, never "No activity yet".
    {
        const w = await walletPage();
        await w.answer(wallet([], 'unavailable'));
        assert.equal(w.emptyText(), "Your activity couldn't load right now.");
    }
    // A person with no history still reads "No activity yet".
    {
        const w = await walletPage();
        await w.answer(wallet([], 'open'));
        assert.match(w.emptyText(), /^No activity yet\./);
    }
    // No history a moment ago (then Vibes added, the sheet reads the wallet again): a read that cannot get the history
    // now says so. The earlier empty answer is not kept as "No activity yet" over a history it could not read.
    {
        const w = await walletPage();
        await w.answer(wallet([], 'open'));
        assert.match(w.emptyText(), /^No activity yet\./);
        await w.shownAgain();
        assert.equal(w.wallets.length, 2, 'the wallet is read again');
        await w.answer(wallet([], 'unavailable'));
        assert.equal(w.emptyText(), "Your activity couldn't load right now.", 'an empty list is not kept over a failed read');
    }
    // The list is on screen; a later read cannot get the history: the list stays, with no empty words over it. A read
    // that gets it again replaces it as before.
    {
        const w = await walletPage();
        await w.answer(wallet([ROW], 'open'));
        assert.match(w.list(), /Bought Vibes for the stream/);
        await w.shownAgain();
        assert.equal(w.wallets.length, 2, 'the wallet is read again');
        await w.answer(wallet([], 'unavailable'));
        assert.match(w.list(), /Bought Vibes for the stream/, 'the list on screen is kept');
        assert.equal(w.emptyText(), '');
        await w.shownAgain();
        await w.answer(wallet([], 'open'));
        assert.doesNotMatch(w.list(), /Bought Vibes/, 'an answered history replaces it');
        assert.match(w.emptyText(), /^No activity yet\./);
    }
}

(async () => {
    await serverPart();
    await pagePart();
    console.log('wallet activity unavailable: all tests passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
