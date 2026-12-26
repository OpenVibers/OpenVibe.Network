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

        // Agents with only a credit never take a plan agent's place: the Shared menu out today draws windows only, so
        // the plan agents it gets are the six it got before credits came, and a credit-only agent fills what is left.
        const creditOnly = (n) => ({ agent: `c${n}`, name: `C${n}`, windows: [], credit_expiry: [{ name: 'promo', balance: 2, currency: 'USD', expires_at: at(5 * H) }] });
        const planned = (n) => ({ agent: `w${n}`, name: `W${n}`, windows: [{ name: 'week', used_pct: 10, resets_at: at(9 * H) }] });
        answers['Bearer many-token'] = { agents: [creditOnly(1), creditOnly(2), creditOnly(3), planned(1), planned(2), planned(3), planned(4)] };
        answers['Bearer full-token'] = { agents: [creditOnly(1), planned(1), planned(2), planned(3), planned(4), planned(5), planned(6), planned(7)] };
        user = 3;
        assert.deepStrictEqual((await get('Bearer many-token')).map((a) => a.agent), ['c1', 'c2', 'w1', 'w2', 'w3', 'w4'],
            'all four plan agents, and credit-only agents only in the places left');
        user = 4;
        assert.deepStrictEqual((await get('Bearer full-token')).map((a) => a.agent), ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'],
            'six plan agents leave no place for a credit');
        console.log('  ✓ a credit-only agent never pushes a plan agent out of the six');

        // The kept answer still holds what comes next: when the soonest credit expires within the minute, the third
        // takes its place; a balance that is nothing to the cent, or too large to say, is no reading.
        answers['Bearer three-token'] = { agents: [{ agent: 'codex', name: 'Codex', windows: [], credit_expiry: [
            { name: 'first', balance: 1, currency: 'USD', expires_at: at(clock - T0 + 30_000) },
            { name: 'second', balance: 1, currency: 'USD', expires_at: at(clock - T0 + H) },
            { name: 'third', balance: 1, currency: 'USD', expires_at: at(clock - T0 + 2 * H) },
            { name: 'crumb', balance: 0.004, currency: 'USD', expires_at: at(clock - T0 + 10 * 60_000) },
            { name: 'huge', balance: 1e307, currency: 'USD', expires_at: at(clock - T0 + 20 * 60_000) },
        ] }] };
        user = 5;
        assert.deepStrictEqual((await get('Bearer three-token'))[0].credits.map((c) => [c.name, c.balance]), [['first', 1], ['second', 1]]);
        const asked = seen.length;
        clock += 31_000;
        assert.deepStrictEqual((await get('Bearer three-token'))[0].credits.map((c) => [c.name, c.balance]), [['second', 1], ['third', 1]],
            'the third credit comes up from the kept answer; a crumb or a balance too large to say never shows');
        assert.strictEqual(seen.length, asked, 'from the kept answer');
        console.log('  ✓ the kept answer brings the next credit up; a balance of nothing or past saying is no reading');
    } finally {
        server.close(); codes.close();
    }
    console.log('menu-usage-credit: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
