'use strict';
// The hub saves the owner's machine switches one at a time, and a page's older tap never lands after its newer one
// (server/registry/switch-intents.js; the review of Network #1609). Bot is a fake whose changes wait until the test lets
// them through, so the order is the test's, not a clock's.
//   - two roles turned on at the same moment, from two pages, both stay (Bot keeps the roles as one list);
//   - a switch's older tap arriving after a newer one changes nothing, whether it arrives later or while the newer waits;
//   - the same tap again counts, another page's tap counts, a malformed intent is refused;
//   - the four access switches keep the same order.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const { routers } = require('../server/registry/machines');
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
    console.log('machine switch fence: roles one at a time, the newest tap wins in any order, access switches too');
})().catch((e) => { console.error(e); process.exit(1); });
