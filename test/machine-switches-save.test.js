'use strict';
// The switches on a machine's card save, however many are tapped at once (12-22, the owner about openvibe.link/machines:
// "changing settings on these is buggy and doesnt work properly sometimes or if i do a bunch at once idk seems to fail to
// save"). A hub that answers slowly and keeps what it is told, the real my/machines.js and my/access.js on a tiny DOM.
const assert = require('assert');
const { page } = require('./helpers/machines-page');

const ROLES = [{ id: 'codes.worker' }, { id: 'desks.host' }, { id: 'ai.host' }, { id: 'bot.robot' }];
const FIELD = { 'agent-computer': 'agent_computer', 'watch-probe': 'watch_probe', 'ai-models': 'ai_models', 'shared-desks': 'shared_desks', 'shared-desktops': 'shared_desktops', 'shared-jobs': 'shared_jobs' };
const wait = (ms) => new Promise((go) => { setTimeout(go, ms); });
const until = async (what, ok) => { for (let i = 0; i < 400; i++) { if (ok()) return; await wait(10); } assert.fail(`never: ${what}`); };

/** Bot as the hub sees it: each answer takes a moment, and says what is saved then. `fault(method, path, body)` may refuse. */
function hub({ roles = [], on = [], ms = 15, fault = () => null } = {}) {
    const saved = { roles, access: { others_may_ask: false, anyone_may_ask: false, auto_agent_send: false, agents_talk: false }, controls: {
        computer: true, probe: true, level: 'trusted', screen: { available: false }, desk: { available: true, sandboxed: true, max: 7, kinds: ['browser', 'desktop'] },
        ai: { available: true, models: 7 }, worker: { classes: ['code'], serve_others: true }, ...Object.fromEntries(Object.values(FIELD).map((f) => [f, on.includes(f)])) } };
    const machine = () => JSON.parse(JSON.stringify({ id: 'dev_1', principal_id: 'lnk_1', kind: 'onboard', online: true, name: 'ov-node-01', running: [], roles: saved.roles, controls: saved.controls }));
    let open = 0;
    const state = { saved, most: 0 };
    state.answers = async (method, url, body) => {
        if (url === '/api/v1/machines/roles') return { roles: ROLES };
        if (method !== 'GET') { open += 1; state.most = Math.max(state.most, open); }
        await wait(ms);
        try {
            const no = fault(method, url, body);
            if (no) return no;
            const route = (/^\/api\/v1\/machines\/dev_1\/(.+)$/.exec(url) || [])[1];
            if (method === 'PUT' && route === 'roles') saved.roles = [...body.roles];
            else if (method === 'POST' && FIELD[route]) saved.controls[FIELD[route]] = body.on;
            else if (/access-settings$/.test(url)) { Object.assign(saved.access, body || {}); return { settings: { ...saved.access } }; }
            else if (method === 'GET' && url === '/api/v1/machines') return { machines: [machine()] };
            else if (method !== 'GET' || route !== undefined) throw new Error(`unexpected ${method} ${url}`);
            return { machine: machine() };
        } finally { if (method !== 'GET') open -= 1; }
    };
    return state;
}
async function card(h, more = {}) {
    const p = page({ answers: h.answers, access: true, realTimers: true, ...more });
    await p.sandbox.loadMachines();
    const el = p.ids['mc-list'].children[0];
    const box = (end) => el.querySelectorAll('input').find((n) => (n.getAttribute('id') || '') === `mc-dev_1-${end}`);
    await until('the access switches are read', () => !box('agents_talk') || box('agents_talk').disabled === false);
    return { p, el, box, tap: (end) => { const b = box(end); assert.ok(b, `a switch ${end}`); if (b.disabled) return; b.checked = !b.checked; b.fire('change'); },
        row: (end) => box(end).parent, still: () => until('every save is done', () => !el.all((n) => ['saving', 'again'].includes(n.getAttribute('data-save'))).length) };
}
const ALL = ['codes', 'desks', 'agent', 'ai', 'watch', 'robot', 'lend', 'lend-desktops', 'jobs', 'auto_agent_send', 'agents_talk', 'others_may_ask', 'anyone_may_ask'];

