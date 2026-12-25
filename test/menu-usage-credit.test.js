'use strict';
// The menu's AI plans, plan card 59 (W3-USAGE-04): a promotional credit that expires soon reaches the menu as its own
// `credits` reading with `expires_at`, never as a window with a reset. A credit that came among the windows is dropped;
// a credit with no date, no known balance, nothing left or more than 14 days away is not passed on; one that expires
// while the answer is kept is gone on the next read; another person's token never gets this person's credits.
const assert = require('assert');
const http = require('http');
const express = require('express');
const createUsageRoutes = require('../server/usage/routes');

const T0 = Date.parse('2026-12-24T12:00:00.000Z');
const at = (ms) => new Date(T0 + ms).toISOString();
const H = 3600_000;

(async () => {
    const seen = [];
    const answers = {
        'Bearer ada-token': { agents: [
            { agent: 'codex', name: 'Codex',
                windows: [
                    { name: 'week', used_pct: 30, resets_at: at(120 * H) },
                    { name: 'promo', used_pct: 0, kind: 'credit_expiry', expires_at: at(72 * H), resets_at: at(72 * H) },
                    { name: 'bonus', used_pct: 10, expires_at: at(48 * H) },
                ],
                credit_expiry: [
                    { name: 'promo', balance: 4.5, currency: 'usd', expires_at: at(72 * H), key: 'sk-not-passed', account: 'ada@example.com' },
                    { name: 'last minute', balance: '1.25', currency: 'USD', expires_at: at(30_000) },
                    { name: 'trial', balance: 1, currency: 'USD', expires_at: at(-2 * H) },
                    { name: 'no date', balance: 3 },
                    { name: 'bad date', balance: 3, expires_at: 'soon' },
                    { name: 'unknown', balance: null, expires_at: at(24 * H) },
                    { name: 'spent', balance: 0, expires_at: at(24 * H) },
                    { name: 'yes', balance: true, expires_at: at(24 * H) },
                    { name: 'far', balance: 9, expires_at: at(60 * 24 * H) },
                ] },
            { agent: 'claude-code', name: 'Claude Code', windows: [],
                credit_expiry: [{ name: 'api credit', balance: 2, currency: 'EUR', expires_at: at(20 * H) }] },
            { agent: 'cmd', name: 'Command Code', windows: [],
                credit_expiry: [{ name: 'gone', balance: 5, currency: 'USD', expires_at: at(10_000) }] },
        ] },
        'Bearer bo-token': { agents: [{ agent: 'codex', name: 'Codex', windows: [{ name: 'week', used_pct: 50, resets_at: at(10 * H) }] }] },
    };
    const codes = http.createServer((req, res) => {
        seen.push(req.headers.authorization);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answers[req.headers.authorization] || { agents: [] }));
    });
    await new Promise((r) => codes.listen(0, '127.0.0.1', r));
    let clock = T0;
    let user = 1;
    const requireAuth = (req, res, next) => { req.user = { id: user }; next(); };
    const app = express();
    app.use('/api/me/usage', createUsageRoutes(requireAuth, { codesUrl: `http://127.0.0.1:${codes.address().port}`, now: () => clock }));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const get = async (token) => (await (await fetch(`http://127.0.0.1:${server.address().port}/api/me/usage`, { headers: { Authorization: token } })).json()).agents;
    try {
        const first = await get('Bearer ada-token');
        assert.deepStrictEqual(first, [
            { agent: 'codex', name: 'Codex',
                windows: [{ name: 'week', left_pct: 70, resets_at: at(120 * H) }],
                credits: [
                    { name: 'last minute', balance: 1.25, currency: 'USD', expires_at: at(30_000) },
                    { name: 'promo', balance: 4.5, currency: 'USD', expires_at: at(72 * H) },
                ] },
            { agent: 'claude-code', name: 'Claude Code', windows: [], credits: [{ name: 'api credit', balance: 2, currency: 'EUR', expires_at: at(20 * H) }] },
            { agent: 'cmd', name: 'Command Code', windows: [], credits: [{ name: 'gone', balance: 5, currency: 'USD', expires_at: at(10_000) }] },
        ]);
        const text = JSON.stringify(first);
        assert(!/sk-not-passed|ada@example|trial|no date|bad date|unknown|spent|"yes"|far|bonus/.test(text), 'only known, soon, unspent credits; no key or account');
        for (const a of first) for (const c of a.credits) assert(!('resets_at' in c), 'a credit never carries a reset');
        console.log('  ✓ a credit that expires soon is its own reading with expires_at, never a window or a reset');

        clock += 31_000;
        const later = await get('Bearer ada-token');
        assert.strictEqual(seen.length, 1, 'still the kept answer');
        assert.deepStrictEqual(later.map((a) => [a.agent, a.credits.map((c) => c.name)]), [['codex', ['promo']], ['claude-code', ['api credit']]],
            'credits that expired while kept are gone, and an agent left with nothing is gone');
        console.log('  ✓ a credit that expires while the answer is kept is gone on the next read');

        user = 2;
        const bo = await get('Bearer bo-token');
        assert.deepStrictEqual(bo, [{ agent: 'codex', name: 'Codex', windows: [{ name: 'week', left_pct: 50, resets_at: at(10 * H) }], credits: [] }]);
        assert.deepStrictEqual(seen, ['Bearer ada-token', 'Bearer bo-token']);
        console.log('  ✓ another person gets only their own reading');
    } finally {
        server.close(); codes.close();
    }
    console.log('menu-usage-credit: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
