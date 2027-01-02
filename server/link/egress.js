'use strict';

// Run is authoritative for session ownership; Network is authoritative for device ownership.
// Session credentials are random, short lived, stored only as hashes, and rechecked on EVERY open.
const crypto = require('crypto');
const express = require('express');
const { http } = require('openvibe-contracts');
const { ensureUserSubject } = require('../identity/subjects');
const exits = require('./exit');
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SESSION = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;
const MACHINE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const NODE = /^lnk_[0-9A-HJKMNP-TV-Z]{26}$/;
const DESK = /^desk-[a-z0-9][a-z0-9-]{0,23}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DEFAULT_BYTES = 20_000_000_000;
const EXPLANATION = "Your Actor's browsing on OpenVibe computers goes out through this computer's internet, so sites see your usual address.";
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newSession = () => 'ses_' + Array.from(crypto.randomBytes(26), b => CROCKFORD[b % 32]).join('');
// Session credentials stay stable across desk refreshes (Link#257 FIX 1) and
// settle atomically per assignment (Network#1572): derivation is deterministic
// from key bytes, purpose, session, node AND the assignment generation stored
// on the session row. An unchanged refresh re-derives the settled credential;
// a node change (A->B, and B->A again) or a key change advances the generation
// exactly once, inside the settle transaction, so overlapping first refreshes
// return the same credential and returning to a previous node never reuses
// its first credential. Key material is normalized first: the same 32 bytes
// configured as hex, base64 or base64url derive identically.
function normalizeKeyBytes(raw) {
    if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) { const b = Buffer.from(raw, 'base64'); if (b.length === 32) return b; }
    if (/^[A-Za-z0-9_-]+={0,2}$/.test(raw)) { const b = Buffer.from(raw, 'base64url'); if (b.length === 32) return b; }
    return crypto.createHash('sha256').update(raw).digest();
}
const UNSET_KEY_BYTES = crypto.createHash('sha256').update('openvibe-network-egress-unset-key').digest();
function deriveCredential(keyBytes, purpose, sessionId, nodeId, gen) {
    return crypto.createHmac('sha256', keyBytes)
        .update(`egress-credential:${purpose}:${sessionId}:${nodeId || ''}:${gen}`).digest('base64url');
}
function egressCredential(config, purpose, sessionId, nodeId, gen = 0) {
    const raw = config?.secrets?.key;
    const keyBytes = (typeof raw === 'string' && raw) ? normalizeKeyBytes(raw) : UNSET_KEY_BYTES;
    return deriveCredential(keyBytes, purpose, sessionId, nodeId, gen);
}
// The mounted settle path resolves key bytes once per refresh: the configured
// secret when present, otherwise a per-deployment fallback key generated on
// first use and persisted in link_egress_meta, so an unconfigured deployment
// still settles unchanged assignments instead of rotating on every refresh.
async function egressKey(db, config) {
    const raw = config?.secrets?.key;
    if (typeof raw === 'string' && raw) return normalizeKeyBytes(raw);
    await db.prepare("INSERT INTO link_egress_meta(k, v) VALUES ('egress_key', ?) ON CONFLICT(k) DO NOTHING")
        .run(crypto.randomBytes(32).toString('hex'));
    const row = await db.prepare("SELECT v FROM link_egress_meta WHERE k = 'egress_key'").get();
    return Buffer.from(row.v, 'hex');
}
// A hash no credential matches: a revived or reopened session waits for its next settle, which then advances the
// generation instead of handing back a credential that was already issued.
const revokedHash = () => sha('egress-revoked:' + crypto.randomBytes(32).toString('hex'));
// Settle the main assignment of a locked desk row: keep the credential iff the node is unchanged and it still derives
// from the current key at the stored generation; otherwise advance the generation once.
async function settleMain(tx, cur, desiredNode, keyBytes) {
    const gen = Number(cur.assign_gen || 0);
    const settled = deriveCredential(keyBytes, 'main', cur.session_id, desiredNode, gen);
    if ((cur.node_id || '') === (desiredNode || '') && cur.credential_hash === sha(settled)) return settled;
    const next = deriveCredential(keyBytes, 'main', cur.session_id, desiredNode, gen + 1);
    await tx.prepare('UPDATE link_egress_sessions SET node_id = ?, credential_hash = ?, assign_gen = ? WHERE session_id = ?')
        .run(desiredNode || null, sha(next), gen + 1, cur.session_id);
    return next;
}
// Settle one per-site route assignment (parent session + node). The insert is ON CONFLICT DO NOTHING and the row is
// read back under its lock, so a route another connection inserted first (Network#1572 review: two first refreshes on
// PostgreSQL returned 200 and 503) is adopted instead of failing on the unique key. A route that was ended (removed
// from the plan, its desk stopped) or that expired is never handed back: its generation advances.
async function settleRoute(tx, parentSession, nodeId, expiresAt, keyBytes, nowTs) {
    await tx.prepare(`INSERT INTO link_egress_route_sessions(session_id, parent_session, node_id, credential_hash, expires_at, assign_gen)
        VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(parent_session, node_id) DO NOTHING`)
        .run(newSession(), parentSession, nodeId, sha(deriveCredential(keyBytes, 'route', parentSession, nodeId, 0)), expiresAt);
    const cur = await tx.prepare('SELECT session_id, credential_hash, assign_gen, ended, expires_at FROM link_egress_route_sessions WHERE parent_session = ? AND node_id = ? FOR UPDATE')
        .get(parentSession, nodeId);
    const gen = Number(cur.assign_gen || 0);
    const settled = deriveCredential(keyBytes, 'route', parentSession, nodeId, gen);
    if (!cur.ended && Number(cur.expires_at) > nowTs && cur.credential_hash === sha(settled)) {
        await tx.prepare('UPDATE link_egress_route_sessions SET expires_at = ? WHERE session_id = ?').run(expiresAt, cur.session_id);
        return { session_id: cur.session_id, credential: settled };
    }
    const next = deriveCredential(keyBytes, 'route', parentSession, nodeId, gen + 1);
    await tx.prepare('UPDATE link_egress_route_sessions SET credential_hash = ?, assign_gen = ?, expires_at = ?, ended = false WHERE session_id = ?')
        .run(sha(next), gen + 1, expiresAt, cur.session_id);
    return { session_id: cur.session_id, credential: next };
}
// Settle a desk's whole plan in one transaction. The desk's own row is the per-desk lock: overlapping refreshes and a
// settings save take turns on it (NO KEY UPDATE, so route rows' foreign-key checks are not blocked by it), then the
// main assignment and each route settle, and route sessions the plan no longer uses end, so removing a rule and adding
// it back issues a new credential rather than the old one.
// `host` (the desk host's plan read, and Bot's): { owner, lends, node? }. Another person's desk on a host that does not lend
// its own connection is exit-only (./exit.js); the mark stays on the session, so a settle without the host keeps it. The
// host's node, from its own read, is kept for Bot's read of the same desk (deskPlan).
// `expect` ({ machine, desk, host_node }): what the caller read before asking Bot, checked again under the row's lock.
async function settleDesk(db, sessionId, keyBytes, nowTs, { host, bot, expect } = {}) {
    return db.tx(async (tx) => {
        const cur = await tx.prepare('SELECT session_id, owner_subject, machine, desk, node_id, credential_hash, assign_gen, ended, expires_at, exit_only, host_node FROM link_egress_sessions WHERE session_id = ? FOR NO KEY UPDATE')
            .get(sessionId);
        if (!cur || cur.ended || Number(cur.expires_at) <= nowTs) throw fail(404, 'desk_unknown');
        if (expect && (cur.machine !== expect.machine || cur.desk !== expect.desk || (cur.host_node || null) !== (expect.host_node || null))) throw fail(404, 'desk_unknown');
        let exitOnly = !!cur.exit_only;
        if (host) {
            exitOnly = host.owner !== cur.owner_subject && host.lends !== true;
            if (exitOnly !== !!cur.exit_only) await tx.prepare('UPDATE link_egress_sessions SET exit_only = ? WHERE session_id = ?').run(exitOnly, sessionId);
            if (host.node && host.node !== cur.host_node) await tx.prepare('UPDATE link_egress_sessions SET host_node = ? WHERE session_id = ?').run(host.node, sessionId);
        }
        const route = await selectRoute(tx, cur.owner_subject, nowTs, { exitOnly, bot });
        const credential = await settleMain(tx, cur, route.device || null, keyBytes);
        // 12-19: every site rule that goes through a machine other than the desk's main route gets its own session
        // (one per machine), with the desk's expiry; the main machine's rules reuse the desk's session.
        const extra = new Map();
        const routes = [];
        for (const r of route.routes || []) {
            if (r.mode !== 'link') { routes.push(r); continue; }
            if (route.mode === 'link' && r.device === route.device) { routes.push({ ...r, session_id: sessionId, credential }); continue; }
            if (!extra.has(r.device)) extra.set(r.device, await settleRoute(tx, sessionId, r.device, Number(cur.expires_at), keyBytes, nowTs));
            routes.push({ ...r, ...extra.get(r.device) });
        }
        for (const s of await tx.prepare('SELECT session_id, node_id FROM link_egress_route_sessions WHERE parent_session = ? AND ended = false').all(sessionId)) {
            if (!extra.has(s.node_id)) await tx.prepare('UPDATE link_egress_route_sessions SET ended = true WHERE session_id = ?').run(s.session_id);
        }
        return { session_id: sessionId, credential, ...route, routes };
    });
}
const fail = (status, code) => Object.assign(new Error(code), { status, code: `egress.${code}` });
const wrap = fn => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { await fn(req, res); } catch (e) {
        // Which check refused, in the log (12-13: QA's browsing sessions failed twice and no machine said why). The
        // route and the code only: never a credential, an address or a person.
        console.warn(`[egress] ${req.method} ${req.baseUrl || ''}${req.route && req.route.path ? req.route.path : ''}: ${e.code || 'egress.unavailable'} (${e.status || 503})${e.status ? '' : ` ${String(e.message || '').slice(0, 120)}`}`);
        http.sendProblem(res, e.status || 503, e.code || 'egress.unavailable', { detail: 'Your browsing connection is unavailable.' });
    }
};

