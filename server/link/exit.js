'use strict';
/**
 * The OpenVibe exit (owner-asks cloud-browsers-0101 §2-3). Most desk hosts stand in a home: what another person opens on
 * a desk there must never go out through that home's line. Such a session goes out through an OpenVibe exit, or waits.
 *
 * An exit is a Link node that is, on every use:
 *   - listed in Network's setting link_exit_nodes, with link_exit_enabled on (both off by default);
 *   - active, a person's machine paired through Bot;
 *   - lent to everybody by its owner (Bot's devices.network_for = 'everyone'; Bot is the authority, asked each time);
 *   - official (Bot's public /api/v1/nodes lists it as official by its real id).
 * A machine whose owner kept "only mine" is never one, whatever the setting says.
 *
 * Each person has a daily allowance on the shared exit (link_exit_person_daily_bytes, 2 GB), and each exit a daily
 * limit for everybody (link_exit_daily_bytes, 20 GB), counted in link_exit_usage as the exit reserves bytes.
 *
 * Every reservation names its stream (site host and port), and lands in the private abuse log (link_exit_log): session,
 * person, site, start, end and bytes, 30 days, read only by staff who handle abuse (staffRouter).
 */
const NODE = /^lnk_[0-9A-HJKMNP-TV-Z]{26}$/;
const MACHINE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const PERSON_DAILY = 2_000_000_000;
const EXIT_DAILY = 20_000_000_000;
const ONLINE_MS = 45_000;
const WAIT_EXIT = 'Your browsing waits for an OpenVibe exit to come online. This computer\u2019s own internet is never used for it.';
const WAIT_CAP = 'You have used today\u2019s browsing through OpenVibe\u2019s exit. It starts again at midnight UTC.';
const day = (now) => new Date(now).toISOString().slice(0, 10);
const fail = (status, code) => Object.assign(new Error(code), { status, code: `egress.${code}` });

/** Network's exit settings, read from site_settings (works inside a transaction). Anything unreadable is off. */
async function exitSettings(db) {
    const rows = await db.prepare("SELECT key, value FROM site_settings WHERE key IN ('link_exit_enabled', 'link_exit_nodes', 'link_exit_person_daily_bytes', 'link_exit_daily_bytes')").all();
    const v = Object.fromEntries(rows.map((r) => [r.key, String(r.value == null ? '' : r.value)]));
    const bytes = (raw, fallback) => (/^\d{1,16}$/.test(raw || '') ? Number(raw) : fallback);
    return {
        on: v.link_exit_enabled === 'true',
        nodes: String(v.link_exit_nodes || '').split(',').map((s) => s.trim()).filter((s) => NODE.test(s)),
        person_daily_bytes: bytes(v.link_exit_person_daily_bytes, PERSON_DAILY),
        exit_daily_bytes: bytes(v.link_exit_daily_bytes, EXIT_DAILY),
    };
}

async function used(db, scope, holder, now) {
    const row = await db.prepare('SELECT bytes FROM link_exit_usage WHERE day = ? AND scope = ? AND holder = ?').get(day(now), scope, holder);
    return row ? Number(row.bytes) : 0;
}

/**
 * Whether a node is an OpenVibe exit right now, asking Bot (`bot.list(owner)` and `bot.officialIds()`). → true/false;
 * a Bot that does not answer, or answers in a shape not expected, is false.
 */
async function isExit(db, bot, nodeId) {
    if (!bot || !NODE.test(nodeId || '')) return false;
    const n = await db.prepare('SELECT id, owner_kind, owner_subject, status, paired_by_service FROM platform_node_principals WHERE id = ?').get(nodeId);
    if (!n || n.status !== 'active' || n.owner_kind !== 'user' || n.paired_by_service !== 'bot') return false;
    try {
        const machines = ((await bot.list(n.owner_subject)) || {}).machines || [];
        const m = machines.find((x) => x && x.node_id === n.id && MACHINE.test(x.id || ''));
        if (!m || m.network_for !== 'everyone') return false;
        const official = await bot.officialIds();
        return !!(official && official.has(m.id));
    } catch { return false; }
}

