'use strict';
// Payments closed at Billing (the owner, 12-22/12-23): Network's wallet relays Billing's `payments` from /api/v1/rates
// with its own words, and only a fresh answer from Billing that says `open: true` reads as open. An older Billing with
// no field, a Billing that does not answer, and a cached "open" past its minute all read as closed, with no words
// (the page then uses its own plain ones). Both routes that carry the rates (/api/wallet and /api/wallet/rates) agree.
// Billing's refusal of a buy as closed (Vibes with Balance, Add money) is its word now: the minute's cached "open" goes,
// and a rates read that was on its way when the refusal came is not cached.
// Against a stand-in Billing; no database.
const assert = require('assert');
const http = require('http');
const express = require('express');
const createWalletRoutes = require('../server/wallet/routes');

const TITLE = 'We\u2019re not taking your money yet';
const MESSAGE = 'OpenVibe is open source and still being built. We\u2019ll turn payments on when it\u2019s worth paying for.';

(async () => {
    let mode = 'closed';
    let asked = 0;
    // A rates read held at Billing until the test lets it answer (`arrived` resolves when it is there).
    let hold = null;
    let arrived = null;
    const billing = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://billing.test');
        res.setHeader('content-type', 'application/json');
        if (req.method === 'POST' && ['/api/me/vibes/from-balance', '/api/me/credits/topups'].includes(url.pathname)) {
            res.statusCode = 409;
            return res.end(JSON.stringify({ code: 'billing.payments_closed', status: 409, error: 'Nothing was charged.',
                details: { payments: { open: false, title: TITLE, message: MESSAGE } } }));
        }
        if (url.pathname === '/api/v1/rates') {
            asked += 1;
            if (hold) { const h = hold; hold = null; if (arrived) arrived(); await h; }
            if (mode === 'down') { res.statusCode = 503; return res.end('{}'); }
            const base = { bits_per_usd: 100, min_purchase_bits: 100, packages: [{ bits: 500, price_cents: 500 }] };
            if (mode === 'closed') return res.end(JSON.stringify({ ...base, payments: { open: false, title: TITLE, message: MESSAGE }, providers: { stripe: false } }));
            if (mode === 'open') return res.end(JSON.stringify({ ...base, payments: { open: true }, providers: { stripe: true } }));
            if (mode === 'odd') return res.end(JSON.stringify({ ...base, payments: { open: 'true', title: 'x', message: '' }, providers: { stripe: true } }));
            return res.end(JSON.stringify({ ...base, providers: { stripe: true } }));   // 'older': a Billing from before the field
        }
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: 'billing.not_found' }));
    });
    await new Promise((r) => billing.listen(0, '127.0.0.1', r));
    const db = { prepare: () => ({ get: async () => ({ balance: 7 }), all: async () => [] }) };
    const requireAuth = (req, _res, next) => { req.user = { id: 1, subject_id: 'usr_01JAB2C3D4E5F6G7H8J9K0ABCD' }; next(); };
    const app = express();
    app.use('/api/wallet', createWalletRoutes(db, requireAuth, { billingUrl: `http://127.0.0.1:${billing.address().port}` }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (p) => fetch(base + p, { headers: { authorization: 'Bearer person-token' } }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const post = (p, body) => fetch(base + p, { method: 'POST', headers: { authorization: 'Bearer person-token', 'content-type': 'application/json' }, body: JSON.stringify(body) })
        .then(async (r) => ({ status: r.status, body: await r.json() }));

    // A clock moved on past the rates' minute.
    const realNow = Date.now;
    let skew = 0;
    Date.now = () => realNow() + skew;
    const later = () => { skew += 61_000; };

    try {
        // Closed: Billing's own two sentences, as they are, on both routes; the packs still show as information.
        let r = await get('/api/wallet/rates');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.payments, { open: false, title: TITLE, message: MESSAGE }, 'closed, with Billing\'s words');
        assert.strictEqual(r.body.packages[0].bits, 500, 'the prices stay as information');
        const w = await get('/api/wallet');
        assert.strictEqual(w.status, 200);
        assert.deepStrictEqual(w.body.rates.payments, r.body.payments, 'the page\'s one answer carries the same words');

        // Open again at Billing: the form comes back by itself within the minute, with no release.
        mode = 'open';
        later();
        r = await get('/api/wallet/rates');
        assert.deepStrictEqual(r.body.payments, { open: true }, 'open when Billing says open');
        assert.deepStrictEqual((await get('/api/wallet')).body.rates.payments, { open: true });

        // Billing stops answering after it said open: the last prices stay, but nothing reads as open past the minute.
        mode = 'down';
        later();
        r = await get('/api/wallet/rates');
        assert.strictEqual(r.status, 200, 'the last prices still show');
        assert.deepStrictEqual(r.body.payments, { open: false }, 'a Billing that does not answer is not an open one');
        assert.deepStrictEqual(r.body.providers, {}, 'and offers no provider');
        const w2 = await get('/api/wallet');
        assert.deepStrictEqual(w2.body.rates.payments, { open: false }, 'the page\'s answer agrees');

        // Two calls at once while Billing is down: both closed, and the cache is never turned into an open answer.
        const [a, b] = await Promise.all([get('/api/wallet/rates'), get('/api/wallet')]);
        assert.deepStrictEqual(a.body.payments, { open: false });
        assert.deepStrictEqual(b.body.rates.payments, { open: false });

        // An older Billing with no `payments` field, or one that does not say exactly `open: true`: closed, no words.
        mode = 'older';
        later();
        assert.deepStrictEqual((await get('/api/wallet/rates')).body.payments, { open: false }, 'no field is not open');
        mode = 'odd';
        later();
        assert.deepStrictEqual((await get('/api/wallet/rates')).body.payments, { open: false }, 'only open: true is open; half words are no words');

        // Closed again at Billing after it was open: closed again within the minute.
        mode = 'open';
        later();
        assert.deepStrictEqual((await get('/api/wallet/rates')).body.payments, { open: true });
        mode = 'closed';
        later();
        assert.deepStrictEqual((await get('/api/wallet/rates')).body.payments, { open: false, title: TITLE, message: MESSAGE });
        const before = asked;
        await get('/api/wallet/rates');
        assert.strictEqual(asked, before, 'still cached for a minute');

        // Open and cached for the minute, then Billing refuses a buy as closed: the cached "open" goes at once, on both
        // routes and for both buys; the next read asks Billing again, and Billing not answering then is still closed,
        // in the refusal's own words.
        for (const [path, body] of [['/api/wallet/vibes/from-balance', { vibes: 1000, idempotency_key: 'key-abcdef-1' }], ['/api/wallet/topups', { provider: 'stripe', amount_cents: 2000 }]]) {
            mode = 'open';
            later();
            assert.deepStrictEqual((await get('/api/wallet/rates')).body.payments, { open: true }, `${path}: open and cached`);
            const refused = await post(path, body);
            assert.strictEqual(refused.status, 409, `${path}: Billing's refusal is relayed`);
            assert.strictEqual(refused.body.code, 'billing.payments_closed');
            mode = 'down';
            const at = asked;
            r = await get('/api/wallet/rates');
            assert.strictEqual(asked, at + 1, `${path}: the read after the refusal asks Billing, not the minute's cache`);
            assert.deepStrictEqual(r.body.payments, { open: false, title: TITLE, message: MESSAGE }, `${path}: closed in the refusal's words, not the cached open`);
            assert.deepStrictEqual(r.body.providers, {}, `${path}: no provider offered`);
            assert.deepStrictEqual((await get('/api/wallet')).body.rates.payments.open, false, `${path}: the page's answer agrees`);
        }

        // A rates read on its way to Billing when the refusal comes, answered "open" after it: that answer is not
        // cached, and the read itself says closed; the next read asks Billing again.
        mode = 'open';
        later();
        let release;
        hold = new Promise((ok) => { release = ok; });
        const there = new Promise((ok) => { arrived = ok; });
        const inFlight = get('/api/wallet/rates');
        await there;
        assert.strictEqual((await post('/api/wallet/vibes/from-balance', { vibes: 1000, idempotency_key: 'key-abcdef-2' })).status, 409);
        release();
        r = await inFlight;
        assert.strictEqual(r.body.payments.open, false, 'a read sent before the refusal does not say open');
        const at = asked;
        r = await get('/api/wallet/rates');
        assert.strictEqual(asked, at + 1, 'and its "open" was not cached: Billing is asked again');
        assert.deepStrictEqual(r.body.payments, { open: true }, 'a fresh answer from Billing can say open');

        // Billing never answered at all since start: no rates, and the page draws its closed form with plain words.
        const cold = express();
        cold.use('/api/wallet', createWalletRoutes(db, requireAuth, { billingUrl: 'http://127.0.0.1:9' }));
        const coldServer = cold.listen(0, '127.0.0.1');
        await new Promise((ok) => coldServer.once('listening', ok));
        try {
            const c = await fetch(`http://127.0.0.1:${coldServer.address().port}/api/wallet`, { headers: { authorization: 'Bearer t' } }).then((x) => x.json());
            assert.strictEqual(c.rates, null, 'no rates when Billing never answered');
        } finally { coldServer.close(); }

        console.log('wallet-payments-closed: closed with Billing\'s words, open only on Billing\'s fresh word, down reads closed');
    } finally {
        Date.now = realNow;
        server.close();
        billing.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
