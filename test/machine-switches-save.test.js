'use strict';
// The switches on a machine's card save, however many are tapped at once (12-22, the owner about openvibe.link/machines:
// "changing settings on these is buggy and doesnt work properly sometimes or if i do a bunch at once idk seems to fail to
// save"), and the review of #1609: two pages at once, a page closed mid-save, a refused tap among newer ones, a late
// read, and a switch that is only partly on or not sure. The real my/machines.js and my/access.js on a tiny DOM, against
// a hub that keeps what it is told, with the real fence of server/registry/switch-intents.js. Nothing waits on a clock:
// the test holds the hub's requests and lets each arrive in the order it chooses.
const assert = require('assert');
const { page } = require('./helpers/machines-page');
const { createSwitchIntents } = require('../server/registry/switch-intents');

const ROLES = [{ id: 'codes.worker' }, { id: 'desks.host' }, { id: 'ai.host' }, { id: 'bot.robot' }];
const FIELD = { 'agent-computer': 'agent_computer', 'watch-probe': 'watch_probe', 'ai-models': 'ai_models', 'shared-desks': 'shared_desks', 'shared-desktops': 'shared_desktops', 'shared-jobs': 'shared_jobs' };
const ACCESS = ['others_may_ask', 'anyone_may_ask', 'auto_agent_send', 'agents_talk'];
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((go) => setImmediate(go)); };
const busy = (status, message = 'busy') => Object.assign(new Error(message), { status });

/**
 * The hub (Network in front of Bot) as one machine's state. `refuse(method, url, body)` may answer an Error instead of
 * changing anything; `lose(method, url, body)` changes it and then loses the answer (503). `h.hold(method, url, body)`
 * keeps a request back: 'arrive' = it reaches the hub only when delivered; 'answer' = the hub serves it now and the
 * answer comes back only when delivered.
 */
function hub({ roles = [], on = [], refuse = () => null, lose = () => false } = {}) {
    const fence = createSwitchIntents();
    const saved = { roles: [...roles], access: Object.fromEntries(ACCESS.map((k) => [k, false])), controls: {
        computer: true, probe: true, level: 'trusted', screen: { available: false }, desk: { available: true, sandboxed: true, max: 7, kinds: ['browser', 'desktop'] },
        ai: { available: true, models: 7 }, worker: { classes: ['code'], serve_others: true }, ...Object.fromEntries(Object.values(FIELD).map((f) => [f, on.includes(f)])) } };
    const machine = () => JSON.parse(JSON.stringify({ id: 'dev_1', principal_id: 'lnk_1', kind: 'onboard', online: true, name: 'ov-node-01', running: [], roles: saved.roles, controls: saved.controls }));
    const intent = (body) => (body && body.intent) || null;
    async function serve(method, url, body) {
        if (url === '/api/v1/machines/roles') return { roles: ROLES };
        if (method === 'GET' && url === '/api/v1/machines') return { machines: [machine()] };
        const no = refuse(method, url, body);
        if (no) return no;
        let out;
        const route = (/^\/api\/v1\/machines\/dev_1\/(.+)$/.exec(url) || [])[1];
        const role = (/^roles\/(.+)$/.exec(route || '') || [])[1];
        if (method === 'GET' && route === undefined && /\/dev_1$/.test(url)) out = { machine: machine() };
        else if (method === 'PUT' && route === 'roles') out = await fence.serial('roles', async () => { saved.roles = [...body.roles]; return { machine: machine() }; });
        else if (method === 'POST' && role) {
            const old = fence.stale('roles', `role:${role}`, intent(body));
            out = await fence.serial('roles', async () => {
                if (old) return { machine: machine(), stale: true };
                saved.roles = [...saved.roles.filter((r) => r !== role), ...(body.on ? [role] : [])];
                return { machine: machine() };
            });
        } else if (method === 'POST' && FIELD[route]) {
            const old = fence.stale(route, route, intent(body));
            out = await fence.serial(route, async () => {
                if (old) return { machine: machine(), stale: true };
                saved.controls[FIELD[route]] = body.on;
                return { machine: machine() };
            });
        } else if (/access-settings$/.test(url)) {
            if (method === 'PUT') {
                const good = ACCESS.filter((k) => typeof body[k] === 'boolean' && !fence.stale('access', k, intent(body)));
                await fence.serial('access', async () => {
                    for (const k of good) saved.access[k] = body[k];
                });
            }
            out = { settings: { ...saved.access } };
        } else return new Error(`unexpected ${method} ${url}`);
        return lose(method, url, body) ? busy(503, 'the hub did not answer') : out;
    }
    const h = { saved, pending: [], hold: () => false };
    h.answers = (method, url, body) => {
        const mode = h.hold(method, url, body);
        if (!mode) return serve(method, url, body).catch((e) => e);
        if (mode === 'answer') {
            const out = serve(method, url, body).catch((e) => e);
            return new Promise((go) => h.pending.push({ method, url, body, go: () => out.then(go) }));
        }
        return new Promise((go) => h.pending.push({ method, url, body, go: () => serve(method, url, body).catch((e) => e).then(go) }));
    };
    /** Let held requests arrive, oldest first, or newest first (`newest`), until none is held. */
    h.deliver = async ({ newest = false } = {}) => {
        while (h.pending.length) {
            const [r] = h.pending.splice(newest ? h.pending.length - 1 : 0, 1);
            await r.go();
            await flush();
        }
    };
    return h;
}