async function settings(db, owner) {
    const row = await db.prepare('SELECT * FROM link_egress_settings WHERE owner_subject = ?').get(owner);
    return row ? { egress_via_link: row.egress_via_link, offline_choice: row.offline_choice,
        monthly_bytes: Number(row.monthly_bytes), excluded_sites: row.excluded_sites, site_routes: row.site_routes || [] } :
        { egress_via_link: true, offline_choice: 'openvibe', monthly_bytes: DEFAULT_BYTES, excluded_sites: [], site_routes: [] };
}

function validateSettings(body) {
    if (!body || typeof body.egress_via_link !== 'boolean' || !['openvibe', 'wait'].includes(body.offline_choice) ||
        !Number.isSafeInteger(body.monthly_bytes) || body.monthly_bytes < 0 || body.monthly_bytes > 10_000_000_000_000 ||
        !Array.isArray(body.excluded_sites) || body.excluded_sites.length > 100) throw fail(422, 'invalid_settings');
    const host = (v) => typeof v === 'string' ? v.trim().toLowerCase() : '';   // the page cleans what people type; the API takes hosts only
    const badHost = (h) => h.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h);
    const sites = body.excluded_sites.map(host);
    if (sites.some(badHost)) throw fail(422, 'invalid_site');
    // 12-19 (the owner): the opposite list, sites that should use your own address or one machine of yours
    const raw = body.site_routes === undefined ? [] : body.site_routes;
    if (!Array.isArray(raw) || raw.length > 100) throw fail(422, 'invalid_settings');
    const routes = new Map();
    for (const r of raw) {
        const site = host(r && r.site), via = r && r.via;
        if (badHost(site) || !(via === 'home' || NODE.test(via || ''))) throw fail(422, 'invalid_route');
        routes.set(site, { site, via });
    }
    const excluded = [...new Set(sites)];
    if (excluded.some(s => routes.has(s))) throw fail(422, 'site_in_both');
    return { ...body, excluded_sites: excluded, site_routes: [...routes.values()] };
}

