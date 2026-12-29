'use strict';
const assert = require('assert/strict');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const principals = require('../server/registry/link-principals');
const egress = require('../server/link/egress');

(async () => {
    const db = getDb();
    const owner = `usr_${ids.ulid()}`, other = `usr_${ids.ulid()}`;
    await db.prepare("INSERT INTO users(id, username, password_hash, subject_id) VALUES (9211, 'egressone', 'x', ?), (9212, 'egresstwo', 'x', ?)").run(owner, other);
    const pair = async subject => {
        const p = await principals.createPairing(db, 'bot', { owner: { kind: 'user', subject }, ref: `dev_${ids.ulid()}` });
        return (await principals.redeem(db, { pairing: p.pairing_id, code: p.code, name: 'Home computer' })).principal;
    };
    const own = await pair(owner), foreign = await pair(other);
    const machineId = `dev_${ids.ulid()}`;
    const bot = { list: async subject => { assert.equal(subject, owner); return { machines: [{ id: machineId, node_id: own.id }] }; } };
    assert.equal(await egress.cloudMachine(bot, { ...own, pairing_ref: 'worker:someone', paired_by_service: 'bot' }), machineId);
    await assert.rejects(egress.cloudMachine({ list: async () => ({ machines: [{ id: machineId, node_id: foreign.id }] }) }, own), { code: 'egress.node_unavailable' });
    const now = Date.now();
    const defaults = await egress.settings(db, owner);
    assert.deepEqual(defaults, { egress_via_link: true, offline_choice: 'openvibe', monthly_bytes: 20_000_000_000, excluded_sites: [], site_routes: [] });
    assert.equal((await egress.selectRoute(db, owner, now)).mode, 'direct', 'offline defaults to OpenVibe');
    await db.prepare("INSERT INTO link_egress_settings(owner_subject, offline_choice) VALUES (?, 'wait')").run(owner);
    assert.equal((await egress.selectRoute(db, owner, now)).mode, 'wait');
    await db.prepare('INSERT INTO link_egress_devices(node_id, relay_url, checked_at) VALUES (?, ?, ?)')
        .run(own.id, 'wss://egress--mine.openvibe.link/__ov_egress', now);
    assert.equal((await egress.selectRoute(db, owner, now)).device, own.id);
    assert.equal((await egress.selectRoute(db, other, now)).mode, 'direct', 'another account never gets my online device');
    const session = `ses_${ids.ulid()}`, credential = crypto.randomBytes(32).toString('base64url');
    const hash = crypto.createHash('sha256').update(credential).digest('hex');
    await db.prepare(`INSERT INTO link_egress_sessions(session_id,owner_subject,machine,desk,node_id,credential_hash,expires_at)
        VALUES (?,?,'machine','desk-test',?,?,?)`).run(session, owner, own.id, hash, now + 60000);
    const request = { session_id: session, credential, node_id: own.id };
    assert.equal((await egress.open(db, request, now)).node_id, own.id);
    // Credential stability across desk refreshes (Link#257 FIX 1): an unchanged
    // session+node derives the same credential every refresh, so healthy exit
    // tunnels are not closed by rotation; a node or session change rotates.
    const egrConfig = { secrets: { key: crypto.randomBytes(32).toString('base64') } };
    const derived1 = egress.egressCredential(egrConfig, 'main', session, own.id);
    const derived2 = egress.egressCredential(egrConfig, 'main', session, own.id);
    assert.strictEqual(derived1, derived2, 'unchanged session+node derive the same credential');
    assert.match(derived1, /^[A-Za-z0-9_-]{43}$/, 'derived credential has the egress token shape');
    assert.notStrictEqual(egress.egressCredential(egrConfig, 'main', session, foreign.id), derived1, 'a node change rotates the credential');
    assert.notStrictEqual(egress.egressCredential(egrConfig, 'route', session, own.id), derived1, 'route credentials differ from main credentials');
    // Equivalent key encodings derive identically; an unset key still derives
    // stably (the mounted settle path persists its own fallback key).
    const eqBytes = Buffer.alloc(32, 9);
    const eqHex = egress.egressCredential({ secrets: { key: eqBytes.toString('hex') } }, 'main', session, own.id);
    assert.equal(eqHex, egress.egressCredential({ secrets: { key: eqBytes.toString('base64') } }, 'main', session, own.id), 'hex and base64 encodings derive identically');
    assert.equal(eqHex, egress.egressCredential({ secrets: { key: eqBytes.toString('base64url') } }, 'main', session, own.id), 'base64url encoding derives identically');
    assert.equal(egress.egressCredential({}, 'main', session, own.id), egress.egressCredential({}, 'main', session, own.id), 'unset config derives stably');
    assert.match(egress.egressCredential({}, 'main', session, own.id), /^[A-Za-z0-9_-]{43}$/);
    const derivedSession = `ses_${ids.ulid()}`;
    await db.prepare(`INSERT INTO link_egress_sessions(session_id,owner_subject,machine,desk,node_id,credential_hash,expires_at)
        VALUES (?,?,'machine','desk-derived',?,?,?)`).run(derivedSession, owner, own.id, crypto.createHash('sha256').update(derived1).digest('hex'), now + 60000);
    assert.equal((await egress.open(db, { session_id: derivedSession, credential: derived1, node_id: own.id }, now)).node_id, own.id, 'a derived credential opens its session, and only its own');
    // 12-13: Link's exit sends its id as link_id (internal/egress/client.go); every session was refused until this read it.
    const { node_id: _n, ...asLinkSends } = request;
    assert.equal((await egress.open(db, { ...asLinkSends, link_id: own.id }, now)).node_id, own.id, 'link_id is the exit, as Link sends it');
    await assert.rejects(egress.open(db, { ...asLinkSends, link_id: foreign.id }, now), { code: 'egress.refused' });
    await assert.rejects(egress.open(db, { ...request, credential: crypto.randomBytes(32).toString('base64url') }, now), { code: 'egress.refused' });
    await assert.rejects(egress.open(db, { ...request, node_id: foreign.id }, now), { code: 'egress.refused' });
    await db.prepare('UPDATE link_egress_sessions SET node_id = ? WHERE session_id = ?').run(foreign.id, session);
    await assert.rejects(egress.open(db, { ...request, node_id: foreign.id }, now), { code: 'egress.owner_mismatch' }, 'session owner must equal current device owner');
    await db.prepare('UPDATE link_egress_sessions SET node_id = ? WHERE session_id = ?').run(own.id, session);
    // Ownership is read on each open, rather than trusting the prior successful open.
    await db.prepare('UPDATE platform_node_principals SET owner_subject = ? WHERE id = ?').run(other, own.id);
    await assert.rejects(egress.open(db, request, now), { code: 'egress.owner_mismatch' });
    await db.prepare('UPDATE platform_node_principals SET owner_subject = ? WHERE id = ?').run(owner, own.id);
    await db.prepare('UPDATE link_egress_settings SET egress_via_link = false WHERE owner_subject = ?').run(owner);
    assert.equal((await egress.selectRoute(db, owner, now)).mode, 'direct');
    await assert.rejects(egress.open(db, request, now), { code: 'egress.disabled' }, 'opt-out stops even an existing credential');
    await db.prepare('UPDATE link_egress_settings SET egress_via_link = true, monthly_bytes = 0 WHERE owner_subject = ?').run(owner);
    await assert.rejects(egress.open(db, request, now), { code: 'egress.disabled' });
    await db.prepare('UPDATE link_egress_settings SET monthly_bytes = 20 WHERE owner_subject = ?').run(owner);
    await assert.rejects(egress.open(db, request, now + 60001), { code: 'egress.refused' });
    await db.prepare('UPDATE link_egress_sessions SET ended = true WHERE session_id = ?').run(session);
    await assert.rejects(egress.open(db, request, now), { code: 'egress.refused' });
    assert.deepEqual(egress.validateSettings({ ...defaults, excluded_sites: ['Example.com', 'example.com'] }).excluded_sites, ['example.com']);
    for (const site of ['*.com', 'https://example.com', '127.0.0.1', 'example.com;DIRECT']) assert.throws(() => egress.validateSettings({ ...defaults, excluded_sites: [site] }));
    // 12-19 (the owner: sites that should use your own address, or one machine of yours): site rules
    assert.deepEqual(egress.validateSettings({ ...defaults, site_routes: [{ site: 'MyBank.com', via: 'home' }, { site: 'work.example.com', via: own.id }, { site: 'mybank.com', via: own.id }] }).site_routes,
        [{ site: 'mybank.com', via: own.id }, { site: 'work.example.com', via: own.id }], 'one rule per site, the last one wins');
    assert.throws(() => egress.validateSettings({ ...defaults, excluded_sites: ['shop.example'], site_routes: [{ site: 'shop.example', via: 'home' }] }), { code: 'egress.site_in_both' });
    for (const bad of [{ site: 'x.example', via: 'someone' }, { site: 'x.example', via: 'dev_123' }, { site: '*.example', via: 'home' }, { site: 'x.example' }])
        assert.throws(() => egress.validateSettings({ ...defaults, site_routes: [bad] }), { code: 'egress.invalid_route' });
    await db.prepare("UPDATE link_egress_settings SET egress_via_link = false, monthly_bytes = 20, offline_choice = 'openvibe', site_routes = ?::jsonb WHERE owner_subject = ?")
        .run(JSON.stringify([{ site: 'mybank.com', via: 'home' }, { site: 'work.example.com', via: foreign.id }]), owner);
    const ruled = await egress.selectRoute(db, owner, now);
    assert.equal(ruled.mode, 'direct', 'the switch is off: everything else goes direct');
    assert.deepEqual(ruled.routes.map(r => [r.site, r.mode, r.device || null]), [['mybank.com', 'link', own.id], ['work.example.com', 'direct', null]],
        'a home rule goes through the online machine even with the switch off; a machine that is not online (or not yours) follows the offline choice');
    // a route session (another machine for one desk) opens like the desk's own, follows its parent, and refuses a stranger
    await db.prepare('UPDATE link_egress_sessions SET ended = false, expires_at = ? WHERE session_id = ?').run(now + 60000, session);
    const routeSession = `ses_${ids.ulid()}`, routeCredential = crypto.randomBytes(32).toString('base64url');
    await db.prepare('INSERT INTO link_egress_route_sessions(session_id, parent_session, node_id, credential_hash, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(routeSession, session, own.id, crypto.createHash('sha256').update(routeCredential).digest('hex'), now + 60000);
    const routeRequest = { session_id: routeSession, credential: routeCredential, node_id: own.id };
    assert.equal((await egress.open(db, routeRequest, now)).node_id, own.id, 'a site rule opens while the switch is off');
    await assert.rejects(egress.open(db, { ...routeRequest, credential: crypto.randomBytes(32).toString('base64url') }, now), { code: 'egress.refused' });
    await assert.rejects(egress.open(db, { ...routeRequest, node_id: foreign.id }, now), { code: 'egress.refused' });
    await assert.rejects(egress.open(db, request, now), { code: 'egress.disabled' }, 'the desk session itself still follows the switch');
    await db.prepare('UPDATE link_egress_sessions SET ended = true WHERE session_id = ?').run(session);
    await assert.rejects(egress.open(db, routeRequest, now), { code: 'egress.refused' }, 'ending the desk ends its route sessions');

    // Mounted settle (Network#1572): assignment settles atomically through the
    // desks handler — unchanged refreshes keep the credential, overlapping
    // first refreshes agree, A->B->A rotates, key/encoding changes behave.
    {
        const express = require('express');
        const http = require('http');
        const machines = require('../server/registry/machines');
        const realCreate = machines.createBotClient;
        machines.createBotClient = () => ({ list: async () => ({ machines: [{ id: machineId, node_id: own.id }] }) });
        try {
            const own2 = await pair(owner);
            const t0 = Date.now();
            await db.prepare('INSERT INTO link_egress_devices(node_id, relay_url, checked_at) VALUES (?, ?, ?) ON CONFLICT(node_id) DO UPDATE SET relay_url = EXCLUDED.relay_url, checked_at = EXCLUDED.checked_at')
                .run(own.id, 'wss://egress--mine.openvibe.link/__ov_egress', t0);
            await db.prepare('INSERT INTO link_egress_devices(node_id, relay_url, checked_at) VALUES (?, ?, ?) ON CONFLICT(node_id) DO UPDATE SET relay_url = EXCLUDED.relay_url, checked_at = EXCLUDED.checked_at')
                .run(own2.id, 'wss://egress--two.openvibe.link/__ov_egress', t0 - 1000);
            await db.prepare("UPDATE link_egress_settings SET egress_via_link = true, monthly_bytes = 20000000000, offline_choice = 'openvibe', site_routes = ?::jsonb WHERE owner_subject = ?")
                .run(JSON.stringify([{ site: 'desk.example', via: own2.id }]), owner);
            const settleConfig = { jwt: { issuer: 'https://openvibe.network' }, services: { bot: { internalUrl: 'http://bot.invalid' } }, secrets: { key: crypto.randomBytes(32).toString('base64') } };
            const app = express();
            app.locals.db = db;
            app.locals.config = settleConfig;
            app.locals.privateKey = 'unused';
            const selfRouter = express.Router();
            egress.mount({ self: selfRouter });
            app.use((req, res, next) => { req.principal = { sub: 'link:' + own.id }; next(); });
            app.use('/link', selfRouter);
            const server = http.createServer(app);
            await new Promise((r) => server.listen(0, '127.0.0.1', r));
            const base = `http://127.0.0.1:${server.address().port}`;
            const refresh = async (desk) => {
                const res = await fetch(`${base}/link/egress/desks/${desk}`);
                assert.equal(res.status, 200, `desk refresh ${desk} succeeds (${res.status})`);
                return res.json();
            };
            const deskSession = `ses_${ids.ulid()}`;
            await db.prepare('INSERT INTO link_egress_sessions(session_id,owner_subject,machine,desk,node_id,credential_hash,expires_at) VALUES (?,?,?,?,?,?,?)')
                .run(deskSession, owner, machineId, 'desk-settle', own.id, crypto.createHash('sha256').update('initial-run-credential').digest('hex'), Date.now() + 3600000);
            const routeOf = (plan) => plan.routes.find(r => r.site === 'desk.example');

            const first = await refresh('desk-settle');
            const second = await refresh('desk-settle');
            assert.equal(second.credential, first.credential, 'unchanged refresh keeps the settled credential');
            assert.equal(routeOf(second).session_id, routeOf(first).session_id, 'route session is stable across refreshes');
            assert.equal(routeOf(second).credential, routeOf(first).credential, 'route credential is stable across refreshes');

            // Overlapping FIRST refreshes (fresh desk + fresh route) settle to one.
            const deskSession2 = `ses_${ids.ulid()}`;
            await db.prepare('INSERT INTO link_egress_sessions(session_id,owner_subject,machine,desk,node_id,credential_hash,expires_at) VALUES (?,?,?,?,?,?,?)')
                .run(deskSession2, owner, machineId, 'desk-settle2', own.id, crypto.createHash('sha256').update('initial-run-credential-2').digest('hex'), Date.now() + 3600000);
            const [over1, over2] = await Promise.all([refresh('desk-settle2'), refresh('desk-settle2')]);
            assert.equal(over1.credential, over2.credential, 'overlapping first refreshes settle to one main credential');
            assert.equal(routeOf(over1).session_id, routeOf(over2).session_id, 'overlapping first refreshes settle to one route session');
            assert.equal(routeOf(over1).credential, routeOf(over2).credential, 'overlapping first refreshes settle to one route credential');

            // A -> B -> A: each assignment change rotates; returning to A does not reuse the first.
            await db.prepare('UPDATE link_egress_devices SET checked_at = 0 WHERE node_id = ?').run(own.id);
            const nodeB = await refresh('desk-settle');
            assert.notEqual(nodeB.credential, first.credential, 'node change rotates the main credential');
            await db.prepare('UPDATE link_egress_devices SET checked_at = ? WHERE node_id = ?').run(Date.now(), own.id);
            await db.prepare('UPDATE link_egress_devices SET checked_at = 0 WHERE node_id = ?').run(own2.id);
            const nodeA2 = await refresh('desk-settle');
            assert.notEqual(nodeA2.credential, first.credential, 'A->B->A does not reuse the first credential');
            assert.notEqual(nodeA2.credential, nodeB.credential, 'A->B->A differs from the B credential too');
            await db.prepare('UPDATE link_egress_devices SET checked_at = ? WHERE node_id = ?').run(Date.now() - 1000, own2.id);

            // Key change rotates once; equivalent encodings do not rotate; unset settles too.
            settleConfig.secrets.key = crypto.randomBytes(32).toString('base64');
            const keyChanged = await refresh('desk-settle');
            assert.notEqual(keyChanged.credential, nodeA2.credential, 'a key change rotates the credential');
            assert.equal((await refresh('desk-settle')).credential, keyChanged.credential, 'after a key change the credential settles again');
            const fixedBytes = Buffer.alloc(32, 11);
            settleConfig.secrets.key = fixedBytes.toString('hex');
            const hexKey = await refresh('desk-settle');
            settleConfig.secrets.key = fixedBytes.toString('base64');
            assert.equal((await refresh('desk-settle')).credential, hexKey.credential, 'base64 form of the same key does not rotate');
            settleConfig.secrets.key = fixedBytes.toString('base64url');
            assert.equal((await refresh('desk-settle')).credential, hexKey.credential, 'base64url form of the same key does not rotate');
            settleConfig.secrets = {};
            const unset1 = await refresh('desk-settle');
            assert.equal((await refresh('desk-settle')).credential, unset1.credential, 'unset key settles unchanged refreshes (persisted fallback)');
            server.close();
        } finally {
            machines.createBotClient = realCreate;
        }
    }

    // Network#1572 review: (1) concurrent first refreshes, (2) assignment state across retries, removal, expiry, stop
    // and reopen, (3) the per-session scope open() hands Link. A fresh person with two home machines and a cloud node.
    {
        const express = require('express');
        const http = require('http');
        const machines = require('../server/registry/machines');
        const principalsMod = require('../server/identity/principals');
        const realCreate = machines.createBotClient, realGuard = principalsMod.guard;
        const owner3 = `usr_${ids.ulid()}`, machine3 = `dev_${ids.ulid()}`;
        await db.prepare("INSERT INTO users(id, username, password_hash, subject_id) VALUES (9213, 'egressthree', 'x', ?)").run(owner3);
        const nA = await pair(owner3), nB = await pair(owner3), cloud = await pair(owner3);
        machines.createBotClient = () => ({ list: async () => ({ machines: [{ id: machine3, node_id: cloud.id }] }) });
        let clock = Date.now();
        const beat = (n, at) => db.prepare(`INSERT INTO link_egress_devices(node_id, relay_url, checked_at) VALUES (?, ?, ?)
            ON CONFLICT(node_id) DO UPDATE SET relay_url = EXCLUDED.relay_url, checked_at = EXCLUDED.checked_at`).run(n.id, `wss://egress--${n.id.slice(-6).toLowerCase()}.openvibe.link/__ov_egress`, at);
        const mainIs = async (n) => { await beat(n, clock); await beat(n === nA ? nB : nA, clock - 1000); };
        const rules = (site_routes, extra = {}) => db.prepare(`UPDATE link_egress_settings SET egress_via_link = ?, site_routes = ?::jsonb, excluded_sites = ?::jsonb WHERE owner_subject = ?`)
            .run(extra.egress_via_link ?? true, JSON.stringify(site_routes), JSON.stringify(extra.excluded_sites || []), owner3);
        await db.prepare("INSERT INTO link_egress_settings(owner_subject, egress_via_link, monthly_bytes) VALUES (?, true, 20000000000)").run(owner3);
        const cfg = { jwt: { issuer: 'https://openvibe.network' }, services: { bot: { internalUrl: 'http://bot.invalid' } }, secrets: { key: crypto.randomBytes(32).toString('base64') } };
        // Statement interception: a test can run another connection's write just before a route-session insert, or
        // just before a desk session's first registration insert.
        let beforeRouteInsert = null, beforeSessionInsert = null;
        const hooked = (st, take) => {
            const before = async () => { const h = take(); if (h) await h(); };
            return { run: async (...a) => { await before(); return st.run(...a); }, get: async (...a) => { await before(); return st.get(...a); },
                all: async (...a) => { await before(); return st.all(...a); } };
        };
        const wrapStmt = (st, text) => {
            if (/INSERT INTO link_egress_route_sessions/.test(text)) return hooked(st, () => { const h = beforeRouteInsert; beforeRouteInsert = null; return h; });
            if (/INSERT INTO link_egress_sessions/.test(text)) return hooked(st, () => { const h = beforeSessionInsert; beforeSessionInsert = null; return h; });
            return st;
        };
        const wrapDb = (d) => new Proxy(d, { get(o, k) {
            if (k === 'prepare') return (text) => wrapStmt(o.prepare(text), text);
            if (k === 'tx') return (fn, opts) => o.tx((t) => fn(wrapDb(t)), opts);
            const v = o[k]; return typeof v === 'function' ? v.bind(o) : v;
        } });
        const app = express();
        app.locals.db = wrapDb(db);
        app.locals.config = cfg;
        app.locals.privateKey = 'unused';
        const selfR = express.Router(), internalR = express.Router(), userR = express.Router();
        principalsMod.guard = () => (req, res, next) => next();   // the capability check has its own suites
        try { egress.mount({ self: selfR, internal: internalR, user: userR, requireAuth: (req, res, next) => { req.user = { id: 9213, subject_id: owner3 }; next(); }, now: () => clock }); }
        finally { principalsMod.guard = realGuard; }
        app.use('/link', (req, res, next) => { req.principal = { sub: 'link:' + cloud.id }; next(); }, selfR);
        app.use('/internal', (req, res, next) => { req.principal = { sub: 'svc:run' }; next(); }, internalR);
        app.use('/api', userR);
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        const call = async (method, path, body, expect = [200, 204]) => {
            const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
            assert.ok([].concat(expect).includes(res.status), `${method} ${path} answered ${res.status}`);
            return res.status === 204 ? null : res.json();
        };
        const register = (ses, desk) => call('PUT', `/internal/egress/sessions/${ses}`, { owner: owner3, machine: machine3, desk, credential: crypto.randomBytes(32).toString('base64url'), expires_at: clock + 120_000 });
        const refresh = (desk) => call('GET', `/link/egress/desks/${desk}`);
        const save = (site_routes) => call('PUT', '/api/egress', { egress_via_link: true, offline_choice: 'openvibe', monthly_bytes: 20_000_000_000, excluded_sites: [], site_routes });
        const via = (plan, site) => plan.routes.find(r => r.site === site);
        const openAs = (s, c, n) => egress.open(db, { session_id: s, credential: c, link_id: n.id }, clock);
        try {
            await mainIs(nA);
            await rules([{ site: 'b.example', via: nB.id }]);

            // (1) Two first refreshes on two connections, both orders: the other refresh's route insert lands before
            // this one reads, or between this one's read and its insert. Each answers 200 with the one credential.
            const routeCred = (ses) => egress.egressCredential(cfg, 'route', ses, nB.id, 0);
            const competitor = (ses, sid) => globalThis.__ovNetworkAsOwner((other) => other.prepare(`INSERT INTO link_egress_route_sessions(session_id, parent_session, node_id, credential_hash, expires_at)
                VALUES (?, ?, ?, ?, ?)`).run(sid, ses, nB.id, crypto.createHash('sha256').update(routeCred(ses)).digest('hex'), clock + 120_000));
            const sesEarly = `ses_${ids.ulid()}`, sidEarly = `ses_${ids.ulid()}`;
            await register(sesEarly, 'desk-early');
            await competitor(sesEarly, sidEarly);
            const early = await refresh('desk-early');
            assert.deepEqual([via(early, 'b.example').session_id, via(early, 'b.example').credential], [sidEarly, routeCred(sesEarly)], 'a route the other refresh inserted first is adopted');
            const sesLate = `ses_${ids.ulid()}`, sidLate = `ses_${ids.ulid()}`;
            await register(sesLate, 'desk-late');
            beforeRouteInsert = () => competitor(sesLate, sidLate);
            const late = await refresh('desk-late');
            assert.equal(beforeRouteInsert, null, 'the other connection wrote between this refresh\'s read and its insert');
            assert.deepEqual([via(late, 'b.example').session_id, via(late, 'b.example').credential], [sidLate, routeCred(sesLate)], 'the late insert settles to the other refresh\'s route, not a 503');
            assert.equal((await refresh('desk-late')).credential, late.credential, 'and stays settled');

            // (1b) Network#1572 review, duplicate-initial-registration: Run's same first registration arrives twice and
            // the other copy commits between this one's read (no row yet) and its insert. The duplicate settles as a
            // retry (200, the first copy's row kept, no unique-key 503); a copy for another person is still refused.
            const regBody = (desk, owner = owner3) => ({ owner, machine: machine3, desk, credential: crypto.randomBytes(32).toString('base64url'), expires_at: clock + 120_000 });
            const hashOf = (c) => crypto.createHash('sha256').update(c).digest('hex');
            const duplicate = (ses, b) => globalThis.__ovNetworkAsOwner((other) => other.prepare(`INSERT INTO link_egress_sessions(session_id, owner_subject, machine, desk, node_id, credential_hash, expires_at, assign_gen)
                VALUES (?, ?, ?, ?, ?, ?, ?, 0)`).run(ses, b.owner, b.machine, b.desk, nA.id, hashOf(b.credential), b.expires_at));
            const sesDup = `ses_${ids.ulid()}`, dupBody = regBody('desk-dup');
            beforeSessionInsert = () => duplicate(sesDup, dupBody);
            const dupPlan = await call('PUT', `/internal/egress/sessions/${sesDup}`, dupBody, 200);
            assert.equal(beforeSessionInsert, null, 'the duplicate registration committed between this one\'s read and its insert');
            assert.equal(dupPlan.device, nA.id, 'the duplicate registration answers the route like the first');
            const dupRow = await db.prepare('SELECT owner_subject, machine, desk, credential_hash, assign_gen, ended FROM link_egress_sessions WHERE session_id = ?').get(sesDup);
            assert.deepEqual([dupRow.owner_subject, dupRow.machine, dupRow.desk, dupRow.credential_hash, Number(dupRow.assign_gen), dupRow.ended],
                [owner3, machine3, 'desk-dup', hashOf(dupBody.credential), 0, false], 'one row, the first copy\'s, settled as a retry');
            const dupFirst = await refresh('desk-dup');
            assert.equal((await refresh('desk-dup')).credential, dupFirst.credential, 'the desk then settles once and stays settled');
            await call('PUT', `/internal/egress/sessions/${sesDup}`, dupBody, 200);
            assert.equal((await refresh('desk-dup')).credential, dupFirst.credential, 'a later identical retry changes nothing');
            const sesForeign = `ses_${ids.ulid()}`, foreignBody = regBody('desk-dup-foreign', owner);
            beforeSessionInsert = () => duplicate(sesForeign, foreignBody);
            const mine = regBody('desk-dup-mine');
            const refused = await call('PUT', `/internal/egress/sessions/${sesForeign}`, mine, 403);
            assert.equal(refused.code, 'egress.owner_mismatch', 'a concurrent first registration of the same session for another person is refused');
            // On PostgreSQL the other copy committed on its own connection and stays; PGlite has one session, so the
            // refused transaction rolls the other copy back with it. Either way nothing of this request was written.
            const kept = await db.prepare('SELECT owner_subject, desk, credential_hash FROM link_egress_sessions WHERE session_id = ?').get(sesForeign);
            if (kept) assert.deepEqual([kept.owner_subject, kept.desk, kept.credential_hash], [owner, 'desk-dup-foreign', hashOf(foreignBody.credential)], 'and the other person\'s row is untouched');
            assert.equal(await db.prepare("SELECT session_id FROM link_egress_sessions WHERE desk = 'desk-dup-mine'").get(), undefined, 'the refused copy wrote nothing');

            // (2a) main assignment changes and a registration retry: A -> B -> A, then Run retries; nothing is reissued.
            const s1 = `ses_${ids.ulid()}`;
            await register(s1, 'desk-one');
            const m1 = await refresh('desk-one');
            const r1 = via(m1, 'b.example');
            assert.notEqual(r1.session_id, s1, 'b.example goes through its own route session while A is the main exit');
            await mainIs(nB);
            const m2 = await refresh('desk-one');
            assert.equal(via(m2, 'b.example').session_id, s1, 'B as the main exit serves b.example on the desk session');
            await assert.rejects(openAs(r1.session_id, r1.credential, nB), { code: 'egress.refused' }, 'the route session B no longer needs has ended');
            await mainIs(nA);
            const m3 = await refresh('desk-one');
            assert.ok(![m1.credential, m2.credential].includes(m3.credential), 'A -> B -> A: a new main credential');
            assert.notEqual(via(m3, 'b.example').credential, r1.credential, 'the route to B comes back under a new credential');
            await register(s1, 'desk-one');
            const m4 = await refresh('desk-one');
            assert.equal(m4.credential, m3.credential, 'a registration retry keeps the settled assignment');
            assert.equal(via(m4, 'b.example').credential, via(m3, 'b.example').credential, 'and the settled route');
            assert.equal((await openAs(s1, m4.credential, nA)).session_id, s1);

            // (2b) a per-site change and a removal saved without a refresh in between; adding it back is a new credential.
            await save([{ site: 'b.example', via: 'home' }]);
            await assert.rejects(openAs(via(m4, 'b.example').session_id, via(m4, 'b.example').credential, nB), { code: 'egress.refused' }, 'saving the change ends the route session at once');
            await save([{ site: 'b.example', via: nB.id }]);
            const m5 = await refresh('desk-one');
            assert.notEqual(via(m5, 'b.example').credential, via(m4, 'b.example').credential, 'removing a rule and adding it back issues a new credential');
            assert.equal(m5.credential, m4.credential, 'the main assignment did not change');
            await save([]);
            await save([{ site: 'b.example', via: nB.id }]);
            const m6 = await refresh('desk-one');
            assert.ok(![via(m4, 'b.example').credential, via(m5, 'b.example').credential].includes(via(m6, 'b.example').credential), 'removed and re-added again: never an old one');

            // (2c) expiry: a renewal after the expiry revives the desk under new credentials.
            clock += 200_000;
            await mainIs(nA);
            await call('GET', '/link/egress/desks/desk-one', null, 404);
            await call('POST', `/internal/egress/sessions/${s1}/renew`);
            const m7 = await refresh('desk-one');
            assert.notEqual(m7.credential, m6.credential, 'an expired desk revived by a renewal gets a new main credential');
            assert.notEqual(via(m7, 'b.example').credential, via(m6, 'b.example').credential, 'and a new route credential');
            await assert.rejects(openAs(s1, m6.credential, nA), { code: 'egress.refused' }, 'the expired credential stays dead');
            await call('POST', `/internal/egress/sessions/${s1}/renew`);
            assert.equal((await refresh('desk-one')).credential, m7.credential, 'a renewal in time changes nothing');

            // (2d) stop and reopen of the same session id.
            const s2 = `ses_${ids.ulid()}`;
            await register(s2, 'desk-two');
            const before = await refresh('desk-two');
            await call('DELETE', `/internal/egress/sessions/${s2}`);
            await call('GET', '/link/egress/desks/desk-two', null, 404);
            await register(s2, 'desk-two');
            const reopened = await refresh('desk-two');
            assert.notEqual(reopened.credential, before.credential, 'a stopped desk reopens under a new main credential');
            assert.notEqual(via(reopened, 'b.example').credential, via(before, 'b.example').credential, 'and a new route credential');
            await assert.rejects(openAs(s2, before.credential, nA), { code: 'egress.refused' });

            // (3) open() answers with THIS session's current scope.
            await save([{ site: 'b.example', via: nB.id }, { site: 'h.example', via: 'home' }]);
            const plan = await refresh('desk-two');
            const rB = via(plan, 'b.example');
            const mainGrant = await openAs(s2, plan.credential, nA);
            assert.equal(mainGrant.egress_via_link, true, 'the main switch belongs to the desk session');
            assert.deepEqual(mainGrant.site_routes, [{ site: 'b.example', via: nB.id }, { site: 'h.example', via: nA.id }], '"home" names the desk\'s selected exit');
            const routeGrant = await openAs(rB.session_id, rB.credential, nB);
            assert.equal(routeGrant.egress_via_link, false, 'a route session never inherits the main switch');
            assert.deepEqual(routeGrant.site_routes, [{ site: 'b.example', via: nB.id }, { site: 'h.example', via: nA.id }], 'home is not this exit');
            await rules([{ site: 'b.example', via: nB.id }, { site: 'h.example', via: 'home' }], { excluded_sites: ['x.example'] });
            assert.deepEqual((await openAs(rB.session_id, rB.credential, nB)).excluded_sites, ['x.example'], 'a new exclusion reaches the open route session');
            await rules([{ site: 'h.example', via: 'home' }]);
            await assert.rejects(openAs(rB.session_id, rB.credential, nB), { code: 'egress.disabled' }, 'a removed rule closes its route session even before a refresh; a home rule does not cover it');
            await rules([{ site: 'b.example', via: nB.id }]);
            assert.equal((await openAs(rB.session_id, rB.credential, nB)).session_id, rB.session_id);
            await mainIs(nB);
            const moved = await refresh('desk-two');
            assert.equal(via(moved, 'b.example').session_id, s2, 'reassigned: B is the main exit');
            await assert.rejects(openAs(rB.session_id, rB.credential, nB), { code: 'egress.refused' }, 'the route session to the new main exit is refused');
            await assert.rejects(openAs(s2, plan.credential, nA), { code: 'egress.refused' }, 'the old main exit is refused');
            await rules([{ site: 'h.example', via: 'home' }], { egress_via_link: false });
            const off = await refresh('desk-two');
            const rH = via(off, 'h.example');
            assert.equal(rH.device, nB.id, 'with the main switch off, home is the machine online now');
            const offGrant = await openAs(rH.session_id, rH.credential, nB);
            assert.deepEqual([offGrant.egress_via_link, offGrant.site_routes], [false, [{ site: 'h.example', via: nB.id }]]);
            await mainIs(nA);
            await assert.rejects(openAs(rH.session_id, rH.credential, nB), { code: 'egress.disabled' }, 'home moved to another machine: this route session no longer covers it');
        } finally {
            server.close();
            machines.createBotClient = realCreate;
        }
    }
    console.log('link egress: default, offline choices, owner mismatch on every open, opt-out, expiry, stop, settings and site rules passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