/** The exit for a person's desk now: { device, relay_url } or { wait: sentence }. Never the desk host's own line. */
async function pickExit(db, bot, owner, now) {
    const s = await exitSettings(db);
    if (!s.on || !s.nodes.length) return { wait: WAIT_EXIT };
    if (await used(db, 'person', owner, now) >= s.person_daily_bytes) return { wait: WAIT_CAP };
    const online = await db.prepare(`SELECT node_id, relay_url FROM link_egress_devices WHERE node_id IN (${s.nodes.map(() => '?').join(',')})
        AND relay_url IS NOT NULL AND checked_at > ? ORDER BY checked_at DESC, node_id`).all(...s.nodes, now - ONLINE_MS);
    for (const d of online) {
        if (await used(db, 'exit', d.node_id, now) >= s.exit_daily_bytes) continue;
        if (await isExit(db, bot, d.node_id)) return { device: d.node_id, relay_url: d.relay_url };
    }
    return { wait: WAIT_EXIT };
}

/** open()'s check for a stream through an exit: the session must be one settled to it. → the person's bytes left today. */
async function checkOpen(db, bot, row, device, now) {
    const s = await exitSettings(db);
    if (!s.on || !s.nodes.includes(device) || !row.exit_only) throw fail(403, 'owner_mismatch');
    if (await used(db, 'person', row.owner_subject, now) >= s.person_daily_bytes) throw fail(403, 'daily_cap');
    if (await used(db, 'exit', device, now) >= s.exit_daily_bytes) throw fail(403, 'exit_full');
    if (!await isExit(db, bot, device)) throw fail(403, 'exit_unavailable');
    return s.person_daily_bytes - await used(db, 'person', row.owner_subject, now);
}

/**
 * The exit reserves bytes before it sends them (both directions), for one stream { id, host, port } of a session settled
 * to it. Both counters and the stream's log row move together or not at all: over the person's allowance is daily_cap,
 * over the exit's limit is exit_full, a stream that changed its site or exit, or was ended, is stream_mismatch.
 * Bot is asked each time, as at open(): a machine whose owner took its connection back, or that is no longer official,
 * carries no more bytes of a stream already open (exit_unavailable); no Bot to ask is the same.
 */
async function reserve(db, nodeId, { session_id: session, bytes, stream: given } = {}, now, { bot } = {}) {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 67_108_864) throw fail(422, 'invalid_bytes');
    const stream = streamOf(given);
    const s = await exitSettings(db);
    if (!s.on || !s.nodes.includes(nodeId)) throw fail(403, 'not_an_exit');
    // asked before the transaction, so no lock waits on Bot
    if (!await isExit(db, bot, nodeId)) throw fail(403, 'exit_unavailable');
    const d = day(now);
    return db.tx(async (tx) => {
        // The session is read under a share lock, so a stop or a move to another exit settles before or after, never between.
        const row = await tx.prepare('SELECT owner_subject, node_id, exit_only, ended, expires_at FROM link_egress_sessions WHERE session_id = ? FOR SHARE').get(String(session || ''));
        if (!row || row.ended || Number(row.expires_at) <= now || row.node_id !== nodeId || !row.exit_only) throw fail(403, 'refused');
        const take = async (scope, holder) => {
            await tx.prepare('INSERT INTO link_exit_usage(day, scope, holder, bytes) VALUES (?, ?, ?, 0) ON CONFLICT DO NOTHING').run(d, scope, holder);
            return Number((await tx.prepare('SELECT bytes FROM link_exit_usage WHERE day = ? AND scope = ? AND holder = ? FOR UPDATE').get(d, scope, holder)).bytes);
        };
        // always the person first, then the exit: two reservations never wait on each other in the other order
        const person = await take('person', row.owner_subject);
        const exit = await take('exit', nodeId);
        if (person + bytes > s.person_daily_bytes) throw fail(403, 'daily_cap');
        if (exit + bytes > s.exit_daily_bytes) throw fail(403, 'exit_full');
        // The abuse log: no bytes go out that it does not name. A stream keeps its site, its exit and its person; an
        // ended one reserves nothing more.
        const logged = await tx.prepare(`INSERT INTO link_exit_log(session_id, stream_id, owner_subject, exit_node, site_host, site_port, started_at, last_at, bytes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (session_id, stream_id) DO UPDATE SET bytes = link_exit_log.bytes + EXCLUDED.bytes, last_at = EXCLUDED.last_at
            WHERE link_exit_log.exit_node = EXCLUDED.exit_node AND link_exit_log.site_host = EXCLUDED.site_host AND link_exit_log.site_port = EXCLUDED.site_port
            AND link_exit_log.ended_at IS NULL RETURNING session_id`).get(String(session), stream.id, row.owner_subject, nodeId, stream.host, stream.port, now, now, bytes);
        if (!logged) throw fail(409, 'stream_mismatch');
        const add = 'UPDATE link_exit_usage SET bytes = bytes + ? WHERE day = ? AND scope = ? AND holder = ?';
        await tx.prepare(add).run(bytes, d, 'person', row.owner_subject);
        await tx.prepare(add).run(bytes, d, 'exit', nodeId);
        await tx.prepare('DELETE FROM link_exit_usage WHERE day < ?').run(day(now - 2 * 86_400_000));
        await prune(tx, now);
        return { granted: bytes, person_bytes_left: s.person_daily_bytes - person - bytes, exit_bytes_left: s.exit_daily_bytes - exit - bytes };
    });
}

