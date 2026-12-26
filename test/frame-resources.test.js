'use strict';
let vibesV2 = false;   // the fake Billing answers Vibes v2 (scale 0) while set
/**
 * GET /api/frame/resources (server/frame/resources.js; plan §AD.17): everything an answer can run on, for the person, in
 * one read. Signed out: 401. Signed in: OpenVibe.AI's free allowance today, the person's own keys (a provider, a state
 * and a time: never a key, a hint or an account), which services may use them, and Billing's Balance; all read with the
 * person's own token; a service that does not answer leaves its part empty and is named in `partial`.
 *   node test/frame-resources.test.js
 */
const assert = require('assert');
const { createResources } = require('../server/frame/resources');

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const AUTH = 'Bearer tok_abcdefghijklmnopqrstuvwxyz';

(async () => {
    let billingUp = true;
    const asked = [];
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        asked.push([u.host, u.pathname, init.headers.Authorization]);
        if (u.pathname === '/api/v1/me/allowance') return reply(200, { allowance: { tier: 'standard', unlimited: false, tokens: 50000, used: 12000, left: 38000, resets_at: '2026-11-18T00:00:00.000Z' } });
        if (u.pathname === '/api/v1/me/credentials') return reply(200, { credentials: [
            { provider: 'anthropic', status: 'ok', checked_at: '2026-11-17T03:00:00Z', hint: 'sk-…AbCd', key: 'sk-secret-should-never-pass', label: 'my work account' },
            { id: 'openrouter', status: 'failed' }, { provider: 'Bad Provider!' },
        ] });
        if (u.pathname === '/api/v1/me/key-apps') return reply(200, { apps: [{ subject: 'usr_x', service: 'actor', provider: 'anthropic' }, { service: 'actor', provider: '<x>' }, { service: 'codes', provider: '*' }, { service: 'actor', provider: 'openrouter' }] });
        if (u.pathname === '/api/v1/me/wallet') return billingUp ? reply(200, { balances: { vibes: { label: 'Vibes', amount: vibesV2 ? '400' : '484', currency: 'vibes-bits', scale: vibesV2 ? 0 : 2 }, balance: { amount: '1234', scale: 9, currency: 'USD', purpose: 'Real money for AI and paid features.' } } }) : reply(503, {});
        return reply(404, {});
    };
    const svcUrl = (name, fallback) => ({ ai: 'http://ai.test', billing: 'http://billing.test' }[name] || fallback);
    let pcsUp = true;
    const computers = async (subject) => {
        if (!pcsUp) throw new Error('Bot did not answer');
        assert.strictEqual(subject, 'usr_me', 'the person\'s own computers');
        return [{ kind: 'machine', id: 'dev_tower', name: 'Tower', online: true }, { kind: 'machine', id: 'dev_old', name: 'Old', online: false, disabled: true }];
    };
    const r = createResources({ svcUrl, fetchImpl, computers, log: { warn() {} } });

    const out = await r.get({ auth: '' });
    assert.strictEqual(out.status, 401, 'signed out');

    const got = await r.get({ auth: AUTH, subject: 'usr_me' });
    assert.strictEqual(got.status, 200);
    assert.deepStrictEqual(got.body.allowance, { tier: 'standard', unlimited: false, tokens: 50000, used: 12000, left: 38000, resets_at: '2026-11-18T00:00:00.000Z' });
    assert.deepStrictEqual(got.body.keys, [{ provider: 'anthropic', status: 'ok', checked_at: '2026-11-17T03:00:00Z' }, { provider: 'openrouter', status: 'failed', checked_at: null }], 'names and states only');
    assert.ok(!JSON.stringify(got.body).includes('secret') && !JSON.stringify(got.body).includes('AbCd') && !JSON.stringify(got.body).includes('work account'), 'no key, hint or account name');
    assert.deepStrictEqual(got.body.key_apps, [{ service: 'actor', providers: ['anthropic', 'openrouter'] }, { service: 'codes', providers: ['*'] }], 'one row per service, as AI\'s rows group');
    // D13 (12-09): what pays past the free AI is the person's Vibes (Billing #409), never the separate Balance.
    assert.deepStrictEqual(got.body.balance, { amount: '484', scale: 2, currency: 'vibes', purpose: 'Your Vibes pay for AI past the free allowance, by the cent (1.00 Vibes is $1).' });
    // Vibes v2 (12-11, Billing #442): whole Vibes, 100 Vibes = $1, and the line says so (a UI note had it say 1.00 = $1).
    vibesV2 = true;
    const v2 = await r.get({ auth: AUTH, subject: 'usr_me' });
    assert.deepStrictEqual(v2.body.balance, { amount: '400', scale: 0, currency: 'vibes', purpose: 'Your Vibes pay for AI past the free allowance (100 Vibes is $1).' });
    vibesV2 = false;
    assert.deepStrictEqual(got.body.partial, []);
    // The road, in the one order (openvibe-sdk/agents/roads): 38,000 left covers an agent turn, so the free AI takes it.
    assert.deepStrictEqual([got.body.road.agent.road, got.body.road.agent.need, got.body.road.chat.road], ['free', 12000, 'free']);
    assert.match(got.body.road.agent.say, /free AI answers \(38k tokens left today\)/);
    assert.ok(asked.every(([, , a]) => a === AUTH), 'every read as the person');
    assert.deepStrictEqual([...new Set(asked.map(([h]) => h))].sort(), ['ai.test', 'billing.test']);

    // Less left than an agent turn takes: the key AI lets Actor use (anthropic, ok; openrouter failed), then the computer.
    const lowFetch = async (url, init) => (new URL(url).pathname === '/api/v1/me/allowance'
        ? reply(200, { allowance: { tier: 'standard', unlimited: false, tokens: 50000, used: 46000, left: 4000, resets_at: '2026-11-18T00:00:00.000Z' } }) : fetchImpl(url, init));
    const low = await createResources({ svcUrl, fetchImpl: lowFetch, computers, log: { warn() {} } }).get({ auth: AUTH, subject: 'usr_me' });
    assert.deepStrictEqual([low.body.road.agent.road, low.body.road.agent.provider], ['key', 'anthropic']);
    assert.deepStrictEqual(low.body.road.agent.ladder.map((s) => [s.road, s.open]), [['choice', false], ['free', false], ['key', true]]);
    assert.strictEqual(low.body.road.chat.road, 'free', 'Chat\'s one model answers with anything left');
    const noKeyFetch = async (url, init) => (new URL(url).pathname === '/api/v1/me/key-apps' ? reply(200, { apps: [] }) : lowFetch(url, init));
    const pc = await createResources({ svcUrl, fetchImpl: noKeyFetch, computers, log: { warn() {} } }).get({ auth: AUTH, subject: 'usr_me' });
    assert.deepStrictEqual([pc.body.road.agent.road, pc.body.road.agent.machine], ['computer', { id: 'dev_tower', name: 'Tower' }], 'the online one, not the offline one');
    pcsUp = false;
    const none = await createResources({ svcUrl, fetchImpl: noKeyFetch, computers, log: { warn() {} } }).get({ auth: AUTH, subject: 'usr_me' });
    assert.deepStrictEqual([none.body.road.agent.road, none.body.road.agent.chat_only, none.body.partial], ['none', true, ['computers']]);
    pcsUp = true;

    billingUp = false;
    const part = await r.get({ auth: AUTH });
    assert.strictEqual(part.body.balance, null);
    assert.deepStrictEqual(part.body.partial, ['billing'], 'the part that did not answer is named');
    assert.ok(part.body.allowance, 'the rest stands');
    // Each coding agent on the person's computers with its windows (2026-11-17, the owner: "usage stats and tokens and all
    // that for each harness"), from Bot's machines and the fleet each Link reports; nothing but labels and numbers passes.
    const fleet = async (subject) => {
        assert.strictEqual(subject, 'usr_me');
        return [
            { id: 'dev_tower', name: 'Tower', fleet: [
                { agent: 'claude', name: 'Claude Code', installed: true, signed_in: true, windows: [{ name: '5-hour', pct: 40, resets_at: '2026-11-17T20:00:00Z' }, { name: 'weekly', used: 30, limit: 100 }], key: 'sk-never' },
                { agent: 'codex', installed: false },
            ] },
            { id: 'dev_lap', name: 'Laptop', fleet: [{ agent: 'claude', name: 'Claude Code', signed_in: false, windows: [{ name: '5-hour', pct: 72 }] }] },
            { id: 'dev_old', name: 'Old' },
        ];
    };
    const withUse = await createResources({ svcUrl, fetchImpl, computers, fleet, log: { warn() {} } }).get({ auth: AUTH, subject: 'usr_me' });
    assert.deepStrictEqual(withUse.body.harnesses, [{ agent: 'claude', name: 'Claude Code', machines: ['Tower', 'Laptop'], signed_in: true,
        windows: [{ name: '5-hour', pct: 72, resets_at: null }, { name: 'weekly', pct: 30, resets_at: null }] }],
    'each coding agent once, where it is, signed in on one, the fullest reading of a window; one not installed is left out');
    assert.ok(!JSON.stringify(withUse.body).includes('sk-never'), 'no key');
    // Without a fleet reader (or nothing reported yet): no harnesses, and the rest still answers.
    assert.deepStrictEqual(got.body.harnesses, []);

    // road.code (11-18, plan §AD.28 item 4): Code mode's next task on the coding order. Tower is online with Claude Code
    // signed in and room; the laptop's Claude Code is signed out; Codex on the desk is out of its week.
    const coding = async () => [
        { id: 'dev_desk', name: 'Desk', online: true, fleet: [{ agent: 'codex', name: 'Codex', installed: true, signed_in: true, windows: [{ name: 'week', pct: 100 }] }] },
        { id: 'dev_tower', name: 'Tower', online: true, fleet: [{ agent: 'claude-code', name: 'Claude Code', installed: true, signed_in: true, windows: [{ name: '5-hour', pct: 40 }] }] },
        { id: 'dev_lap', name: 'Laptop', online: true, fleet: [{ agent: 'claude-code', name: 'Claude Code', installed: true, signed_in: false }] },
    ];
    const code = (await createResources({ svcUrl, fetchImpl, computers, fleet: coding, log: { warn() {} } }).get({ auth: AUTH, subject: 'usr_me' })).body.road.code;
    assert.deepStrictEqual([code.road, code.harness, code.plan, code.machine], ['plan', 'claude-code', 'Anthropic', { id: 'dev_tower', name: 'Tower' }], JSON.stringify(code));
    assert.match(code.say, /^(Claude Code|claude-code) runs it on Tower, on your Anthropic plan\.$/);
    // Nothing of theirs can: the key AI allows for Codes ('*' above) takes it; the agent and chat roads are unchanged.
    const keyed = (await createResources({ svcUrl, fetchImpl, computers, fleet: async () => [], log: { warn() {} } }).get({ auth: AUTH, subject: 'usr_me' })).body.road;
    assert.deepStrictEqual([keyed.code.road, keyed.code.provider, keyed.agent.road], ['key', 'anthropic', 'free']);

    // Plan card 59: a Link from before Codes #802 reports a promotional credit among the windows. A credit expires, it never
    // resets: it is no plan window in "Your AI" (no meter, its expiry no reset), and a credit spent to 99 % never makes
    // Codex's week with room look full. An agent whose only reading is a spent credit still reads as spent, with no reset.
    const credited = async () => [
        { id: 'dev_desk', name: 'Desk', online: true, fleet: [
            { agent: 'codex', name: 'Codex', installed: true, signed_in: true, windows: [
                { name: 'week', pct: 20, resets_at: '2026-12-28T00:00:00Z' },
                { name: 'promo', kind: 'promo', pct: 99, expires_at: '2026-12-25T00:00:00Z', resets_at: '2026-12-25T00:00:00Z' },
                { name: 'bonus', pct: 97, expires_at: '2026-12-26T00:00:00Z' },
                { name: 'credits', kind: 'credits', pct: 30, resets_at: '2026-12-29T00:00:00Z' },
            ] },
            { agent: 'claude-code', name: 'Claude Code', installed: true, signed_in: true, windows: [
                { name: 'api credit', type: 'credit_grant', pct: 100, expires_at: '2026-12-27T00:00:00Z', resets_at: '2026-12-27T00:00:00Z' },
            ] },
        ] },
    ];
    const withCredit = (await createResources({ svcUrl, fetchImpl, computers, fleet: credited, log: { warn() {} } }).get({ auth: AUTH, subject: 'usr_me' })).body;
    assert.deepStrictEqual(withCredit.harnesses.map((x) => [x.agent, x.windows]), [
        ['codex', [{ name: 'week', pct: 20, resets_at: '2026-12-28T00:00:00Z' }, { name: 'credits', pct: 30, resets_at: '2026-12-29T00:00:00Z' }]],
        ['claude-code', [{ name: 'api credit', pct: 100, resets_at: null }]],
    ], 'a credit among the windows is no plan window and its expiry no reset; a plan named credits that resets stays');
    assert.deepStrictEqual([withCredit.road.code.road, withCredit.road.code.harness], ['plan', 'codex'], JSON.stringify(withCredit.road.code));
    const { codeFleetOf } = require('../server/frame/resources');
    assert.deepStrictEqual((codeFleetOf(await credited())).map((f) => [f.harness, f.window_left]), [['codex', null], ['claude-code', 0]],
        'a spent credit never fills a plan with room; a spent credit that is all an agent has is still spent');
    console.log('  ✓ a credit among a Link\'s windows is no plan window, no reset and never fills a plan');

    console.log('frame-resources: one read of your AI (allowance, keys by name, who may use them, Balance), as you, nothing secret');
})().catch((err) => { console.error(err); process.exit(1); });
