'use strict';
/**
 * Canonical subjects (roadmap Wave 1, ADR-001; contract identity.subject-ref@1).
 *
 * Every Network account gets a stable `subject_id` (usr_<ULID>) and every anonymous session a
 * `gst_<ULID>`. They are added ALONGSIDE the integer ids, which stay the primary keys and stay in
 * tokens as `sub`/`id`; nothing that reads those today changes.
 *
 * identity_legacy_map links service-local ids (Live's users.id, Media's user_id, Games players, ...)
 * to a subject, so a service can ask "who is live user 123?" without calling Live. A row is never
 * repointed to a different subject: a conflicting write is reported, not applied.
 */
const { ids, validate } = require('openvibe-contracts');

const SELF = 'network';

/**
 * The probe tooling signs its accounts up through the ordinary /api/auth/register form with this prefix. A name
 * starting with it is a test account forever: `is_test` is what every public surface filters on, so the prefix is
 * the one way a new probe account can be created already marked (server/auth/routes.js). Ordinary people never see
 * or claim these names on a public list.
 */
const TEST_USERNAME_PREFIX = 'ovprobe_';
// The QA walks' accounts too (12-11: ovqa1208walk's quests, forum posts and achievements reached the public feed, 10 cards
// in two weeks, because only ovprobe_ was marked). Migration 0094 marks the ones already made.
const TEST_USERNAME_PREFIXES = Object.freeze([TEST_USERNAME_PREFIX, 'ovqa']);
const isTestUsername = (username) => { const u = String(username || '').toLowerCase(); return TEST_USERNAME_PREFIXES.some((p) => u.startsWith(p)); };

/** SQLite ov_now() ('YYYY-MM-DD HH:MM:SS', UTC) -> ms, so backfilled ULIDs sort by account age. */
function createdMs(value) {
    const t = value ? Date.parse(String(value).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? '' : 'Z')) : NaN;
    return Number.isFinite(t) ? t : Date.now();
}

async function ensureSchema(db) {
    const filled = await backfill(db);
    const seeded = await seedLegacyMap(db);
    if (filled.users || filled.guests || seeded) {
        console.log(`[Identity] subject ids: ${filled.users} users, ${filled.guests} guests assigned; ${seeded} legacy map rows seeded`);
    }
}

/** Give every row without a subject id one. Idempotent; runs at boot. */
async function backfill(db) {
    const out = { users: 0, guests: 0 };
    await db.tx(async () => {
        for (const [table, kind, key, born] of [['users', 'user', 'users', 'created_at'], ['anon_users', 'guest', 'guests', 'first_seen']]) {
            const rows = await db.prepare(`SELECT id, ${born} AS created_at FROM ${table} WHERE subject_id IS NULL`).all();
            const set = db.prepare(`UPDATE ${table} SET subject_id = ? WHERE id = ? AND subject_id IS NULL`);
            for (const r of rows) out[key] += (await set.run(ids.newId(kind, createdMs(r.created_at)), r.id)).changes;
        }
    });
    return out;
}

/**
 * Seed the map from what Network already knows: its own ids (so resolution is uniform), the ids of
 * accounts migrated from an older platform (users.legacy_source/legacy_id), and site-local ids
 * reported through /internal/link-account.
 */
async function seedLegacyMap(db) {
    // One INSERT … SELECT per source, not one INSERT per row: with 28k anonymous sessions the per-row loop was 6.4 s of
    // every boot (2026-10-17), and a restart's queued requests wait for the boot.
    const into = `INSERT INTO identity_legacy_map (source_system, source_type, source_id, subject_id, verified_at)`;
    let n = 0;
    await db.tx(async () => {
        const run = async (select) => { n += (await db.prepare(`${into} ${select} ON CONFLICT DO NOTHING`).run()).changes; };
        await run(`SELECT '${SELF}', 'user', CAST(id AS TEXT), subject_id, ov_now() FROM users WHERE subject_id IS NOT NULL`);
        await run(`SELECT CAST(legacy_source AS TEXT), 'user', CAST(legacy_id AS TEXT), subject_id, ov_now() FROM users
                   WHERE subject_id IS NOT NULL AND legacy_source IS NOT NULL AND legacy_source <> '' AND legacy_id IS NOT NULL`);
        await run(`SELECT '${SELF}', 'anon_user', CAST(id AS TEXT), subject_id, ov_now() FROM anon_users WHERE subject_id IS NOT NULL`);
        // Sites that report their own local id through /internal/link-account (Live does). Rows written by
        // the OAuth exchange hold 'network:<id>' instead and say nothing about the site's ids.
        await run(`SELECT la.service, 'user', CAST(la.service_user_id AS TEXT), u.subject_id, ov_now() FROM linked_accounts la JOIN users u ON u.id = la.user_id
                   WHERE u.subject_id IS NOT NULL AND la.service_user_id NOT LIKE 'network:%' AND la.service ~ '^[a-z][a-z0-9-]{1,39}$'`);
    });
    return n;
}

