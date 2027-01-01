'use strict';
// Whose jobs may use a machine's internet connection (Bot #968, devices.network_for), on openvibe.link/machines: one
// switch under "For other people", only for your own jobs or for everybody's. Lending browsers or desktops needs it, so
// turning one of those on while it is off asks in the page and turns both on in one press; turning it off says what
// stops; and a Bot that does not say shows no switch at all. The hub passes only Bot's two words through.
//   node test/machines-network-for.test.js
const assert = require('assert');
const vm = require('vm');
const { page } = require('./helpers/machines-page');
const machines = require('../server/registry/machines');

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((go) => setImmediate(go)); };
const bare = (c) => c && [c[0], c[1], c[2] && Object.fromEntries(Object.entries(c[2]).filter(([k]) => k !== 'intent'))];
const ROLES = [{ id: 'codes.worker' }, { id: 'desks.host' }];

// ── The hub's view: Bot's word when it is one of the two, and nothing when Bot does not say or says something else ──
assert.strictEqual(machines.machineOf({ id: 'dev_x', network_for: 'everyone' }).controls.network_for, 'everyone');
assert.strictEqual(machines.machineOf({ id: 'dev_x', network_for: 'owner' }).controls.network_for, 'owner');
assert.ok(!('network_for' in machines.machineOf({ id: 'dev_x' }).controls), 'an older Bot: no field, so no switch');
assert.ok(!('network_for' in machines.machineOf({ id: 'dev_x', network_for: 'all' }).controls), 'a word Bot does not use passes nowhere');

const giver = (over = {}) => ({ id: 'dev_G', kind: 'server', online: true, name: 'ov-node-01', roles: ['codes.worker', 'desks.host'], running: [],
    controls: { computer: true, shared_desks: false, shared_desktops: false, shared_jobs: false, level: 'trusted', probe: false,
        screen: { available: false, live: false }, desk: { available: true, sandboxed: true, max: 7, kinds: ['browser', 'desktop'] },
        ai: { available: false }, worker: { classes: ['code'], serve_others: true }, ...over } });

/** The page against a hub that keeps what it is told about one machine; a switch in `hold` answers when let go. */
async function open(machine, hold = new Map()) {
    const p = page({ answers: (m, url, body) => {
        if (url === '/api/v1/machines/roles') return { roles: ROLES };
        if (m === 'GET' && url === '/api/v1/machines') return { machines: [JSON.parse(JSON.stringify(machine))] };
        const sw = /^\/api\/v1\/machines\/dev_G\/(shared-desks|shared-desktops|shared-jobs|network-for)$/.exec(url);
        if (m === 'POST' && sw) {
            const save = () => {
                if (sw[1] === 'network-for') machine.controls.network_for = body.network_for;
                else machine.controls[sw[1].replace('-', '_')] = body.on;
                return { machine: JSON.parse(JSON.stringify(machine)) };
            };
            return hold.has(sw[1]) ? new Promise((go) => hold.set(sw[1], () => go(save()))) : save();
        }
        return {};
    } });
    await p.sandbox.loadMachines();
    const card = p.ids['mc-list'].children[0];
    const box = (suffix) => card.all((n) => n.tagName === 'INPUT' && new RegExp(`-${suffix}$`).test(n.getAttribute('id') || ''))[0];
    const button = (words) => card.all((n) => n.tagName === 'BUTTON' && n.textContent.trim() === words)[0];
    const offers = () => card.all((n) => n.className === 'mc-offer');
    const posts = () => p.calls.filter((c) => c[0] === 'POST').map(bare);
    const tap = async (b, on) => { b.checked = on; b.fire('change'); await flush(); };
    // Back on the page `ms` after the list was read (mcReturn reads again from 10 s on).
    const back = async (ms) => {
        const readAt = vm.runInContext('mcReadAt', p.sandbox);
        p.sandbox.Date = class extends Date { static now() { return readAt + ms; } };
        await Promise.all(p.leave('visibilitychange'));
        await flush();
    };
    const reads = () => p.calls.filter((c) => c[0] === 'GET' && c[1] === '/api/v1/machines').length;
    const focused = () => p.sandbox.document.activeElement;
    return { p, card, box, button, offers, posts, tap, back, reads, focused, status: () => p.ids['mc-status'].textContent };
}
/** The page's timers, from now on, kept until `run` runs those still set (a cleared one never runs). */
function clock(p) {
    const due = new Map();
    let n = 0;
    p.sandbox.setTimeout = (fn, ms) => { due.set(++n, { fn, ms }); return n; };
    p.sandbox.clearTimeout = (id) => { due.delete(id); };
    return { run: () => { for (const [id, t] of [...due]) { due.delete(id); t.fn(); } }, pending: () => [...due.values()].map((t) => t.ms) };
}
/** Every sentence the page says from now on, in order. */
function sayings(p) {
    const out = [], st = p.ids['mc-status'];
    let now = st.textContent;
    Object.defineProperty(st, 'textContent', { get: () => now, set: (v) => { now = String(v); out.push(now); } });
    return out;
}
const saveOf = (t, suffix) => t.box(suffix).parent.getAttribute('data-save');