/** A page with the card on it. `close()` is the page going away: whatever it sends after never leaves the browser. */
async function card(h) {
    let closed = false;
    const p = page({ answers: (m, url, body) => (closed ? new Promise(() => {}) : h.answers(m, url, body)), access: true });
    await p.sandbox.loadMachines();
    await flush();
    const el = p.ids['mc-list'].children[0];
    const box = (end) => el.querySelectorAll('input').find((n) => (n.getAttribute('id') || '') === `mc-dev_1-${end}`);
    assert.strictEqual(box('agents_talk').disabled, false, 'the access switches are read');
    const c = {
        p, el, box, h,
        get el2() { return p.ids['mc-list'].children[0]; },
        tap: (end) => { const b = box(end); assert.ok(b, `a switch ${end}`); assert.ok(!b.disabled, `${end} is not locked`); b.checked = !b.checked; b.fire('change'); },
        row: (end) => box(end).parent,
        state: (end) => box(end).parent.getAttribute('data-save'),
        leave: () => { p.leave('pagehide'); closed = true; },
        back: async () => { p.sandbox.Date = class extends Date { static now() { return super.now() + 60000; } }; p.leave('visibilitychange'); await flush(); },
        /** Let every timer the page set run (a retry's pause), until no switch says it is trying again. */
        retries: async () => { for (let i = 0; i < 12 && el.all((n) => n.getAttribute('data-save') === 'again').length; i++) { await p.tick(); await flush(); } },
    };
    return c;
}
const ALL = ['codes', 'desks', 'agent', 'ai', 'watch', 'robot', 'lend', 'lend-desktops', 'jobs', 'auto_agent_send', 'agents_talk', 'others_may_ask', 'anyone_may_ask'];