/** Subject id for a users row, assigning one if an insert path skipped it. */
async function ensureUserSubject(db, user) {
    if (!user) return null;
    if (user.subject_id) return user.subject_id;
    const row = await db.prepare('SELECT subject_id, created_at FROM users WHERE id = ?').get(user.id);
    if (!row) return null;
    if (!row.subject_id) {
        const sid = ids.newId('user', createdMs(row.created_at));
        await db.prepare('UPDATE users SET subject_id = ? WHERE id = ? AND subject_id IS NULL').run(sid, user.id);
        await db.prepare(`INSERT INTO identity_legacy_map (source_system, source_type, source_id, subject_id, verified_at)
                    VALUES (?, 'user', ?, ?, ov_now()) ON CONFLICT DO NOTHING`).run(SELF, String(user.id), sid);
        row.subject_id = (await db.prepare('SELECT subject_id FROM users WHERE id = ?').get(user.id)).subject_id;
    }
    user.subject_id = row.subject_id;
    return row.subject_id;
}

/** New subject id for an insert: `INSERT INTO users (..., subject_id) VALUES (..., newUserSubjectId())`. */
const newUserSubjectId = () => ids.newId('user');
const newGuestSubjectId = () => ids.newId('guest');

const USER_FIELDS = 'id, subject_id, username, display_name, avatar_url, is_banned, is_test, deleted_at, merged_into, is_anon, identity_version';
const GUEST_FIELDS = 'id, subject_id, anon_number';

function userProjection(u) {
    const subject = { type: 'user', id: u.subject_id };
    const username = String(u.username).toLowerCase();
    const base = { subject, network_user_id: u.id, username, identity_version: Number(u.identity_version), is_test: Boolean(u.is_test) };
    // Deleted subjects stay durable tombstones rather than resolving to whoever claims a former handle.
    if (u.deleted_at || u.merged_into || u.is_anon) return { ...base, display_name: 'Deleted account', avatar_url: null, banned: false, deleted: true };
    const { canonical } = require('./username-policy');
    return { ...base, display_name: canonical(u.display_name) === username ? u.display_name : u.username,
        avatar_url: u.avatar_url || null, banned: Boolean(u.is_banned) };
}

function guestProjection(g) {
    const username = `anon${g.anon_number}`;
    return { subject: { type: 'guest', id: g.subject_id }, network_anon_id: g.id, username,
        display_name: username, avatar_url: null, banned: false };
}

/** Public projection of a subject. Never reads email, role internals or secrets. */
async function projection(db, subjectId) {
    if (typeof subjectId !== 'string') return null;
    if (subjectId.startsWith('usr_')) {
        const u = await db.prepare(`SELECT ${USER_FIELDS} FROM users WHERE subject_id = ?`).get(subjectId);
        return u ? userProjection(u) : null;
    }
    if (subjectId.startsWith('gst_')) {
        const g = await db.prepare(`SELECT ${GUEST_FIELDS} FROM anon_users WHERE subject_id = ?`).get(subjectId);
        return g ? guestProjection(g) : null;
    }
    return null;
}

/** Every test account's projection, for the services that must leave them out of public surfaces. */
async function testProjections(db) {
    const rows = await db.prepare(`SELECT ${USER_FIELDS} FROM users WHERE COALESCE(is_test, 0) = 1 AND subject_id IS NOT NULL ORDER BY id`).all();
    return rows.map(userProjection);
}

