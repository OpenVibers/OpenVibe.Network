'use strict';
// Routes in Network (plan routes 12-22, R2): admin CRUD, project grants, caps, a revoked node, the owner's switch,
// a refusal pausing the whole route, and openvibe-sdk/routes' own client run against this router.
//   ov test test/routes.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { ids, serviceAuth, validate } = require('openvibe-contracts');
const { createClient } = require('openvibe-sdk/core');
const { createRoutes } = require('openvibe-sdk/routes');
const { getDb } = require('../server/db/database');
const principals = require('../server/registry/link-principals');
const egress = require('../server/link/egress');
const routing = require('../server/link/routing');

(async () => {
    assert.equal(routing.isEnabled({}), false, 'off by default');
    assert.equal(routing.isEnabled({ NETWORK_ROUTES: 'on' }), true);
    const db = getDb();
    const bob = `usr_${ids.ulid()}`;
    await db.prepare("INSERT INTO users(id, username, password_hash, subject_id) VALUES (9311, 'routesbob', 'x', ?)").run(bob);
    const pair = async (subject) => {
        const p = await principals.createPairing(db, 'bot', { owner: { kind: 'user', subject }, ref: `dev_${ids.ulid()}` });
        return (await principals.redeem(db, { pairing: p.pairing_id, code: p.code, name: 'Home computer' })).principal.id;
    };
    const official = await pair(bob), home = await pair(bob), theirs = await pair(bob);
    await db.prepare("UPDATE platform_node_principals SET owner_kind = 'platform', owner_subject = NULL, trust = 'first-party' WHERE id = ?").run(official);
    const projectA = `prj_${ids.ulid()}`, projectB = `prj_${ids.ulid()}`;
    for (const p of [projectA, projectB]) await db.prepare("INSERT INTO dev_projects (id, owner_subject, name, created_at, created_by) VALUES (?, ?, 'p', ?, 'test')").run(p, bob, new Date().toISOString());
    await db.prepare("UPDATE platform_node_principals SET owner_kind = 'project', owner_subject = NULL, project_id = ? WHERE id = ?").run(projectA, theirs);
    const relay = { [official]: 'wss://ov-node-01.openvibe.link/__ov_egress', [home]: 'wss://egress--bobs.openvibe.link/__ov_egress',
        [theirs]: 'wss://egress--project-a.openvibe.link/__ov_egress' };

    const ISSUER = 'https://openvibe.network';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const t = () => Math.floor(Date.now() / 1000);
    const svc = (cap, sub = 'svc:live') => serviceAuth.signServiceToken({ iss: ISSUER, sub, actor_type: 'service', aud: ['openvibe.network'], cap, iat: t(), exp: t() + 300, jti: crypto.randomUUID() }, keys.privateKey);
    const appOf = (project) => serviceAuth.signServiceToken({ iss: ISSUER, sub: `app:app_${ids.ulid()}`, actor_type: 'app', aud: ['openvibe.network'], cap: ['network.routes.read', 'network.routes.use'],
        ns: [project, `app.${project}.*`], project_id: project, env: 'production', iat: t(), exp: t() + 300, jti: crypto.randomUUID() }, keys.privateKey);
    const live = svc(['network.routes.read', 'network.routes.use']);

    const app = express();
    Object.assign(app.locals, { db, config: { baseUrl: ISSUER, jwt: { issuer: ISSUER } }, publicKey: keys.publicKey, privateKey: keys.privateKey });
    const requireAuth = (req, res, next) => { if (!req.get('x-test-role')) return res.sendStatus(401); req.user = { id: 1, role: req.get('x-test-role') }; next(); };
    const { api, admin } = routing.routers({ requireAuth });
    app.use('/api/v1/routes', api);
    app.use('/api/v1/admin', admin);
    app.use(egress.publicRouter());
    // /api/v1/link/self as server/index.js mounts it, the node token's guard stood in for by the node it names.
    const self = express.Router();
    egress.mount({ self });
    app.use('/api/v1/link/self', (req, res, next) => { req.principal = { sub: `link:${req.get('x-test-node')}` }; next(); }, self);
    const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, { method = 'GET', bearer, role, node, body } = {}) => {
        const r = await fetch(base + path, { method, headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(role ? { 'x-test-role': role } : {}), ...(node ? { 'x-test-node': node } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        return { status: r.status, body: /json/.test(r.headers.get('content-type') || '') ? JSON.parse(text) : null, text };
    };
    const asAdmin = (method, path, body) => call(`/api/v1/admin${path}`, { method, role: 'admin', body });
    const events = async (type) => (await db.prepare('SELECT envelope FROM network_event_outbox ORDER BY id').all()).map((r) => r.envelope).filter((e) => e.event_type === type);
    const valid = (schema, v) => { const r = validate(schema, v); assert.ok(r.valid, `${schema}: ${JSON.stringify(r.errors)}`); };
    try {
        // ── Heartbeats: every machine says it is online through the endpoint; OpenVibe's and a project's only while routes are on ──
        const heartbeat = (id) => call('/api/v1/link/self/egress/heartbeat', { method: 'PUT', node: id, body: { relay_url: relay[id] } });
        const beat = async () => { for (const id of Object.keys(relay)) { const h = await heartbeat(id); assert.equal(h.status, 200, h.text); } };
        delete process.env.NETWORK_ROUTES;
        assert.equal((await heartbeat(official)).body.code, 'egress.person_required', 'with routes off, nothing but a person\'s machine heartbeats');
        assert.equal((await db.prepare('SELECT count(*) AS n FROM link_egress_devices WHERE node_id = ?').get(official)).n, 0);
        process.env.NETWORK_ROUTES = 'on';
        await beat();
        assert.deepEqual((await heartbeat(official)).body, { routes_only: true }, 'no person\'s settings for a machine no person owns');
        assert.equal((await heartbeat(home)).body.monthly_bytes, egress.DEFAULT_BYTES, "a person's machine still gets its owner's settings");

        // ── Admin: a staff admin only; labels say whose machine it is; revisions guard every change ──
        const loc = { id: 'ov-node-01', kind: 'node', node_id: official, label: 'official', region: 'eu-central', enabled: true };
        assert.equal((await call('/api/v1/admin/route-locations/ov-node-01', { method: 'PUT', role: 'user', body: loc })).status, 403, 'not an admin');
        assert.equal((await call('/api/v1/admin/route-locations/ov-node-01', { method: 'PUT', body: loc })).status, 401);
        let r = await asAdmin('PUT', '/route-locations/ov-node-01', loc);
        assert.equal(r.status, 200, r.text); valid('network.route-location-record@1', r.body);
        assert.equal((await asAdmin('PUT', '/route-locations/bobs', { id: 'bobs', kind: 'node', node_id: home, label: 'official', region: 'eu-west', enabled: true })).body.code,
            'route.label_mismatch', "a person's machine is never official");
        assert.equal((await asAdmin('PUT', '/route-locations/bobs', { id: 'bobs', kind: 'node', node_id: home, label: 'community', region: 'eu-west', enabled: true })).status, 200);
        assert.equal((await asAdmin('PUT', '/route-locations/ov-node-01', { ...loc, region: 'us-east' })).status, 428, 'a change names the revision it read');
        assert.equal((await asAdmin('PUT', '/route-locations/ov-node-01', { ...loc, revision: 7 })).status, 412);
        const route = { title: 'Relay example', allow: [{ host: 'relay.example', ports: [443] }, { host: '*.relay.example', ports: [443] }], kind: 'tunnel',
            when_none: 'wait', enabled: true, caps: { connections: 3 }, locations: [{ id: 'ov-node-01' }, { id: 'bobs' }] };
        assert.equal((await asAdmin('PUT', '/routes/relay.example', { ...route, locations: [{ id: 'nowhere' }] })).body.code, 'route.location_unknown');
        assert.equal((await asAdmin('GET', '/routes')).body.routes.length, 0, 'an unknown location changes nothing');
        r = await asAdmin('PUT', '/routes/relay.example', route);
        assert.equal(r.status, 200, r.text); valid('network.route@1', r.body);
        assert.equal(r.body.revision, 1);
        assert.equal((await asAdmin('PUT', '/routes/relay.example', route)).body.code, 'revision.expected_required');
        assert.equal((await asAdmin('PUT', '/routes/relay.example', { ...route, expected_revision: 9 })).body.code, 'revision.conflict');
        const [created] = await events('network.route.changed');
        valid('events.event-envelope@1', created); valid('network.route.changed@1', created.payload);
        assert.deepEqual([created.payload.change, created.payload.revision], ['created', 1]);
        assert.equal((await asAdmin('PUT', '/routes/relay.a', { ...route, project: projectA, locations: [{ id: 'ov-node-01' }] })).status, 200);

        // ── Project grants: a service reads OpenVibe's own routes, an app its own project's, nobody another's ──
        assert.equal((await call('/api/v1/routes')).body.code, 'capability.denied', 'no token');
        assert.equal((await call('/api/v1/routes', { bearer: svc(['network.follows.read']) })).status, 403);
        r = await call('/api/v1/routes', { bearer: live });
        valid('network.route-list-result@1', r.body);
        assert.deepEqual(r.body.routes.map((x) => x.name), ['relay.example']);
        for (const secret of [official, home, bob, 'openvibe.link']) assert.ok(!r.text.includes(secret), 'a caller never sees a node, an address or an owner');
        assert.deepEqual((await call('/api/v1/routes', { bearer: appOf(projectA) })).body.routes.map((x) => x.name), ['relay.a']);
        assert.equal((await call('/api/v1/routes/relay.a', { bearer: appOf(projectB) })).status, 404, "another project's route is not there");
        assert.equal((await call('/api/v1/routes/relay.example', { bearer: appOf(projectA) })).status, 404, "an app never uses OpenVibe's own route");
        assert.equal((await call('/api/v1/routes/relay.a/open', { method: 'POST', bearer: appOf(projectB), body: { host: 'relay.example', port: 443 } })).status, 404);
        // A project's own machine carries its project's route, online through its heartbeat alone.
        assert.equal((await asAdmin('PUT', '/route-locations/project-a', { id: 'project-a', kind: 'node', node_id: theirs, label: 'yours', region: 'eu-west', enabled: true })).status, 200);
        assert.equal((await asAdmin('PUT', '/routes/relay.a2', { ...route, project: projectA, locations: [{ id: 'project-a' }] })).status, 200);
        r = await call('/api/v1/routes/relay.a2/open', { method: 'POST', bearer: appOf(projectA), body: { host: 'relay.example', port: 443 } });
        assert.deepEqual([r.body.mode, r.body.location.id, r.body.relay_url], ['location', 'project-a', relay[theirs]], r.text);

        // ── Open: only the listed hosts and ports; a chosen location is answered for itself only ──
        const open = (body, bearer = live) => call('/api/v1/routes/relay.example/open', { method: 'POST', bearer, body });
        assert.equal((await open({ host: 'elsewhere.example', port: 443 })).body.code, 'route.host_not_allowed');
        assert.equal((await open({ host: 'relay.example', port: 80 })).body.code, 'route.host_not_allowed');
        assert.equal((await open({ host: '10.0.0.1', port: 443 })).status, 422, 'never an address');
        r = await open({ host: 'relay.example', port: 443, location: 'bobs' });
        assert.deepEqual(r.body, { route: 'relay.example', mode: 'wait', retry_after: 30 }, "a person's machine is off until its owner switches it on");
        await db.prepare('UPDATE link_egress_devices SET routes_on = true WHERE node_id = ?').run(home);
        r = await open({ host: 'relay.example', port: 443, location: 'bobs' });
        valid('network.route-open-result@1', r.body);
        assert.deepEqual(r.body.location, { id: 'bobs', kind: 'node', label: 'community', region: 'eu-west' });
        assert.ok(!r.text.includes(bob) && !r.text.includes(home), 'nor its owner or node');
        const bobs = r.body;
        r = await open({ host: 'chat.relay.example', port: 443 });
        assert.equal(r.body.location.id, 'ov-node-01', 'failover: the first healthy location, online through its heartbeat alone');
        assert.equal(r.body.relay_url, relay[official]);
        const first = r.body;
        assert.equal((await db.prepare('SELECT credential_hash FROM link_egress_sessions WHERE session_id = ?').get(first.session_id)).credential_hash,
            crypto.createHash('sha256').update(first.credential).digest('hex'), 'kept only as a hash');
        // The location's recheck: this one host and port, and only for a Link that names the route.
        const recheck = (o, route = 'relay.example') => egress.open(db, { session_id: o.session_id, credential: o.credential, link_id: o.location.id === 'bobs' ? home : official, route });
        assert.deepEqual((await recheck(first)).allow, [{ host: 'chat.relay.example', ports: [443] }]);
        await assert.rejects(recheck(first, null), { code: 'egress.refused' }, 'a Link that does not know route scopes gets none');
        // Caps: three at once, then 429, and nothing moves to another location to get around it.
        await open({ host: 'relay.example', port: 443 });
        r = await open({ host: 'relay.example', port: 443 });
        assert.deepEqual([r.status, r.body.code], [429, 'route.cap_reached']);
        // A revoked node carries nothing: no new credential, and the one it had is refused at the location.
        await principals.revokeOwnedBy(db, [bob]);
        assert.equal((await open({ host: 'relay.example', port: 443, location: 'bobs' }, svc(['network.routes.use'], 'svc:openrestream'))).status, 429, 'the cap still holds');
        await db.prepare("UPDATE link_egress_sessions SET ended = true WHERE route = 'relay.example' AND session_id <> ?").run(bobs.session_id);
        assert.equal((await open({ host: 'relay.example', port: 443, location: 'bobs' })).body.mode, 'wait', 'a revoked node gets no credential');
        await assert.rejects(recheck(bobs), { status: 403 }, 'and its credential is refused');

        // ── Health: three failures open the shared breaker; a refusal pauses the whole route ──
        const report = (body, name = 'relay.example') => call(`/api/v1/routes/${name}/health`, { method: 'POST', bearer: live, body });
        assert.equal((await report({ location: 'ov-node-01', state: 'down', status: 403 })).status, 422, 'a 403 is a refusal, never down');
        for (let i = 0; i < 3; i++) r = await report({ location: 'ov-node-01', state: 'down' });
        valid('network.route-health-result@1', r.body);
        assert.ok(Date.parse(r.body.breaker_until) > Date.now(), 'the breaker is open');
        assert.equal((await open({ host: 'relay.example', port: 443 })).body.mode, 'wait', 'a broken location is skipped');
        assert.equal((await report({ location: 'ov-node-01', state: 'ok', connect_ms: 40 })).body.breaker_until, null, 'a success closes it');
        const live2 = await open({ host: 'relay.example', port: 443 });
        r = await report({ location: 'ov-node-01', state: 'refused', status: 429, detail: 'Too many connections from this address' });
        assert.deepEqual([r.body.state, r.body.paused], ['refused', true]);
        const paused = (await call('/api/v1/routes/relay.example', { bearer: live })).body.route;
        assert.deepEqual([paused.paused.code, paused.paused.status, paused.paused.location, paused.revision], ['refused', 429, 'ov-node-01', 2]);
        const [refusedEvent] = await events('network.route.refused');
        valid('events.event-envelope@1', refusedEvent); valid('network.route.refused@1', refusedEvent.payload);
        assert.equal((await events('network.route.changed')).at(-1).payload.change, 'paused');
        r = await open({ host: 'relay.example', port: 443, location: 'bobs' });
        assert.deepEqual([r.status, r.body.code], [403, 'route.paused'], 'no other location is offered to get around it');
        await assert.rejects(recheck(live2.body), { code: 'egress.refused' }, 'what was issued before ends');
        assert.equal((await asAdmin('PUT', '/routes/relay.example', { ...route, resume: true, expected_revision: 1 })).body.code, 'revision.conflict', 'a refusal never cleared unseen');
        r = await asAdmin('PUT', '/routes/relay.example', { ...route, resume: true, expected_revision: 2 });
        assert.equal(r.body.paused, null);
        assert.equal((await events('network.route.changed')).at(-1).payload.change, 'resumed');

        // ── official_only: signed-in traffic leaves through official locations only ──
        await db.prepare("UPDATE platform_node_principals SET status = 'active', revoked_at = NULL WHERE id = ?").run(home);
        const community = await open({ host: 'relay.example', port: 443, location: 'bobs' });
        assert.equal(community.body.mode, 'location');
        assert.equal((await recheck(community.body)).session_id, community.body.session_id);
        assert.equal((await asAdmin('PUT', '/routes/relay.example', { ...route, official_only: true, expected_revision: 3 })).status, 200);
        assert.equal((await open({ host: 'relay.example', port: 443, location: 'bobs' })).body.mode, 'wait');
        await assert.rejects(recheck(community.body), { code: 'egress.refused' }, 'a community credential issued before ends at its next open, not at its expiry');
        // A port taken off a location ends the credentials issued for it the same way.
        const onPort = await open({ host: 'relay.example', port: 443, location: 'ov-node-01' });
        assert.equal((await recheck(onPort.body)).session_id, onPort.body.session_id);
        assert.equal((await asAdmin('PUT', '/route-locations/ov-node-01', { ...loc, ports: [8443], revision: 1 })).status, 200);
        await assert.rejects(recheck(onPort.body), { code: 'egress.refused' }, 'a port the location no longer lists');
        assert.equal((await asAdmin('PUT', '/route-locations/ov-node-01', { ...loc, revision: 2 })).status, 200);

        // ── openvibe-sdk/routes, the finished client, against this router ──
        await asAdmin('PUT', '/routes/relay.example', { ...route, expected_revision: 6, caps: {} });
        await db.prepare("UPDATE link_egress_sessions SET ended = true WHERE route = 'relay.example'").run();
        await beat();
        let heard;
        const reported = new Promise((resolve) => { heard = resolve; });
        const client = createClient({ baseUrls: { network: base }, token: live, fetch: (url, init) => {
            const p = fetch(url, init);
            if (String(url).endsWith('/health')) p.then((res) => res.clone().json()).then(heard, heard);
            return p;
        } });
        const dialed = [];
        const sdk = createRoutes({ client, dial: async (o) => { dialed.push(o); return { destroy() {} }; } });
        const got = await sdk.open('relay.example', { host: 'relay.example', port: 443 });
        assert.equal(got.location.id, 'ov-node-01');
        assert.equal(dialed[0].relay_url, relay[official]);
        assert.deepEqual((await egress.open(db, { session_id: dialed[0].session_id, credential: dialed[0].credential, link_id: official, route: 'relay.example' })).allow,
            [{ host: 'relay.example', ports: [443] }], 'the credential the SDK got opens at the location');
        // The other side bans us: the SDK reports it, Network pauses the route, and no other location is dialed.
        const refusing = [];
        const banned = createRoutes({ client, dial: async (o) => { refusing.push(o.location.id); throw Object.assign(new Error('banned from relay.example'), { refused: true }); } });
        await assert.rejects(banned.open('relay.example', { host: 'relay.example', port: 443 }), { code: 'routes.refused' });
        assert.deepEqual(await reported, { route: 'relay.example', location: 'ov-node-01', state: 'refused', paused: true, breaker_until: null }, 'the SDK reported the refusal');
        assert.deepEqual(refusing, ['ov-node-01'], 'only the one location was tried');
        assert.equal((await call('/api/v1/routes/relay.example', { bearer: live })).body.route.paused.reason, 'banned from relay.example');
        const fresh = createRoutes({ client, dial: async () => assert.fail('a paused route dials nothing') });
        await assert.rejects(fresh.open('relay.example', { host: 'relay.example', port: 443 }), { code: 'routes.paused' });
        assert.equal((await asAdmin('DELETE', '/route-locations/bobs')).body.code, 'route.location_in_use');
        assert.equal((await asAdmin('DELETE', '/routes/relay.example')).status, 200);
        assert.equal((await events('network.route.changed')).at(-1).payload.change, 'deleted');
        console.log('routes: admin CRUD, project grants, caps, a revoked node, the owner switch, refusals pause, and the SDK client');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