async function node(db, id) {
    if (!NODE.test(id || '')) throw fail(403, 'node_required');
    const row = await db.prepare('SELECT id, owner_kind, owner_subject, status, name, pairing_ref, paired_by_service FROM platform_node_principals WHERE id = ?').get(id);
    if (!row || row.status !== 'active') throw fail(403, 'node_unavailable');
    return row;
}
async function ownNode(db, req) {
    if (!String(req.principal?.sub).startsWith('link:')) throw fail(403, 'node_required');
    return node(db, req.principal.sub.slice(5));
}

async function cloudHost(bot, principal) {
    if (principal.paired_by_service !== 'bot' || principal.owner_kind !== 'user') throw fail(403, 'node_required');
    // Pairing refs identify a robot or worker group, not a dev_ machine. Bot owns this binding.
    const machines = (await bot.list(principal.owner_subject)).machines || [];
    const machine = machines.find(m => m.node_id === principal.id && MACHINE.test(m.id || ''));
    if (!machine) throw fail(403, 'node_unavailable');
    // Whose jobs may use its connection (Bot #968): only 'everyone' lends it; an older Bot that does not say does not.
    return { id: machine.id, host: { owner: principal.owner_subject, lends: machine.network_for === 'everyone', node: principal.id } };
}
const cloudMachine = async (bot, principal) => (await cloudHost(bot, principal)).id;
// Bot for the exit checks; a deployment without Bot's address has no exit (every check is then false).
const exitBot = (locals) => { try { return exits.botFor(locals); } catch { return null; } };