(async () => {
    // ── Every switch on the card, one after another with no wait: every one is saved, and none was ever locked ──
    {
        const h = hub();
        const c = await card(h);
        h.hold = () => 'arrive';
        for (const end of ALL) c.tap(end);
        for (const end of ALL) assert.strictEqual(c.box(end).checked, true, `${end} moved at once`);
        assert.ok(ALL.every((end) => c.box(end).disabled !== true), 'no switch is locked while another saves');
        assert.strictEqual(c.state('ai'), 'saving', 'and says it is saving');
        await h.deliver();
        assert.deepStrictEqual([...h.saved.roles].sort(), ['ai.host', 'bot.robot', 'codes.worker', 'desks.host'], 'all four roles');
        for (const f of Object.values(FIELD)) assert.strictEqual(h.saved.controls[f], true, `${f} is saved`);
        assert.ok(Object.values(h.saved.access).every(Boolean), 'the four access switches');
        for (const end of ALL) assert.strictEqual(c.box(end).checked, true, `${end} still on`);
        assert.strictEqual(c.state('ai'), 'saved', 'each switch says it saved');
        assert.match(c.el.textContent, /Runs my coding tasks.*My AI models.*My agents may use it.*Lends desktops/, 'the words at the top follow');
        assert.match(c.el.textContent, /For you8.*For others5/, 'and the numbers on the tabs count the switches that are on');
    }

    // ── Taps while a save is on its way: the newest one wins, on the server and on the card ──
    {
        const h = hub({ roles: ['codes.worker'], on: ['agent_computer'] });
        const c = await card(h);
        h.hold = () => 'arrive';
        c.tap('ai'); c.tap('agent'); await flush();
        c.tap('ai'); c.tap('desks'); c.tap('agent');
        await h.deliver();
        c.tap('ai'); c.tap('codes');
        await h.deliver();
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
        await flush();
        assert.deepStrictEqual([...h.saved.roles].sort(), ['ai.host', 'codes.worker', 'desks.host']);
    }

    // ── Review 1: two pages save Codes and Desks from the same picture of the machine; both count, both say Saved ──
    {
        const h = hub();
        const one = await card(h), two = await card(h);
        h.hold = () => 'arrive';
        one.tap('codes'); two.tap('desks');
        await flush();
        await h.deliver();
        assert.deepStrictEqual([...h.saved.roles].sort(), ['codes.worker', 'desks.host'], 'neither role is lost');
        assert.strictEqual(one.state('codes'), 'saved');
        assert.strictEqual(two.state('desks'), 'saved');
    }

    // ── Review 1: the page closes while Codes is on its way and Desks was just tapped; the older save arrives last ──
    {
        const h = hub();
        const c = await card(h);
        h.hold = (m) => (m === 'GET' ? false : 'arrive');
        c.tap('codes'); await flush();
        c.tap('desks'); await flush();
        c.leave();
        await h.deliver({ newest: true });
        assert.deepStrictEqual([...h.saved.roles].sort(), ['codes.worker', 'desks.host'], 'both roles, whatever order they arrive in');
    }

    // ── Review 1: Watch On, then Off, then the page closes; the On still on its way arrives after the Off ──
    {
        const h = hub();
        const c = await card(h);
        h.hold = (m) => (m === 'GET' ? false : 'arrive');
        c.tap('watch'); await flush();
        c.tap('watch'); await flush();
        assert.strictEqual(c.box('watch').checked, false);
        c.leave();
        await h.deliver({ newest: true });
        assert.strictEqual(h.saved.controls.watch_probe, false, 'the newest tap (Off) is what is saved');
    }

    // ── Review 2: a role that is refused moves only itself back; a role saved beside it stays on ──
    {
        const no = (m, url, body) => ((/\/roles\/desks\.host$/.test(url) && body.on) || (m === 'PUT' && /\/roles$/.test(url) && body.roles.includes('desks.host'))
            ? busy(409, 'this computer has no desks') : null);
        const h = hub({ refuse: no });
        const c = await card(h);
        h.hold = (m) => (m === 'GET' ? false : 'arrive');
        c.tap('robot'); await flush();
        c.tap('codes'); c.tap('desks'); await flush();
        await h.deliver();
        assert.deepStrictEqual([...h.saved.roles].sort(), ['bot.robot', 'codes.worker']);
        assert.deepStrictEqual(['robot', 'codes', 'desks'].map((end) => c.box(end).checked), [true, true, false], 'Codes stays on, Desks goes back');
        assert.strictEqual(c.state('codes'), 'saved');
        assert.strictEqual(c.state('desks'), 'failed');
        assert.match(c.row('desks').textContent, /Not saved: this computer has no desks/);
        assert.doesNotMatch(c.row('codes').textContent, /Not saved/);
    }

    // ── Review 2: Watch On (refused), Off, On: the refusal answers the first tap only, and the last On is saved ──
    {
        let first = true;
        const h = hub({ refuse: (m, url) => (/watch-probe$/.test(url) && first ? (first = false, busy(409, 'not now')) : null) });
        const c = await card(h);
        h.hold = (m) => (m === 'GET' ? false : 'arrive');
        c.tap('watch'); await flush();
        c.tap('watch'); c.tap('watch'); await flush();
        await h.deliver();
        assert.strictEqual(h.saved.controls.watch_probe, true, 'the latest On is saved');
        assert.strictEqual(c.box('watch').checked, true);
        assert.strictEqual(c.state('watch'), 'saved');
        assert.doesNotMatch(c.row('watch').textContent, /Not saved/);
    }

    // ── A refusal moves only its own switch back, and the switch says why; the next tap clears it ──
    {
        let refuse = true;
        const h = hub({ refuse: (m, url) => (refuse && /shared-desks$/.test(url) ? busy(409, 'this computer cannot lend them') : null) });
        const c = await card(h);
        c.tap('lend'); c.tap('jobs'); c.tap('agent');
        await flush();
        assert.deepStrictEqual(['lend', 'jobs', 'agent'].map((end) => c.box(end).checked), [false, true, true]);
        assert.strictEqual(c.state('lend'), 'failed');
        assert.match(c.row('lend').textContent, /Not saved: this computer cannot lend them/);
        assert.doesNotMatch(c.row('jobs').textContent, /Not saved/);
        refuse = false;
        c.tap('lend');
        await flush();
        assert.strictEqual(h.saved.controls.shared_desks, true);
        assert.doesNotMatch(c.row('lend').textContent, /cannot lend them/);
    }

    // ── A passing failure (too many at once, a server restarting, the connection) is tried again, not given up ──
    {
        const left = { 'ai.host': 1, 'ai-models': 2, 'agent-computer': 1 };
        const errors = { 'ai.host': { status: 503 }, 'ai-models': { status: 429 }, 'agent-computer': { network: true } };
        const h = hub({ refuse: (m, url) => { const r = url.split('/').pop(); return m !== 'GET' && left[r] > 0 && left[r]-- ? Object.assign(new Error('busy'), errors[r]) : null; } });
        const c = await card(h);
        c.tap('ai'); c.tap('agent');
        await flush();
        assert.strictEqual(c.state('ai'), 'again', 'it says it is trying again');
        assert.strictEqual(c.box('ai').checked, true, 'the switch stays where you put it meanwhile');
        await c.retries();
        assert.deepStrictEqual(h.saved.roles, ['ai.host']);
        assert.strictEqual(h.saved.controls.ai_models && h.saved.controls.agent_computer, true);
        assert.strictEqual(c.state('ai'), 'saved');
    }
    // ── Review of 56c8b085: a tap made while an older one waits to be tried again gets tries of its own ──
    // The old page carried the older tap's count over: the newer one was sent once and given up on, "Not sure".
    {
        let failing = 6;
        const sent = [];
        const h = hub({ refuse: (m, url, body) => {
            if (m === 'GET' || !/watch-probe$/.test(url)) return null;
            sent.push(body);
            return failing-- > 0 ? busy(503, 'the hub is restarting') : null;
        } });
        const c = await card(h);
        c.tap('watch'); await flush();
        for (let i = 0; i < 4; i++) { await c.p.tick(); await flush(); }
        assert.strictEqual(sent.length, 5, 'the first tap was tried five times and waits for its last try');
        c.tap('watch'); c.tap('watch'); await flush();
        await c.retries();
        const last = sent[sent.length - 1].intent.seq;
        assert.ok(sent.filter((b) => b.intent.seq === last).length > 1, 'the newest tap is tried again, not given up on after one try');
        assert.strictEqual(h.saved.controls.watch_probe, true, 'the newest tap (On) is saved');
        assert.strictEqual(c.state('watch'), 'saved');
    }

    // ── Review 3: back on the page, every switch follows what changed elsewhere, the access switches too ──
    {
        const h = hub({ roles: ['codes.worker'] });
        const c = await card(h);
        h.saved.roles = []; h.saved.controls.agent_computer = true; h.saved.access.others_may_ask = true;
        await c.back();
        assert.strictEqual(c.box('codes').checked, false);
        assert.strictEqual(c.box('agent').checked, true);
        assert.strictEqual(c.box('others_may_ask').checked, true, 'an access switch turned on elsewhere shows on');
        assert.strictEqual(c.p.ids['mc-list'].children[0], c.el, 'the same card, not drawn again');
    }

    // ── Review 3: a read that started before a save and answers after it never paints the switch back ──
    {
        const h = hub();
        const c = await card(h);
        // The card is drawn again (after a rename, say): the list is read now and its answer comes late.
        h.hold = (m, url) => (m === 'GET' && url === '/api/v1/machines' ? 'answer' : false);
        const again = c.p.sandbox.loadMachines();
        await flush();
        c.tap('codes'); c.tap('watch');
        await flush();
        assert.deepStrictEqual(h.saved.roles, ['codes.worker']);
        // On return the access switches are read; their answer comes late too, after a tap saved one of them.
        h.hold = (m, url) => (m === 'GET' ? 'answer' : false);
        await c.back();
        c.tap('agents_talk');
        await flush();
        assert.strictEqual(h.saved.access.agents_talk, true);
        await h.deliver();
        await again; await flush();
        const now = c.p.ids['mc-list'].children[0];
        const box = (end) => now.querySelectorAll('input').find((n) => (n.getAttribute('id') || '') === `mc-dev_1-${end}`);
        assert.strictEqual(box('codes').checked, true, 'the late list does not turn Codes off');
        assert.strictEqual(box('watch').checked, true);
        assert.strictEqual(box('agents_talk').checked, true, 'the late access read does not turn it off');
        assert.match(now.textContent, /Runs my coding tasks/);
    }

    // ── Review 4: "AI models" saved only partly (the role refused, the yes saved) shows partly on, and Off works ──
    {
        const h = hub({ refuse: (m, url, body) => ((/\/roles\/ai\.host$/.test(url) && body.on) || (m === 'PUT' && /\/roles$/.test(url) && body.roles.includes('ai.host'))
            ? busy(409, 'no model app here') : null) });
        const c = await card(h);
        c.tap('ai');
        await flush();
        assert.deepStrictEqual([h.saved.roles.includes('ai.host'), h.saved.controls.ai_models], [false, true], 'the yes is saved, the role is not');
        assert.strictEqual(c.box('ai').checked, true, 'the switch shows the yes that is on');
        assert.strictEqual(c.box('ai').indeterminate, true, 'and that it is only partly on');
        assert.notStrictEqual(c.row('ai').getAttribute('data-mixed'), null);
        assert.match(c.row('ai').textContent, /Only partly on: your yes for OpenVibe AI to use its models on, the AI role on this computer off\. Tap to turn it all off\./);
        assert.match(c.el.textContent, /My AI models: partly on/, 'the words at the top say so too');
        c.tap('ai');
        await flush();
        assert.strictEqual(h.saved.controls.ai_models, false, 'one tap turns the yes off');
        assert.deepStrictEqual([c.box('ai').checked, c.box('ai').indeterminate], [false, false]);
        assert.doesNotMatch(c.row('ai').textContent, /partly on/);
    }

    // ── Review 4: a yes given up on after its retries may have arrived: the switch says it is not sure, and Off works ──
    {
        const h = hub({ lose: (m, url, body) => /ai-models$/.test(url) && body.on });
        const c = await card(h);
        c.tap('ai');
        await flush();
        await c.retries();
        assert.strictEqual(h.saved.controls.ai_models, true, 'the hub did save it, only its answer was lost');
        assert.strictEqual(c.state('ai'), 'unsure');
        assert.deepStrictEqual([c.box('ai').checked, c.box('ai').indeterminate], [true, true], 'not shown off while it may be on');
        assert.match(c.row('ai').textContent, /Not sure it saved.*it may be on\. Tap to turn it off\./);
        c.tap('ai');
        await flush();
        assert.deepStrictEqual([h.saved.roles.includes('ai.host'), h.saved.controls.ai_models], [false, false], 'Off reaches both parts');
        assert.deepStrictEqual([c.box('ai').checked, c.box('ai').indeterminate, c.state('ai')], [false, false, 'saved']);
        // Not sure again, then a read after it says what is true.
        c.tap('ai'); await flush(); await c.retries();
        assert.strictEqual(c.state('ai'), 'unsure');
        await c.back();
        assert.deepStrictEqual([c.box('ai').checked, c.box('ai').indeterminate], [true, false], 'the read says it is on');
        assert.doesNotMatch(c.row('ai').textContent, /Not sure/);
    }
    // ── Review of 30479fa1 (1): this tab turns Codes on and closes with that save still on its way; another tab's Off is
    // saved meanwhile. The closing tab does not send its On a second time, and Codes stays off. ──
    {
        const h = hub();
        const leaving = await card(h), other = await card(h);
        h.hold = (m) => (m === 'GET' ? false : 'answer');
        leaving.tap('codes');
        await flush();
        assert.deepStrictEqual(h.saved.roles, ['codes.worker'], 'the On reached the hub; its answer is on its way');
        h.hold = () => false;
        await other.back();
        assert.strictEqual(other.box('codes').checked, true, 'the other tab sees Codes on');
        other.tap('codes');
        await flush();
        assert.deepStrictEqual([h.saved.roles, other.state('codes')], [[], 'saved'], 'the other tab\'s Off is saved');
        const sent = () => leaving.p.calls.filter(([m, url]) => m === 'POST' && /\/roles\/codes\.worker$/.test(url)).length;
        assert.strictEqual(sent(), 1);
        leaving.leave();
        await flush();
        assert.strictEqual(sent(), 1, 'the tap already on its way is not sent again as the tab closes');
        await h.deliver();
        assert.deepStrictEqual(h.saved.roles, [], 'Codes stays off');
    }

    // ── Review of 30479fa1 (3): two reads of the list answer out of order; the older never paints switches back ──
    {
        const h = hub({ roles: ['codes.worker'] });
        const c = await card(h);
        // The card is drawn again (a rename, say): this read sees Codes on, and its answer is slow.
        h.hold = (m, url) => (m === 'GET' && url === '/api/v1/machines' ? 'answer' : false);
        const slow = c.p.sandbox.loadMachines();
        await flush();
        h.hold = () => false;
        // Codes is turned off on the phone, and Watch on; back on this page, a newer read says so.
        h.saved.roles = []; h.saved.controls.watch_probe = true;
        await c.back();
        assert.deepStrictEqual([c.box('codes').checked, c.box('watch').checked], [false, true]);
        await h.deliver();
        await slow; await flush();
        const now = c.p.ids['mc-list'].children[0];
        const box = (end) => now.querySelectorAll('input').find((n) => (n.getAttribute('id') || '') === `mc-dev_1-${end}`);
        assert.strictEqual(box('codes').checked, false, 'the older read does not turn Codes back on');
        assert.strictEqual(box('watch').checked, true, 'nor Watch back off');
        assert.doesNotMatch(now.textContent, /Runs my coding tasks/, 'the words at the top follow the newer read');
        // The access switches the same: a newer read already shown, the older answer comes.
        h.hold = (m, url) => (m === 'GET' && /access-settings$/.test(url) ? 'answer' : false);
        const vm = require('vm');
        const olderAccess = vm.runInContext('mcReadAccess(mcSavers.get("dev_1"))', c.p.sandbox);
        await flush();
        h.hold = () => false;
        h.saved.access.agents_talk = true;
        await vm.runInContext('mcReadAccess(mcSavers.get("dev_1"))', c.p.sandbox);
        await flush();
        assert.strictEqual(box('agents_talk').checked, true);
        await h.deliver();
        await olderAccess; await flush();
        assert.strictEqual(box('agents_talk').checked, true, 'the older access read does not turn it back off');
    }
    // ── Review of 71782640: a try that may have arrived (its answer was lost), then the retry is refused (signed out in
    // another tab, say). The hub has the switch on: the card must not say it is off and "Not saved", but not sure. The
    // same for the AI models (two parts) and an access switch, and for a newer tap refused after the lost one. ──
    for (const [end, url, f] of [['watch', /watch-probe$/, (h) => h.saved.controls.watch_probe], ['ai', /ai-models$/, (h) => h.saved.controls.ai_models],
        ['agents_talk', /access-settings$/, (h) => h.saved.access.agents_talk]]) {
        let n = 0;
        const sends = (m) => m !== 'GET';
        const h = hub({ lose: (m, u) => sends(m) && url.test(u) && n === 1, refuse: (m, u) => (sends(m) && url.test(u) && ++n >= 2 ? busy(401, 'sign in to do that') : null) });
        const c = await card(h);
        c.tap(end);
        await flush(); await c.retries(); await flush();
        assert.strictEqual(f(h), true, `${end}: the lost try did arrive`);
        assert.strictEqual(c.state(end), 'unsure', `${end} is not sure, not "Not saved"`);
        assert.strictEqual(c.box(end).checked, true, `${end} is not shown off while it may be on`);
        assert.match(c.row(end).textContent, /Not sure it saved \(sign in to do that\): it may be on/);
    }
    {
        let lost = true;
        const h = hub({ lose: (m, u, body) => /watch-probe$/.test(u) && body.on && lost && !(lost = false), refuse: (m, u, body) => (/watch-probe$/.test(u) && !body.on ? busy(401, 'sign in to do that') : null) });
        const c = await card(h);
        h.hold = (m, u, body) => (/watch-probe$/.test(u) && !body.on ? 'arrive' : false);
        c.tap('watch'); await flush();
        assert.strictEqual(c.state('watch'), 'again', 'the On was lost and waits to be tried again');
        c.tap('watch'); await flush();
        await c.p.tick(); await flush();   // the pause before the next try ends: the newest tap (Off) goes
        await h.deliver(); await flush();
        assert.strictEqual(h.saved.controls.watch_probe, true, 'the lost On did arrive; the Off was refused');
        assert.deepStrictEqual([c.state('watch'), c.box('watch').checked], ['unsure', true], 'not sure, shown on: the Off is one tap');
    }
    console.log('machine switches save: a dozen at once, two pages, a closed page, refusals among newer taps, late reads, partly on and not sure');
})().catch((e) => { console.error(e); process.exit(1); });