(async () => {
    // ── Every switch on the card, one after another with no wait: every one is saved, and none was ever locked ──
    {
        const h = hub();
        const c = await card(h);
        for (const end of ALL) c.tap(end);
        for (const end of ALL) assert.strictEqual(c.box(end).checked, true, `${end} moved at once`);
        assert.ok(ALL.every((end) => c.box(end).disabled !== true), 'no switch is locked while another saves');
        assert.strictEqual(c.row('ai').getAttribute('data-save'), 'saving', 'and says it is saving');
        await c.still();
        assert.deepStrictEqual([...h.saved.roles].sort(), ['ai.host', 'bot.robot', 'codes.worker', 'desks.host'], 'all four roles');
        for (const f of Object.values(FIELD)) assert.strictEqual(h.saved.controls[f], true, `${f} is saved`);
        assert.ok(Object.values(h.saved.access).every(Boolean), 'the four access switches');
        for (const end of ALL) assert.strictEqual(c.box(end).checked, true, `${end} still on`);
        assert.strictEqual(c.row('ai').getAttribute('data-save'), 'saved', 'each switch says it saved');
        assert.match(c.el.textContent, /Runs my coding tasks.*My AI models.*My agents may use it.*Lends desktops/, 'the words at the top follow');
        assert.match(c.el.textContent, /For you8.*For others5/, 'and the numbers on the tabs count the switches that are on');
    }

    // ── Taps while a save is on its way: the newest one wins, on the server and on the card ──
    {
        const h = hub({ roles: ['codes.worker'], on: ['agent_computer'] });
        const c = await card(h);
        c.tap('ai'); c.tap('agent'); await wait(5);
        c.tap('ai'); c.tap('desks'); c.tap('agent'); await wait(20);
        c.tap('ai'); c.tap('codes');
        await c.still();
        assert.deepStrictEqual([...h.saved.roles].sort(), ['ai.host', 'desks.host']);
        assert.strictEqual(h.saved.controls.ai_models, true);
        assert.strictEqual(h.saved.controls.agent_computer, true);
        assert.deepStrictEqual(['ai', 'desks', 'agent', 'codes'].map((end) => c.box(end).checked), [true, true, true, false]);
    }

    // ── Your phone changed a role after this page was opened: saving another one here leaves that alone ──
    {
        const h = hub({ roles: ['codes.worker'] });
        const c = await card(h);
        h.saved.roles = ['codes.worker', 'ai.host'];
        c.tap('desks');
        await c.still();
        assert.deepStrictEqual([...h.saved.roles].sort(), ['ai.host', 'codes.worker', 'desks.host']);
    }

    // ── A refusal moves only its own switch back, and the switch says why; the next tap clears it ──
    {
        let refuse = true;
        const h = hub({ fault: (m, url) => (refuse && /shared-desks$/.test(url) ? Object.assign(new Error('this computer cannot lend them'), { status: 409 }) : null) });
        const c = await card(h);
        c.tap('lend'); c.tap('jobs'); c.tap('agent');
        await c.still();
        assert.deepStrictEqual(['lend', 'jobs', 'agent'].map((end) => c.box(end).checked), [false, true, true]);
        assert.strictEqual(c.row('lend').getAttribute('data-save'), 'failed');
        assert.match(c.row('lend').textContent, /Not saved: this computer cannot lend them/);
        assert.doesNotMatch(c.row('jobs').textContent, /Not saved/);
        refuse = false;
        c.tap('lend');
        await c.still();
        assert.strictEqual(h.saved.controls.shared_desks, true);
        assert.doesNotMatch(c.row('lend').textContent, /cannot lend them/);
    }

    // ── A passing failure (too many at once, a server restarting, the connection) is tried again, not given up ──
    {
        const left = { roles: 1, 'ai-models': 2, 'agent-computer': 1 };
        const errors = { roles: { status: 503 }, 'ai-models': { status: 429 }, 'agent-computer': { network: true } };
        const h = hub({ ms: 2, fault: (m, url) => { const r = url.split('/').pop(); return m !== 'GET' && left[r] > 0 && left[r]-- ? Object.assign(new Error('busy'), errors[r]) : null; } });
        const c = await card(h);
        c.tap('ai'); c.tap('agent');
        await until('it says it is trying again', () => c.row('ai').getAttribute('data-save') === 'again');
        assert.strictEqual(c.box('ai').checked, true, 'the switch stays where you put it meanwhile');
        await c.still();
        assert.deepStrictEqual(h.saved.roles, ['ai.host']);
        assert.strictEqual(h.saved.controls.ai_models && h.saved.controls.agent_computer, true);
        assert.strictEqual(c.row('ai').getAttribute('data-save'), 'saved');
    }

    // ── The page closed right after the taps: what still waited its turn goes then ──
    {
        const h = hub();
        const c = await card(h);
        c.tap('codes'); c.tap('desks'); c.tap('ai');
        c.p.leave('pagehide');
        const put = c.p.calls.filter((x) => x[0] === 'PUT').pop();
        assert.deepStrictEqual([...put[2].roles].sort(), ['ai.host', 'codes.worker', 'desks.host']);
    }

    // ── Back on the page: a switch changed elsewhere shows as it is now, and the tab you were on stays ──
    {
        const h = hub({ roles: ['codes.worker'] });
        const c = await card(h);
        h.saved.roles = []; h.saved.controls.agent_computer = true;
        c.p.sandbox.Date = class extends Date { static now() { return super.now() + 60000; } };
        c.p.leave('visibilitychange');
        await until('the card follows', () => c.box('codes').checked === false);
        assert.strictEqual(c.box('agent').checked, true);
        assert.strictEqual(c.p.ids['mc-list'].children[0], c.el, 'the same card, not drawn again');
    }
    console.log('machine switches save: a dozen at once, taps while saving, another device, a refusal, a retry, a closed page');
})().catch((e) => { console.error(e); process.exit(1); });