// ── The abuse log (link_exit_log): session, person, site host and port, start, end, bytes; 30 days; private ──
const STREAM = /^[A-Za-z0-9_-]{8,64}$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const KEEP_MS = 30 * 86_400_000;
const SESSION = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
/** The stream a reservation is for, as the exit dialled it: { id, host, port }; only ports 80 and 443 ever go out. */
function streamOf(s) {
    const host = s && typeof s.host === 'string' ? s.host.toLowerCase().replace(/\.$/, '') : '';
    if (!s || typeof s.id !== 'string' || !STREAM.test(s.id) || !(HOSTNAME.test(host) || require('net').isIP(host)) || ![80, 443].includes(s.port)) throw fail(422, 'invalid_stream');
    return { id: s.id, host, port: s.port };
}
/** The exit says a stream is closed: its end is now (Network's clock, as its start was). */
async function endStream(db, nodeId, { session_id: session, stream_id: stream } = {}, now) {
    if (!SESSION.test(session || '') || typeof stream !== 'string' || !STREAM.test(stream)) throw fail(422, 'invalid_stream');
    const r = await db.prepare('UPDATE link_exit_log SET ended_at = ? WHERE session_id = ? AND stream_id = ? AND exit_node = ? AND ended_at IS NULL').run(now, session, stream, nodeId);
    if (!r.changes) throw fail(404, 'stream_unknown');
}
/** 30 days after a stream's last bytes its row goes, unless a complaint holds it. */
const prune = (db, now) => db.prepare('DELETE FROM link_exit_log WHERE held_for IS NULL AND last_at < ?').run(now - KEEP_MS);

/**
 * Who may read the log: staff with the abuse role. Contracts' staff map has no abuse capability yet, so until it names
 * staff.abuse.read only the owner reads it (owner-asks cloud-browsers-0101: "read by the owner rank only").
 */
function abuseStaff(user) {
    const { staff } = require('openvibe-contracts');
    if (require('../auth/owner-guard').isOwner(user)) return true;
    return !!(user && !user.is_anon && staff.get('staff.abuse.read') && staff.can(require('../auth/staff-claims').staffClaims(user), 'staff.abuse.read'));
}
const VIEW = 'session_id, stream_id, owner_subject, exit_node, site_host, site_port, started_at, last_at, ended_at, bytes, held_for, held_at';
const num = (r) => ({ ...r, site_port: Number(r.site_port), started_at: Number(r.started_at), last_at: Number(r.last_at),
    ended_at: r.ended_at == null ? null : Number(r.ended_at), bytes: Number(r.bytes), held_at: r.held_at == null ? null : Number(r.held_at) });

/**
 * GET / (?site=, ?person=, ?session=, ?at= with ?exit=): the streams that match, newest first, at most 200; a complaint
 * names a site and a time, so ?at= finds the streams live within 15 minutes of it. POST /hold and /release ({ session_id,
 * complaint }): a complaint keeps a session's rows past 30 days and past the account's deletion, until it is released.
 * Every read and hold is in the audit log, with what was asked, never what was found.
 */