(async () => {
    // ── An older Bot: no switch for the connection, and lending saves at once as before ──
    {
        const t = await open(giver());
        assert.strictEqual(t.box('net'), undefined, 'no switch where Bot does not say');
        assert.doesNotMatch(t.card.textContent, /Its internet connection/);
        assert.strictEqual(t.offers().length, 0, 'nothing to offer');
        await t.tap(t.box('lend'), true);
        assert.deepStrictEqual(t.posts(), [['POST', '/api/v1/machines/dev_G/shared-desks', { on: true }]]);
    }

    // ── Only for your own jobs (Bot's default): the switch says so, with its one line in small ──
    {
        const machine = giver({ network_for: 'owner' });
        const t = await open(machine);
        const net = t.box('net');
        assert.ok(net, 'one switch for the connection');
        assert.strictEqual(net.getAttribute('role'), 'switch');
        assert.strictEqual(net.checked, false, 'off: only for your own jobs');
        assert.match(t.card.textContent, /Its internet connection: only for your own jobs\s*Sites they open see this connection\u2019s address\./);

        // Lending browsers while it is off: nothing is saved yet; the page says why and offers both in one press.
        const [offer] = t.offers();
        assert.strictEqual(offer.hidden, true, 'no offer until asked');
        await t.tap(t.box('lend'), true);
        assert.deepStrictEqual(t.posts(), [], 'nothing saved on the first tap');
        assert.strictEqual(t.box('lend').checked, false, 'the switch stays off until you choose');
        assert.strictEqual(offer.hidden, false);
        assert.match(offer.textContent, /Lending browsers needs its internet connection for everybody\u2019s jobs too.*sites they open see its address/);
        // Not now: nothing changes.
        t.button('Not now').click();
        await flush();
        assert.strictEqual(offer.hidden, true);
        assert.deepStrictEqual(t.posts(), [], 'Not now saves nothing');

        // Asked again, and Turn on both: each saves, and the connection's switch now says everybody's jobs.
        await t.tap(t.box('lend'), true);
        assert.strictEqual(offer.hidden, false);
        const said = sayings(t.p);
        t.card.all((n) => n.tagName === 'BUTTON' && n.textContent === 'Turn on both' && n.parent.parent === offer)[0].click();
        await flush();
        assert.strictEqual(offer.hidden, true);
        assert.deepStrictEqual(t.posts().sort((a, b) => a[1].localeCompare(b[1])), [
            ['POST', '/api/v1/machines/dev_G/network-for', { network_for: 'everyone' }],
            ['POST', '/api/v1/machines/dev_G/shared-desks', { on: true }],
        ], 'both, in one press');
        assert.strictEqual(t.box('lend').checked, true);
        assert.strictEqual(t.box('net').checked, true);
        assert.ok(said.includes('Saved. ov-node-01 lends browsers to other people\u2019s agents.'), 'both on: it lends, with no wait');
        assert.ok(!said.some((w) => /once its internet connection/.test(w)), said.join(' | '));
        assert.match(t.card.textContent, /Its internet connection: for everybody\u2019s jobs/);
        assert.doesNotMatch(t.card.textContent, /only for your own jobs/);

        // Now it is on, desktops save at once, with no offer.
        const before = t.posts().length;
        await t.tap(t.box('lend-desktops'), true);
        assert.deepStrictEqual(t.posts().slice(before), [['POST', '/api/v1/machines/dev_G/shared-desktops', { on: true }]]);
        assert.ok(t.offers().every((o) => o.hidden), 'no offer once the connection is for everybody');
    }

    // ── Turning it off says what stops; the lent switches stay as they are and say they wait ──
    {
        const machine = giver({ network_for: 'everyone', shared_desks: true, shared_desktops: true, shared_jobs: true });
        const t = await open(machine);
        assert.strictEqual(t.box('net').checked, true);
        assert.doesNotMatch(t.card.textContent, /Nobody borrows one now/);
        await t.tap(t.box('net'), false);
        assert.deepStrictEqual(t.posts(), [['POST', '/api/v1/machines/dev_G/network-for', { network_for: 'owner' }]], 'only the connection changes');
        assert.strictEqual(machine.controls.network_for, 'owner');
        assert.match(t.status(), /Only your own jobs use the internet connection of ov-node-01\./);
        assert.match(t.status(), /Other people\u2019s agents no longer borrow browsers or desktops here\./);
        assert.match(t.status(), /their tools, which have no network, still do\./);
        assert.strictEqual(t.box('lend').checked, true, 'lending stays chosen');
        assert.strictEqual((t.card.textContent.match(/Nobody borrows one now: its internet connection is only for your own jobs\./g) || []).length, 2, 'both lent switches say they wait');
        assert.match(t.card.textContent, /Only their tools run now, with no network/);
        const chips = t.card.all((n) => n.className === 'mc-role-chips')[0].textContent;
        assert.doesNotMatch(chips, /Lends browsers|Lends desktops/, 'the card\'s words claim no lending that waits');
        assert.match(chips, /Runs other people\u2019s tools/);

        // Back on: the notes go, and the sentence says it.
        await t.tap(t.box('net'), true);
        assert.deepStrictEqual(t.posts().at(-1), ['POST', '/api/v1/machines/dev_G/network-for', { network_for: 'everyone' }]);
        assert.match(t.status(), /Everybody\u2019s jobs on ov-node-01 may use its internet connection\./);
        assert.doesNotMatch(t.card.textContent, /Nobody borrows one now|Only their tools run now/);
    }

    // ── Only what it is off, it says: a machine that lends nothing turned off says no more than the first sentence ──
    {
        const t = await open(giver({ network_for: 'everyone' }));
        await t.tap(t.box('net'), false);
        assert.match(t.status(), /^Saved\. Only your own jobs use the internet connection of ov-node-01\.$/);
    }
    // ── support-on-return: Bot starts (or stops) saying whose jobs use the connection while the page is away ──
    // Old → owner: the card gains the switch, and lending asks first; a tap still saving and the focus carry over.
    {
        const machine = giver({ shared_jobs: false });
        const hold = new Map([['shared-jobs', null]]);
        const t = await open(machine, hold);
        assert.strictEqual(t.box('net'), undefined);
        await t.tap(t.box('jobs'), true);   // saving, and its answer waits
        assert.deepStrictEqual(t.posts(), [['POST', '/api/v1/machines/dev_G/shared-jobs', { on: true }]]);
        const oldLend = t.box('lend');
        oldLend.focus();
        machine.controls.network_for = 'owner';   // Bot updated meanwhile: only the owner's jobs, its default

        await t.back(9999);
        assert.strictEqual(t.reads(), 1, 'under 10 s: no read');
        assert.strictEqual(t.box('net'), undefined);
        await t.back(10000);
        assert.strictEqual(t.reads(), 2, 'at 10 s: read again');
        const net = t.box('net');
        assert.ok(net, 'the switch for the connection, once Bot says');
        assert.strictEqual(net.checked, false);
        assert.strictEqual(t.card.all((n) => n.tagName === 'INPUT' && /-net$/.test(n.getAttribute('id') || '')).length, 1, 'drawn once');
        assert.strictEqual(t.offers().length, 2, 'lending browsers and desktops each ask first now');
        assert.notStrictEqual(t.box('lend'), oldLend, 'the rows were drawn again');
        assert.strictEqual(t.focused(), t.box('lend'), 'the focus stays on Lend browsers');
        assert.strictEqual(t.box('jobs').checked, true, 'the tap still saving stays asked');
        assert.strictEqual(t.box('jobs').parent.getAttribute('data-save'), 'saving');

        // Space on Lend browsers: nothing saved; the offer opens with Turn on both focused.
        await t.tap(t.focused(), true);
        assert.deepStrictEqual(t.posts().length, 1, 'no POST before the offer is answered');
        const offer = t.offers().find((o) => !o.hidden);
        assert.ok(offer && /Lending browsers/.test(offer.textContent));
        assert.strictEqual(t.focused().textContent, 'Turn on both');
        t.focused().click();
        await flush();
        assert.deepStrictEqual(t.posts().slice(1).sort((a, b) => a[1].localeCompare(b[1])), [
            ['POST', '/api/v1/machines/dev_G/network-for', { network_for: 'everyone' }],
            ['POST', '/api/v1/machines/dev_G/shared-desks', { on: true }],
        ]);
        assert.strictEqual(t.focused(), t.box('lend'));

        // The held jobs save lands on the new row and says it saved, then the badge goes.
        const c = clock(t.p);
        hold.get('shared-jobs')();
        await flush();
        assert.strictEqual(t.box('jobs').checked, true);
        assert.strictEqual(t.box('jobs').parent.getAttribute('data-save'), 'saved');
        c.run();
        assert.strictEqual(saveOf(t, 'jobs'), '', 'still pending at the redraw: Saving, then Saved, then gone');
    }
    // saved-before-redraw: Jobs On saved just before the read at 10 s that draws the rows again (Bot now says owner, and
    // another tab turned Jobs off): the replacement shows "Saved" only until the old row's badge would have gone.
    {
        const machine = giver({ shared_jobs: false });
        const t = await open(machine);
        const c = clock(t.p);
        await t.tap(t.box('jobs'), true);
        assert.strictEqual(saveOf(t, 'jobs'), 'saved');
        assert.deepStrictEqual(c.pending(), [2600], 'one badge, gone in 2.6 s');
        const oldJobs = t.box('jobs');
        machine.controls.network_for = 'owner';
        machine.controls.shared_jobs = false;   // another tab
        await t.back(10000);
        assert.notStrictEqual(t.box('jobs'), oldJobs, 'the rows were drawn again');
        assert.strictEqual(t.box('jobs').checked, false, 'off, as the other tab left it');
        assert.deepStrictEqual(c.pending(), [2600], 'the same expiry, not a new one');
        c.run();
        assert.strictEqual(saveOf(t, 'jobs'), '', 'no "Saved" left on the replacement once its time is up');
        assert.doesNotMatch(t.box('jobs').parent.textContent, /Saved/);
        // A later save on the replacement has a badge of its own, which goes in its turn.
        await t.tap(t.box('jobs'), true);
        assert.strictEqual(saveOf(t, 'jobs'), 'saved');
        c.run();
        assert.strictEqual(saveOf(t, 'jobs'), '');
    }
    // No support change: the same rows, and the badge goes on its own.
    {
        const machine = giver({ network_for: 'owner', shared_jobs: false });
        const t = await open(machine);
        const c = clock(t.p);
        await t.tap(t.box('jobs'), true);
        const jobs = t.box('jobs');
        machine.controls.shared_jobs = false;
        await t.back(10000);
        assert.strictEqual(t.box('jobs'), jobs, 'not drawn again');
        assert.strictEqual(saveOf(t, 'jobs'), 'saved');
        c.run();
        assert.strictEqual(saveOf(t, 'jobs'), '');
    }
    // Owner → old: the switch and the offers go; the focus on an open offer goes back to its switch, which saves directly.
    {
        const machine = giver({ network_for: 'owner' });
        const t = await open(machine);
        await t.tap(t.box('lend'), true);
        assert.strictEqual(t.focused().textContent, 'Turn on both');
        delete machine.controls.network_for;
        await t.back(10001);
        assert.strictEqual(t.reads(), 2);
        assert.strictEqual(t.box('net'), undefined, 'no switch once Bot no longer says');
        assert.strictEqual(t.offers().length, 0);
        assert.doesNotMatch(t.card.textContent, /Its internet connection|Nobody borrows one now/);
        assert.strictEqual(t.focused(), t.box('lend'), 'the focus on the gone offer goes to its switch');
        await t.tap(t.box('lend'), true);
        assert.deepStrictEqual(t.posts(), [['POST', '/api/v1/machines/dev_G/shared-desks', { on: true }]], 'an older Bot: lending saves at once');
    }
    // Back with the same word: the rows are not drawn again.
    {
        const machine = giver({ network_for: 'owner' });
        const t = await open(machine);
        const net = t.box('net');
        machine.controls.network_for = 'everyone';
        await t.back(10000);
        assert.strictEqual(t.box('net'), net, 'the same switch');
        assert.strictEqual(net.checked, true, 'now saying everybody’s jobs');
    }

    // ── Other people's jobs turned on: the sentence says what runs, as the row's note does ──
    {
        const t = await open(giver({ network_for: 'owner' }));
        await t.tap(t.box('jobs'), true);
        assert.deepStrictEqual(t.posts(), [['POST', '/api/v1/machines/dev_G/shared-jobs', { on: true }]]);
        assert.match(t.card.textContent, /Only their tools run now, with no network/);
        assert.strictEqual(t.status(), 'Saved. ov-node-01 runs other people’s tools, with no network. Their coding tasks and agents run here once its internet connection is for everybody’s jobs.');
        const u = await open(giver({ network_for: 'everyone' }));
        await u.tap(u.box('jobs'), true);
        assert.strictEqual(u.status(), 'Saved. ov-node-01 runs other people’s coding tasks, agents and tools.');
    }
    // ── Lending that saves after the connection went back to your own jobs says it waits, as its note does ──
    {
        const machine = giver({ network_for: 'everyone' });
        const hold = new Map([['shared-desks', null]]);
        const t = await open(machine, hold);
        await t.tap(t.box('lend'), true);   // saving, and its answer waits
        await t.tap(t.box('net'), false);
        assert.strictEqual(machine.controls.network_for, 'owner');
        assert.match(t.status(), /^Saved\. Only your own jobs use the internet connection of ov-node-01\./);
        hold.get('shared-desks')();
        await flush();
        assert.strictEqual(t.box('lend').checked, true);
        assert.match(t.box('lend').parent.textContent, /Nobody borrows one now/);
        assert.strictEqual(t.status(), 'Saved. ov-node-01 lends browsers to other people\u2019s agents once its internet connection is for everybody\u2019s jobs.');
        // Desktops turned on through the offer while it is off say no wait: the connection is being turned on with them.
        const said = sayings(t.p);
        await t.tap(t.box('lend-desktops'), true);
        t.card.all((n) => n.tagName === 'BUTTON' && n.textContent === 'Turn on both' && /-lend-desktops-offer-yes$/.test(n.getAttribute('id') || ''))[0].click();
        await flush();
        assert.strictEqual(machine.controls.network_for, 'everyone');
        assert.ok(said.includes('Saved. ov-node-01 lends desktops to other people\u2019s agents.'), said.join(' | '));
        // An older Bot, with no word on the connection: lending says no wait.
        const u = await open(giver());
        await u.tap(u.box('lend'), true);
        assert.strictEqual(u.status(), 'Saved. ov-node-01 lends browsers to other people\u2019s agents.');
    }
    console.log('machines-network-for: ok');
})().catch((e) => { console.error(e); process.exit(1); });
