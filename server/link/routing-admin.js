'use strict';
/**
 * Routes: what the admin page (plan routes 12-22, R5; public/js/admin/routes.js) and a machine's owner need beside
 * ./routing.js. Mounted by routing.routers(), so it is off unless NETWORK_ROUTES is on.
 *   POST /api/v1/admin/routes/:name/test      a staff admin: what a site asking for the route now would get, and for
 *                                             each location in the pool whether it would carry it, or why not. It only
 *                                             decides: nothing connects, no credential is made, nothing is written.
 *   GET  /api/v1/admin/routes/:name/history   the route's network.route.changed and network.route.refused events,
 *                                             newest first, 30 at a time (?before=<id> for older ones). Kept 90 days:
 *                                             prune() runs hourly (server/index.js), as link/exit.js prunes its log.
 *   GET  /api/v1/me/route-sharing             the signed-in person's own machines and whether each carries other
 *                                             people's route connections (link_egress_devices.routes_on, off by default).
 *   PUT  /api/v1/me/route-sharing/:node       {on}: that switch, for their own machine only. Off ends every route
 *                                             credential through it, so what is open closes at the next recheck.
 */
const express = require('express');
const { http } = require('openvibe-contracts');
const { internals } = require('./routing');

const { fail, iso, wrap, NAME, poolOf, order, carrier } = internals;
const PAGE = 30;
const KEEP_MS = 90 * 86_400_000;
const NODE = /^lnk_[0-9A-HJKMNP-TV-Z]{26}$/;
// The plan's words for the switch (plans/routes, "Rules that are not options"), shown beside it on My machines.
const SHARING = "Other people's OpenVibe connections go out through this computer's internet, so those sites see your address.";

const openOn = async (db, name, extra = '', ...a) => Number((await db.prepare(`SELECT count(*) AS n FROM link_egress_sessions
    WHERE route = ? AND ended = false AND expires_at > ?${extra}`).get(name, ...a)).n);
async function full(db, name, caps, now, location) {
    if (caps.bytes_per_month === 0) return true;
    if (caps.connections == null) return false;
    return (location ? await openOn(db, name, ' AND route_location = ?', now, location) : await openOn(db, name, '', now)) >= caps.connections;
}

/** The answer open() would give a site asking on the route's first port now, location by location. */
async function test(db, name, body, now) {
    const r = NAME.test(name) && await db.prepare('SELECT * FROM network_routes WHERE name = ?').get(name);
    if (!r) throw fail(404, 'route.unknown');
    const ports = [...new Set(r.allow.flatMap((a) => a.ports))];
    const port = body.port == null ? ports[0] : body.port;
    if (!ports.includes(port)) throw fail(422, 'route.invalid', 'the port must be one the route lists');
    let blocked = !r.enabled ? 'off' : r.paused ? 'paused' : await full(db, name, r.caps || {}, now) ? 'cap_reached' : null;
    const locations = [];
    let pick = null;
    for (const { l, h } of order(r, await poolOf(db, r), null, now)) {
        let why = !l.enabled ? 'off' : l.drain ? 'draining' : Number(h?.breaker_until) > now ? 'resting'
            : r.official_only && l.label !== 'official' ? 'not_official' : l.ports && !l.ports.includes(port) ? 'port' : null;
        if (!why && l.kind !== 'direct') why = (await carrier(db, r, l, now)).why || null;
        if (!why && await full(db, name, l.caps || {}, now, l.id)) {
            why = 'cap_reached';
            // open() never moves on to another location when the one it picked is full: the site is told no.
            if (!pick && !blocked) blocked = 'cap_reached';
        }
        if (!why && !pick && !blocked) pick = l.id;
        locations.push({ id: l.id, kind: l.kind, label: l.label, region: l.region, ready: !why, ...(why ? { why } : {}),
            ...(h && Number(h.breaker_until) > now ? { breaker_until: iso(h.breaker_until) } : {}) });
    }
    const answer = blocked ? 'refused' : pick ? 'location' : r.when_none === 'direct' ? 'direct' : 'wait';
    return { route: name, port, answer, ...(blocked ? { blocked } : {}), location: pick, locations, tested_at: iso(now) };
}