function staffRouter({ now = () => Date.now() } = {}) {
    const express = require('express');
    const r = express.Router();
    const audit = (req, action, details) => req.app.locals.db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(req.user.id, action, JSON.stringify(details));
    const gate = (req, res, next) => { res.set('Cache-Control', 'no-store'); return abuseStaff(req.user) ? next() : res.status(403).json({ error: 'forbidden', detail: 'staff.abuse.read required' }); };
    const bad = (res, detail) => res.status(422).json({ error: 'invalid', detail });
    r.get('/', gate, async (req, res) => {
        const q = req.query || {}, where = [], params = [];
        const str = (v) => (typeof v === 'string' ? v : '');
        if (str(q.site)) { const h = str(q.site).toLowerCase(); if (!HOSTNAME.test(h) && !require('net').isIP(h)) return bad(res, 'site'); where.push('site_host = ?'); params.push(h); }
        if (str(q.person)) { if (!SUBJECT.test(q.person)) return bad(res, 'person'); where.push('owner_subject = ?'); params.push(q.person); }
        if (str(q.session)) { if (!SESSION.test(q.session)) return bad(res, 'session'); where.push('session_id = ?'); params.push(q.session); }
        if (str(q.at)) {
            const at = Number(q.at);
            if (!Number.isSafeInteger(at) || at < 0) return bad(res, 'at');
            where.push('started_at <= ? AND COALESCE(ended_at, last_at) >= ?'); params.push(at + 900_000, at - 900_000);
            if (str(q.exit)) { if (!NODE.test(q.exit)) return bad(res, 'exit'); where.push('exit_node = ?'); params.push(q.exit); }
        }
        // never the whole log at once: a site, a person or a session
        if (!str(q.site) && !str(q.person) && !str(q.session)) return bad(res, 'a site, a person or a session is needed');
        const db = req.app.locals.db;
        await prune(db, now());
        await audit(req, 'exit_log_read', { site: str(q.site) || null, person: str(q.person) || null, session: str(q.session) || null, at: str(q.at) || null, exit: str(q.exit) || null });
        const rows = await db.prepare(`SELECT ${VIEW} FROM link_exit_log WHERE ${where.join(' AND ')} ORDER BY started_at DESC, stream_id LIMIT 200`).all(...params);
        res.json({ streams: rows.map(num) });
    });
    const hold = (on) => async (req, res) => {
        const b = req.body || {}, complaint = typeof b.complaint === 'string' ? b.complaint.trim() : '';
        if (!SESSION.test(b.session_id || '')) return bad(res, 'session_id');
        if (on && (complaint.length < 3 || complaint.length > 200)) return bad(res, 'complaint');
        const db = req.app.locals.db;
        const changed = on ? (await db.prepare('UPDATE link_exit_log SET held_for = ?, held_at = ? WHERE session_id = ?').run(complaint, now(), b.session_id)).changes
            : (await db.prepare('UPDATE link_exit_log SET held_for = NULL, held_at = NULL WHERE session_id = ? AND held_for IS NOT NULL').run(b.session_id)).changes;
        if (!changed) return res.status(404).json({ error: 'not_found', detail: 'no streams of that session are in the log' });
        await audit(req, on ? 'exit_log_hold' : 'exit_log_release', { session: b.session_id, streams: changed, ...(on ? { complaint } : {}) });
        res.json({ session_id: b.session_id, streams: changed, held: on });
    };
    r.post('/hold', gate, express.json({ limit: '2kb' }), hold(true));
    r.post('/release', gate, express.json({ limit: '2kb' }), hold(false));
    return r;
}

/**
 * Bot as the exit checks need it: the person-scoped machine list, and the official ids from Bot's public node list
 * (only real dev_ ids marked official; any other shape is none).
 */
function botFor(locals, fetchImpl = globalThis.fetch) {
    const { config, privateKey } = locals;
    const baseUrl = config.services.bot.internalUrl;
    const client = require('../registry/machines').createBotClient({ baseUrl, privateKey, issuer: config.jwt.issuer });
    return {
        list: (subject) => client.list(subject),
        officialIds: async () => {
            try {
                const r = await fetchImpl(new URL('/api/v1/nodes', baseUrl).href, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(2500) });
                const j = r.ok ? await r.json() : null;
                if (!Array.isArray(j?.nodes) || !j.nodes.every((n) => n && (n.official === false || (n.official === true && MACHINE.test(n.id))))) return null;
                return new Set(j.nodes.filter((n) => n.official).map((n) => n.id));
            } catch { return null; }
        },
    };
}

module.exports = { exitSettings, isExit, pickExit, checkOpen, reserve, endStream, prune, abuseStaff, staffRouter, botFor, KEEP_MS, WAIT_EXIT, WAIT_CAP, PERSON_DAILY, EXIT_DAILY };
