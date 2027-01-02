'use strict';
/**
 * Routes (plan routes 12-22, R2): where OpenVibe's outgoing connections leave from, set up by an admin in one place.
 * Shapes are openvibe-contracts' network.route*@1; the client is openvibe-sdk/routes. Off unless NETWORK_ROUTES is on;
 * off means nothing is mounted. No service holds network.routes.* yet (docs/routes.md proposes the grants).
 *   /api/v1/admin/routes[/:name], /api/v1/admin/route-locations[/:id]   GET, PUT, DELETE; a staff admin's session
 *   GET /api/v1/routes[/:name]                  network.routes.read: an app its own project's, a service OpenVibe's own
 *   POST /api/v1/routes/:name/open | /health    network.routes.use
 * Rules that are not options: a refusal (401, 403, 429, a ban, a stop) pauses the whole route, ends its credentials and
 * is never answered with another location; only the hosts and ports the route lists, and only an admin writes them;
 * an official_only route leaves through official locations only; a person's machine carries nothing until its owner
 * switches it on (link_egress_devices.routes_on); a caller never sees a location's node, address or owner.
 * A credential is an egress session (link_egress_sessions, one host and port), rechecked by ./egress.js open().
 */
const crypto = require('crypto');
const express = require('express');
const { http, ids, validate } = require('openvibe-contracts');
const { redact } = require('openvibe-sdk/redact');
const eventRelay = require('../developer/event-relay');

const MIN = 60_000, CREDENTIAL_MS = 5 * MIN, ONLINE_MS = 45_000;
const NAME = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/, PROJECT = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;
// The only label a node's owner allows: OpenVibe's own machines are official, a person's community, a project's yours.
const LABEL_OF = { platform: 'official', user: 'community', project: 'yours' };
const DIRECT = { id: 'direct', kind: 'direct', label: 'official', region: 'here' };
const isEnabled = (env = process.env) => /^(1|true|on|yes)$/i.test(String(env.NETWORK_ROUTES || ''));
const fail = (status, code, detail) => Object.assign(new Error(code), { status, code, detail });
const iso = (ms) => (ms ? new Date(Number(ms)).toISOString() : null);
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const words = (text) => redact(String(text)).text.trim().slice(0, 500) || 'the other side said stop';
const shown = (l) => ({ id: l.id, kind: l.kind, label: l.label, region: l.region });
function check(schema, body) {
    const v = validate(schema, body);
    if (!v.valid) throw fail(422, 'route.invalid', v.errors.map((e) => `${e.path} ${e.message}`).join('; ').slice(0, 300));
}
function hostAllowed(allow, host, port) {
    const h = String(host || '').toLowerCase();
    return (allow || []).some((a) => (a.host.startsWith('*.') ? h.endsWith(a.host.slice(1)) : h === a.host) && a.ports.includes(Number(port)));
}
async function announce(db, type, name, payload) {
    const at = new Date().toISOString(), body = { name, ...payload, at };
    await eventRelay.writerFor(db).enqueue({ event_id: ids.newId('event', Date.now()), event_type: type, version: 1, source: 'network',
        actor: { type: 'service', id: 'network' }, timestamp: at, visibility: 'internal', subject: { type: 'route', id: name }, payload: body });
    // The admin page's history (./routing-admin.js), in the same transaction: the outbox copy is sent and may be pruned.
    await db.prepare('INSERT INTO network_route_events(route, event_type, payload, created_at) VALUES (?, ?, ?::jsonb, ?)').run(name, type, JSON.stringify(body), Date.parse(at));
}
const changed = (db, name, change, revision) => announce(db, 'network.route.changed', name, { change, revision });

