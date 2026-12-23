'use strict';
// The hub saves the owner's machine switches one at a time, and a page's older tap never lands after its newer one
// (server/registry/switch-intents.js; the review of Network #1609). Bot is a fake whose changes wait until the test lets
// them through, so the order is the test's, not a clock's.
//   - two roles turned on at the same moment, from two pages, both stay (Bot keeps the roles as one list);
//   - a switch's older tap arriving after a newer one changes nothing, whether it arrives later or while the newer waits;
//   - the same tap again counts, another page's tap counts, a malformed intent is refused;
//   - the four access switches keep the same order;
//   - (review of #1609 on 30479fa1) a page's tap sent again as it leaves never undoes another page's newer Off, for a
//     role, a switch and an access switch alike; a change Bot is slow to make is waited for, so the newer tap reaches
//     Bot after it and stays (the old hub cut the call off at 8 s and let the newer one go first).
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const { routers, createBotClient, createTeller } = require('../server/registry/machines');
const access = require('../server/link/access');
const { createSwitchIntents } = require('../server/registry/switch-intents');

(async () => {
    const db = getDb();
    const owner = `usr_${ids.ulid()}`;
    const id = `dev_${ids.ulid()}`;
    const state = { roles: [], watch_probe: false, ai_models: false };
    const view = () => ({ id, kind: 'onboard', online: true, roles: [...state.roles], running: [], watch_probe: state.watch_probe, ai_models: state.ai_models });
    // Each change Bot is asked for waits in `held` until the test lets it through.
    const held = [];
    let heard = null;
    const hold = (apply) => new Promise((go) => {
        held.push({ go: () => { apply(); go({ machine: view() }); } });
        if (heard) { const h = heard; heard = null; h(); }
    });
    const asked = () => (held.length ? Promise.resolve() : new Promise((go) => { heard = go; }));
    const letOne = async () => { await asked(); held.shift().go(); };
    const calls = [];
    const bot = {
        get: async () => ({ machine: view() }),
        roles: (subject, _id, roles) => { calls.push(['roles', roles]); return hold(() => { state.roles = [...roles]; }); },
        watchProbe: (subject, _id, on) => { calls.push(['watch', on]); return hold(() => { state.watch_probe = on; }); },
        aiModels: (subject, _id, on) => { calls.push(['ai', on]); return hold(() => { state.ai_models = on; }); },
    };
    const requireAuth = (req, _res, next) => { req.user = { subject_id: owner }; next(); };
    const app = express();
    app.locals.db = db;
    app.use('/api/v1/machines', routers({ bot, requireAuth, publicKey: '', issuer: '', intents: createSwitchIntents() }).hub);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((go) => server.once('listening', go));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/machines/${id}`;
    const call = async (method, path, body) => {
        const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };
    const tap = (view, seq) => ({ view, seq });
    try {
        // ── Two pages turn on Codes and Desks at the same moment: each change reads the list as it is then ──
        const codes = call('POST', '/roles/codes.worker', { on: true, intent: tap('pageAAAA', 1) });
        const desks = call('POST', '/roles/desks.host', { on: true, intent: tap('pageBBBB', 1) });
        await letOne(); await letOne();
        const [a, b] = await Promise.all([codes, desks]);
        assert.equal(a.status, 200, JSON.stringify(a.body));
        assert.equal(b.status, 200, JSON.stringify(b.body));
        assert.deepEqual([...state.roles].sort(), ['codes.worker', 'desks.host'], 'neither role is lost');
        assert.deepEqual([...b.body.machine.roles].sort(), ['codes.worker', 'desks.host'], 'the second answer has both');
        // One off, onto the list as it is: the other stays.
        const off = call('POST', '/roles/codes.worker', { on: false, intent: tap('pageAAAA', 2) });
        await letOne();
        assert.deepEqual((await off).body.machine.roles, ['desks.host']);
        // An older tap of that page, arriving late, changes nothing and says so.
        const late = await call('POST', '/roles/codes.worker', { on: true, intent: tap('pageAAAA', 1) });
        assert.equal(late.status, 200);
        assert.equal(late.body.stale, true);
        assert.deepEqual(state.roles, ['desks.host'], 'the late On did not land');
        // Turning on a role that is already on asks Bot for nothing.
        const before = calls.length;
        assert.deepEqual((await call('POST', '/roles/desks.host', { on: true })).body.machine.roles, ['desks.host']);
        assert.equal(calls.length, before);
        // The whole set (the admin guide) waits its turn behind a change on its way.
        const one = call('POST', '/roles/ai.host', { on: true, intent: tap('pageAAAA', 3) });
        await asked();
        const whole = call('PUT', '/roles', { roles: ['codes.worker'] });
        held.shift().go();
        await letOne();
        await one;
        assert.deepEqual((await whole).body.machine.roles, ['codes.worker'], 'the whole set came second, and is what stays');

        // ── Watch On, then Off; the On waits at Bot when the Off arrives: the Off waits its turn, and stays ──
        const on = call('POST', '/watch-probe', { on: true, intent: tap('pageAAAA', 4) });
        await asked();
        const offWatch = call('POST', '/watch-probe', { on: false, intent: tap('pageAAAA', 5) });
        held.shift().go();
        await letOne();
        await Promise.all([on, offWatch]);
        assert.equal(state.watch_probe, false, 'the newest tap is what is saved');
        // The On sent again as the page closed, arriving after: nothing changes, and Bot is not asked.
        const n = calls.length;
        const again = await call('POST', '/watch-probe', { on: true, intent: tap('pageAAAA', 4) });
        assert.deepEqual([again.status, again.body.stale, again.body.machine.controls.watch_probe, calls.length], [200, true, false, n]);
        // The same tap again (a retry) counts; another page's tap counts.
        const retry = call('POST', '/watch-probe', { on: false, intent: tap('pageAAAA', 5) });
        await letOne();
        assert.equal((await retry).body.stale, undefined);
        const other = call('POST', '/watch-probe', { on: true, intent: tap('pageCCCC', 1) });
        await letOne();
        assert.equal((await other).body.machine.controls.watch_probe, true, 'a tap on another page or device counts');

        // ── Review (1): the page that turned Codes on leaves and sends that tap again; another tab's Off came in between ──
        const go = async (path, body) => { const r = call('POST', path, body); await letOne(); return r; };
        // A tap that must change nothing; were Bot asked after all, the change is let through so the test fails on what
        // it finds instead of waiting.
        const once = async (path, body) => {
            const r = call('POST', path, body);
            const out = await Promise.race([r, asked().then(() => { held.shift().go(); return r; })]);
            heard = null;
            return out;
        };
        assert.deepEqual((await go('/roles/codes.worker', { on: false, intent: tap('tabEEEEE', 1) })).body.machine.roles, []);
        assert.deepEqual((await go('/roles/codes.worker', { on: true, intent: tap('tabDDDDD', 1) })).body.machine.roles, ['codes.worker']);
        // The same tap twice before anything else came: the second counts, and asks Bot for nothing (Codes is on).
        const twice = await call('POST', '/roles/codes.worker', { on: true, intent: tap('tabDDDDD', 1) });
        assert.deepEqual([twice.body.stale, twice.body.machine.roles], [undefined, ['codes.worker']]);
        const offAck = await go('/roles/codes.worker', { on: false, intent: tap('tabEEEEE', 2) });
        assert.deepEqual([offAck.status, offAck.body.machine.roles], [200, []], 'the other tab\'s Off is saved and answered');
        const asks = calls.length;
        const leaving = await once('/roles/codes.worker', { on: true, intent: tap('tabDDDDD', 1) });
        assert.deepEqual([leaving.status, leaving.body.stale, leaving.body.machine.roles, calls.length], [200, true, [], asks], 'the repeated On changes nothing');
        assert.deepEqual(state.roles, [], 'Codes stays off');
        // The same with a switch, and after the whole set (the admin guide) replaced the roles.
        await go('/watch-probe', { on: true, intent: tap('tabDDDDD', 2) });
        await go('/watch-probe', { on: false, intent: tap('tabEEEEE', 3) });
        const watchAgain = await once('/watch-probe', { on: true, intent: tap('tabDDDDD', 2) });
        assert.deepEqual([watchAgain.body.stale, state.watch_probe], [true, false], 'the repeated Watch On changes nothing');
        await go('/roles/ai.host', { on: true, intent: tap('tabDDDDD', 3) });
        const whole2 = call('PUT', '/roles', { roles: [] });
        await letOne();
        assert.deepEqual((await whole2).body.machine.roles, []);
        assert.equal((await once('/roles/ai.host', { on: true, intent: tap('tabDDDDD', 3) })).body.stale, true, 'the whole set came after that tap');
        assert.deepEqual(state.roles, []);

        // ── Review of 71782640: Bot answers the read of the list without the roles (an outage, or an answer of another
        // kind). A role change writes nothing back, rather than the one role alone (which turned every other role off). ──
        state.roles = ['codes.worker', 'ai.host'];
        const realGet = bot.get;
        for (const said of [{}, { machine: null }, { machine: { id } }, { machine: { id, roles: 'codes.worker' } }]) {
            bot.get = async () => said;
            const before2 = calls.length;
            const r = await once('/roles/desks.host', { on: true, intent: tap('pageFFFF', 1) });
            assert.deepEqual([r.status, r.body.code, calls.length], [503, 'registry.bot_unavailable', before2], `Bot said ${JSON.stringify(said)}`);
            assert.deepEqual(state.roles, ['codes.worker', 'ai.host'], 'no other role is turned off');
        }
        bot.get = realGet;
        // The page tries the same tap again once Bot answers: it lands, and the other roles stay.
        const back = await go('/roles/desks.host', { on: true, intent: tap('pageFFFF', 1) });
        assert.deepEqual([back.status, [...state.roles].sort()], [200, ['ai.host', 'codes.worker', 'desks.host']]);

        // ── Refused before anything is asked of Bot ──
        for (const intent of [{ view: 'x', seq: 1 }, { view: 'pageAAAA', seq: 0 }, { view: 'pageAAAA', seq: 1.5 }, 'pageAAAA']) {
            const r = await call('POST', '/ai-models', { on: true, intent });
            assert.equal(r.status, 422, JSON.stringify(intent));
            assert.equal(r.body.code, 'registry.invalid_intent');
        }
        assert.equal((await call('POST', '/roles/not.a.role', { on: true })).body.code, 'registry.unknown_role');
        assert.equal((await call('POST', '/roles/codes.worker', { on: 'yes' })).body.code, 'registry.invalid_switch');
        assert.equal(held.length, 0, 'Bot was asked nothing');
    } finally { server.close(); }

    // ── The four access switches: a page's older tap never lands after its newer one ──
    await db.prepare(`INSERT INTO users (username, email, password_hash, role, subject_id) VALUES (?, ?, 'x', 'user', ?)`)
        .run(`fence${owner.slice(-6).toLowerCase()}`, `fence-${owner.slice(-8)}@example.test`, owner);
    const principal = `lnk_${ids.ulid()}`;
    await db.prepare(`INSERT INTO platform_node_principals (id, node_id, home_cell, owner_kind, trust, owner_subject, credential_hash, created_by)
        VALUES (?, ?, 'wnam-1', 'user', 'community', ?, ?, ?)`)
        .run(principal, `n-${ids.ulid().toLowerCase()}`, owner, crypto.createHash('sha256').update(principal).digest('hex'), owner);
    const intents = createSwitchIntents();
    const put = (body, intent) => access.putSettings(db, principal, owner, body, { intent, intents });
    assert.equal((await put({ others_may_ask: true }, tap('pageAAAA', 1))).others_may_ask, true);
    assert.equal((await put({ others_may_ask: false }, tap('pageAAAA', 2))).others_may_ask, false);
    const stale = await put({ others_may_ask: true, agents_talk: true }, tap('pageAAAA', 1));
    assert.deepEqual([stale.others_may_ask, stale.agents_talk], [false, true], 'the late On is left out; the switch it had not tapped since counts');
    // Saved at the same moment, each counts.
    await Promise.all([put({ auto_agent_send: true }, tap('pageAAAA', 3)), put({ anyone_may_ask: true }, tap('pageBBBB', 1))]);
    assert.deepEqual(await access.settings(db, principal), { others_may_ask: false, anyone_may_ask: true, auto_agent_send: true, agents_talk: true });
    // Review (1): this page's Off, then the other page's On, then this page's Off sent again as it leaves: the On stays.
    await put({ anyone_may_ask: false }, tap('pageAAAA', 4));
    assert.equal((await put({ anyone_may_ask: true }, tap('pageBBBB', 2))).anyone_may_ask, true);
    assert.equal((await put({ anyone_may_ask: false }, tap('pageAAAA', 4))).anyone_may_ask, true, 'the repeat does not undo the newer tap');

    // ── Review (2): Bot is slow with Watch On; Network stops waiting (8 s), the page sends Off. The On, made by Bot late,
    // must not land after the Off that was answered as saved. Time passes when the test says (`late`). ──
    {
        const realTimeout = AbortSignal.timeout;
        const cut = [];
        AbortSignal.timeout = () => { const c = new AbortController(); cut.push(c); return c.signal; };
        const timers = new Set();
        const slowIntents = createSwitchIntents({ after: (_ms, fn) => { timers.add(fn); return fn; }, cancel: (fn) => timers.delete(fn) });
        const late = () => {
            for (const c of cut.splice(0)) c.abort(new Error('timed out'));
            for (const fn of [...timers]) { timers.delete(fn); fn(); }
        };
        const bot2 = { watch_probe: false, writes: 0 };
        const atBot = [];   // the writes Bot is still making: each lands when released, whether Network still waits or not
        let holdWrites = 1;
        const fetchImpl = async (_url, opts) => {
            const answer = () => ({ ok: true, status: 200, json: async () => ({ machine: { id, kind: 'onboard', online: true, roles: [], running: [], watch_probe: bot2.watch_probe } }) });
            if (opts.method === 'GET') return answer();
            bot2.writes++;
            const body = JSON.parse(opts.body);
            const make = () => { bot2.watch_probe = body.on; return answer(); };
            if (holdWrites <= 0) return make();
            holdWrites--;
            return new Promise((resolve, reject) => {
                atBot.push(() => resolve(make()));
                if (opts.signal) opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
            });
        };
        const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
        const slowBot = createBotClient({ baseUrl: 'http://bot.test', privateKey: keys.privateKey, issuer: 'https://openvibe.network', fetchImpl });
        let queued = 0;
        const counted = { ...slowIntents, serial: (...a) => { queued++; return slowIntents.serial(...a); } };
        const app2 = express();
        app2.locals.db = db;
        app2.use('/api/v1/machines', routers({ bot: slowBot, requireAuth: (req, _res, next) => { req.user = { subject_id: owner }; next(); }, publicKey: '', issuer: '', intents: counted }).hub);
        const server2 = app2.listen(0, '127.0.0.1');
        await new Promise((go) => server2.once('listening', go));
        const base2 = `http://127.0.0.1:${server2.address().port}/api/v1/machines/${id}`;
        const post = async (path, body) => {
            const r = await fetch(base2 + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
            return { status: r.status, body: await r.json() };
        };
        const settle = async (until) => { for (let i = 0; i < 500 && !until(); i++) await new Promise((go) => setImmediate(go)); assert.ok(until(), 'the hub got there'); };
        try {
            const first = post('/watch-probe', { on: true, intent: tap('slowAAAA', 1) });
            await settle(() => atBot.length === 1);
            late();
            const r1 = await first;
            assert.deepEqual([r1.status, r1.body.code], [503, 'registry.bot_unavailable'], 'the page is answered in time: not sure');
            const second = post('/watch-probe', { on: false, intent: tap('slowAAAA', 2) });
            await settle(() => queued === 2);
            for (let i = 0; i < 20; i++) await new Promise((go) => setImmediate(go));
            atBot.shift()();   // Bot makes the On at last
            const r2 = await second;
            assert.deepEqual([r2.status, r2.body.machine.controls.watch_probe], [200, false], 'the Off is answered as saved');
            assert.equal(bot2.watch_probe, false, 'and the late On did not land after it');

            // A change whose turn has not come when its time is up is dropped: Bot never gets it.
            holdWrites = 1;
            const slow = post('/watch-probe', { on: true, intent: tap('slowAAAA', 3) });
            await settle(() => atBot.length === 1);
            const waiting = post('/watch-probe', { on: false, intent: tap('slowAAAA', 4) });
            await settle(() => queued === 4);
            late();
            const [rs, rw] = await Promise.all([slow, waiting]);
            assert.deepEqual([rs.status, rw.status, rw.body.code], [503, 503, 'registry.bot_unavailable']);
            const writes = bot2.writes;
            atBot.shift()();
            await settle(() => bot2.watch_probe === true);
            for (let i = 0; i < 20; i++) await new Promise((go) => setImmediate(go));
            assert.equal(bot2.writes, writes, 'the dropped Off was never sent');
            // The page tries the Off again (its 503 is passing): it is the newest tap, and lands.
            assert.equal((await post('/watch-probe', { on: false, intent: tap('slowAAAA', 4) })).body.machine.controls.watch_probe, false);
            assert.equal(bot2.watch_probe, false);

            // (review of #1609 on fb530135) A dropped On keeps its place in the order: another tab's Off is saved, and the first
            // tab's retry of that On must not turn the switch back on.
            holdWrites = 1;
            const busy = post('/watch-probe', { on: false, intent: tap('slowAAAA', 5) });
            await settle(() => atBot.length === 1);
            const n = queued;
            const droppedOn = post('/watch-probe', { on: true, intent: tap('tabAAAAA', 1) });
            await settle(() => queued === n + 1);
            late();
            assert.deepEqual([(await busy).status, (await droppedOn).status], [503, 503]);
            atBot.shift()();
            const off = await post('/watch-probe', { on: false, intent: tap('tabBBBBB', 1) });
            assert.deepEqual([off.status, off.body.machine.controls.watch_probe], [200, false], 'the other tab\'s Off is saved');
            const again = await post('/watch-probe', { on: true, intent: tap('tabAAAAA', 1) });
            assert.deepEqual([again.status, again.body.stale, again.body.machine.controls.watch_probe, bot2.watch_probe], [200, true, false, false], 'the dropped On, tried again, changes nothing');
            // ...and a new tap of that tab counts as ever.
            assert.equal((await post('/watch-probe', { on: true, intent: tap('tabAAAAA', 2) })).body.machine.controls.watch_probe, true);
        } finally {
            AbortSignal.timeout = realTimeout;
            server2.close();
        }
    }

    // A role saved at Bot whose event could not be written but is kept on disk: the person is answered as saved, the retry
    // says the same, and the event still goes out, once, before the next change's.
    {
        const roles3 = { now: [] }, written = [], errors = [];
        let broken = 2, again = null;
        const journal3 = require('path').join(require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'ov-owed-')), 'owed.json');
        const tell = createTeller({ file: journal3, after: (_ms, fn) => { again = fn; }, log: { error: (m) => errors.push(m) },
            write: async (_db, env) => { if (broken > 0) { broken--; throw new Error('database is away'); } written.push(env); } });
        const machine3 = () => ({ machine: { id, kind: 'onboard', online: true, roles: [...roles3.now], running: [] } });
        const bot3 = { get: async () => machine3(), roles: async (_s, _i, r) => { roles3.now = [...r]; return machine3(); }, revoke: async () => machine3() };
        const app3 = express();
        app3.locals.db = db;
        app3.use('/api/v1/machines', routers({ bot: bot3, requireAuth: (req, _res, next) => { req.user = { subject_id: owner }; next(); }, publicKey: '', issuer: '', intents: createSwitchIntents(), tell }).hub);
        const server3 = app3.listen(0, '127.0.0.1');
        await new Promise((go) => server3.once('listening', go));
        try {
            const post = async (path, body) => {
                const r = await fetch(`http://127.0.0.1:${server3.address().port}/api/v1/machines/${id}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
                return [r.status, (await r.json()).machine.roles];
            };
            const role = require('../server/registry/machines').roleIds()[0];
            assert.deepEqual(await post(`/roles/${role}`, { on: true, intent: tap('eventAAA', 1) }), [200, [role]], 'Bot saved it: the page is told so');
            assert.deepEqual([written.length, errors.length], [0, 1], 'the event is owed, and the log says so');
            assert.deepEqual(await post(`/roles/${role}`, { on: true, intent: tap('eventAAA', 1) }), [200, [role]], 'the same tap again: already on');
            assert.deepEqual(await post(`/roles/${role}`, { on: false, intent: tap('eventAAA', 2) }), [200, []]);
            assert.equal(written.length, 0, 'the first event still comes first');
            await again();
            assert.deepEqual(written.map((e) => [e.event_type, e.payload.roles]), [['network.machine.roles_changed', [role]], ['network.machine.roles_changed', []]], 'both go out, in order');
            assert.notEqual(written[0].event_id, written[1].event_id);
            assert.equal((await post('/revoke', {}))[0], 200);
            assert.deepEqual(written.slice(2).map((e) => e.event_type), ['network.machine.revoked'], 'nothing is sent twice');
            // (review of #1609 on 2473cbef) The write fails, the next change writes both, and the planned retry finds nothing owed:
            // the change after that is still told.
            written.length = 0; broken = 1;
            assert.equal((await post(`/roles/${role}`, { on: true, intent: tap('eventAAA', 3) }))[0], 200);
            assert.equal((await post(`/roles/${role}`, { on: false, intent: tap('eventAAA', 4) }))[0], 200);
            await again();
            assert.equal(written.length, 2);
            assert.equal((await post(`/roles/${role}`, { on: true, intent: tap('eventAAA', 5) }))[0], 200);
            assert.deepEqual(written.map((e) => e.payload.roles), [[role], [], [role]], 'three changes, three events');
            // A stop writes what is still owed.
            broken = 1;
            assert.equal((await post(`/roles/${role}`, { on: false, intent: tap('eventAAA', 6) }))[0], 200);
            assert.equal(written.length, 3);
            await tell.flush();
            assert.deepEqual(written[3].payload.roles, []);
        } finally { server3.close(); }
    }

    // (review of #1609 on 232c6383) The server stops while the database is still away: what it owes is on disk, and the next
    // process writes it first, in order and with the event ids it was made with; then nothing is left behind.
    {
        const fs = require('fs'), path = require('path');
        const file = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-owed-')), 'data', 'owed.json');
        const written = [], errors = [];
        let away = true;
        const teller = () => createTeller({ file, after: () => {}, log: { error: (m) => errors.push(m) }, write: async (_db, env) => {
            if (away) throw new Error('database is away');
            if (written.some((x) => x.event_id === env.event_id)) throw Object.assign(new Error('duplicate key'), { code: '23505' });
            written.push(env);
        } });
        const event = (roles) => ['network.machine.roles_changed', { at: new Date().toISOString(), subject: { type: 'machine', id }, actor: { type: 'user', id: owner }, payload: { machine_id: id, owner_subject: owner, roles } }];
        const first = teller();
        await first(db, ...event(['a']));
        await first(db, ...event(['b']));
        await first.flush();   // the stop: still away
        const kept = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
        assert.deepEqual([written.length, kept().length, fs.statSync(file).mode & 0o777], [0, 2, 0o600]);
        const ids = kept().map((e) => e.event_id);
        const second = teller();
        second.resume(db);
        await second(db, ...event(['c']));   // a change before the database is back waits behind the older ones
        assert.equal(kept().length, 3);
        away = false;
        await second.flush();
        assert.deepEqual(written.map((e) => e.payload.roles), [['a'], ['b'], ['c']]);
        assert.deepEqual(written.slice(0, 2).map((e) => e.event_id), ids, 'the same events, not new ones');
        assert.equal(fs.existsSync(file), false, 'nothing owed, nothing on disk');
        const third = teller();
        await third.resume(db);
        assert.equal(written.length, 3, 'and nothing is told twice');
        // It stopped between writing an event and saying so: the event is there already, and what comes after it still goes out.
        fs.writeFileSync(file, `${JSON.stringify(written[2])}\n`);
        const fourth = teller();
        fourth.resume(db);
        await fourth(db, ...event(['d']));
        assert.deepEqual([written.length, written[3].payload.roles, fs.existsSync(file)], [4, ['d'], false]);
        // (review of #1609 on 48be4a26) The start cannot read the file (once), and a change is owed before it can: the file is
        // added to, never replaced, so both go out, the older one first. A line cut short by a crash costs only itself.
        const event5 = JSON.parse(JSON.stringify({ ...written[0], event_id: ids[0].slice(0, -4) + 'ZZZZ' }));
        fs.writeFileSync(file, `${JSON.stringify(event5)}\n{"event_id":"evt_cut`);
        const { readFile } = fs.promises;
        fs.promises.readFile = async () => { throw Object.assign(new Error('input/output error'), { code: 'EIO' }); };
        away = true;
        const fifth = teller();
        try { await fifth.resume(db); await fifth(db, ...event(['e'])); } finally { fs.promises.readFile = readFile; }
        assert.match(errors.join(), /could not be read: input/);
        away = false;
        await fifth.flush();
        assert.deepEqual([written.slice(4).map((e) => e.event_id === event5.event_id || e.payload.roles[0]), fs.existsSync(file)], [[true, 'e'], false]);
        assert.match(errors.at(-1), /a line of what an earlier process owed could not be read/);
        // The process after a cut line reads what was added behind it, from the disk alone.
        away = true;
        fs.writeFileSync(file, '{"event_id":"evt_cut');
        await teller()(db, ...event(['f']));
        away = false;
        await teller().resume(db);
        assert.deepEqual(written.at(-1).payload.roles, ['f']);
    }
    // (review of #1609 on 5cfef7d7) The outbox is away and the disk is full: the event is nowhere but in memory, so the change
    // is not answered as saved, the same tap sent again is not either, and nothing more changes until the event is recorded.
    {
        const fs = require('fs'), path = require('path');
        const file = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-owed-')), 'owed.json');
        const roles4 = { now: [] }, written = [], errors = [], revoked = [];
        let away = true;
        const tell = createTeller({ file, after: () => {}, log: { error: (m) => errors.push(m) },
            write: async (_db, env) => { if (away) throw new Error('database is away'); written.push(env); } });
        const machine4 = () => ({ machine: { id, kind: 'onboard', online: true, roles: [...roles4.now], running: [] } });
        const bot4 = { get: async () => machine4(), roles: async (_s, _i, r) => { roles4.now = [...r]; return machine4(); }, revoke: async () => { revoked.push(id); return machine4(); } };
        const app4 = express();
        app4.locals.db = db;
        app4.use('/api/v1/machines', routers({ bot: bot4, requireAuth: (req, _res, next) => { req.user = { subject_id: owner }; next(); }, publicKey: '', issuer: '', intents: createSwitchIntents(), tell }).hub);
        const server4 = app4.listen(0, '127.0.0.1');
        await new Promise((go) => server4.once('listening', go));
        const { appendFile } = fs.promises;
        try {
            const post = async (p, body) => {
                const r = await fetch(`http://127.0.0.1:${server4.address().port}/api/v1/machines/${id}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
                const j = await r.json();
                return [r.status, j.code || j.type || (j.machine && j.machine.roles)];
            };
            const role = require('../server/registry/machines').roleIds()[0];
            fs.promises.appendFile = async () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); };
            const first = await post(`/roles/${role}`, { on: true, intent: tap('fullAAAA', 1) });
            assert.equal(first[0], 503, 'made at Bot, recorded nowhere: not "saved"');
            assert.deepEqual(roles4.now, [role]);
            assert.equal((await post(`/roles/${role}`, { on: true, intent: tap('fullAAAA', 1) }))[0], 503, 'the retry finds the role on, and still does not say saved');
            assert.equal((await post('/revoke', {}))[0], 503);
            assert.deepEqual(revoked, [], 'nothing more is changed while an event is only in memory');
            assert.equal((await tell.stop()).unkept, 1, 'the stop says what it would lose');
            assert.match(errors.at(-1), /neither written nor kept on disk: lost network\.machine\.roles_changed/);
            // The disk has room again: the retry records the event, and only then is it saved.
            fs.promises.appendFile = appendFile;
            assert.deepEqual(await post(`/roles/${role}`, { on: true, intent: tap('fullAAAA', 1) }), [200, [role]]);
            assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 1, 'kept on disk for the next start');
            away = false;
            await tell.flush();
            assert.deepEqual([written.map((e) => e.payload.roles), fs.existsSync(file)], [[[role]], false], 'told once');
            // The same with the outbox up: a write that works answers saved at once.
            assert.deepEqual(await post(`/roles/${role}`, { on: false, intent: tap('fullAAAA', 2) }), [200, []]);
            assert.equal(written.length, 2);
        } finally { fs.promises.appendFile = appendFile; server4.close(); }
    }

    // (review of #1609 on 5cfef7d7) What an earlier process owed, read late, an old journal, and an append cut short.
    {
        const fs = require('fs'), path = require('path');
        const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-owed-'));
        const written = [], errors = [];
        let away = false;
        const teller = (file) => createTeller({ file, after: () => {}, log: { error: (m) => errors.push(m) }, write: async (_db, env) => {
            if (away) throw new Error('database is away');
            if (written.some((x) => x.event_id === env.event_id)) throw Object.assign(new Error('duplicate key'), { code: '23505' });
            written.push(env);
        } });
        const envelope = (n) => ({
            event_id: ids.newId('event', Date.now()), event_type: 'network.machine.roles_changed', version: 1, source: 'network',
            actor: { type: 'user', id: owner }, timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'machine', id },
            payload: { machine_id: id, owner, roles: [String(n)], at: new Date().toISOString() },
        });
        const event = (n) => ['network.machine.roles_changed', { at: new Date().toISOString(), subject: { type: 'machine', id }, actor: { type: 'user', id: owner }, payload: { machine_id: id, owner, roles: [String(n)] } }];
        const told = () => written.map((e) => e.payload.roles[0]);
        const { readFile, appendFile } = fs.promises;
        // The journal holds event 1 but cannot be read at the start; the outbox is up. Event 2 waits behind it, on disk.
        const late = path.join(dir, 'late.json');
        fs.writeFileSync(late, `${JSON.stringify(envelope(1))}\n`);
        const t1 = teller(late);
        fs.promises.readFile = async () => { throw Object.assign(new Error('input/output error'), { code: 'EIO' }); };
        try { await t1.resume(db); await t1(db, ...event(2)); } finally { fs.promises.readFile = readFile; }
        assert.deepEqual(told(), [], 'nothing newer goes out before what an earlier process owed');
        await t1(db, ...event(3));
        assert.deepEqual([told(), fs.existsSync(late)], [['1', '2', '3'], false], 'in the order they were made');
        // The journal of 48be4a26 was the whole list as one JSON array.
        written.length = 0;
        const old = path.join(dir, 'old.json');
        fs.writeFileSync(old, JSON.stringify([envelope(4), envelope(5)]));
        await teller(old).resume(db);
        assert.deepEqual([told(), fs.existsSync(old)], [['4', '5'], false]);
        // An append after a whole one is cut short (the disk filled up mid-line): the retry starts a line of its own, and the
        // next start reads every event.
        written.length = 0; away = true;
        const cut = path.join(dir, 'cut.json');
        const t2 = teller(cut);
        await t2(db, ...event(6));
        fs.promises.appendFile = async (f, text, o) => { await appendFile(f, text.slice(0, 40), o); throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); };
        try { await assert.rejects(t2(db, ...event(7)), { status: 503 }); } finally { fs.promises.appendFile = appendFile; }
        await t2(db, ...event(8));
        away = false;
        await teller(cut).resume(db);
        assert.deepEqual([told(), fs.existsSync(cut)], [['6', '7', '8'], false], 'the event behind the cut line is not lost');
    }
    console.log('machine switch fence: roles one at a time, the newest tap wins in any order, access switches too');
})().catch((e) => { console.error(e); process.exit(1); });