async function selectRoute(db, owner, now = Date.now(), { exitOnly = false, bot } = {}) {
    const plan = await ownRoute(db, owner, now);
    if (!exitOnly) return plan;
    // Exit-only (cloud-browsers-0101): the person's own machines still serve; nothing goes out through the desk host.
    // Excluded sites and per-site rules whose machine is away would go direct there, so they go through the exit or wait.
    const base = { ...plan, exit_only: true, excluded_sites: [], routes: plan.routes.map(r => (r.mode === 'link' ? r : { site: r.site, via: r.via, mode: 'wait' })) };
    // Excluded sites mean "OpenVibe's address": the exit when it is the main route, otherwise they wait.
    if (plan.mode === 'link') return { ...base, routes: [...base.routes, ...plan.excluded_sites.map(site => ({ site, via: 'openvibe', mode: 'wait' }))] };
    const pick = await exits.pickExit(db, bot, owner, now);
    if (pick.device) return { ...base, mode: 'link', device: pick.device, device_name: 'OpenVibe exit', relay_url: pick.relay_url, exit: true };
    const { device: _d, device_name: _n, relay_url: _r, ...rest } = base;
    return { ...rest, mode: 'wait', wait_reason: pick.wait };
}

async function ownRoute(db, owner, now) {
    const prefs = await settings(db, owner);
    const devices = await db.prepare(`SELECT n.id, n.name, d.relay_url, d.checked_at FROM platform_node_principals n
        LEFT JOIN link_egress_devices d ON d.node_id = n.id
        WHERE n.owner_kind = 'user' AND n.owner_subject = ? AND n.status = 'active'
        ORDER BY d.checked_at DESC NULLS LAST, n.id`).all(owner);
    const isOnline = d => d && d.relay_url && Number(d.checked_at) > now - 45_000;
    const online = devices.find(isOnline);
    const offlineMode = prefs.offline_choice === 'wait' ? 'wait' : 'direct';
    // 12-19: each site rule names your own address (whichever machine is online) or one machine; offline follows the
    // offline choice. Rules apply even while the main switch is off: they are the person's explicit choice per site.
    const routes = (prefs.site_routes || []).map(r => {
        const d = r.via === 'home' ? online : devices.find(x => x.id === r.via);
        return isOnline(d) ? { site: r.site, via: r.via, mode: 'link', device: d.id, device_name: d.name || 'My computer', relay_url: d.relay_url }
            : { site: r.site, via: r.via, mode: offlineMode };
    });
    if (!prefs.egress_via_link || !devices.length) return { mode: 'direct', ...prefs, routes };
    if (!online) return { mode: offlineMode, ...prefs, routes };
    return { mode: 'link', device: online.id, device_name: online.name || 'My computer', relay_url: online.relay_url, ...prefs, routes };
}