/** Coupons needs QA membership and deletion only, not profile or legacy identity fields. */
async function qaProjections(db, subjectIds = null) {
    const select = 'SELECT subject_id, is_test, deleted_at, merged_into, is_anon FROM users';
    const rows = subjectIds
        ? await db.prepare(`${select} WHERE subject_id = ANY(?) ORDER BY id`).all(subjectIds)
        : await db.prepare(`${select} WHERE COALESCE(is_test, 0) = 1 AND subject_id IS NOT NULL ORDER BY id`).all();
    return rows.map((u) => ({
        subject: { type: 'user', id: u.subject_id }, is_test: Boolean(u.is_test),
        ...(u.deleted_at || u.merged_into || u.is_anon ? { deleted: true } : {}),
    }));
}

/** Resolve by subject id or by (system, type, id). Returns the projection plus the matching legacy ids. */
async function resolve(db, { subject_id, source_system, source_type, source_id }) {
    let sid = subject_id;
    if (!sid) {
        if (source_system === SELF && source_type === 'user') {
            const u = await db.prepare('SELECT id, subject_id, created_at FROM users WHERE id = ?').get(Number(source_id));
            sid = u ? await ensureUserSubject(db, u) : null;
        } else {
            const row = await db.prepare('SELECT subject_id FROM identity_legacy_map WHERE source_system = ? AND source_type = ? AND source_id = ?')
                .get(String(source_system), String(source_type || 'user'), String(source_id));
            sid = row && row.subject_id;
        }
    }
    const p = sid ? await projection(db, sid) : null;
    if (!p) return null;
    p.legacy_ids = await db.prepare('SELECT source_system, source_type, source_id FROM identity_legacy_map WHERE subject_id = ? ORDER BY source_system, source_type')
        .all(p.subject.id);
    return p;
}

/**
 * Set-based version of resolve() for at most 500 requested keys. Up to four indexed reads, independent
 * of key count, except for the existing lazy repair of a Network row missing its subject id.
 */
async function resolveBatch(db, { subject_ids, source_system, source_type = 'user', source_ids }) {
    const keys = [...new Set((subject_ids || source_ids || []).map(String))];
    const results = Object.fromEntries(keys.map((k) => [k, null]));
    if (!keys.length) return results;
    const binds = (values) => values.map(() => '?').join(',');
    const links = new Map();

    if (subject_ids) {
        for (const key of keys) links.set(key, key);
    } else if (source_system === SELF && source_type === 'user') {
        // Match resolve()'s numeric conversion for existing clients without passing junk or out-of-range SQL values.
        const idsByKey = new Map(keys.map((k) => [k, Number(k)]).filter(([, id]) => Number.isSafeInteger(id)));
        const ids = [...new Set(idsByKey.values())];
        if (ids.length) {
            const rows = await db.prepare(`SELECT id, subject_id, created_at FROM users WHERE id IN (${binds(ids)})`).all(...ids);
            const byId = new Map();
            for (const row of rows) byId.set(Number(row.id), row.subject_id || await ensureUserSubject(db, row));
            for (const [key, id] of idsByKey) if (byId.has(id)) links.set(key, byId.get(id));
        }
    } else {
        const rows = await db.prepare(`SELECT source_id, subject_id FROM identity_legacy_map
            WHERE source_system = ? AND source_type = ? AND source_id IN (${binds(keys)})`).all(source_system, source_type, ...keys);
        for (const row of rows) links.set(row.source_id, row.subject_id);
    }

    const ids = [...new Set([...links.values()].filter(Boolean))];
    const bySubject = new Map();
    for (const [prefix, table, fields, map] of [['usr_', 'users', USER_FIELDS, userProjection], ['gst_', 'anon_users', GUEST_FIELDS, guestProjection]]) {
        const wanted = ids.filter((sid) => sid.startsWith(prefix));
        if (!wanted.length) continue;
        const rows = await db.prepare(`SELECT ${fields} FROM ${table} WHERE subject_id IN (${binds(wanted)})`).all(...wanted);
        for (const row of rows) bySubject.set(row.subject_id, { ...map(row), legacy_ids: [] });
    }
    const projected = [...bySubject.keys()];
    if (projected.length) {
        const rows = await db.prepare(`SELECT subject_id, source_system, source_type, source_id FROM identity_legacy_map
            WHERE subject_id IN (${binds(projected)}) ORDER BY source_system, source_type, source_id`).all(...projected);
        for (const { subject_id, ...legacy } of rows) bySubject.get(subject_id).legacy_ids.push(legacy);
        for (const [key, subjectId] of links) results[key] = bySubject.get(subjectId) || null;
    }
    return results;
}