// The caller's scope: an app's project (its token's ns), or null for OpenVibe's own routes (a first-party service).
function scopeOf(req) {
    const sub = String(req.principal?.sub || '');
    if (sub.startsWith('svc:')) return null;
    const project = sub.startsWith('app:') && (req.principal.ns || []).find((n) => PROJECT.test(n));
    if (project) return project;
    throw fail(403, 'route.caller_not_allowed');
}
async function routeFor(db, req, name, lock = '') {
    const r = NAME.test(name) && await db.prepare(`SELECT * FROM network_routes WHERE name = ? AND project IS NOT DISTINCT FROM ?${lock}`).get(name, scopeOf(req));
    if (!r) throw fail(404, 'route.unknown');
    return r;
}
async function poolOf(db, r) {
    const rows = new Map((await db.prepare('SELECT * FROM network_route_locations').all()).map((l) => [l.id, l]));
    const health = new Map((await db.prepare('SELECT * FROM network_route_health WHERE route = ?').all(r.name)).map((h) => [h.location, h]));
    return r.locations.filter((p) => rows.has(p.id)).map((p) => ({ l: rows.get(p.id), weight: p.weight, h: health.get(p.id) }));
}
/** network.route@1. A caller sees switched-on locations only, as id, kind, label, region and state; an admin sees the whole pool. */
async function view(db, r, now, admin = false) {
    const locations = (await poolOf(db, r)).filter((x) => admin || x.l.enabled).map(({ l, weight, h }) => ({ ...shown(l),
        ...(weight ? { weight } : {}), ...(l.drain ? { drain: true } : {}), state: h ? h.state : 'ok',
        breaker_until: h && Number(h.breaker_until) > now ? iso(h.breaker_until) : null, connect_ms: h ? h.connect_ms : null }));
    return { name: r.name, title: r.title, project: r.project, allow: r.allow, kind: r.kind, strategy: r.strategy,
        ...(r.roll_minutes ? { roll_minutes: r.roll_minutes } : {}), when_none: r.when_none, official_only: r.official_only, caps: r.caps,
        enabled: r.enabled, paused: r.paused || null, locations, revision: r.revision, updated_at: iso(r.updated_at) };
}
const record = (l) => ({ ...shown(l), ...(l.node_id ? { node_id: l.node_id } : {}), ...(l.ports ? { ports: l.ports } : {}),
    caps: l.caps, drain: l.drain, enabled: l.enabled, revision: l.revision });

/** The relay a node location carries through now, or why it carries nothing: who may use an exit is the link_egress tables' answer. */
async function carrier(db, r, l, now) {
    if (!l.node_id) return { why: 'no_machine' };     // direct needs no credential; a hosted location without a node has nothing to carry it yet
    const n = await db.prepare(`SELECT n.status, n.owner_kind, n.project_id, d.relay_url, d.checked_at, d.routes_on, s.monthly_bytes
        FROM platform_node_principals n LEFT JOIN link_egress_devices d ON d.node_id = n.id
        LEFT JOIN link_egress_settings s ON s.owner_subject = n.owner_subject WHERE n.id = ?`).get(l.node_id);
    // A revoked node, one that changed hands (its label no longer fits), one whose owner has not switched it on or stopped it.
    if (!n || n.status !== 'active') return { why: 'revoked' };
    if (LABEL_OF[n.owner_kind] !== l.label) return { why: 'changed_hands' };
    if (n.owner_kind === 'user' && n.routes_on !== true) return { why: 'owner_off' };
    if (n.owner_kind === 'user' && Number(n.monthly_bytes ?? 1) === 0) return { why: 'allowance_zero' };
    if (n.owner_kind === 'project' && n.project_id !== r.project) return { why: 'other_project' };
    return n.relay_url && Number(n.checked_at) > now - ONLINE_MS ? { relay: n.relay_url } : { why: 'offline' };
}
const carriage = async (db, r, l, now) => (await carrier(db, r, l, now)).relay || null;
function order(r, pool, key, now) {
    const rot = (i) => pool.slice(i % pool.length).concat(pool.slice(0, i % pool.length));
    if (!pool.length) return pool;
    if (r.strategy === 'rolling') return rot(Math.floor(now / ((r.roll_minutes || 30) * MIN)));
    if (r.strategy === 'nearest') return pool.slice().sort((a, b) => (a.h?.connect_ms ?? Infinity) - (b.h?.connect_ms ?? Infinity));
    if (r.strategy === 'sticky' && key) return rot(parseInt(sha(key).slice(0, 8), 16));
    if (r.strategy === 'spread') {
        let x = Math.random() * pool.reduce((s, p) => s + (p.weight || 1), 0);
        return rot(Math.max(0, pool.findIndex((p) => (x -= p.weight || 1) < 0)));
    }
    return pool;
}