async function open(db, { session_id: session, credential, node_id: nodeId, link_id: linkId, route }, now = Date.now(), { bot } = {}) {
    // Link's exit names itself link_id (internal/egress/client.go Open); node_id is what this side always read, so every
    // session was refused (12-13: Link 0.93.4's refusal log, "OpenVibe did not confirm the session"). Either name.
    const device = nodeId || linkId;
    if (!SESSION.test(session || '') || !TOKEN.test(credential || '') || !NODE.test(device || '')) throw fail(403, 'refused');
    let row = await db.prepare('SELECT * FROM link_egress_sessions WHERE session_id = ?').get(session);
    const isRoute = !row;
    if (!row) {
        // 12-19: a site route to another of the owner's machines has its own session under the desk's (route sessions)
        row = await db.prepare(`SELECT r.session_id, r.node_id, r.credential_hash, r.expires_at, (r.ended OR p.ended) AS ended, p.owner_subject, false AS exit_only,
            p.node_id AS parent_node FROM link_egress_route_sessions r JOIN link_egress_sessions p ON p.session_id = r.parent_session WHERE r.session_id = ?`).get(session);
    }
    if (!row || row.ended || Number(row.expires_at) <= now || row.node_id !== device ||
        !crypto.timingSafeEqual(Buffer.from(row.credential_hash, 'hex'), Buffer.from(sha(credential), 'hex'))) throw fail(403, 'refused');
    const target = await node(db, device);
    // A route credential (./routing.js, plan routes R2): its route and location decide, for its one host and port.
    if (row.route) return require('./routing').recheck(db, row, route, now);
    // Never trust the ownership captured at registration: unpairing, transfers and opt-out take effect here.
    if (target.owner_kind !== 'user' || target.owner_subject !== row.owner_subject) {
        // Another person's machine only as an OpenVibe exit, for the desk session settled to it (never a route session).
        if (isRoute) throw fail(403, 'owner_mismatch');
        const left = await exits.checkOpen(db, bot, row, device, now);
        const prefs = await settings(db, row.owner_subject);
        // The exit serves everything of this session except the person's own site rules (never through an exit); its
        // monthly allowance is its owner's, as for any exit Link. The person's day is counted by reservations.
        return { session_id: session, node_id: device, expires_at: Number(row.expires_at), exit: true, daily_bytes_left: left,
            egress_via_link: true, offline_choice: 'wait', monthly_bytes: (await settings(db, target.owner_subject)).monthly_bytes, excluded_sites: [],
            site_routes: (prefs.site_routes || []).map(r => ({ site: r.site, via: r.via === 'home' ? 'none' : r.via })) };
    }
    const prefs = await settings(db, row.owner_subject);
    if (prefs.monthly_bytes === 0) throw fail(403, 'disabled');
    // The scope is THIS session's, from the current settings (Network#1572 review), because Link re-checks open
    // tunnels against it: "home" names the exit it resolves to (the desk's settled main exit while the main switch is
    // on, otherwise whichever machine is online now, or none), and the main switch belongs to the desk's own session
    // only, so a route session whose rules were removed or moved elsewhere carries nothing and is refused.
    let home;
    if (!isRoute) home = device;
    else if (prefs.egress_via_link && row.parent_node) home = row.parent_node;
    else home = ((await selectRoute(db, row.owner_subject, now)).routes.find(r => r.via === 'home' && r.mode === 'link') || {}).device;
    const siteRoutes = (prefs.site_routes || []).map(r => ({ site: r.site, via: r.via === 'home' ? (home || 'none') : r.via }));
    if (isRoute) {
        // the desk's main exit serves its own rules on the desk's session; a route session to it is stale
        const servedByMain = prefs.egress_via_link && row.parent_node === device;
        if (servedByMain || !siteRoutes.some(r => r.via === device)) throw fail(403, 'disabled');
    } else if (!prefs.egress_via_link) throw fail(403, 'disabled');
    return { session_id: session, node_id: device, expires_at: Number(row.expires_at), ...prefs,
        egress_via_link: !isRoute && prefs.egress_via_link, site_routes: siteRoutes };
}

/**
 * A desk's plan as Bot may read it: { session_id, machine, desk, exit_only, mode, exit, routes: [{ mode }] }. The host is
 * the node that read this desk's plan itself, asked of Bot again now; before that read the plan is settled as strictly as
 * there is: exit-only. Anything that does not match the session row is desk_unknown (404).
 */
async function deskPlan(locals, session, { machine, desk } = {}, t) {
    const db = locals.db;
    if (!SESSION.test(session || '') || typeof machine !== 'string' || !MACHINE.test(machine) || typeof desk !== 'string' || !DESK.test(desk)) throw fail(404, 'desk_unknown');
    const row = await db.prepare('SELECT session_id, machine, desk, host_node FROM link_egress_sessions WHERE session_id = ? AND ended = false AND expires_at > ?').get(session, t);
    if (!row || row.machine !== machine || row.desk !== desk) throw fail(404, 'desk_unknown');
    let host = { owner: null, lends: false };
    if (row.host_node) {
        const { config, privateKey } = locals;
        const bot = require('../registry/machines').createBotClient({ baseUrl: config.services.bot.internalUrl, privateKey, issuer: config.jwt.issuer });
        const found = await cloudHost(bot, await node(db, row.host_node));
        if (found.id !== row.machine) throw fail(404, 'desk_unknown');
        host = found.host;
    }
    // Bot was asked in between: the row must still be this machine, desk and host when it settles.
    const plan = await settleDesk(db, row.session_id, await egressKey(db, locals.config), t, { host, bot: exitBot(locals), expect: row });
    return { session_id: row.session_id, machine: row.machine, desk: row.desk, exit_only: plan.exit_only === true, mode: plan.mode,
        exit: plan.exit === true, routes: (plan.routes || []).map(r => ({ mode: r.mode })) };
}

