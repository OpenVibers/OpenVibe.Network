'use strict';

// Run is authoritative for session ownership; Network is authoritative for device ownership.
// Session credentials are random, short lived, stored only as hashes, and rechecked on EVERY open.
const crypto = require('crypto');
const express = require('express');
const { http } = require('openvibe-contracts');
const { ensureUserSubject } = require('../identity/subjects');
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
// Settle the main assignment for a desk session: under the row lock, keep the
// credential iff the node is unchanged and it still derives from the current
// key at the stored generation; otherwise advance the generation once.
async function settleMain(db, sessionId, desiredNode, keyBytes, nowTs) {
    return db.tx(async (tx) => {
        const cur = await tx.prepare('SELECT node_id, credential_hash, assign_gen, ended, expires_at FROM link_egress_sessions WHERE session_id = ? FOR UPDATE').get(sessionId);
        if (!cur || cur.ended || Number(cur.expires_at) <= nowTs) throw fail(404, 'desk_unknown');
        const gen = Number(cur.assign_gen || 0);
        const settled = deriveCredential(keyBytes, 'main', sessionId, desiredNode, gen);
        if ((cur.node_id || '') === (desiredNode || '') && cur.credential_hash === sha(settled)) return settled;
        const next = deriveCredential(keyBytes, 'main', sessionId, desiredNode, gen + 1);
        await tx.prepare('UPDATE link_egress_sessions SET node_id = ?, credential_hash = ?, assign_gen = ? WHERE session_id = ?')
            .run(desiredNode || null, sha(next), gen + 1, sessionId);
        return next;
    });
}
// Settle one per-site route assignment (parent session + node), minting its
// session id inside the same transaction so overlapping refreshes agree.
async function settleRoute(db, parentSession, nodeId, expiresAt, keyBytes) {
    return db.tx(async (tx) => {
        const cur = await tx.prepare('SELECT session_id, credential_hash, assign_gen, ended FROM link_egress_route_sessions WHERE parent_session = ? AND node_id = ? FOR UPDATE')
            .get(parentSession, nodeId);
        if (!cur) {
            const sid = newSession();
            const credential = deriveCredential(keyBytes, 'route', parentSession, nodeId, 0);
            await tx.prepare('INSERT INTO link_egress_route_sessions(session_id, parent_session, node_id, credential_hash, expires_at, assign_gen) VALUES (?, ?, ?, ?, ?, 0)')
                .run(sid, parentSession, nodeId, sha(credential), expiresAt);
            return { session_id: sid, credential };
        }
        const gen = Number(cur.assign_gen || 0);
        const settled = deriveCredential(keyBytes, 'route', parentSession, nodeId, gen);
        if (!cur.ended && cur.credential_hash === sha(settled)) {
            await tx.prepare('UPDATE link_egress_route_sessions SET expires_at = ? WHERE session_id = ?').run(expiresAt, cur.session_id);
            return { session_id: cur.session_id, credential: settled };
        }
        const next = deriveCredential(keyBytes, 'route', parentSession, nodeId, gen + 1);
        await tx.prepare('UPDATE link_egress_route_sessions SET credential_hash = ?, assign_gen = ?, expires_at = ?, ended = false WHERE session_id = ?')
            .run(sha(next), gen + 1, expiresAt, cur.session_id);
        return { session_id: cur.session_id, credential: next };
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

async function cloudMachine(bot, principal) {
    if (principal.paired_by_service !== 'bot' || principal.owner_kind !== 'user') throw fail(403, 'node_required');
    // Pairing refs identify a robot or worker group, not a dev_ machine. Bot owns this binding.
    const machines = (await bot.list(principal.owner_subject)).machines || [];
    const machine = machines.find(m => m.node_id === principal.id && MACHINE.test(m.id || ''));
    if (!machine) throw fail(403, 'node_unavailable');
    return machine.id;
}

async function selectRoute(db, owner, now = Date.now()) {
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

async function open(db, { session_id: session, credential, node_id: nodeId, link_id: linkId }, now = Date.now()) {
    // Link's exit names itself link_id (internal/egress/client.go Open); node_id is what this side always read, so every
    // session was refused (12-13: Link 0.93.4's refusal log, "OpenVibe did not confirm the session"). Either name.
    const device = nodeId || linkId;
    if (!SESSION.test(session || '') || !TOKEN.test(credential || '') || !NODE.test(device || '')) throw fail(403, 'refused');
    let row = await db.prepare('SELECT * FROM link_egress_sessions WHERE session_id = ?').get(session);
    const isRoute = !row;
    if (!row) {
        // 12-19: a site route to another of the owner's machines has its own session under the desk's (route sessions)
        row = await db.prepare(`SELECT r.session_id, r.node_id, r.credential_hash, r.expires_at, (r.ended OR p.ended) AS ended, p.owner_subject
            FROM link_egress_route_sessions r JOIN link_egress_sessions p ON p.session_id = r.parent_session WHERE r.session_id = ?`).get(session);
    }
    if (!row || row.ended || Number(row.expires_at) <= now || row.node_id !== device ||
        !crypto.timingSafeEqual(Buffer.from(row.credential_hash, 'hex'), Buffer.from(sha(credential), 'hex'))) throw fail(403, 'refused');
    const target = await node(db, device);
    // Never trust the ownership captured at registration: unpairing, transfers and opt-out take effect here.
    if (target.owner_kind !== 'user' || target.owner_subject !== row.owner_subject) throw fail(403, 'owner_mismatch');
    const prefs = await settings(db, row.owner_subject);
    // a site rule is the person's explicit choice for that site: its route session opens while the main switch is off
    const ruled = isRoute && (prefs.site_routes || []).some(r => r.via === 'home' || r.via === device);
    if ((!prefs.egress_via_link && !ruled) || prefs.monthly_bytes === 0) throw fail(403, 'disabled');
    return { session_id: session, node_id: device, expires_at: Number(row.expires_at), ...prefs };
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
            await db.prepare(`INSERT INTO link_egress_settings(owner_subject, egress_via_link, offline_choice, monthly_bytes, excluded_sites, site_routes)
                VALUES (?, ?, ?, ?, ?::jsonb, ?::jsonb) ON CONFLICT(owner_subject) DO UPDATE SET
                egress_via_link = EXCLUDED.egress_via_link, offline_choice = EXCLUDED.offline_choice,
                monthly_bytes = EXCLUDED.monthly_bytes, excluded_sites = EXCLUDED.excluded_sites, site_routes = EXCLUDED.site_routes`)
                .run(owner, p.egress_via_link, p.offline_choice, p.monthly_bytes, JSON.stringify(p.excluded_sites), JSON.stringify(p.site_routes));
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
            if (n.owner_kind !== 'user') throw fail(403, 'person_required');
            const url = String(req.body?.relay_url || '');
            // A device cannot make a cloud host connect to an arbitrary URL or local address.
            if (!/^wss:\/\/[a-z0-9-]+\.openvibe\.link\/__ov_egress$/.test(url)) throw fail(422, 'invalid_relay');
            await db.prepare(`INSERT INTO link_egress_devices(node_id, relay_url, checked_at) VALUES (?, ?, ?)
                ON CONFLICT(node_id) DO UPDATE SET relay_url = EXCLUDED.relay_url, checked_at = EXCLUDED.checked_at`).run(n.id, url, now());
            res.json(await settings(db, n.owner_subject));
        }));
        // A cloud Node can read only the decision for a desk assigned to its own Bot machine id.
        self.get('/egress/desks/:desk', wrap(async (req, res) => {
            const db = req.app.locals.db, n = await ownNode(db, req);
            if (!DESK.test(req.params.desk)) throw fail(404, 'desk_unknown');
            const { config, privateKey } = req.app.locals;
            const bot = require('../registry/machines').createBotClient({ baseUrl: config.services.bot.internalUrl, privateKey, issuer: config.jwt.issuer });
            const machine = await cloudMachine(bot, n);
            const row = await db.prepare('SELECT * FROM link_egress_sessions WHERE machine = ? AND desk = ? AND ended = false AND expires_at > ?')
                .get(machine, req.params.desk, now());
            if (!row) throw fail(404, 'desk_unknown');
            const route = await selectRoute(db, row.owner_subject, now());
            // Each assignment settles atomically (Network#1572): unchanged
            // assignments return the settled credential, changed ones advance
            // the generation once under the row lock.
            const keyBytes = await egressKey(db, config);
            const credential = await settleMain(db, row.session_id, route.device || null, keyBytes, now());
            // 12-19: every site rule that goes through a machine other than the desk's main route gets its own session
            // (one per machine), with the desk's expiry; the main machine's rules reuse the desk's session.
            const extra = new Map();
            const routes = [];
            for (const r of route.routes || []) {
                if (r.mode !== 'link') { routes.push(r); continue; }
                if (route.mode === 'link' && r.device === route.device) { routes.push({ ...r, session_id: row.session_id, credential }); continue; }
                if (!extra.has(r.device)) {
                    extra.set(r.device, await settleRoute(db, row.session_id, r.device, Number(row.expires_at), keyBytes));
                }
                routes.push({ ...r, ...extra.get(r.device) });
            }
            res.json({ session_id: row.session_id, credential, ...route, routes });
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
            const old = await db.prepare('SELECT owner_subject FROM link_egress_sessions WHERE session_id = ?').get(req.params.session);
            if (old && old.owner_subject !== b.owner) throw fail(403, 'owner_mismatch');
            await db.prepare(`INSERT INTO link_egress_sessions(session_id, owner_subject, machine, desk, node_id, credential_hash, expires_at, assign_gen)
                VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(session_id) DO UPDATE SET machine = EXCLUDED.machine,
                desk = EXCLUDED.desk, node_id = EXCLUDED.node_id, credential_hash = EXCLUDED.credential_hash,
                expires_at = EXCLUDED.expires_at, assign_gen = 0, ended = false`).run(req.params.session, b.owner, b.machine, b.desk,
                route.device || null, sha(b.credential), b.expires_at);
            res.json(route);
        }));
        internal.post('/egress/sessions/:session/renew', guard, runOnly, wrap(async (req, res) => {
            await req.app.locals.db.prepare('UPDATE link_egress_sessions SET expires_at = ? WHERE session_id = ? AND ended = false')
                .run(now() + 120_000, req.params.session);
            await req.app.locals.db.prepare('UPDATE link_egress_route_sessions SET expires_at = ? WHERE parent_session = ? AND ended = false')
                .run(now() + 120_000, req.params.session);
            res.status(204).end();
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
        express.json({ limit: '2kb' }), wrap(async (req, res) => res.json(await open(req.app.locals.db, req.body || {}))));
    return r;
}

module.exports = { cloudMachine, publicRouter, mount, settings, validateSettings, selectRoute, open, egressCredential, EXPLANATION, DEFAULT_BYTES };
