'use strict';
// The wallet (MONEY.md D12): the page's money words, the activity mapping, and Network's proxies to Billing.
//
// - money: nano-USD and whole Vibes are integer end to end; the browser's formatter never starts from a float.
// - activity: one list over both currencies, only the person's own accounts, never creator payable or sandbox.
// - proxies: the person's own token goes to Billing's /api/me routes; the journal read uses Network's service token;
//   a charge id is checked before it is put in a URL; a write needs the bearer token (no cookie-only CSRF).
// - the pages: a static pay sheet with no form, three wallet cards, both themes, no spinner, no sideways width.
//   node --import ./test/helpers/pg-preload.mjs test/wallet.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');
const createWalletRoutes = require('../server/wallet/routes');
const principals = require('../server/identity/principals');
const money = require('../public/js/wallet/money');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0ABCD';
const VCH = 'vch_01JAB2C3D4E5F6G7H8J9K0ABCD';
const KEY = (n) => `idem-${String(n).padStart(4, '0')}`;

(async () => {
    // ── Money words ─────────────────────────────────────────
    assert.strictEqual(money.money('12400000000'), '$12.40');
    assert.strictEqual(money.money('0'), '$0.00');
    assert.strictEqual(money.money('4200000'), '$0.0042', 'below a cent, to the nano');
    assert.strictEqual(money.money('-4200000'), '−$0.0042');
    assert.deepStrictEqual(money.signedMoney('-4200000'), { sign: '−', text: '$0.0042' });
    assert.deepStrictEqual(money.signedMoney('2500000000'), { sign: '+', text: '$2.50' });
    assert.strictEqual(money.dollarsToNano('12.40'), '12400000000');
    assert.strictEqual(money.dollarsToNano('$1,000'), '1000000000000');
    assert.strictEqual(money.dollarsToNano('0.000000001'), '1', 'a nano is the smallest unit');
    assert.strictEqual(money.dollarsToNano('12.1234567890'), null, 'a tenth decimal is not money');
    assert.strictEqual(money.dollarsToNano('abc'), null);
    assert.strictEqual(money.dollarsToNano(''), null);
    assert.strictEqual(money.priceNano(1000, 100), '10000000000', '1,000 Vibes at 100 per USD is $10');
    assert.strictEqual(money.priceNano(1, 100), '10000000', 'rounded up to one cent, never down');
    assert.strictEqual(money.priceNano(0, 100), null);
    assert.strictEqual(money.whole('1,250'), 1250);
    assert.strictEqual(money.whole('1.5'), null);
    assert.strictEqual(money.vibes(1250), '1,250');

    // ── Activity mapping: one person, two currencies, no one else's money ──
    const subject = 'usr_01JAB2C3D4E5F6G7H8J9K0ABCD';
    const activity = createWalletRoutes.mapActivity(subject, [
        {
            id: 'txn_buy', type: 'purchase', created_at: '2026-11-04T10:00:00.000Z', metadata: { balance: 'vibes_from_balance', vibes: 500 },
            entries: [
                { account: { kind: 'usd_credit', owner: `user:${subject}`, currency: 'nano-usd' }, amount: '-5000000000' },
                { account: { kind: 'user_credit', owner: subject, currency: 'vibes-bits' }, amount: 500 },
                { account: { kind: 'platform_revenue', owner: null, currency: 'nano-usd' }, amount: '5000000000' },
            ],
        },
        {
            id: 'txn_ai', type: 'credit', created_at: '2026-11-03T09:00:00.000Z', metadata: { credit: 'settle', model: 'openvibe/auto' },
            entries: [
                { account: { kind: 'usd_credit', owner: `user:${subject}`, currency: 'nano-usd' }, amount: '-123000000' },
                { account: { kind: 'platform_revenue', owner: null, currency: 'nano-usd' }, amount: '123000000' },
            ],
        },
        {
            id: 'txn_payable', type: 'donation', created_at: '2026-11-02T09:00:00.000Z', metadata: {},
            entries: [
                { account: { kind: 'creator_payable', owner: subject, currency: 'vibes-bits' }, amount: 40 },
                { account: { kind: 'user_credit', owner: 'usr_OTHER', currency: 'vibes-bits' }, amount: -40 },
            ],
        },
        {
            id: 'txn_sandbox', type: 'credit', created_at: '2026-11-01T09:00:00.000Z', metadata: { credit: 'sandbox_grant' },
            entries: [{ account: { kind: 'usd_credit_sandbox', owner: `user:${subject}`, currency: 'nano-usd' }, amount: '999' }],
        },
    ]);
    assert.deepStrictEqual(activity.map((r) => [r.kinds, r.parts, r.label]), [
        [['balance', 'vibes'], [{ kind: 'balance', amount: '-5000000000' }, { kind: 'vibes', amount: 500 }], 'for buying Vibes with your Balance'],
        [['balance'], [{ kind: 'balance', amount: '-123000000' }], 'for AI usage'],
    ], 'one row per transaction, both currencies together; creator payable and sandbox are not the spendable wallet');
    assert.strictEqual(createWalletRoutes.mapActivity(subject, null).length, 0);
    assert.deepStrictEqual(createWalletRoutes.mapPersonActivity(subject, { activity: [
        { id: 'txn_one', at: '2026-11-04T10:00:00.000Z', kind: 'vibes', label: 'for buying Vibes with your Balance', amount: 500 },
        { id: 'txn_one', at: '2026-11-04T10:00:00.000Z', kind: 'balance', label: 'for buying Vibes with your Balance', amount: '-5000000000' },
    ] }).map((r) => [r.kinds, r.parts]), [[['balance', 'vibes'], [{ kind: 'balance', amount: '-5000000000' }, { kind: 'vibes', amount: 500 }]]], 'the person-shaped route is grouped too');
    assert.deepStrictEqual(createWalletRoutes.mapPersonActivity(subject, { activity: [
        { id: 'txn_two', at: '2026-11-04T11:00:00.000Z', label: 'for buying Vibes with your Balance', amounts: { balance: '-100000000', vibes: 10 } },
    ] }).map((r) => [r.kinds, r.parts]), [[['balance', 'vibes'], [{ kind: 'balance', amount: '-100000000' }, { kind: 'vibes', amount: 10 }]]], 'an { amounts } shape is read too');
    assert.ok(!principals.DEFAULT_GRANTS.some(([client, cap]) => client === 'network' && cap === 'billing.balance.read'), 'Network does not seed a broad Billing read');

    // ── The proxies, against a stand-in Billing ─────────────
    const db = getDb();
    await db.prepare("INSERT INTO users (username, email, password_hash, role) VALUES ('walletuser', 'wallet@example.test', 'x', 'user') ON CONFLICT DO NOTHING").run();
    const user = await db.prepare("SELECT * FROM users WHERE username = 'walletuser'").get();
    await db.prepare('INSERT INTO wallets (user_id, balance) VALUES (?, 340) ON CONFLICT (user_id) DO UPDATE SET balance = 340').run(user.id);
    await db.prepare(`INSERT INTO dev_projects (id, owner_subject, name, created_at, created_by)
        VALUES (?, ?, 'Wallet Project', ?::timestamptz, 'test') ON CONFLICT (id) DO NOTHING`).run(PRJ, subject, new Date().toISOString());
    const APP = 'app_01JAB2C3D4E5F6G7H8J9K0ABCD';
    await db.prepare(`INSERT INTO dev_apps (id, project_id, name, environment, oauth_client_id, client_type, redirect_uris, created_at, created_by)
        VALUES (?, ?, 'Sticker Cats', 'sandbox', 'wallet-test-client', 'public', '[]', ?, 'test') ON CONFLICT (id) DO NOTHING`).run(APP, PRJ, new Date().toISOString());

    const asked = [];
    let balanceMode = 'ok';
    let vibesMode = 'ok';
    let chargeMode = 'ok';
    let activityMode = 'missing';
    // Plus as Billing prices it now (its GET); a test moves it (a promotion that ends) to see the join refused.
    let plusOffer = { price_cents: 500, vibes: 5 };
    // What Billing's join debits Plus at when it charges (null: the price its GET says). An operator who ends a
    // promotion after Network's read sets it from afterRead, between Network's GET and its POST.
    let plusAtCharge = null;
    let afterRead = null;
    // The limits Billing's GET says its join enforces (api/me.js `join_limits`); null: a Billing that does not.
    let joinLimits = ['max_price_cents', 'max_vibes'];
    const debited = [];
    const billing = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://billing.test');
        const auth = req.headers.authorization || '';
        let body = '';
        req.on('data', (d) => { body += d; });
        req.on('end', () => {
            asked.push({ url: url.pathname + url.search, auth, method: req.method, body });
            res.setHeader('content-type', 'application/json');
            if (url.pathname === '/api/v1/rates') return res.end(JSON.stringify({ bits_per_usd: 100, min_purchase_bits: 100, packages: [{ bits: 1000, price_cents: 1000 }], providers: { stripe: true, paypal: true } }));
            if (url.pathname === '/api/me/activity') {
                if (activityMode === 'missing') { res.statusCode = 404; return res.end(JSON.stringify({ error: 'billing.not_found' })); }
                return res.end(JSON.stringify({ activity: [
                    { id: 'txn_buy', at: '2026-11-04T10:00:00.000Z', kind: 'vibes', label: 'for buying Vibes with your Balance', amount: 500 },
                    { id: 'txn_buy', at: '2026-11-04T10:00:00.000Z', kind: 'balance', label: 'for buying Vibes with your Balance', amount: '-5000000000' },
                ] }));
            }
            if (url.pathname === '/api/v1/transactions') return res.end(JSON.stringify({ transactions: [{ id: 'txn_buy', type: 'purchase', created_at: '2026-11-04T10:00:00.000Z', metadata: { balance: 'vibes_from_balance', vibes: 500 }, entries: [
                { account: { kind: 'usd_credit', owner: `user:${subject}`, currency: 'nano-usd' }, amount: '-5000000000' },
                { account: { kind: 'user_credit', owner: subject, currency: 'vibes-bits' }, amount: 500 },
            ] }], next_cursor: null }));
            if (url.pathname === '/api/me/balance') {
                if (balanceMode === 'closed') { res.statusCode = 404; return res.end(JSON.stringify({ error: 'billing.not_enabled' })); }
                return res.end(JSON.stringify({
                    personal: { owner: { type: 'user', id: subject }, balance_nano_usd: '12400000000', held_nano_usd: '400000000', available_nano_usd: '12000000000' },
                    projects: [{ owner: { type: 'project', id: PRJ }, balance_nano_usd: '5000000000', held_nano_usd: '100000000', available_nano_usd: '4900000000' }],
                }));
            }
            if (url.pathname === '/api/me/vibes') {
                if (vibesMode === 'not_authoritative') { res.statusCode = 409; return res.end(JSON.stringify({ code: 'billing.not_authoritative' })); }
                if (vibesMode === 'busy') { res.statusCode = 429; return res.end(JSON.stringify({ code: 'request.rate_limited', detail: 'billing.vibes.self: at most 120 per minute for each caller' })); }
                return res.end(JSON.stringify({ subject: { type: 'user', id: subject }, currency: 'vibes-bits', credit: 1250, payable: 0, bits_per_usd: 100, ...(vibesMode === 'par' ? { scale: 2 } : {}) }));
            }
            if (url.pathname === `/api/me/vibes/charges/${VCH}`) {
                if (chargeMode === 'missing') { res.statusCode = 404; return res.end(JSON.stringify({ error: 'billing.charge_not_found' })); }
                return res.end(JSON.stringify({ charge: { id: VCH, app: { id: 'app_01JAB2C3D4E5F6G7H8J9K0ABCD', name: 'Sticker Cats' }, amount: 50, description: 'Sticker pack: Neon cats', status: 'pending', return_url: 'https://cats.example/thanks', reference: 'order_1' }, vibes: { credit: 1250 } }));
            }
            if (url.pathname === `/api/me/vibes/charges/${VCH}/pay`) return res.end(JSON.stringify({ charge: { id: VCH, app: { name: 'Sticker Cats' }, amount: 50, description: 'Sticker pack: Neon cats', status: 'paid', return_url: 'https://cats.example/thanks' }, vibes: { credit: 1200 } }));
            if (url.pathname === `/api/me/vibes/charges/${VCH}/cancel`) return res.end(JSON.stringify({ charge: { id: VCH, status: 'cancelled' } }));
            if (url.pathname === '/api/me/balance/transfers') { res.statusCode = 201; return res.end(JSON.stringify({ transfer_id: 'btr_1', amount_nano_usd: '5000000000' })); }
            if (url.pathname === '/api/me/vibes/from-balance') { res.statusCode = 201; return res.end(JSON.stringify({ vibes: 1000, price_nano_usd: '10000000000', vibes_credit: 2250 })); }
            // Membership (12-08): Billing's person routes, as the real ones answer.
            if (url.pathname === '/api/me/membership' && req.method === 'GET' && plusOffer === 'down') { res.statusCode = 503; return res.end(JSON.stringify({ error: 'billing.unavailable' })); }
            if (url.pathname === '/api/me/membership' && req.method === 'GET') {
                res.end(JSON.stringify({ membership: null, plans: [{ plan: 'plus', per: 'month', perks: ['Restream to 5 places'], ...plusOffer }, { plan: 'pro', price_cents: 1000, vibes: 10, per: 'month', perks: ['Everything in Plus'] }], credit_bits: 2250, ...(joinLimits ? { join_limits: joinLimits } : {}) }));
                if (afterRead) { const f = afterRead; afterRead = null; f(); }
                return undefined;
            }
            if (url.pathname === '/api/me/membership' && req.method === 'POST') {
                // Billing's join prices Plus again when it charges; a Billing that enforces the limits refuses a price
                // above them inside that transaction, one that does not debits it.
                const j = JSON.parse(body || '{}');
                const at = plusAtCharge || plusOffer;
                if (joinLimits && (at.price_cents > j.max_price_cents || Math.round(at.vibes * 100) > Math.round(j.max_vibes * 100))) {
                    res.statusCode = 409; return res.end(JSON.stringify({ error: 'billing.price_changed', detail: 'The price of this plan is above the one approved. Nothing was charged.' }));
                }
                debited.push({ cents: at.price_cents, vibes: at.vibes });
                res.statusCode = 201; return res.end(JSON.stringify({ membership: { plan: 'plus', status: 'active', active: true } }));
            }
            if (url.pathname === '/api/me/membership/cancel') return res.end(JSON.stringify({ membership: { plan: 'plus', status: 'cancelled', active: true } }));
            if (url.pathname === '/api/me/credits/topups') { res.statusCode = 201; return res.end(JSON.stringify({ intent: { id: 'pi_1' }, checkout_url: 'https://checkout.stripe.example/abc' })); }
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'billing.not_found' }));
        });
    });
    await new Promise((r) => billing.listen(0, '127.0.0.1', r));

    let authUser = { id: Number(user.id), subject_id: subject };
    const requireAuth = (req, _res, next) => { req.user = authUser; next(); };
    const app = express();
    app.use(express.json());
    app.use('/api/wallet', createWalletRoutes(db, requireAuth, {
        billingUrl: `http://127.0.0.1:${billing.address().port}`,
        selfToken: () => 'network-service-token',
    }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (method, p, { tok = 'person-token', body } = {}) => fetch(base + p, {
        method, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

    try {
        const w = await call('GET', '/api/wallet');
        assert.strictEqual(w.status, 200, JSON.stringify(w.body));
        assert.strictEqual(w.body.opencoins, 340, "Network's own OpenCoins");
        assert.strictEqual(w.body.balance.personal.balance_nano_usd, '12400000000');
        assert.strictEqual(w.body.vibes.credit, 1250);
        assert.deepStrictEqual(w.body.projects.map((p) => [p.id, p.name, p.url, p.held_nano_usd, p.available_nano_usd]), [[PRJ, 'Wallet Project', `https://openvibe.services/projects/${PRJ}`, '100000000', '4900000000']]);
        assert.strictEqual(w.body.state.balance, 'open');
        assert.strictEqual(w.body.state.vibes, 'open');
        assert.strictEqual(w.body.rates.packages[0].bits, 1000);
        assert.strictEqual(w.body.activity.length, 1);
        assert.deepStrictEqual(w.body.activity[0].kinds, ['balance', 'vibes']);
        assert.deepStrictEqual(w.body.activity[0].parts, [{ kind: 'balance', amount: '-5000000000' }, { kind: 'vibes', amount: 500 }]);
        assert.strictEqual(w.body.activity[0].label, 'for buying Vibes with your Balance');
        assert.strictEqual(w.body.activity_source, 'journal', 'the marked fallback until Billing has /api/me/activity');
        const personActivity = asked.filter((a) => a.url.startsWith('/api/me/activity'));
        assert.strictEqual(personActivity.length, 1);
        assert.strictEqual(personActivity[0].auth, 'Bearer person-token', 'activity is asked with the person\'s own token first');
        const personCalls = asked.filter((a) => a.url.startsWith('/api/me/') && !a.url.startsWith('/api/me/activity'));
        assert.ok(personCalls.length >= 2 && personCalls.every((a) => a.auth === 'Bearer person-token'), "Billing's person reads carry the person's own token");
        const journal = asked.filter((a) => a.url.startsWith('/api/v1/transactions'));
        assert.strictEqual(journal.length, 1);
        assert.strictEqual(journal[0].auth, 'Bearer network-service-token', 'the fallback journal read carries the service token');
        assert.match(journal[0].url, new RegExp(`subject=${encodeURIComponent(subject)}`));

        // Billing ships /api/me/activity: the person's own token answers the rows; the journal is not read.
        activityMode = 'person';
        const beforePerson = asked.filter((a) => a.url.startsWith('/api/v1/transactions')).length;
        const own = await call('GET', '/api/wallet');
        assert.strictEqual(own.status, 200);
        assert.strictEqual(own.body.activity_source, 'person');
        assert.strictEqual(own.body.activity.length, 1);
        assert.deepStrictEqual(own.body.activity[0].parts, [{ kind: 'balance', amount: '-5000000000' }, { kind: 'vibes', amount: 500 }]);
        assert.strictEqual(asked.filter((a) => a.url.startsWith('/api/v1/transactions')).length, beforePerson, 'the journal fallback is not read when the person route answers');
        assert.strictEqual(asked.filter((a) => a.url.startsWith('/api/me/activity')).pop().auth, 'Bearer person-token');
        activityMode = 'missing';

        // A not-open Balance, a Vibes ledger Billing has not taken over yet: the page still draws.
        // One currency (D13): at par Billing says scale 2 and the wallet shows 1,250 units as 12.50 Vibes.
        assert.strictEqual(w.body.vibes.scale, 0, 'before par, whole Vibes');
        vibesMode = 'par';
        assert.strictEqual((await call('GET', '/api/wallet')).body.vibes.scale, 2);
        const M = require('../public/js/wallet/money.js');
        assert.deepStrictEqual([M.vibesAt(1250, 2), M.vibesAt(123456, 2), M.vibesAt(5, 2), M.vibesAt(1250, 0), M.vibesAt(-75, 2)], ['12.50', '1,234.56', '0.05', '1,250', '-0.75']);
        balanceMode = 'closed'; vibesMode = 'not_authoritative';
        const closed = await call('GET', '/api/wallet');
        assert.strictEqual(closed.status, 200);
        assert.strictEqual(closed.body.balance, null);
        assert.strictEqual(closed.body.state.balance, 'closed');
        assert.strictEqual(closed.body.vibes, null);
        assert.strictEqual(closed.body.state.vibes, 'not_authoritative');
        // A read limit is busy, not closed (UI note #280: it read as "Opening soon" and printed the limiter's words).
        vibesMode = 'busy';
        const busy = await call('GET', '/api/wallet');
        assert.strictEqual(busy.status, 200);
        assert.strictEqual(busy.body.state.vibes, 'busy');
        assert.strictEqual(busy.body.vibes, null);
        const pageSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'wallet', 'page.js'), 'utf8');
        assert.match(pageSrc, /\['unavailable', 'busy'\]\.includes\(DATA\.state\.vibes\)/, 'a failed or busy read keeps Get Vibes, never "Opening soon"');
        const commonSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'wallet', 'common.js'), 'utf8');
        assert.match(commonSrc, /r\.status === 429 \? 'Busy for a moment\. Try again in a minute\.'/, 'a 429 is said in plain words');
        balanceMode = 'ok'; vibesMode = 'ok';

        // Writes: validated first, then forwarded with the person's token.
        let bad = await call('POST', '/api/wallet/transfers', { body: { to_project_id: PRJ, amount_nano_usd: '1.5', idempotency_key: KEY(1) } });
        assert.strictEqual(bad.status, 422, 'nano-USD is an integer string');
        bad = await call('POST', '/api/wallet/transfers', { body: { to_project_id: 'evil', amount_nano_usd: '1', idempotency_key: KEY(1) } });
        assert.strictEqual(bad.status, 422);
        bad = await call('POST', '/api/wallet/transfers', { body: { to_project_id: PRJ, amount_nano_usd: '1' } });
        assert.strictEqual(bad.status, 422, 'a money write without its idempotency key is refused');
        assert.ok(!asked.some((a) => a.url === '/api/me/balance/transfers'), 'a bad body never reaches Billing');
        const moved = await call('POST', '/api/wallet/transfers', { body: { to_project_id: PRJ, amount_nano_usd: '5000000000', idempotency_key: KEY(1) } });
        assert.strictEqual(moved.status, 201);
        const sent = asked.find((a) => a.url === '/api/me/balance/transfers');
        assert.ok(sent && sent.auth === 'Bearer person-token');
        assert.deepStrictEqual(JSON.parse(sent.body), { to_project_id: PRJ, amount_nano_usd: '5000000000', idempotency_key: KEY(1) });

        const vibes = await call('POST', '/api/wallet/vibes/from-balance', { body: { vibes: 1000, idempotency_key: KEY(2) } });
        assert.strictEqual(vibes.status, 201);
        assert.deepStrictEqual(JSON.parse(asked.find((a) => a.url === '/api/me/vibes/from-balance').body), { vibes: 1000, idempotency_key: KEY(2) });

        // Membership (12-08): the plans pass through, a join carries the plan and the key, a bad plan never reaches Billing.
        const plans = await call('GET', '/api/wallet/membership');
        assert.strictEqual(plans.status, 200);
        assert.deepStrictEqual(plans.body.plans.map((p) => p.plan), ['plus', 'pro']);
        assert.strictEqual(asked.find((a) => a.url === '/api/me/membership').auth, 'Bearer person-token', 'as the person');
        const approved = { max_price_cents: 500, max_vibes: 5 };
        assert.strictEqual((await call('POST', '/api/wallet/membership', { body: { plan: 'gold', idempotency_key: KEY(5), ...approved } })).status, 422);
        assert.strictEqual((await call('POST', '/api/wallet/membership', { body: { plan: 'plus', ...approved } })).status, 422, 'a key is required');
        // A join carries the price the person approved; without it (or with a malformed one) it never reaches Billing.
        const joinsBefore = asked.filter((a) => a.url === '/api/me/membership' && a.method === 'POST').length;
        for (const bad of [{}, { max_price_cents: 500 }, { max_vibes: 5 }, { max_price_cents: '500', max_vibes: 5 }, { max_price_cents: 4.5, max_vibes: 5 },
            { max_price_cents: -1, max_vibes: 5 }, { max_price_cents: 500, max_vibes: '5' }, { max_price_cents: 500, max_vibes: 4.999 }]) {
            const r = await call('POST', '/api/wallet/membership', { body: { plan: 'plus', idempotency_key: KEY(6), ...bad } });
            assert.strictEqual(r.status, 422, `a join without a well-formed approved price is refused: ${JSON.stringify(bad)}`);
        }
        assert.strictEqual(asked.filter((a) => a.url === '/api/me/membership' && a.method === 'POST').length, joinsBefore, 'a refused join never reaches Billing');
        // The review's point 3 (12-23): Billing's join debits the price it reads when it charges and does not read the
        // approved limits. So Network reads Plus's price for the person right before the join and sends nothing above
        // what was approved: a promotion that ended after the approval at $5 (5 Vibes) is refused, never debited at $7.
        const joins = () => asked.filter((a) => a.url === '/api/me/membership' && a.method === 'POST').length;
        plusOffer = { price_cents: 700, vibes: 7 };
        const ended = await call('POST', '/api/wallet/membership', { body: { plan: 'plus', idempotency_key: KEY(6), max_price_cents: 500, max_vibes: 5 } });
        assert.strictEqual(ended.status, 409, 'a price above the approved one is refused');
        assert.strictEqual(ended.body.error, 'wallet.price_changed');
        assert.deepStrictEqual(ended.body.plan, { plan: 'plus', price_cents: 700, vibes: 7 });
        assert.match(ended.body.detail, /\$7 a month \(7 Vibes\)\. Nothing was charged\./);
        assert.strictEqual(joins(), joinsBefore, 'the join at $7 never reaches Billing');
        // A price that cannot be read is no price checked: nothing is sent.
        plusOffer = 'down';
        assert.strictEqual((await call('POST', '/api/wallet/membership', { body: { plan: 'plus', idempotency_key: KEY(6), max_price_cents: 500, max_vibes: 5 } })).status, 503);
        assert.strictEqual(joins(), joinsBefore, 'a join whose price was not read never reaches Billing');
        // The Vibes it takes are the second limit: the same dollars at more Vibes (the rate moved) are refused too.
        plusOffer = { price_cents: 500, vibes: 5.5 };
        assert.strictEqual((await call('POST', '/api/wallet/membership', { body: { plan: 'plus', idempotency_key: KEY(6), max_price_cents: 500, max_vibes: 5 } })).status, 409);
        // A promotion the $5 rests on that ends before Billing could have charged: refused, since Billing would debit
        // the full $7 if it ended first. One that ends later, or no promotion, goes through.
        plusOffer = { price_cents: 500, vibes: 5, full_price_cents: 700, promotion: { title: 'Launch', percent_off: 29, ends_at: new Date(Date.now() + 5000).toISOString() } };
        const ending = await call('POST', '/api/wallet/membership', { body: { plan: 'plus', idempotency_key: KEY(6), max_price_cents: 500, max_vibes: 5 } });
        assert.strictEqual(ending.status, 409);
        assert.match(ending.body.detail, /ends now; after it the price is \$7 a month/);
        assert.strictEqual(joins(), joinsBefore, 'no join resting on an ending promotion reaches Billing');
        plusOffer = { price_cents: 500, vibes: 5, full_price_cents: 700, promotion: { title: 'Launch', percent_off: 29, ends_at: new Date(Date.now() + 3600000).toISOString() } };
        const joined = await call('POST', '/api/wallet/membership', { body: { plan: 'plus', idempotency_key: KEY(6), max_price_cents: 500, max_vibes: 5 } });
        assert.strictEqual(joined.status, 201);
        assert.strictEqual(joins(), joinsBefore + 1);
        assert.deepStrictEqual(JSON.parse(asked.filter((a) => a.url === '/api/me/membership').pop().body),
            { plan: 'plus', idempotency_key: KEY(6), max_price_cents: 500, max_vibes: 5 }, 'Billing gets the approved price as the most it may charge');
        // Approved at the full price, the end of the promotion takes nothing more than was approved: it goes through.
        plusOffer = { price_cents: 500, vibes: 5, full_price_cents: 700, promotion: { title: 'Launch', percent_off: 29, ends_at: new Date(Date.now() + 5000).toISOString() } };
        assert.strictEqual((await call('POST', '/api/wallet/membership', { body: { plan: 'plus', idempotency_key: KEY(7), max_price_cents: 700, max_vibes: 7 } })).status, 201);
        plusOffer = { price_cents: 500, vibes: 5 };

        // The review's point 2 (12-23): the person approves Plus at $5 (a promotion that ends in an hour). An operator
        // ends it between Network's read and its join; Billing's join prices Plus again at $7 when it charges. Only
        // Billing can hold that charge to the approval. A Billing that does not say its join enforces the limits gets no
        // join at all (nothing debited); one that does gets them and refuses the $7, and Network passes the refusal on.
        const promo = { price_cents: 500, vibes: 5, full_price_cents: 700, promotion: { title: 'Launch', percent_off: 29, ends_at: new Date(Date.now() + 3600000).toISOString() } };
        const endsBetween = () => { afterRead = () => { plusAtCharge = { price_cents: 700, vibes: 7 }; }; };
        for (const said of [null, [], ['max_price_cents'], ['max_vibes'], 'max_price_cents,max_vibes']) {
            joinLimits = said; plusOffer = promo; plusAtCharge = null; debited.length = 0;
            const before = joins();
            endsBetween();
            const r = await call('POST', '/api/wallet/membership', { body: { plan: 'plus', idempotency_key: KEY(8), max_price_cents: 500, max_vibes: 5 } });
            assert.strictEqual(r.status, 503, `a Billing that says ${JSON.stringify(said)} gets no join`);
            assert.strictEqual(r.body.error, 'wallet.membership_join_closed');
            assert.match(r.body.detail, /Nothing was charged/);
            assert.strictEqual(joins(), before, 'the join never reaches a Billing that would debit above the approval');
            assert.deepStrictEqual(debited, [], 'nothing is debited, at $7 or at all');
        }
        joinLimits = ['max_vibes', 'max_price_cents']; plusOffer = promo; plusAtCharge = null; debited.length = 0;
        {
            const before = joins();
            endsBetween();
            const r = await call('POST', '/api/wallet/membership', { body: { plan: 'plus', idempotency_key: KEY(8), max_price_cents: 500, max_vibes: 5 } });
            assert.strictEqual(joins(), before + 1, 'a Billing that enforces both limits gets the join');
            assert.deepStrictEqual(JSON.parse(asked.filter((a) => a.url === '/api/me/membership' && a.method === 'POST').pop().body),
                { plan: 'plus', idempotency_key: KEY(8), max_price_cents: 500, max_vibes: 5 }, 'with both limits');
            assert.strictEqual(r.status, 409, "Billing's refusal is passed on");
            assert.strictEqual(r.body.error, 'billing.price_changed');
            assert.deepStrictEqual(debited, [], 'the promotion ended between the read and the join: $7 is never debited');
        }
        plusOffer = { price_cents: 500, vibes: 5 }; plusAtCharge = null; joinLimits = ['max_price_cents', 'max_vibes'];
        assert.strictEqual((await call('POST', '/api/wallet/membership/cancel', { body: {} })).status, 200);

        const topup = await call('POST', '/api/wallet/topups', { body: { provider: 'stripe', amount_cents: 2000 } });
        assert.strictEqual(topup.status, 201);
        assert.strictEqual(topup.body.checkout_url, 'https://checkout.stripe.example/abc');

        // A write without a bearer token is refused before Billing (a cookie session alone is not enough).
        const noBearer = await call('POST', '/api/wallet/vibes/from-balance', { tok: null, body: { vibes: 1000, idempotency_key: KEY(3) } });
        assert.strictEqual(noBearer.status, 401);

        // The charge carries only an app id: Network fills the name from its own app registry, and never overwrites one.
        const enriched = await createWalletRoutes.enrichCharge(db, { charge: { id: VCH, app: APP, amount: 50 } });
        assert.strictEqual(enriched.charge.app.name, 'Sticker Cats');
        const typed = await createWalletRoutes.enrichCharge(db, { charge: { id: VCH, app: { id: APP, name: 'The app’s own name' } } });
        assert.strictEqual(typed.charge.app.name, 'The app’s own name');

        // The pay sheet's charge: a vch_ id only, forwarded with the person's token.
        bad = await call('GET', '/api/wallet/charge/javascript:alert(1)');
        assert.strictEqual(bad.status, 404);
        const charge = await call('GET', `/api/wallet/charge/${VCH}`);
        assert.strictEqual(charge.status, 200);
        assert.strictEqual(charge.body.charge.app.name, 'Sticker Cats');
        assert.strictEqual(charge.body.vibes.credit, 1250);
        const paid = await call('POST', `/api/wallet/charge/${VCH}/pay`, { body: { idempotency_key: KEY(4) } });
        assert.strictEqual(paid.status, 200);
        assert.strictEqual(paid.body.charge.status, 'paid');
        assert.deepStrictEqual(JSON.parse(asked.find((a) => a.url === `/api/me/vibes/charges/${VCH}/pay`).body), { idempotency_key: KEY(4) });
        const cancelled = await call('POST', `/api/wallet/charge/${VCH}/cancel`, { body: {} });
        assert.strictEqual(cancelled.status, 200);
        chargeMode = 'missing';
        const missing = await call('GET', `/api/wallet/charge/${VCH}`);
        assert.strictEqual(missing.status, 404);
        chargeMode = 'ok';

        // Rates are cached: a second page does not ask Billing again for prices.
        const before = asked.filter((a) => a.url === '/api/v1/rates').length;
        await call('GET', '/api/wallet/rates');
        assert.strictEqual(asked.filter((a) => a.url === '/api/v1/rates').length, before, 'the pack prices are cached for a minute');

        // ── The pages ─────────────────────────────────────────
        const walletHtml = read('public', 'wallet.html');
        const payHtml = read('public', 'pay.html');
        const css = read('public', 'css', 'wallet.css');
        const payJs = read('public', 'js', 'wallet', 'pay.js');
        const pageJs = read('public', 'js', 'wallet', 'page.js');
        const sheets = read('public', 'js', 'wallet', 'sheets.js');
        const routesJs = read('server', 'wallet', 'routes.js');
        for (const page of [walletHtml, payHtml]) {
            assert.ok(page.includes('<!--ov:look-boot-->'), 'both pages paint the kept look before their stylesheet');
            assert.ok(page.includes('/shared/kit.css') && page.includes('/css/wallet.css'), 'the shared kit and the wallet styles');
            assert.ok(page.indexOf('/shared/kit.css') > page.indexOf('<!--ov:look-boot-->'), 'look-boot comes before any stylesheet');
            assert.match(page, /<meta name="robots" content="noindex, nofollow">/);
        }
        assert.match(walletHtml, /id="w-cards"/);
        assert.match(walletHtml, />Balance</);
        assert.match(walletHtml, />Vibes</);
        assert.match(walletHtml, />OpenCoins</);
        assert.match(walletHtml, />Add money</);
        assert.match(walletHtml, />Move to a project</);
        assert.match(walletHtml, />Add Vibes</, 'the one top-up is Add Vibes (12-10: Vibes are the account balance)');
        assert.doesNotMatch(walletHtml, /Get Vibes/);
        assert.match(walletHtml, /Earned by watching, chatting and quests; spent on items\. No cash value\./, 'OpenCoins say they are free points with no cash value (one currency, D13)');
        // Vibes say they are a credit balance for OpenVibe's goods and services (the owner, 12-11), with the facts a tap away.
        assert.match(walletHtml, /<span class="w-kind">Your credit balance<\/span>/);
        assert.match(walletHtml, /<summary>What are Vibes\?<\/summary>/);
        assert.match(walletHtml, /Not a bank account: Vibes earn no interest/);
        assert.match(pageSrc, /of credit\. Spend it on AI, desktops, items, tips and memberships\./);
        // A shaky read is asked again before the page gives up, and Back reads again (the owner, 12-11: "Broke after hitting back").
        assert.match(pageSrc, /const RETRY_MS = \[1500, 4000\]/);
        assert.match(pageSrc, /addEventListener\('pageshow', \(e\) => \{ if \(e\.persisted && DATA\) load\(\); \}\)/);
        assert.match(walletHtml, /id="w-vibes-line"/);
        assert.match(walletHtml, /id="w-projects-sec"/);
        assert.match(walletHtml, /Where each works/);
        assert.ok(!/Credits/i.test(walletHtml + payHtml), 'the public word is Balance, never Credits');
        assert.ok(!/\bEarn(ing)? Vibes\b/i.test(walletHtml + payHtml + sheets + payJs), 'Vibes are bought and spent, never earned');
        assert.ok(!/<input\b|<form\b|card number/i.test(payHtml), 'the pay sheet itself never holds a card form');
        assert.match(payJs, /postMessage\(\{ type: 'ov-vibes-pay', status, charge_id: c\.id \}, u\.origin\)/, 'the opener is posted to the return_url origin only');
        assert.match(payJs, /W\.httpsUrl\(c\.returnUrl\)/, 'the return URL is https and never arbitrary');
        assert.match(css, /max-width: 420px/, 'the pay card is 420 px at most');
        assert.match(css, /\.w-cards \{ display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/, 'three cards in a row');
        assert.match(css, /@media \(max-width: 899px\) \{ \.w-cards, \.w-cards\.is-one \{ grid-template-columns: minmax\(0, 1fr\); \}/, 'they stack on a phone');
        assert.match(css, /\.w-cards\.is-one \{ grid-template-columns: minmax\(0, 2fr\) minmax\(0, 1fr\); \}/, 'one currency: Vibes wide, OpenCoins beside it');
        assert.match(pageJs, /document\.querySelector\('\.w-card--balance'\)\.hidden = one;/, 'no Balance card while Balance is not open');
        // From the first paint, before page.js reads the settings (12-09, UI note #286: the Balance card, Add money, Move to
        // a project, the Balance filter and Your projects flashed while the wallet loaded).
        assert.match(walletHtml, /<section class="w-card w-card--balance" aria-labelledby="w-balance-h" hidden>/, 'the Balance card starts hidden');
        assert.match(walletHtml, /<section class="w-sec" id="w-projects-sec" aria-labelledby="w-projects-h" hidden>/, 'Your projects starts hidden');
        assert.match(walletHtml, /data-filter="balance" aria-pressed="false" hidden>Balance</, 'the Balance filter starts hidden');
        assert.match(walletHtml, /<div class="w-cards is-one" id="w-cards">/, 'the cards start in their one-currency layout');
        assert.match(pageJs, /M\.vibesAt\(vibesCount\(\), scale\(\)\)/, 'Vibes at their scale');
        assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'wallet', 'sheets.js'), 'utf8'), /M\.vibesAt\(p\.bits, ctx && ctx\.scale\)/, 'packs at their scale');
        assert.match(css, /min-height: 44px/, 'tap targets reach 44 px');
        assert.ok(!/w-project-id/.test(pageJs), 'project rows do not print the raw project id');
        assert.match(pageJs, /w-project-ext/, 'the project name links out with a small arrow');
        assert.match(pageJs, /Available \$\{M\.money\(p\.available_nano_usd\)\}/, 'Available appears under the name only with held money');
        assert.match(pageJs, /w-act-amt--stack/, 'one transaction with both currencies stacks its two amounts');
        assert.match(pageJs, /li\.dataset\.kinds/, 'the filters read every currency on the row');
        assert.match(css, /\.w-act-amt--stack/, 'the stacked amounts are laid out');
        assert.match(routesJs, /\/api\/me\/activity/, 'Billing\'s person-token activity route is tried first');
        assert.match(routesJs, /TEMPORARY FALLBACK/, 'the service-token journal read is marked as the fallback');
        assert.ok(!/spinner|@keyframes[^}]*rotate/i.test(css + walletHtml + payHtml + sheets + payJs), 'nothing spins');
        assert.ok(!/parseFloat\s*\(/.test(read('public', 'js', 'wallet', 'money.js') + read('server', 'wallet', 'routes.js')), 'money never becomes a float');
        assert.ok(!/\.credits|credits\./.test(read('server', 'wallet', 'routes.js')), 'the API speaks Balance');

        console.log('wallet: money words, activity, proxies, pay sheet and both pages ok');
    } finally {
        server.close();
        billing.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
