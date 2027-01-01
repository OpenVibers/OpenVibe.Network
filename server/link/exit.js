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
 * The exit reserves bytes before it sends them (both directions), for one session settled to it. Both counters move
 * together or not at all: over the person's allowance is daily_cap, over the exit's limit is exit_full.
 */
async function reserve(db, nodeId, { session_id: session, bytes } = {}, now) {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 67_108_864) throw fail(422, 'invalid_bytes');
    const s = await exitSettings(db);
    if (!s.on || !s.nodes.includes(nodeId)) throw fail(403, 'not_an_exit');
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
        const add = 'UPDATE link_exit_usage SET bytes = bytes + ? WHERE day = ? AND scope = ? AND holder = ?';
        await tx.prepare(add).run(bytes, d, 'person', row.owner_subject);
        await tx.prepare(add).run(bytes, d, 'exit', nodeId);
        await tx.prepare('DELETE FROM link_exit_usage WHERE day < ?').run(day(now - 2 * 86_400_000));
        return { granted: bytes, person_bytes_left: s.person_daily_bytes - person - bytes, exit_bytes_left: s.exit_daily_bytes - exit - bytes };
    });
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

module.exports = { exitSettings, isExit, pickExit, checkOpen, reserve, botFor, WAIT_EXIT, WAIT_CAP, PERSON_DAILY, EXIT_DAILY };