/**
 * Resolve a person by their current username, any case (a leading @ is ignored): the same projection as resolve().
 * A banned or deleted account, or a name nobody holds, answers null, so a service cannot add one as a member.
 */
async function resolveUsername(db, name) {
    const n = typeof name === 'string' && require('./username-policy').canonical(name.replace(/^@/, ''));
    if (!n) return null;
    const u = await db.prepare('SELECT id, subject_id, created_at FROM users WHERE LOWER(username) = ? AND COALESCE(is_banned, 0) = 0 AND COALESCE(is_anon, 0) = 0 AND deleted_at IS NULL AND merged_into IS NULL').get(n);
    if (!u) return null;
    const p = await resolve(db, { subject_id: u.subject_id || await ensureUserSubject(db, u) });
    return p && p.username === n && !p.banned && !p.deleted ? p : null;
}

/**
 * Record service-local ids for existing subjects. Each entry names the Network account either by
 * `subject_id` or `network_user_id` (what services store today). Rows for source_system 'network'
 * are refused: Network is the authority for its own ids.
 * Returns { inserted, unchanged, conflicts: [...], rejected: [...] }.
 */
async function upsertLegacy(db, entries) {
    const out = { inserted: 0, unchanged: 0, conflicts: [], rejected: [] };
    const get = db.prepare('SELECT subject_id FROM identity_legacy_map WHERE source_system = ? AND source_type = ? AND source_id = ?');
    const ins = db.prepare(`INSERT INTO identity_legacy_map (source_system, source_type, source_id, subject_id, verified_at, metadata)
                            VALUES (?, ?, ?, ?, CASE WHEN ? THEN ov_now() END, ?)`);
    const byNetworkId = db.prepare('SELECT id, subject_id, created_at FROM users WHERE id = ?');
    await db.tx(async () => {
        for (const [i, e] of entries.entries()) {
            let subjectId = e.subject_id;
            if (!subjectId && e.network_user_id != null) {
                const u = await byNetworkId.get(Number(e.network_user_id));
                subjectId = u ? await ensureUserSubject(db, u) : null;
            }
            const row = { subject_id: subjectId, source_system: e.source_system, source_type: e.source_type || 'user', source_id: e.source_id == null ? '' : String(e.source_id) };
            const v = validate('identity.legacy-identity-map@1', row);
            if (!subjectId || !v.valid || row.source_system === SELF || !await projection(db, subjectId)) {
                out.rejected.push({ index: i, reason: !subjectId ? 'unknown network account' : row.source_system === SELF ? 'network ids are not writable' : !v.valid ? v.errors.map(x => `${x.path} ${x.message}`).join('; ') : 'unknown subject' });
                continue;
            }
            const existing = await get.get(row.source_system, row.source_type, row.source_id);
            if (existing) {
                if (existing.subject_id === subjectId) out.unchanged++;
                else out.conflicts.push({ index: i, source: `${row.source_system}:${row.source_type}:${row.source_id}`, mapped_to: existing.subject_id, requested: subjectId });
                continue;
            }
            await ins.run(row.source_system, row.source_type, row.source_id, subjectId, e.verified ? 1 : 0, e.metadata ? JSON.stringify(e.metadata) : null);
            out.inserted++;
        }
    });
    return out;
}

module.exports = { ensureSchema, backfill, seedLegacyMap, ensureUserSubject, newUserSubjectId, newGuestSubjectId, projection, testProjections, qaProjections, resolve, resolveBatch, upsertLegacy, createdMs, resolveUsername, TEST_USERNAME_PREFIX, isTestUsername };