/** POST /api/v1/routes/:name/open → network.route-open-result@1. A chosen location is answered for itself only. */
async function open(db, req, name, body, now) {
    check('network.route-open-request@1', body);
    return db.tx(async () => {
        const r = await routeFor(db, req, name, ' FOR UPDATE');     // the route's row serialises its cap counts
        if (!r.enabled) throw fail(403, 'route.disabled');
        if (r.paused) throw fail(403, 'route.paused', r.paused.reason);
        if (!hostAllowed(r.allow, body.host, body.port)) throw fail(403, 'route.host_not_allowed');
        const live = async (extra = '', ...a) => Number((await db.prepare(`SELECT count(*) AS n FROM link_egress_sessions
            WHERE route = ? AND ended = false AND expires_at > ?${extra}`).get(name, now, ...a)).n);
        const full = async (caps, ...at) => caps.bytes_per_month === 0 || (caps.connections != null && await live(...at) >= caps.connections);
        if (await full(r.caps || {})) throw fail(429, 'route.cap_reached');
        const pool = (await poolOf(db, r)).filter((x) => !(body.avoid || []).includes(x.l.id));
        const picks = body.location ? pool.filter((x) => x.l.id === body.location) : order(r, pool, body.key, now);
        if (body.location && !picks.length) throw fail(404, 'route.location_unknown');
        for (const { l, h } of picks) {
            if (!l.enabled || l.drain || Number(h?.breaker_until) > now || (r.official_only && l.label !== 'official') || (l.ports && !l.ports.includes(body.port))) continue;
            if (l.kind === 'direct') return { route: name, mode: 'direct', location: shown(l) };
            const relay = await carriage(db, r, l, now);
            if (!relay) continue;
            // A cap is never got around by moving to another location.
            if (await full(l.caps || {}, ' AND route_location = ?', l.id)) throw fail(429, 'route.cap_reached');
            const session = require('./egress').newSession(), credential = crypto.randomBytes(32).toString('base64url'), expires = now + CREDENTIAL_MS;
            await db.prepare(`INSERT INTO link_egress_sessions(session_id, owner_subject, machine, desk, node_id, credential_hash, expires_at,
                route, route_location, route_host, route_port) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(session, req.principal.sub, `route:${name}`, session, l.node_id, sha(credential), expires, name, l.id, body.host, body.port);
            return { route: name, mode: 'location', location: shown(l), session_id: session, credential, relay_url: relay, expires_at: iso(expires) };
        }
        if (!body.location && r.when_none === 'direct') return { route: name, mode: 'direct', location: DIRECT };
        return { route: name, mode: 'wait', retry_after: 30 };
    });
}

/** POST /api/v1/routes/:name/health → network.route-health-result@1: the shared breaker, and a refusal pauses the route. */
async function health(db, req, name, body, now) {
    check('network.route-health-request@1', body);
    return db.tx(async () => {
        const r = await routeFor(db, req, name, ' FOR UPDATE');
        if (body.location !== 'direct' && !r.locations.some((p) => p.id === body.location)) throw fail(404, 'route.location_unknown');
        const h = await db.prepare('SELECT * FROM network_route_health WHERE route = ? AND location = ? FOR UPDATE').get(name, body.location);
        let failures = h ? h.failures : [], level = h ? h.level : 0, until = h ? Number(h.breaker_until) || null : null;
        if (body.state === 'down') {
            failures = failures.filter((t) => now - t < 10 * MIN).concat(now);
            if (failures.length >= 3 || level > 0) { until = now + Math.min(2 ** level, 30) * MIN; level++; failures = []; }
        } else if (body.state !== 'refused') { failures = []; level = 0; until = null; }
        await db.prepare(`INSERT INTO network_route_health(route, location, state, connect_ms, failures, level, breaker_until) VALUES (?, ?, ?, ?, ?::jsonb, ?, ?)
            ON CONFLICT (route, location) DO UPDATE SET state = EXCLUDED.state, connect_ms = COALESCE(EXCLUDED.connect_ms, network_route_health.connect_ms),
            failures = EXCLUDED.failures, level = EXCLUDED.level, breaker_until = EXCLUDED.breaker_until`)
            .run(name, body.location, body.state, body.connect_ms ?? null, JSON.stringify(failures), level, until);
        if (body.state === 'refused' && !r.paused) {
            const paused = { code: body.code || 'refused', reason: words(body.detail), status: body.status ?? null, location: body.location, at: iso(now) };
            const { revision } = await db.prepare('UPDATE network_routes SET paused = ?::jsonb, revision = revision + 1, updated_at = ? WHERE name = ? RETURNING revision')
                .get(JSON.stringify(paused), now, name);
            await db.prepare('UPDATE link_egress_sessions SET ended = true WHERE route = ? AND ended = false').run(name);
            const { at: _at, ...said } = paused;
            await announce(db, 'network.route.refused', name, said);
            await changed(db, name, 'paused', revision);
        }
        return { route: name, location: body.location, state: body.state, paused: body.state === 'refused' || !!r.paused, breaker_until: until > now ? iso(until) : null };
    });
}

/** ./egress.js open() for a route credential: its route and location still carry it, and only to its one host and port. */
async function recheck(db, row, asked, now) {
    const r = await db.prepare('SELECT * FROM network_routes WHERE name = ?').get(row.route);
    const l = await db.prepare('SELECT * FROM network_route_locations WHERE id = ?').get(row.route_location);
    // A Link that does not name the route does not know route scopes, so it is never handed one.
    // The same rules as issuance: an admin who makes the route official_only, or takes the port off the location, ends
    // what was issued before at its next open, not at its expiry.
    if (asked !== row.route || !r || !r.enabled || r.paused || !l || !l.enabled || l.drain || l.node_id !== row.node_id
        || !r.locations.some((p) => p.id === l.id) || !hostAllowed(r.allow, row.route_host, row.route_port)
        || (r.official_only && l.label !== 'official') || (l.ports && !l.ports.includes(Number(row.route_port))) || !await carriage(db, r, l, now)) {
        throw Object.assign(new Error('refused'), { status: 403, code: 'egress.refused' });
    }
    return { session_id: row.session_id, node_id: row.node_id, expires_at: Number(row.expires_at), route: r.name, allow: [{ host: row.route_host, ports: [row.route_port] }] };
}

async function putRoute(db, name, b, now) {
    if (!NAME.test(name) || name.length > 64) throw fail(422, 'route.invalid');
    check('network.route-manage-request@1', b);
    return db.tx(async () => {
        const cur = await db.prepare('SELECT * FROM network_routes WHERE name = ? FOR UPDATE').get(name);
        if (cur && b.expected_revision == null) throw fail(428, 'revision.expected_required');
        if (cur && b.expected_revision !== cur.revision) throw fail(412, 'revision.conflict');
        const known = new Set((await db.prepare('SELECT id FROM network_route_locations').all()).map((l) => l.id)), pool = b.locations.map((l) => l.id);
        if (pool.some((id) => !known.has(id)) || new Set(pool).size !== pool.length) throw fail(422, 'route.location_unknown');
        if (b.project && !await db.prepare('SELECT 1 FROM dev_projects WHERE id = ?').get(b.project)) throw fail(422, 'route.project_unknown');
        let paused = cur ? cur.paused : null, change = cur ? 'updated' : 'created';
        // A pause never overwrites one that is showing: the refusal stays in view until it is resumed.
        if (b.pause && !paused) { paused = { code: 'admin', reason: words(b.pause), status: null, at: iso(now) }; change = 'paused'; }
        else if (b.resume && paused) { paused = null; change = 'resumed'; }
        const revision = cur ? cur.revision + 1 : 1;
        const row = await db.prepare(`INSERT INTO network_routes(name, title, project, allow, kind, strategy, roll_minutes, when_none, official_only, caps, enabled, paused, locations, revision, updated_at)
            VALUES (?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?, ?::jsonb, ?, ?::jsonb, ?::jsonb, ?, ?) ON CONFLICT (name) DO UPDATE SET title = EXCLUDED.title, project = EXCLUDED.project,
            allow = EXCLUDED.allow, kind = EXCLUDED.kind, strategy = EXCLUDED.strategy, roll_minutes = EXCLUDED.roll_minutes, when_none = EXCLUDED.when_none,
            official_only = EXCLUDED.official_only, caps = EXCLUDED.caps, enabled = EXCLUDED.enabled, paused = EXCLUDED.paused, locations = EXCLUDED.locations,
            revision = EXCLUDED.revision, updated_at = EXCLUDED.updated_at RETURNING *`).get(name, b.title, b.project || null, JSON.stringify(b.allow), b.kind,
            b.strategy || 'failover', b.roll_minutes || null, b.when_none || 'direct', b.official_only === true, JSON.stringify(b.caps || {}), b.enabled === true,
            paused ? JSON.stringify(paused) : null, JSON.stringify(b.locations), revision, now);
        await changed(db, name, change, revision);
        return view(db, row, now, true);
    });
}
async function deleteRoute(db, name, now) {
    return db.tx(async () => {
        const cur = await db.prepare('DELETE FROM network_routes WHERE name = ? RETURNING *').get(name);
        if (!cur) throw fail(404, 'route.unknown');
        await db.prepare('DELETE FROM network_route_health WHERE route = ?').run(name);
        await db.prepare('UPDATE link_egress_sessions SET ended = true WHERE route = ? AND ended = false').run(name);
        await changed(db, name, 'deleted', cur.revision + 1);
        return view(db, { ...cur, locations: [] }, now, true);
    });
}
async function putLocation(db, id, b, now) {
    check('network.route-location@1', b);
    if (b.id !== id) throw fail(422, 'route.invalid', 'the id in the body is not the one in the path');
    return db.tx(async () => {
        const cur = await db.prepare('SELECT * FROM network_route_locations WHERE id = ? FOR UPDATE').get(id);
        if (cur && b.revision == null) throw fail(428, 'revision.expected_required');
        if (cur && b.revision !== cur.revision) throw fail(412, 'revision.conflict');
        if (b.kind === 'node' && !b.node_id) throw fail(422, 'route.node_required');
        const n = b.node_id && await db.prepare('SELECT owner_kind, status FROM platform_node_principals WHERE id = ?').get(b.node_id);
        if (b.node_id && (!n || n.status !== 'active')) throw fail(422, 'route.node_unavailable');
        if (n ? LABEL_OF[n.owner_kind] !== b.label : b.label !== 'official') throw fail(422, 'route.label_mismatch', 'the label must say whose machine it is');
        const row = await db.prepare(`INSERT INTO network_route_locations(id, kind, node_id, label, region, ports, caps, drain, enabled, revision)
            VALUES (?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, node_id = EXCLUDED.node_id, label = EXCLUDED.label,
            region = EXCLUDED.region, ports = EXCLUDED.ports, caps = EXCLUDED.caps, drain = EXCLUDED.drain, enabled = EXCLUDED.enabled, revision = EXCLUDED.revision RETURNING *`)
            .get(id, b.kind, b.node_id || null, b.label, b.region, b.ports ? JSON.stringify(b.ports) : null, JSON.stringify(b.caps || {}), b.drain === true, b.enabled === true, cur ? cur.revision + 1 : 1);
        for (const r of await db.prepare(`UPDATE network_routes SET revision = revision + 1, updated_at = ? WHERE locations @> jsonb_build_array(jsonb_build_object('id', ?::text))
            RETURNING name, revision`).all(now, id)) await changed(db, r.name, 'location', r.revision);
        return record(row);
    });
}
async function deleteLocation(db, id) {
    return db.tx(async () => {
        if (await db.prepare(`SELECT 1 FROM network_routes WHERE locations @> jsonb_build_array(jsonb_build_object('id', ?::text))`).get(id)) throw fail(409, 'route.location_in_use');
        const row = await db.prepare('DELETE FROM network_route_locations WHERE id = ? RETURNING *').get(id);
        if (!row) throw fail(404, 'route.location_unknown');
        await db.prepare('DELETE FROM network_route_health WHERE location = ?').run(id);
        return record(row);
    });
}

const wrap = (fn) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await fn(req.app.locals.db, req)); } catch (e) {
        if (!e.status) console.warn(`[routes] ${req.method} ${req.baseUrl}${req.route ? req.route.path : ''}: ${String(e.message || '').slice(0, 120)}`);
        http.sendProblem(res, e.status || 503, e.status ? e.code : 'route.unavailable', { detail: e.detail || 'Routes are unavailable.' });
    }
};
function routers({ requireAuth, now = () => Date.now() }) {
    const { guard } = require('../identity/principals');
    const read = guard('network.routes.read'), use = guard('network.routes.use'), json = express.json({ limit: '32kb' });
    const api = express.Router();
    api.get('/', read, wrap(async (db, req) => ({ routes: await Promise.all((await db.prepare('SELECT * FROM network_routes WHERE project IS NOT DISTINCT FROM ? ORDER BY name')
        .all(scopeOf(req))).map((r) => view(db, r, now()))) })));
    api.get('/:name', read, wrap(async (db, req) => ({ route: await view(db, await routeFor(db, req, req.params.name), now()) })));
    api.post('/:name/open', use, json, wrap((db, req) => open(db, req, req.params.name, req.body || {}, now())));
    api.post('/:name/health', use, json, wrap((db, req) => health(db, req, req.params.name, req.body || {}, now())));
    // network.routes.manage: a staff admin, through their session only.
    const admin = express.Router();
    admin.use(['/routes', '/route-locations'], requireAuth, (req, res, next) => (req.user && req.user.role === 'admin' ? next() : http.sendProblem(res, 403, 'route.admin_required')), json);
    admin.get('/routes', wrap(async (db) => ({ routes: await Promise.all((await db.prepare('SELECT * FROM network_routes ORDER BY name').all()).map((r) => view(db, r, now(), true))) })));
    admin.put('/routes/:name', wrap((db, req) => putRoute(db, req.params.name, req.body || {}, now())));
    admin.delete('/routes/:name', wrap((db, req) => deleteRoute(db, req.params.name, now())));
    admin.get('/route-locations', wrap(async (db) => ({ locations: (await db.prepare('SELECT * FROM network_route_locations ORDER BY id').all()).map(record) })));
    admin.put('/route-locations/:id', wrap((db, req) => putLocation(db, req.params.id, req.body || {}, now())));
    admin.delete('/route-locations/:id', wrap((db, req) => deleteLocation(db, req.params.id)));
    // The admin page's test and history, and a machine owner's switch (./routing-admin.js, plan routes R5).
    const more = require('./routing-admin');
    more.mountAdmin(admin, now);
    return { api, admin, me: more.meRouter(requireAuth, now) };
}

module.exports = { isEnabled, routers, recheck, open, health, internals: { fail, iso, wrap, NAME, poolOf, order, carrier, announce } };