function mount({ user, self, internal, pairing, requireAuth, now = () => Date.now() }) {
    if (user) {
        user.get('/egress', requireAuth, wrap(async (req, res) => {
            const owner = await ensureUserSubject(req.app.locals.db, req.user);
            if (!SUBJECT.test(owner || '')) throw fail(403, 'person_required');
            const machines = await req.app.locals.db.prepare(`SELECT n.id, n.name, d.checked_at FROM platform_node_principals n
                LEFT JOIN link_egress_devices d ON d.node_id = n.id WHERE n.owner_kind = 'user' AND n.owner_subject = ? AND n.status = 'active'
                ORDER BY n.name NULLS LAST, n.id`).all(owner);
            const t = now();
            res.json({ ...await settings(req.app.locals.db, owner), explanation: EXPLANATION,
                machines: machines.map(m => ({ id: m.id, name: m.name || 'My computer', online: Number(m.checked_at) > t - 45_000 })) });
        }));
        user.put('/egress', requireAuth, express.json({ limit: '16kb' }), wrap(async (req, res) => {
            const db = req.app.locals.db;
            const owner = await ensureUserSubject(db, req.user);
            if (!SUBJECT.test(owner || '')) throw fail(403, 'person_required');
            const p = validateSettings(req.body);
            for (const via of new Set(p.site_routes.map(r => r.via).filter(v => v !== 'home'))) {
                const n = await db.prepare("SELECT 1 FROM platform_node_principals WHERE id = ? AND owner_kind = 'user' AND owner_subject = ? AND status = 'active'").get(via, owner);
                if (!n) throw fail(422, 'machine_not_yours');
            }
            // The owner's running desks settle against the saved rules in the same transaction (Network#1572 review):
            // a removed rule's route session ends now, so adding the rule back issues a new credential, never the old.
            const live = await db.prepare('SELECT session_id FROM link_egress_sessions WHERE owner_subject = ? AND ended = false AND expires_at > ?').all(owner, now());
            const keyBytes = live.length ? await egressKey(db, req.app.locals.config) : null;
            await db.tx(async (tx) => {
                await tx.prepare(`INSERT INTO link_egress_settings(owner_subject, egress_via_link, offline_choice, monthly_bytes, excluded_sites, site_routes)
                    VALUES (?, ?, ?, ?, ?::jsonb, ?::jsonb) ON CONFLICT(owner_subject) DO UPDATE SET
                    egress_via_link = EXCLUDED.egress_via_link, offline_choice = EXCLUDED.offline_choice,
                    monthly_bytes = EXCLUDED.monthly_bytes, excluded_sites = EXCLUDED.excluded_sites, site_routes = EXCLUDED.site_routes`)
                    .run(owner, p.egress_via_link, p.offline_choice, p.monthly_bytes, JSON.stringify(p.excluded_sites), JSON.stringify(p.site_routes));
                for (const s of live) {
                    await settleDesk(tx, s.session_id, keyBytes, now(), { bot: exitBot(req.app.locals) }).catch((e) => { if (e.code !== 'egress.desk_unknown') throw e; });
                }
            });
            res.json(await settings(db, owner));
        }));
    }
    if (self) {
        self.get('/egress/identity', wrap(async (req, res) => {
            const n = await ownNode(req.app.locals.db, req);
            if (n.owner_kind !== 'user') throw fail(403, 'person_required');
            res.json({ node_id: n.id, owner: n.owner_subject, name: n.name });
        }));
        self.put('/egress/heartbeat', express.json({ limit: '2kb' }), wrap(async (req, res) => {
            const db = req.app.locals.db, n = await ownNode(db, req);
            // OpenVibe's own and a project's machines say they are online only to carry routes (./routing.js), so only
            // while NETWORK_ROUTES is on; who may use them is still routing's carriage(), never this row.
            const routesOnly = n.owner_kind !== 'user';
            if (routesOnly && !(['platform', 'project'].includes(n.owner_kind) && require('./routing').isEnabled())) throw fail(403, 'person_required');
            const url = String(req.body?.relay_url || '');
            // A device cannot make a cloud host connect to an arbitrary URL or local address.
            if (!/^wss:\/\/[a-z0-9-]+\.openvibe\.link\/__ov_egress$/.test(url)) throw fail(422, 'invalid_relay');
            await db.prepare(`INSERT INTO link_egress_devices(node_id, relay_url, checked_at) VALUES (?, ?, ?)
                ON CONFLICT(node_id) DO UPDATE SET relay_url = EXCLUDED.relay_url, checked_at = EXCLUDED.checked_at`).run(n.id, url, now());
            // A machine nobody owns as a person has no person's settings: it carries route credentials only.
            res.json(routesOnly ? { routes_only: true } : await settings(db, n.owner_subject));
        }));
        // A cloud Node can read only the decision for a desk assigned to its own Bot machine id.
        self.get('/egress/desks/:desk', wrap(async (req, res) => {
            const db = req.app.locals.db, n = await ownNode(db, req);
            if (!DESK.test(req.params.desk)) throw fail(404, 'desk_unknown');
            const { config, privateKey } = req.app.locals;
            const bot = require('../registry/machines').createBotClient({ baseUrl: config.services.bot.internalUrl, privateKey, issuer: config.jwt.issuer });
            const { id: machine, host } = await cloudHost(bot, n);
            const row = await db.prepare('SELECT session_id FROM link_egress_sessions WHERE machine = ? AND desk = ? AND ended = false AND expires_at > ?')
                .get(machine, req.params.desk, now());
            if (!row) throw fail(404, 'desk_unknown');
            // Each assignment settles atomically (Network#1572): unchanged assignments return the settled credential,
            // changed ones advance the generation once under the desk's row lock.
            const keyBytes = await egressKey(db, config);
            res.json(await settleDesk(db, row.session_id, keyBytes, now(), { host, bot: exitBot(req.app.locals) }));
        }));
        // An OpenVibe exit reserves the bytes of a session settled to it before it sends them (./exit.js).
        self.post('/egress/exit/usage', express.json({ limit: '2kb' }), wrap(async (req, res) => {
            const db = req.app.locals.db, n = await ownNode(db, req);
            res.json(await exits.reserve(db, n.id, req.body || {}, now(), { bot: exitBot(req.app.locals) }));
        }));
        // ...and says when a stream closed, for the abuse log's end.
        self.post('/egress/exit/streams/end', express.json({ limit: '2kb' }), wrap(async (req, res) => {
            const db = req.app.locals.db, n = await ownNode(db, req);
            await exits.endStream(db, n.id, req.body || {}, now());
            res.status(204).end();
        }));
    }
    if (internal) {
        const guard = require('../identity/principals').guard('network.registry.read');
        const runOnly = (req, res, next) => req.principal?.sub === 'svc:run' ? next() : http.sendProblem(res, 403, 'egress.run_required');
        internal.put('/egress/sessions/:session', guard, runOnly, express.json({ limit: '4kb' }), wrap(async (req, res) => {
            const db = req.app.locals.db, b = req.body || {};
            if (!SESSION.test(req.params.session) || !SUBJECT.test(b.owner || '') || !MACHINE.test(b.machine || '') ||
                !DESK.test(b.desk || '') || !TOKEN.test(b.credential || '') || !Number.isSafeInteger(b.expires_at) ||
                b.expires_at <= now() || b.expires_at > now() + 86_400_000) throw fail(422, 'invalid_session');
            const route = await selectRoute(db, b.owner, now());
            const t = now();
            // The generation is never reset (Network#1572 review: a reset let the next refresh re-derive a credential
            // already issued). A retry of a live registration keeps the settled assignment and only moves the expiry;
            // a reopen after a stop or expiry, or a move to another desk, stores Run's credential so the next settle
            // advances the generation, and ends the route sessions so they advance too.
            await db.tx(async (tx) => {
                const lockOld = () => tx.prepare('SELECT owner_subject, machine, desk, ended, expires_at FROM link_egress_sessions WHERE session_id = ? FOR NO KEY UPDATE')
                    .get(req.params.session);
                let old = await lockOld();
                if (!old) {
                    // A duplicate of this first registration (Run's retry) can commit between the read above and this
                    // insert: the insert does nothing then, and the row it wrote is read back under its lock and
                    // settled like any retry below, instead of failing on the session's key (Network#1572 review).
                    const inserted = await tx.prepare(`INSERT INTO link_egress_sessions(session_id, owner_subject, machine, desk, node_id, credential_hash, expires_at, assign_gen)
                        VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(session_id) DO NOTHING RETURNING session_id`)
                        .get(req.params.session, b.owner, b.machine, b.desk, route.device || null, sha(b.credential), b.expires_at);
                    if (inserted) return;
                    old = await lockOld();
                    if (!old) throw fail(503, 'unavailable');
                }
                if (old.owner_subject !== b.owner) throw fail(403, 'owner_mismatch');
                if (!old.ended && Number(old.expires_at) > t && old.machine === b.machine && old.desk === b.desk) {
                    await tx.prepare('UPDATE link_egress_sessions SET expires_at = ? WHERE session_id = ?').run(b.expires_at, req.params.session);
                    await tx.prepare('UPDATE link_egress_route_sessions SET expires_at = ? WHERE parent_session = ? AND ended = false').run(b.expires_at, req.params.session);
                } else {
                    // A reopen or a move starts as a first registration does: the old host's node and its exit-only mark
                    // are that host's (a stale host_node made Bot's read of the new machine's plan desk_unknown for good,
                    // and its lease was refused before the new host could read its own plan). Until the new host reads
                    // it, Bot's read settles the strict plan (exit-only); only the host's own read hands out a credential.
                    await tx.prepare(`UPDATE link_egress_sessions SET machine = ?, desk = ?, node_id = ?, credential_hash = ?, expires_at = ?, ended = false,
                        exit_only = false, host_node = NULL WHERE session_id = ?`).run(b.machine, b.desk, route.device || null, sha(b.credential), b.expires_at, req.params.session);
                    await tx.prepare('UPDATE link_egress_route_sessions SET ended = true WHERE parent_session = ?').run(req.params.session);
                }
            });
            res.json(route);
        }));
        internal.post('/egress/sessions/:session/renew', guard, runOnly, wrap(async (req, res) => {
            // A renewal that arrives after the expiry revives the desk under a new credential, never its expired one
            // (Network#1572 review): the hash is revoked so the next settle advances, and its route sessions end.
            const t = now();
            await req.app.locals.db.tx(async (tx) => {
                const cur = await tx.prepare('SELECT expires_at FROM link_egress_sessions WHERE session_id = ? AND ended = false FOR NO KEY UPDATE').get(req.params.session);
                if (!cur) return;
                if (Number(cur.expires_at) <= t) {
                    await tx.prepare('UPDATE link_egress_sessions SET expires_at = ?, credential_hash = ? WHERE session_id = ?').run(t + 120_000, revokedHash(), req.params.session);
                    await tx.prepare('UPDATE link_egress_route_sessions SET ended = true WHERE parent_session = ?').run(req.params.session);
                    return;
                }
                await tx.prepare('UPDATE link_egress_sessions SET expires_at = ? WHERE session_id = ?').run(t + 120_000, req.params.session);
                await tx.prepare('UPDATE link_egress_route_sessions SET expires_at = ? WHERE parent_session = ? AND ended = false').run(t + 120_000, req.params.session);
            });
            res.status(204).end();
        }));
        // Bot's read of one desk's plan (OpenVibe.Bot #973, BOT_DESKS_THROUGH_EXIT): settled as the desk host's own read
        // settles it, for that session, machine and desk only, and answered without credentials, relay URLs or sites.
        const linkGuard = require('../identity/principals').guard('network.link.manage');
        const botOnly = (req, res, next) => req.principal?.sub === 'svc:bot' ? next() : http.sendProblem(res, 403, 'egress.bot_required');
        internal.get('/egress/desk-plans/:session', linkGuard, botOnly, wrap(async (req, res) => {
            res.json(await deskPlan(req.app.locals, req.params.session, req.query || {}, now()));
        }));
        internal.delete('/egress/sessions/:session', guard, runOnly, wrap(async (req, res) => {
            await req.app.locals.db.prepare('UPDATE link_egress_sessions SET ended = true WHERE session_id = ?').run(req.params.session);
            await req.app.locals.db.prepare('UPDATE link_egress_route_sessions SET ended = true WHERE parent_session = ?').run(req.params.session);
            res.status(204).end();
        }));
    }

}

function publicRouter() {
    const r = express.Router();
    r.post('/api/v1/link-egress/open', require('express-rate-limit')({ windowMs: 10_000, max: 3000 }),
        express.json({ limit: '2kb' }), wrap(async (req, res) => res.json(await open(req.app.locals.db, req.body || {}, Date.now(), { bot: exitBot(req.app.locals) }))));
    return r;
}

module.exports = { newSession, cloudMachine, cloudHost, settleDesk, deskPlan, publicRouter, mount, settings, validateSettings, selectRoute, open, egressCredential, EXPLANATION, DEFAULT_BYTES };
