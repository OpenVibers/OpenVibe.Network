'use strict';
// Routes for the admin page (plan routes 12-22, R5; server/link/routing-admin.js): the Test that only decides, the
// history built from network.route.changed and network.route.refused, and a machine owner's switch.
//   ov test test/routes-admin.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const { ids, serviceAuth, validate } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const principals = require('../server/registry/link-principals');
const routing = require('../server/link/routing');
const { SHARING } = require('../server/link/routing-admin');

(async () => {
    const db = getDb();
    const bob = `usr_${ids.ulid()}`, eve = `usr_${ids.ulid()}`;
    await db.prepare("INSERT INTO users(id, username, password_hash, subject_id) VALUES (9411, 'rabob', 'x', ?)").run(bob);
    await db.prepare("INSERT INTO users(id, username, password_hash, subject_id) VALUES (9412, 'raeve', 'x', ?)").run(eve);
    const pair = async (subject) => {
        const p = await principals.createPairing(db, 'bot', { owner: { kind: 'user', subject }, ref: `dev_${ids.ulid()}` });
        return (await principals.redeem(db, { pairing: p.pairing_id, code: p.code, name: 'Home computer' })).principal.id;
    };
    const official = await pair(bob), home = await pair(bob), unlinked = await pair(bob), eves = await pair(eve);
    await db.prepare("UPDATE platform_node_principals SET owner_kind = 'platform', owner_subject = NULL, trust = 'first-party' WHERE id = ?").run(official);
    for (const [id, url] of [[official, 'wss://ov-node-01.openvibe.link/__ov_egress'], [home, 'wss://egress--bobs.openvibe.link/__ov_egress'], [eves, 'wss://egress--eves.openvibe.link/__ov_egress']]) {
        await db.prepare('INSERT INTO link_egress_devices(node_id, relay_url, checked_at) VALUES (?, ?, ?)').run(id, url, Date.now());
    }

    const ISSUER = 'https://openvibe.network';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const t = () => Math.floor(Date.now() / 1000);
    const live = serviceAuth.signServiceToken({ iss: ISSUER, sub: 'svc:live', actor_type: 'service', aud: ['openvibe.network'], cap: ['network.routes.read', 'network.routes.use'],
        iat: t(), exp: t() + 300, jti: crypto.randomUUID() }, keys.privateKey);
    const app = express();
    Object.assign(app.locals, { db, config: { baseUrl: ISSUER, jwt: { issuer: ISSUER } }, publicKey: keys.publicKey, privateKey: keys.privateKey });
    // x-test-user: 9411 is Bob, 9412 Eve, "anon" a person without an account; x-test-role: a staff role.
    const requireAuth = (req, res, next) => {
        const who = req.get('x-test-user'), role = req.get('x-test-role');
        if (!who && !role) return res.sendStatus(401);
        req.user = who === 'anon' ? { id: 'anon_1', is_anon: true } : { id: Number(who || 1), role: role || 'user' };
        next();
    };
    const { api, admin, me } = routing.routers({ requireAuth });
    app.use('/api/v1/routes', api);
    app.use('/api/v1/admin', admin);
    app.use('/api/v1/me/route-sharing', me);
    const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, { method = 'GET', bearer, role, user, body } = {}) => {
        const r = await fetch(base + path, { method, headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(role ? { 'x-test-role': role } : {}),
            ...(user ? { 'x-test-user': String(user) } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        return { status: r.status, body: /json/.test(r.headers.get('content-type') || '') ? JSON.parse(text) : null, text };
    };
    const asAdmin = (method, path, body) => call(`/api/v1/admin${path}`, { method, role: 'admin', body });
    const sessions = async () => Number((await db.prepare('SELECT count(*) AS n FROM link_egress_sessions WHERE route IS NOT NULL').get()).n);
    const why = (test) => Object.fromEntries(test.locations.map((l) => [l.id, l.ready ? 'ready' : l.why]));
    try {
        for (const loc of [{ id: 'ov-node-01', kind: 'node', node_id: official, label: 'official', region: 'eu-central', enabled: true },
            { id: 'bobs', kind: 'node', node_id: home, label: 'community', region: 'eu-west', enabled: true },
            { id: 'hosted-1', kind: 'hosted', label: 'official', region: 'us-east', enabled: true }]) {
            assert.equal((await asAdmin('PUT', `/route-locations/${loc.id}`, loc)).status, 200);
        }
        const route = { title: 'Relay example', allow: [{ host: 'relay.example', ports: [443, 8443] }], kind: 'tunnel', when_none: 'wait', enabled: true,
            locations: [{ id: 'bobs' }, { id: 'ov-node-01' }, { id: 'hosted-1' }] };
        assert.equal((await asAdmin('PUT', '/routes/relay.example', route)).status, 200);

        // ── Test: a staff admin only; it says what a site would get, location by location, and connects nothing ──
        assert.equal((await call('/api/v1/admin/routes/relay.example/test', { method: 'POST', role: 'global_mod', body: {} })).status, 403, 'an admin only');
        assert.equal((await asAdmin('POST', '/routes/nowhere/test', {})).status, 404);
        assert.equal((await asAdmin('POST', '/routes/relay.example/test', { port: 80 })).body.code, 'route.invalid', 'only a port the route lists');
        let r = await asAdmin('POST', '/routes/relay.example/test', {});
        assert.equal(r.status, 200, r.text);
        assert.deepEqual([r.body.answer, r.body.location, r.body.port], ['location', 'ov-node-01', 443]);
        assert.deepEqual(why(r.body), { bobs: 'owner_off', 'ov-node-01': 'ready', 'hosted-1': 'no_machine' }, "a person's machine waits for its owner");
        assert.deepEqual(r.body.locations.map((l) => l.id), ['bobs', 'ov-node-01', 'hosted-1'], 'in the order a site would try them');
        for (const secret of [home, official, bob, 'openvibe.link']) assert.ok(!r.text.includes(secret), 'no node, address or owner in the answer');
        assert.equal(await sessions(), 0, 'a test makes no credential');

        // ── The owner's switch: their own machine only; on lets it carry, off ends what it carried ──
        assert.equal((await call('/api/v1/me/route-sharing')).status, 401);
        assert.equal((await call('/api/v1/me/route-sharing', { user: 'anon' })).body.code, 'route.person_required', 'an anon has no machines');
        r = await call('/api/v1/me/route-sharing', { user: 9411 });
        assert.equal(r.body.explanation, SHARING);
        assert.equal(SHARING, "Other people's OpenVibe connections go out through this computer's internet, so those sites see your address.", "the plan's words");
        assert.deepEqual(r.body.machines.map((m) => [m.node_id, m.linked, m.routes_on]).sort(), [[home, true, false], [unlinked, false, false]].sort(), 'only her own, off by default');
        const flip = (node, on, user = 9411) => call(`/api/v1/me/route-sharing/${node}`, { method: 'PUT', user, body: { on } });
        assert.equal((await flip(eves, true)).status, 404, "never somebody else's machine");
        assert.equal((await flip(official, true)).status, 404, "nor one of OpenVibe's own");
        assert.equal((await flip(unlinked, true)).body.code, 'route.machine_not_linked');
        assert.equal((await flip(home, 'yes')).status, 422);
        r = await flip(home, true);
        assert.deepEqual([r.status, r.body.routes_on], [200, true]);
        assert.equal((await db.prepare('SELECT routes_on FROM link_egress_devices WHERE node_id = ?').get(home)).routes_on, true);
        r = await asAdmin('POST', '/routes/relay.example/test', {});
        assert.deepEqual([r.body.location, why(r.body).bobs], ['bobs', 'ready']);
        const opened = await call('/api/v1/routes/relay.example/open', { method: 'POST', bearer: live, body: { host: 'relay.example', port: 443 } });
        assert.equal(opened.body.location.id, 'bobs');
        assert.equal((await flip(home, false)).body.routes_on, false);
        assert.equal((await db.prepare('SELECT ended FROM link_egress_sessions WHERE session_id = ?').get(opened.body.session_id)).ended, true, 'off ends what it carried');

        // ── The reasons a location is skipped, and a refusal the Test never gets around ──
        await asAdmin('PUT', '/route-locations/ov-node-01', { id: 'ov-node-01', kind: 'node', node_id: official, label: 'official', region: 'eu-central', enabled: true, drain: true, revision: 1 });
        r = await asAdmin('POST', '/routes/relay.example/test', {});
        assert.deepEqual([r.body.answer, why(r.body)['ov-node-01']], ['wait', 'draining']);
        await asAdmin('PUT', '/route-locations/ov-node-01', { id: 'ov-node-01', kind: 'node', node_id: official, label: 'official', region: 'eu-central', enabled: true, revision: 2 });
        for (let i = 0; i < 3; i++) await call('/api/v1/routes/relay.example/health', { method: 'POST', bearer: live, body: { location: 'ov-node-01', state: 'down' } });
        r = await asAdmin('POST', '/routes/relay.example/test', {});
        assert.equal(why(r.body)['ov-node-01'], 'resting');
        assert.ok(Date.parse(r.body.locations[1].breaker_until) > Date.now());
        await call('/api/v1/routes/relay.example/health', { method: 'POST', bearer: live, body: { location: 'ov-node-01', state: 'ok', connect_ms: 30 } });
        await call('/api/v1/routes/relay.example/health', { method: 'POST', bearer: live,
            body: { location: 'ov-node-01', state: 'refused', status: 403, detail: 'Forbidden for this address' } });
        r = await asAdmin('POST', '/routes/relay.example/test', {});
        assert.deepEqual([r.body.answer, r.body.blocked, r.body.location], ['refused', 'paused', null], 'a paused route names no location');
        const rev = (await asAdmin('GET', '/routes')).body.routes[0].revision;
        assert.equal((await asAdmin('PUT', '/routes/relay.example', { ...route, resume: true, expected_revision: rev })).body.paused, null);

        // ── History: every change and refusal, newest first, from the events themselves ──
        assert.equal((await call('/api/v1/admin/routes/relay.example/history', { role: 'user' })).status, 403);
        r = await asAdmin('GET', '/routes/relay.example/history');
        assert.equal(r.status, 200, r.text);
        const h = r.body.events;
        assert.deepEqual(h.slice(0, 3).map((e) => [e.type, e.change || e.code]), [['changed', 'resumed'], ['changed', 'paused'], ['refused', 'refused']]);
        assert.deepEqual([h[2].location, h[2].status, h[2].reason], ['ov-node-01', 403, 'Forbidden for this address']);
        assert.deepEqual(h.at(-1).change, 'created');
        for (const e of h) {
            const { id, type, ...payload } = e;
            const v = validate(type === 'refused' ? 'network.route.refused@1' : 'network.route.changed@1', payload);
            assert.ok(v.valid && Number.isSafeInteger(id), JSON.stringify(v.errors));
        }
        const outbox = (await db.prepare("SELECT envelope FROM network_event_outbox ORDER BY id").all()).map((x) => x.envelope)
            .filter((x) => /^network\.route\./.test(x.event_type) && x.subject.id === 'relay.example');
        assert.deepEqual(h.map(({ id, type, ...p }) => p), outbox.reverse().map((x) => x.payload), 'the history is the events sent, in the same order');
        // 30 at a time, then ?before= for older ones.
        for (let i = 0; i < 30; i++) {
            const cur = (await asAdmin('GET', '/routes')).body.routes[0].revision;
            await asAdmin('PUT', '/routes/relay.example', { ...route, title: `Relay ${i}`, expected_revision: cur });
        }
        r = await asAdmin('GET', '/routes/relay.example/history');
        assert.equal(r.body.events.length, 30);
        assert.ok(r.body.next);
        const older = await asAdmin('GET', `/routes/relay.example/history?before=${r.body.next}`);
        assert.equal(older.body.events.length, h.length);
        assert.ok(older.body.events.every((e) => e.id < r.body.next));
        assert.equal((await asAdmin('GET', '/routes/relay.example/history?before=x')).status, 422);

        // ── 90 days: an older event is not shown, and the hourly prune deletes it and nothing newer ──
        const count = async () => Number((await db.prepare('SELECT count(*) AS n FROM network_route_events').get()).n);
        const all = await count(), day = 86_400_000, now = Date.now();
        const oldest = (await db.prepare("SELECT id FROM network_route_events WHERE route = 'relay.example' ORDER BY id LIMIT 3").all()).map((e) => Number(e.id));
        await db.prepare('UPDATE network_route_events SET created_at = ? WHERE id = ?').run(now - 91 * day, oldest[0]);
        await db.prepare('UPDATE network_route_events SET created_at = ? WHERE id = ?').run(now - 90 * day - 60_000, oldest[1]);
        await db.prepare('UPDATE network_route_events SET created_at = ? WHERE id = ?').run(now - 89 * day, oldest[2]);
        const shown = (await asAdmin('GET', `/routes/relay.example/history?before=${r.body.next}`)).body.events.map((e) => e.id);
        assert.ok(!shown.includes(oldest[0]) && !shown.includes(oldest[1]) && shown.includes(oldest[2]), 'past 90 days it is not shown, before the prune runs');
        await require('../server/link/routing-admin').prune(db, now);
        assert.equal(await count(), all - 2, 'the prune deletes what is past 90 days, and only that');
        assert.ok(await db.prepare('SELECT 1 FROM network_route_events WHERE id = ?').get(oldest[2]), '89 days old stays');
        assert.match(fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8'),
            /setInterval\(\(\) => require\('\.\/link\/routing-admin'\)\.prune\(db, Date\.now\(\)\)[^\n]*60 \* 60 \* 1000\)\);/, 'every hour, from the server');
        console.log('routes-admin: the Test decides without connecting, the history is the route events, and the owner switch is theirs alone');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
