'use strict';
// Pairing a computer says it plainly (change list 13): one line, from one place (server/registry/pairing-words.js), on the
// hub's pairing step and for OpenVibe Link's own pairing screen, with the switches it names linked.
//   - the words are true of the defaults in the code: own agents browse from your internet, the files need your switch,
//     every switch for other people is off (a machine or an account with no saved row, as every one born before this);
//   - the pairing's answer carries them, and GET /api/v1/machines/pairing-words gives Link the same, with no session;
//   - the page draws the line with its links, a switch of a machine not paired yet stays words, the machine's arrival
//     links its own tabs, a failed read keeps the line, and an older pairing step's late answer draws nothing.
//   node test/machines-pairing-words.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { pairingWords, TEXT } = require('../server/registry/pairing-words');
const { routers, machineOf } = require('../server/registry/machines');
const egress = require('../server/link/egress');
const access = require('../server/link/access');
const { page, Node } = require('./helpers/machines-page');

const flush = () => new Promise((r) => setImmediate(r));
const SAID = 'Your own agents can use this computer, its files you allow and its internet connection. Nobody else can, unless you switch sharing on.';

(async () => {
    // ── The words, and their links ──
    assert.equal(TEXT, SAID);
    const id = `dev_${ids.ulid()}`;
    const none = pairingWords(null);
    assert.equal(none.text, SAID);
    for (const l of none.links) assert.ok(SAID.includes(l.text), `"${l.text}" is a phrase of the line`);
    assert.deepEqual(none.links.map((l) => [l.switch, l.href]), [
        ['files', 'https://openvibe.link/machines'],
        ['internet', 'https://openvibe.link/#browsing'],
        ['sharing', 'https://openvibe.link/machines'],
    ]);
    assert.deepEqual(pairingWords(id).links.map((l) => l.href), [
        `https://openvibe.link/machines#machine-${id}-you`, 'https://openvibe.link/#browsing', `https://openvibe.link/machines#machine-${id}-others`,
    ]);
    assert.equal(pairingWords(id).machine, id);
    const odd = pairingWords('dev_x"><img src=x>');
    assert.equal(odd.machine, undefined, 'an id that is not a machine is not echoed');
    assert.ok(odd.links.every((l) => !l.href.includes('<')));

    // ── True to the code: what an own agent and other people may do with no saved choice ──
    const noRow = { prepare: () => ({ get: async () => undefined }) };
    assert.equal((await egress.settings(noRow, `usr_${ids.ulid()}`)).egress_via_link, true, 'own agents use its internet by default');
    const migs = fs.readdirSync(path.join(__dirname, '..', 'migrations')).sort()
        .map((f) => fs.readFileSync(path.join(__dirname, '..', 'migrations', f), 'utf8'))
        .filter((sql) => /egress_via_link SET DEFAULT/.test(sql));
    assert.match(migs.at(-1), /egress_via_link SET DEFAULT true/, 'the table defaults the same');
    assert.deepEqual(await access.settings(noRow, 'lnk_x'), { others_may_ask: false, anyone_may_ask: false, auto_agent_send: false, agents_talk: false },
        'nobody else may even ask until you switch it on');
    const c = machineOf({ id, kind: 'onboard', online: true, roles: [], running: [], computer: { level: 'observe' } }).controls;
    assert.equal(c.agent_computer, false, 'the files wait for your switch');
    for (const k of ['shared_desks', 'shared_desktops', 'shared_jobs']) assert.equal(c[k], false, `${k} is off`);

    // ── The routes: the pairing's answer, and the words alone for Link ──
    const owner = `usr_${ids.ulid()}`;
    const bot = { pairing: async () => ({ pairing: { code: 'K7Q-4PX', expires_at: new Date(Date.now() + 600000).toISOString(), installer: 'openvibe-link pair K7Q-4PX' } }) };
    const requireAuth = (req, res, next) => {
        if (req.headers.cookie !== 'signed-in') return res.status(401).json({ code: 'auth.required' });
        req.user = { subject_id: owner }; return next();
    };
    const app = express();
    app.use('/api/v1/machines', routers({ bot, requireAuth, publicKey: '', issuer: '' }).hub);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((go) => server.once('listening', go));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/machines`;
    try {
        const made = await fetch(`${base}/pairings`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'signed-in' }, body: '{}' });
        assert.equal(made.status, 201);
        const out = await made.json();
        assert.equal(out.pairing.code, 'K7Q-4PX');
        assert.deepEqual(out.words, pairingWords(null), 'the pairing step gets the line with the code');
        const pub = await fetch(`${base}/pairing-words?machine=${id}`);
        assert.equal(pub.status, 200, 'Link reads it before it has a session');
        assert.deepEqual(await pub.json(), pairingWords(id));
        assert.deepEqual(await (await fetch(`${base}/pairing-words`)).json(), pairingWords(null));
        assert.equal((await fetch(`${base}/pairings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401,
            'a code still needs your session');
    } finally { server.close(); }

    // ── The page: the line on the pairing step, then the machine's own switches ──
    const links = (n) => n.all((x) => x.tagName === 'A');
    const means = (box) => box.all((x) => x.className === 'mc-pair-means')[0];
    let machines = [];
    let wordsAnswer = () => pairingWords(id);
    const answers = (m, url) => {
        if (url === '/api/v1/machines/roles') return { roles: [] };
        if (m === 'POST' && url === '/api/v1/machines/pairings') return { pairing: { code: 'K7Q-4PX', installer: 'openvibe-link pair K7Q-4PX' }, words: pairingWords(null) };
        if (url.startsWith('/api/v1/machines/pairing-words?machine=')) return wordsAnswer(url);
        if (m === 'GET' && url === '/api/v1/machines') return { machines };
        return {};
    };
    let p = page({ answers });
    await p.sandbox.loadMachines();
    await p.sandbox.mcPair();
    const box = p.ids['mc-pair'];
    assert.equal(means(box).textContent, SAID, 'the pairing step says it, word for word');
    assert.deepEqual(links(means(box)).map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('target')]),
        [['its internet connection', 'https://openvibe.link/#browsing', '_blank']],
        'before the machine is here only the switch that already exists is a link (the hub alone would reload this page)');
    machines = [{ id, kind: 'onboard', online: true, name: 'New box', roles: [], running: [], computer: { level: 'observe' } }];
    await p.tick(); await flush(); await flush();
    assert.equal(box.hidden, false, 'the line stays once the machine is here');
    assert.match(box.textContent, /New box is paired/);
    assert.equal(means(box).textContent, SAID);
    assert.deepEqual(links(means(box)).map((a) => [a.textContent, a.getAttribute('href')]), [
        ['its files you allow', `#machine-${id}-you`],
        ['its internet connection', 'https://openvibe.link/#browsing'],
        ['switch sharing on', `#machine-${id}-others`],
    ]);
    // The links land: its card, on that tab.
    let clicked = null;
    const tab = p.ids['mc-list'].all((x) => x.attrs && x.attrs.id === `mc-${id}-tab-others`)[0];
    assert.ok(tab, 'the card has a For others tab');
    p.ids[`machine-${id}`] = p.ids['mc-list'].all((x) => x.attrs && x.attrs.id === `machine-${id}`)[0];
    p.ids[`mc-${id}-tab-others`] = Object.assign(tab, { click: () => { clicked = 'others'; tab.fire('click'); } });
    assert.equal(p.sandbox.mcGoToTab(`#machine-${id}-others`), true);
    assert.equal(clicked, 'others');
    assert.equal(tab.getAttribute('aria-selected'), 'true');

    // A words read that fails keeps the line (never left out), its links as before arrival.
    machines = [];
    wordsAnswer = () => new Error('unavailable');
    p = page({ answers });
    await p.sandbox.loadMachines();
    await p.sandbox.mcPair();
    machines = [{ id, kind: 'onboard', online: true, name: 'New box', roles: [], running: [] }];
    await p.tick(); await flush(); await flush();
    assert.equal(p.ids['mc-pair'].hidden, false);
    assert.equal(means(p.ids['mc-pair']).textContent, SAID);
    assert.deepEqual(links(means(p.ids['mc-pair'])).map((a) => a.textContent), ['its internet connection']);

    // An older pairing step's arrival, answered after a new code was asked for, draws nothing over the new step.
    machines = [];
    let release;
    wordsAnswer = () => new Promise((go) => { release = () => go(pairingWords(id)); });
    p = page({ answers });
    await p.sandbox.loadMachines();
    await p.sandbox.mcPair();
    machines = [{ id, kind: 'onboard', online: true, name: 'Old box', roles: [], running: [] }];
    const first = p.tick();
    await flush();
    machines = [];
    await p.sandbox.mcPair();
    release(); await first; await flush();
    assert.doesNotMatch(p.ids['mc-pair'].textContent, /Old box is paired/, 'the late arrival did not draw');
    assert.match(p.ids['mc-pair'].textContent, /K7Q-4PX/, 'the new code is still there');
    // A second "Pair" whose request fails (429, Bot 5xx) leaves the first code on screen, and that code still works: its
    // machine arriving is still told and drawn, not left "Waiting for your machine…" for 15 minutes.
    machines = [];
    let posts = 0;
    p = page({ answers: (m, url) => (m === 'POST' && url === '/api/v1/machines/pairings' && ++posts === 2
        ? Object.assign(new Error('Too many requests'), { status: 429 }) : answers(m, url)) });
    wordsAnswer = () => pairingWords(id);
    await p.sandbox.loadMachines();
    await p.sandbox.mcPair();
    await p.sandbox.mcPair();
    assert.equal(posts, 2);
    assert.match(p.ids['mc-pair'].textContent, /K7Q-4PX/, 'the first code stays');
    machines = [{ id, kind: 'onboard', online: true, name: 'First box', roles: [], running: [] }];
    await p.tick(); await flush(); await flush();
    assert.match(p.ids['mc-pair'].textContent, /First box is paired/, 'the first code\'s machine is told after a failed second request');
    assert.equal(links(means(p.ids['mc-pair'])).length, 3, 'with its own switches linked');

    // Arriving from OpenVibe Link at openvibe.link/machines#machine-<id>-others: Machines opens (core.js) and, once the
    // cards are drawn, that card is on its For others tab; the address is not overwritten with #machines first.
    const CORE = fs.readFileSync(path.join(__dirname, '..', 'public/js/my/core.js'), 'utf8');
    const fn = (name) => {
        const at = CORE.indexOf(`function ${name}(`);
        let depth = 0;
        for (let i = CORE.indexOf('{', at); i < CORE.length; i++) {
            if (CORE[i] === '{') depth++;
            else if (CORE[i] === '}' && --depth === 0) return CORE.slice(at, i + 1);
        }
        throw new Error(name);
    };
    for (const tabName of ['others', 'you']) {
        machines = [{ id, kind: 'onboard', online: true, name: 'New box', roles: [], running: [], computer: { level: 'observe' } }];
        p = page({ answers });
        const loc = { pathname: '/machines', hash: `#machine-${id}-${tabName}`, search: '', hostname: 'openvibe.link' };
        p.ids['sec-machines'] = { classList: { add: () => {}, remove: () => {} } };
        const byId = (n, want) => n.all((x) => x.attrs && x.attrs.id === want)[0] || null;
        Object.assign(p.sandbox, {
            location: loc,
            history: { replaceState: (_s, _t, url) => { const h = String(url).indexOf('#'); loc.hash = h >= 0 ? String(url).slice(h) : ''; } },
            isAnonSession: () => false, mcPair: () => {}, handleVerifyEmailToken: () => {},
        });
        Object.assign(p.sandbox.window, { location: loc });
        Object.assign(p.sandbox.document, {
            body: new Node('body'),
            getElementById: (x) => p.ids[x] || byId(p.ids['mc-list'], x),
        });
        vm.runInContext(`${fn('showSection')}\n${fn('openInitialSection')}`, p.sandbox);
        p.sandbox.openInitialSection();
        for (let i = 0; i < 8; i++) await flush();
        assert.equal(loc.hash, `#machine-${id}-${tabName}`, 'the address still names the card and its tab');
        const card = byId(p.ids['mc-list'], `machine-${id}`);
        assert.ok(card, 'the card is drawn');
        assert.equal(byId(p.ids['mc-list'], `mc-${id}-tab-${tabName}`).getAttribute('aria-selected'), 'true', `the card opens on its ${tabName} tab`);
        assert.match(card.className, /is-linked/, 'the card is the one the link named');
    }

    console.log('pairing words: one line from Network, true to the defaults, on the pairing step and for Link, switches linked');
})().catch((e) => { console.error(e); process.exit(1); });