/** 90 days after it was written a route event goes; history() never shows an older one that is still waiting for it. */
const prune = (db, now) => db.prepare('DELETE FROM network_route_events WHERE created_at < ?').run(now - KEEP_MS);

async function history(db, name, before, now) {
    if (!NAME.test(name)) throw fail(404, 'route.unknown');
    if (before != null && !/^\d{1,15}$/.test(String(before))) throw fail(422, 'route.invalid', 'before is an event id');
    const rows = await db.prepare(`SELECT id, event_type, payload, created_at FROM network_route_events WHERE route = ? AND id < ?
        AND created_at >= ? ORDER BY id DESC LIMIT ${PAGE + 1}`).all(name, before == null ? Number.MAX_SAFE_INTEGER : Number(before), now - KEEP_MS);
    const events = rows.slice(0, PAGE).map((e) => ({ id: Number(e.id), type: e.event_type === 'network.route.refused' ? 'refused' : 'changed', ...e.payload }));
    return { route: name, events, next: rows.length > PAGE ? events[events.length - 1].id : null };
}

function mountAdmin(admin, now) {
    admin.post('/routes/:name/test', wrap((db, req) => test(db, req.params.name, req.body || {}, now())));
    admin.get('/routes/:name/history', wrap((db, req) => history(db, req.params.name, req.query.before, now())));
}

async function ownerOf(db, req) {
    if (!req.user || req.user.is_anon) throw fail(403, 'route.person_required', 'Sign in with an account to change your machines.');
    const me = await require('../identity/subjects').ensureUserSubject(db, req.user);
    if (!/^usr_/.test(String(me || ''))) throw fail(403, 'route.person_required', 'Sign in with an account to change your machines.');
    return me;
}
function meRouter(requireAuth, now) {
    const me = express.Router();
    me.use(requireAuth, express.json({ limit: '2kb' }));
    me.get('/', wrap(async (db, req) => {
        const rows = await db.prepare(`SELECT n.id, d.node_id AS linked, d.routes_on FROM platform_node_principals n
            LEFT JOIN link_egress_devices d ON d.node_id = n.id WHERE n.owner_kind = 'user' AND n.owner_subject = ? AND n.status = 'active'
            ORDER BY n.id`).all(await ownerOf(db, req));
        return { explanation: SHARING, machines: rows.map((m) => ({ node_id: m.id, linked: !!m.linked, routes_on: m.routes_on === true })) };
    }));
    me.put('/:node', wrap(async (db, req) => {
        const owner = await ownerOf(db, req), node = req.params.node, on = (req.body || {}).on;
        if (!NODE.test(node)) throw fail(404, 'route.machine_unknown');
        if (typeof on !== 'boolean') throw fail(422, 'route.invalid', 'on is true or false');
        return db.tx(async () => {
            const n = await db.prepare("SELECT 1 FROM platform_node_principals WHERE id = ? AND owner_kind = 'user' AND owner_subject = ? AND status = 'active' FOR UPDATE")
                .get(node, owner);
            if (!n) throw fail(404, 'route.machine_unknown');
            // The switch lives on the machine's egress row, which its Link writes when it first connects.
            const d = await db.prepare('UPDATE link_egress_devices SET routes_on = ? WHERE node_id = ? RETURNING routes_on').get(on, node);
            if (!d) throw fail(409, 'route.machine_not_linked', 'This computer has not connected through Link yet.');
            if (!on) await db.prepare('UPDATE link_egress_sessions SET ended = true WHERE node_id = ? AND route IS NOT NULL AND ended = false').run(node);
            return { node_id: node, routes_on: d.routes_on === true, changed_at: iso(now()) };
        });
    }));
    me.use((req, res) => http.sendProblem(res, 404, 'route.machine_unknown'));
    return me;
}

module.exports = { test, history, prune, mountAdmin, meRouter, SHARING, KEEP_MS };
