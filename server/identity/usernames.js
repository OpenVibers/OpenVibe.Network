'use strict';

// Network is the only issuer. users.id/subject_id never change. The registry's PK
// arbitrates registrations (including providers) and renames, not a prior availability read.
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const subjects = require('./subjects');
const { DAY, NAME_RE, LEVELS, administrative, policy, enabled, activationRefused, publicPolicy, canonical, validation, protection, deadline, setReuse } = require('./username-policy');
const events = require('./username-events');
const { isOwner, protectedOwner } = require('../auth/owner-guard');
const { reauthUrl } = require('../auth/reauth');
const CLOCK_SQL = 'floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint';
const iso = at => at == null ? null : new Date(at).toISOString();
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const offPolicy = { ...policy(), enabled: false }; // parse and fail fast at boot
const onPolicy = { ...offPolicy, enabled: true };
const defaults = () => enabled() ? onPolicy : offPolicy;
const publicFields = publicPolicy(offPolicy);
const unclaimed = 'That username is unavailable.';
// The open made-up-name offer of u.id: not yet changed or pressed away, and within its 30 days.
const MADE_UP_SQL = `SELECT m.offer_until FROM username_made_up m WHERE m.user_id = u.id AND m.answered_at IS NULL
    AND m.offer_until > ${CLOCK_SQL}`;
// A provider's or company's name with a number behind it (username-policy.js) is refused as a new claim only: the
// account that holds it may still return to it, like a spelling a later length limit no longer allows.
const NO_BRANDS = new Set();

class UsernameError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.status = status;
        this.code = 'username.' + code;
        this.extra = extra;
    }
}
function fail(...args) { throw new UsernameError(...args); }
function conflict() { fail(409, 'unavailable', unclaimed); }
function handleError(err, res) {
    if (err instanceof UsernameError) {
        return res.status(err.status).json({ status: err.status, code: err.code, error: err.message, ...err.extra });
    }
    if (err.code === '23505') return res.status(409).json({ status: 409, code: 'username.unavailable', error: unclaimed });
    console.error('[Username] Operation failed:', err.code || err.name);
    return res.status(503).json({ status: 503, code: 'username.unavailable_service', error: 'Username settings are temporarily unavailable.' });
}
async function clock(db) {
    return db.prepare('SELECT ' + CLOCK_SQL + ' AS at').pluck().get();
}
function onHold(row, at, paused = false) {
    return row?.state === 'reserved' && (paused || row.expires_at === null || at < row.expires_at);
}
function who(row) {
    const canonicalName = canonical(row.username);
    return canonicalName && canonical(row.display_name) === canonicalName ? row.display_name : row.username;
}
// offer: the account holds an open made-up-name offer (username_made_up, migrations 0195/0196), its one change even
// while renames are off for everybody else. Every other refusal below still applies.
function selfMayRename(user, p, offer = false) {
    return (p.enabled || offer) && !user.is_banned && !user.deleted_at && !user.merged_into && !user.is_anon &&
        !p.blocked.has(user.subject_id) && !administrative.has(user.active_protection) && !user.pending_deletion;
}

// The public resolver is an indexed, point-in-time read. An alias never chains or appears as
// a second login or an input to authorization. No name history is exposed.
async function lookup(db, name, { profile = false, legacyLink = false, p = defaults() } = {}) {
    const key = canonical(name);
    if (!key) return null;
    const extra = profile ? `, u.id, lower(u.username) AS username, u.bio, u.public_page_bio, u.public_page_links,
            u.public_page_places, u.public_page_featured, u.profile_color, u.created_at, u.profile_public, u.is_test, u.card_visibility` : '';
    // Before renames open, existing safe links must work without attestation.
    // Never bypass the per-name guard: rolling back after reuse must not expose B.
    const guard = legacyLink ? `
        ${p.enabled !== false ? 'JOIN username_legacy_coverage c ON c.reconciled' : ''}
        JOIN username_legacy_links l ON l.name_hash = sha256(convert_to(r.canonical, 'UTF8')) AND l.continuous
        JOIN username_registry a ON a.user_id = u.id AND a.state = 'active' AND a.canonical = lower(u.username)
            AND NOT r.suppress_redirect AND NOT a.suppress_redirect` : '';
    const row = await db.prepare(`SELECT lower(u.username) AS current, u.id AS network_id, u.subject_id, u.identity_version,
            coalesce(u.display_name, u.username) AS display_name, (r.state = 'reserved') AS renamed${extra}
        FROM username_registry r JOIN users u ON u.id = r.user_id${guard}
        WHERE r.canonical = ? AND (
            (r.state = 'active' AND lower(u.username) = r.canonical) OR
            (r.state = 'reserved' AND NOT r.suppress_redirect AND (? OR r.expires_at IS NULL OR r.expires_at > ${CLOCK_SQL})))
          AND u.deleted_at IS NULL AND u.merged_into IS NULL AND coalesce(u.is_banned, 0) = 0
          AND coalesce(u.is_anon, 0) = 0`).get(key, p.enabled === false);
    if (!row || !row.subject_id) return null;
    row.display_name = who({ username: row.current, display_name: row.display_name });
    return row;
}
// Internal service-only projection. Never include the requested alias, history,
// trust fields, private markers or previous owners in either outcome.
async function resolveLegacyLink(db, name, p = defaults()) {
    const row = await lookup(db, name, { legacyLink: true, p });
    if (!row || !Number.isSafeInteger(row.network_id) || row.network_id < 1 ||
        !ids.isSubjectId('user', row.subject_id) || canonical(row.current) !== row.current) return null;
    const { network_id, subject_id, current, renamed } = row;
    return { network_id, subject_id, current, renamed, legacy_link: true };
}
async function renamedTo(db, name) {
    const found = await lookup(db, name);
    return found?.renamed ? found.current : null;
}

// `visit`: the hashed visit of a person who was dealt names (name-deal.js). A name held for any other visit is not free.
async function problemWith(db, name, userId = null, p = defaults(), { visit = null } = {}) {
    const issue = validation(name, { ...p, brands: NO_BRANDS });
    if (issue) return issue;
    const key = canonical(name);
    const found = await db.prepare(`SELECT user_id, protection FROM username_registry
        WHERE canonical = ? AND (? OR expires_at IS NULL OR expires_at > ${CLOCK_SQL})`).get(key, p.enabled === false);
    if (found) return userId != null && found.user_id === userId && !administrative.has(found.protection) ? null : unclaimed;
    const hold = await db.prepare(`SELECT visit_hash FROM name_holds WHERE name_key = ? AND held_until > ${CLOCK_SQL}`).get(key);
    if (hold && hold.visit_hash !== visit) return unclaimed;
    const claim = validation(name, p);
    if (claim) return claim;
    return p.enabled === false && await wasHeld(db, key) ? unclaimed : null;
}
async function wasHeld(db, name) {
    // Even a spelling released by an old writer must not become a first claim
    // when reuse is paused. This read reveals no historical owner.
    return db.prepare("SELECT 1 FROM username_legacy_links WHERE name_hash = sha256(convert_to(?, 'UTF8'))").get(name);
}

// One snapshot, bounded alias reads, no join to the user's complete history.
async function status(db, userId, { admin = false, p = defaults() } = {}) {
    const user = await db.prepare(`SELECT u.id, u.subject_id, u.username, u.display_name, u.identity_version, u.is_banned,
        u.is_anon, u.deleted_at, u.merged_into, ${CLOCK_SQL} AS at, a.protection AS active_protection,
        a.suppress_redirect AS active_suppress_redirect, e.next_change_at,
        EXISTS (SELECT 1 FROM account_deletions d WHERE d.user_id = u.id AND d.status = 'scheduled') AS pending_deletion,
        h.previous_display_name, h.recovery_expires_at, (${MADE_UP_SQL}) AS made_up_until,
        (SELECT jsonb_agg(held) FROM (
          SELECT r.canonical AS username, r.expires_at, r.protection, r.suppress_redirect FROM username_registry r
          WHERE r.user_id = u.id AND r.state = 'reserved' AND (? OR r.expires_at IS NULL OR r.expires_at > ${CLOCK_SQL})
          ORDER BY r.reserved_at DESC LIMIT 100
        ) held) AS holds
        FROM users u JOIN username_registry a ON a.user_id = u.id AND a.state = 'active' AND a.canonical = lower(u.username)
        LEFT JOIN username_eligibility e ON e.user_id = u.id
        LEFT JOIN username_history h ON h.id = e.recovery_id AND h.user_id = u.id AND h.recovered_at IS NULL
            AND h.change_type = 'rename' AND h.recovery_expires_at > ${CLOCK_SQL} AND lower(h.new_username) = lower(u.username)
        WHERE u.id = ?`).get(p.enabled === false, userId);
    if (!user || user.is_anon || user.deleted_at || user.merged_into) fail(404, 'not_found', 'Account unavailable.');
    const holds = user.holds || [];
    const allowed = selfMayRename(user, p, user.made_up_until != null);
    const previous = holds.find(r => r.username === canonical(user.previous_display_name) && !administrative.has(r.protection));
    const result = {
        username: user.username.toLowerCase(), display_name: who(user), subject_id: user.subject_id,
        identity_version: user.identity_version, server_now: iso(user.at),
        next_change_at: iso(user.next_change_at), enabled: allowed,
        can_change: allowed && (!user.next_change_at || user.next_change_at <= user.at),
        made_up: allowed && user.made_up_until != null ? { until: iso(user.made_up_until) } : null,
        recovery: previous && allowed ? { username: user.previous_display_name, expires_at: iso(user.recovery_expires_at) } : null,
        reservations: holds.map(r => ({
            username: r.username, expires_at: p.enabled === false && r.expires_at <= user.at ? null : iso(r.expires_at),
            ...(admin ? { protection: r.protection, suppress_redirect: r.suppress_redirect } : {}),
        })),
        policy: publicPolicy(p),
    };
    if (admin) {
        result.active_protection = user.active_protection;
        result.active_suppress_redirect = user.active_suppress_redirect;
        result.history = await historyOf(db, userId);
    }
    return result;
}

async function historyOf(db, userId, before = Number.MAX_SAFE_INTEGER) {
    return db.prepare(`SELECT id, old_username, new_username, changed_at, change_type FROM username_history
                       WHERE user_id = ? AND id < ? ORDER BY id DESC LIMIT 100`).all(userId, before);
}
async function availability(db, user, requested, visit = null) {
    const key = canonical(requested);
    if (key && key === user.username.toLowerCase()) {
        return { available: true, kind: requested === who(user) ? 'noop' : 'capitalization' };
    }
    const issue = await problemWith(db, requested, user.id, undefined, { visit });
    if (issue) return { available: false, kind: 'rename', error: issue };
    const recovery = await db.prepare(`SELECT 1 FROM username_eligibility e JOIN username_history h ON e.recovery_id = h.id
        JOIN username_registry r ON r.user_id = e.user_id AND r.canonical = lower(h.old_username) AND r.state = 'reserved'
        WHERE e.user_id = ? AND r.canonical = ? AND h.recovered_at IS NULL AND h.recovery_expires_at > ${CLOCK_SQL}
          AND (r.expires_at IS NULL OR r.expires_at > ${CLOCK_SQL})`).get(user.id, key);
    return { available: true, kind: recovery ? 'recovery' : 'rename' };
}

function auditReason(reason) {
    if (typeof reason !== 'string' || reason.trim().length < 5 || reason.length > 500 || /[\x00-\x1f\x7f]/.test(reason)) {
        fail(400, 'reason_required', 'A staff reason of 5 to 500 characters is required.');
    }
    return reason.trim();
}
async function audit(db, actor, action, details) {
    await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(actor.id, 'username_' + action, JSON.stringify(details));
}
async function verifyStep(db, actor, claims, at, admin, p) {
    checkSession(actor, claims);
    const age = at - Number(claims?.auth_time) * 1000;
    const factor = await db.prepare(`SELECT EXISTS (SELECT 1 FROM user_mfa WHERE user_id = ? AND secret_ciphertext IS NOT NULL)
        OR EXISTS (SELECT 1 FROM user_passkeys WHERE user_id = ?) AS needed`).pluck().get(actor.id, actor.id);
    if (!Number.isFinite(age) || age < -5000 || age > p.fresh_seconds * 1000 ||
        (factor && (!Number.isFinite(claims?.mfa_time) || claims.mfa_time !== claims.auth_time))) {
        fail(401, 'reauth_required', 'Please sign in again to confirm this change.', {
            reauth_url: reauthUrl(null, admin ? '/admin#users' : '/account/username#username'),
        });
    }
}
function checkSession(actor, claims) {
    if (!actor.token_valid_after) return;
    const s = actor.token_valid_after;
    const revokedBefore = Date.parse(s.replace(' ', 'T') + (s.endsWith('Z') ? '' : 'Z'));
    if (!claims?.iat || !Number.isFinite(revokedBefore) || claims.iat * 1000 < revokedBefore) {
        fail(401, 'revoked', 'Please sign in again.');
    }
}
// Bind a list without synthesizing a variable number of placeholders. The DB
// helpers own the advisory-key and fingerprint ordering on both test stores.
const nameArray = 'ARRAY(SELECT jsonb_array_elements_text(?::jsonb))';
async function lockRegistry(db, candidates, { skipLocked = false } = {}) {
    if (!candidates.length) return [];
    const keys = JSON.stringify(candidates);
    // Registration acquires the same per-name guards BEFORE the users unique
    // index. The PK still arbitrates ownership. A missing row is not lockable.
    const guarded = await db.prepare(`SELECT username_lock_names(${nameArray}, ?) AS names`).pluck().get(keys, !skipLocked);
    if (!guarded.length) return [];
    const rows = await db.prepare(`SELECT * FROM username_registry WHERE canonical = ANY(${nameArray})
        ORDER BY canonical FOR UPDATE${skipLocked ? ' SKIP LOCKED' : ''}`).all(JSON.stringify(guarded));
    if (rows.length) {
        await db.prepare(`SELECT username_lock_legacy_names(${nameArray})`).get(JSON.stringify(rows.map(row => row.canonical)));
    }
    return rows;
}

async function lockAccounts(db, userId, actorId, admin) {
    // Common deterministic ordering for the administrator and target. Re-check authorization
    // and account state after locking; never decide using the username from a bearer token.
    const rows = await db.prepare(`SELECT id, subject_id, username, display_name, identity_version, role, is_test,
        is_banned, deleted_at, merged_into, is_anon, token_valid_after
        FROM users WHERE id IN (?, ?) ORDER BY id FOR UPDATE`).all(userId, actorId);
    const user = rows.find(u => u.id === userId);
    const actor = rows.find(u => u.id === actorId);
    if (!user || user.deleted_at || user.merged_into || user.is_anon) fail(404, 'not_found', 'Account unavailable.');
    if (!actor || actor.is_anon || actor.is_banned || actor.deleted_at || actor.merged_into ||
        (admin ? actor.role !== 'admin' : actor.id !== user.id)) fail(403, 'forbidden', 'Not authorized.');
    if (admin && (protectedOwner(user) || user.role === 'admin') && actor.id !== user.id && !isOwner(actor)) {
        fail(403, 'forbidden', 'Only the owner can change another administrator’s username.');
    }
    if (!user.subject_id) await subjects.ensureUserSubject(db, user);
    return { user, actor };
}

async function inspect(db, userId, { actorId, claims, reason, before }) {
    return db.tx(async () => {
        const { actor } = await lockAccounts(db, userId, actorId, true);
        await verifyStep(db, actor, claims, await clock(db), true, defaults);
        await audit(db, actor, 'inspect', { target: userId, reason: auditReason(reason) });
        const out = await status(db, userId, { admin: true });
        if (before) out.history = await historyOf(db, userId, before);
        return out;
    });
}

async function receipt(db, user, actor, body, mode) {
    const key = body.idempotency_key;
    if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) fail(400, 'key_required', 'Provide an idempotency key.');
    const keyHash = hash(actor.id + ':' + key);
    const fingerprint = hash(JSON.stringify([mode, mode === 'legacy' ? null : body.identity_version, body.username, body.subject_id,
        body.reason, body.protection, body.suppress_redirect, body.release, body.confirm]));
    const prior = await db.prepare('SELECT request_hash FROM username_receipts WHERE user_id = ? AND key_hash = ?').get(user.id, keyHash);
    if (prior && prior.request_hash !== fingerprint) fail(409, 'key_conflict', 'This request key was already used for another change.');
    if (prior) return null;
    if (!Number.isSafeInteger(body.identity_version) || user.identity_version !== body.identity_version) {
        fail(409, 'stale', 'Your username settings changed. Refresh and try again.');
    }
    return async (kind, at) => db.prepare(`INSERT INTO username_receipts
        (user_id, key_hash, request_hash, kind, committed_at) VALUES (?, ?, ?, ?, ?)`).run(user.id, keyHash, fingerprint, kind, at);
}

async function recase(db, user, name, at, p) {
    const counts = await db.prepare(`SELECT count(*) AS daily, count(*) FILTER (WHERE committed_at > ?) AS minute
        FROM username_receipts WHERE user_id = ? AND kind = 'capitalization' AND committed_at > ?`).get(at - 60000, user.id, at - DAY);
    if (counts.minute >= p.case_per_minute || counts.daily >= p.case_per_day) {
        fail(429, 'capitalization_limit', 'Too many capitalization changes. Please try later.');
    }
    user.display_name = name;
}

// Protect a specific current or held name. A hold never makes an additional login.
// Releasing a live handle is forbidden; removing a registration block is separate.
async function protect(db, user, row, body, at, p) {
    if (!row || row.user_id !== user.id || (row.state !== 'active' && !onHold(row, at, p.enabled === false))) conflict();
    if (body.release === true) {
        if (row.state === 'active') fail(409, 'active', 'An active name cannot be released.');
        if (p.enabled !== true) fail(403, 'disabled', 'Username releases are paused.');
        await db.prepare('DELETE FROM username_registry WHERE canonical = ?').run(row.canonical);
        return;
    }
    if (!LEVELS.has(body.protection) || typeof body.suppress_redirect !== 'boolean') fail(400, 'invalid_protection', 'Choose a protection level and redirect setting.');
    const expiry = row.state === 'reserved' ? deadline(body.protection, at, p) : null;
    await db.prepare(`UPDATE username_registry SET protection = ?, suppress_redirect = ?, expires_at = ? WHERE canonical = ?`)
        .run(body.protection, body.suppress_redirect, expiry, row.canonical);
}

async function move(db, user, actor, active, dest, requested, kind, eligibility, at, p) {
    const key = canonical(requested);
    const recovering = kind === 'recovery';
    if (recovering && (!eligibility || eligibility.recovered_at || eligibility.recovery_expires_at <= at ||
        eligibility.previous_display_name !== requested || !onHold(dest, at) || dest.user_id !== user.id ||
        eligibility.new_username.toLowerCase() !== user.username.toLowerCase())) {
        fail(409, 'recovery_expired', 'This change can no longer be undone.');
    }
    // A rightful existing owner can reclaim a grandfathered handle while it remains
    // theirs. A new moderation restriction, unlike a policy length change, blocks it.
    const held = onHold(dest, at, p.enabled === false);
    const own = held && dest.user_id === user.id && !administrative.has(dest.protection);
    const issue = validation(requested, own ? { ...p, min_length: 3, max_length: 24, brands: NO_BRANDS } : p);
    if (issue || (!user.is_test && subjects.isTestUsername(requested))) fail(400, 'invalid', issue || unclaimed);
    if (dest && (dest.state !== 'reserved' || (held && !own))) conflict();
    if (!dest && p.enabled === false && await wasHeld(db, key)) conflict();
    if (kind === 'rename' && eligibility?.next_change_at > at) {
        fail(409, 'cooldown', 'A standard change is not available yet.', { next_change_at: iso(eligibility.next_change_at) });
    }
    const level = protection(active, user, p);
    await db.prepare(`UPDATE username_registry SET state = 'reserved', reserved_at = ?, expires_at = ?, protection = ?,
        suppress_redirect = ? WHERE canonical = ? AND user_id = ? AND state = 'active'`)
        .run(at, deadline(level, at, p), level, active.suppress_redirect || level === 'MODERATION_RESTRICTED', active.canonical, user.id);
    if (dest) {
        // Already locked. An expired holder confers no protection or redirect suppression on the new owner.
        await db.prepare(`UPDATE username_registry SET user_id = ?, state = 'active', reserved_at = NULL,
            expires_at = NULL, protection = ?, suppress_redirect = ? WHERE canonical = ?`)
            .run(user.id, own ? dest.protection : 'STANDARD', own && dest.suppress_redirect, key);
    } else {
        // Do not trust the preceding negative lookup. A concurrent registration or restriction wins at the PK.
        const claimed = await db.prepare(`INSERT INTO username_registry (canonical, user_id, state)
            VALUES (?, ?, 'active') ON CONFLICT (canonical) DO NOTHING`).run(key, user.id);
        if (claimed.changes !== 1) conflict();
    }

    const entry = await db.prepare(`INSERT INTO username_history
        (user_id, old_username, new_username, changed_by, changed_at, change_type, previous_display_name, recovery_expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(user.id, active.canonical, key, actor.id, iso(at), kind,
        who(user), kind === 'rename' ? at + p.recovery_days * DAY : null);
    if (recovering) {
        await db.prepare('UPDATE username_history SET recovered_at = ? WHERE id = ?').run(at, eligibility.recovery_id);
        await db.prepare('UPDATE username_eligibility SET recovery_id = NULL WHERE user_id = ?').run(user.id);
    } else {
        // An audited staff rename can override the existing cooldown, but never authorizes
        // a second free rollback against a different handle.
        await db.prepare(`INSERT INTO username_eligibility (user_id, next_change_at, recovery_id) VALUES (?, ?, ?)
            ON CONFLICT (user_id) DO UPDATE SET next_change_at = EXCLUDED.next_change_at, recovery_id = EXCLUDED.recovery_id`)
            .run(user.id, at + p.cooldown_days * DAY, kind === 'rename' ? entry.id : null);
    }
    user.username = key;
    user.display_name = requested;
}

// All entry points (including legacy capitalization PUTs) call this function with a
// server-selected mode, actor and signed claims. No body field can select a staff override.
async function change(db, userId, { actorId, claims, mode = 'self', body, visit = null, p = defaults() }) {
    const admin = mode === 'admin' || mode === 'protection';
    // Retry a whole rejected transaction at most once. SDK rolls back receipts,
    // audits, notifications, outbox writes and their hooks before the new attempt.
    return db.tx(async () => {
        const { user, actor } = await lockAccounts(db, userId, actorId, admin);
        checkSession(actor, claims);
        if (!admin && (!user.subject_id || user.subject_id !== body.subject_id)) {
            fail(409, 'account_mismatch', 'The signed-in account changed. Reload its settings.');
        }
        if (admin) auditReason(body.reason);
        const record = await receipt(db, user, actor, body, mode);
        if (!record) {
            if (admin) {
                await verifyStep(db, actor, claims, await clock(db), true, p);
                await audit(db, actor, 'replay', { target: user.id, reason: body.reason.trim() });
            }
            return { ...(await status(db, userId, { admin, p })), replayed: true };
        }

        const eligibility = await db.prepare(`SELECT e.*, h.previous_display_name, h.new_username, h.recovered_at, h.recovery_expires_at
            FROM username_eligibility e LEFT JOIN username_history h ON h.id = e.recovery_id
              AND h.user_id = e.user_id AND h.change_type = 'rename' WHERE e.user_id = ?`).get(user.id);
        const requested = mode === 'recover' ? eligibility?.previous_display_name : body.username;
        if (mode === 'recover' && !requested) fail(409, 'recovery_expired', 'This change can no longer be undone.');
        const key = canonical(requested);
        if (!key) fail(400, 'invalid', 'Use 3–24 letters, numbers or underscores.');
        const current = user.username.toLowerCase();
        const kind = mode === 'protection' ? mode : mode === 'recover' ? 'recovery' :
            key === current ? (requested === who(user) ? 'noop' : 'capitalization') : (admin ? 'admin' : 'rename');
        if (kind === 'admin' && activationRefused()) fail(403, 'disabled', 'Username changes are unavailable.');
        if (mode === 'legacy' && key !== current) fail(400, 'invalid', 'Only capitalization can be edited here.');
        // A name dealt to somebody else is held for them for ten minutes (name-deal.js).
        const hold = key === current ? null : await db.prepare(`SELECT visit_hash FROM name_holds WHERE name_key = ? AND held_until > ${CLOCK_SQL}`).get(key);
        if (hold && hold.visit_hash !== visit) conflict();

        const names = await lockRegistry(db, [current, key]);
        const active = names.find(r => r.canonical === current);
        const dest = names.find(r => r.canonical === key);
        if (!active || active.user_id !== user.id || active.state !== 'active') fail(409, 'stale', 'Account identity is being reconciled.');
        const at = await clock(db); // after locks, so a delayed request cannot extend a reservation
        if (admin || !['capitalization', 'noop'].includes(kind)) {
            await verifyStep(db, actor, claims, at, admin, p);
            if (!admin) {
                user.active_protection = active.protection;
                user.pending_deletion = await db.prepare("SELECT 1 FROM account_deletions WHERE user_id = ? AND status = 'scheduled'").get(user.id);
                // Only a plain self rename may use the offer: never a recovery, a staff change or a protection.
                const offer = kind === 'rename' && !p.enabled &&
                    await db.prepare(MADE_UP_SQL.replace('u.id', '?')).get(user.id);
                if (!selfMayRename(user, p, !!offer)) fail(403, 'disabled', 'Username changes are unavailable for this account.');
                if (body.confirm !== true) fail(400, 'confirmation_required', 'Confirm the consequences of this change.');
            }
        }
        if (kind === 'noop') {
            await record(kind, at);
            if (admin) await audit(db, actor, 'noop', { target: user.id, reason: body.reason.trim() });
            return status(db, userId, { admin, p });
        }
        if (kind === 'capitalization') await recase(db, user, requested, at, p);
        else {
            await setReuse(db, p);
            if (kind === 'protection') await protect(db, user, dest, body, at, p);
            else await move(db, user, actor, active, dest, requested, kind, eligibility, at, p);
        }
        // A rename answers the offer: a second change waits like everybody's (renames off, or the cooldown).
        if (kind !== 'capitalization' && kind !== 'protection') {
            await db.prepare('UPDATE username_made_up SET answered_at = ? WHERE user_id = ? AND answered_at IS NULL').run(at, user.id);
        }

        // Do not rewrite username on a recase. That would wake unrelated routing/index triggers.
        const update = kind === 'protection' ? '' : kind === 'capitalization' ? 'display_name = ?, ' : 'username = ?, display_name = ?, ';
        const values = kind === 'protection' ? [] : kind === 'capitalization' ? [user.display_name] : [user.username, user.display_name];
        user.identity_version = await db.prepare(`UPDATE users SET ${update}identity_version = identity_version + 1,
            updated_at = ov_now() WHERE id = ? RETURNING identity_version`).pluck().get(...values, user.id);
        await record(kind, at);
        if (admin || kind !== 'capitalization') {
            await audit(db, actor, kind, { target: user.id, version: user.identity_version,
                ...(admin ? { reason: body.reason.trim() } : {}),
                ...(kind === 'protection' ? { name: key, protection: body.protection, release: body.release === true, suppressed: body.suppress_redirect } : {}) });
        }
        await events.publish(db, user, kind === 'admin' ? 'rename' : kind, at);
        if (!['protection', 'capitalization'].includes(kind)) await events.notify(db, user, kind);
        return status(db, userId, { admin, p });
    }, { retries: 1 });
}

// Tombstoning keeps a time-limited anti-sniping hold with no public or private
// account link. Cancellation before erase leaves all ownership and history intact.
async function retire(db, people, at, p = defaults()) {
    const ids = JSON.stringify((Array.isArray(people) ? people : [people]).map(user => user.id));
    return db.tx(async db => {
        // Erasure may include merged accounts. Lock the full user and name sets,
        // not one account's active name and then the next account's reservations.
        const userArray = 'ARRAY(SELECT jsonb_array_elements_text(?::jsonb)::bigint)';
        const users = await db.prepare(`SELECT id, subject_id FROM users WHERE id = ANY(${userArray}) ORDER BY id FOR UPDATE`).all(ids);
        const byId = new Map(users.map(user => [user.id, user]));
        const candidates = await db.prepare(`SELECT canonical FROM username_registry WHERE user_id = ANY(${userArray})`).pluck().all(ids);
        const rows = await lockRegistry(db, candidates);
        const changes = rows.flatMap(row => {
            const user = byId.get(row.user_id); // an expired hold could have been claimed while we waited
            if (!user) return [];
            const active = row.state === 'active';
            const level = active ? protection(row, user, p) : row.protection;
            return [{ canonical: row.canonical, user_id: user.id, protection: level,
                reserved_at: active ? at : row.reserved_at, expires_at: active ? deadline(level, at, p) : row.expires_at }];
        });
        if (changes.length) {
            await db.prepare(`UPDATE username_registry r SET user_id = NULL, state = 'reserved',
                reserved_at = c.reserved_at, expires_at = c.expires_at, protection = c.protection, suppress_redirect = true
                FROM jsonb_to_recordset(?::jsonb) AS c(canonical text, user_id bigint, reserved_at bigint, expires_at bigint, protection text)
                WHERE r.canonical = c.canonical AND r.user_id = c.user_id`).run(JSON.stringify(changes));
        }
    });
}

// Unclaimed-name restrictions are distinct from an account-specific protection. Never
// transfer or release anybody's live claim here, even for the Network owner.
async function restrict(db, name, { actorId, claims, body, p = defaults() }) {
    const key = canonical(name);
    const reason = auditReason(body.reason);
    if (!key || (!body.release && !administrative.has(body.protection)) ||
        (body.release !== undefined && typeof body.release !== 'boolean')) {
        fail(400, 'invalid_protection', 'Choose a username and a registration restriction.');
    }
    return db.tx(async () => {
        const { actor } = await lockAccounts(db, actorId, actorId, true);
        if (!isOwner(actor)) fail(403, 'forbidden', 'Only the Network owner can restrict an unclaimed username.');
        const [row] = await lockRegistry(db, [key]);
        const at = await clock(db);
        await verifyStep(db, actor, claims, at, true, p);
        const record = await receipt(db, actor, actor, { ...body, username: key }, 'restriction');
        if (!record) return { ok: true, replayed: true };
        if (row && (row.state === 'active' || onHold(row, at, p.enabled === false))) conflict();
        await setReuse(db, p);
        if (body.release) {
            if (row?.state !== 'restricted') conflict();
            if (p.enabled !== true) fail(403, 'disabled', 'Username releases are paused.');
            await db.prepare('DELETE FROM username_registry WHERE canonical = ?').run(key);
        } else if (row) {
            await db.prepare(`UPDATE username_registry SET state = 'restricted', protection = ?, user_id = NULL,
                reserved_at = NULL, expires_at = NULL, suppress_redirect = true WHERE canonical = ?`).run(body.protection, key);
        } else {
            const r = await db.prepare(`INSERT INTO username_registry (canonical, state, protection, suppress_redirect)
                VALUES (?, 'restricted', ?, true) ON CONFLICT DO NOTHING`).run(key, body.protection);
            if (r.changes !== 1) conflict();
        }
        await record('restriction', at);
        await audit(db, actor, 'restriction', { name: key, reason, protection: body.protection, release: body.release === true });
        return { ok: true };
    }, { retries: 1 });
}

// Bounded housekeeping, not a correctness dependency. Expiry allows other
// claims only while reuse is enabled, whether or not this worker runs.
async function maintenance(db, p = defaults()) {
    const expired = p.enabled === true ? await db.tx(async db => {
        // Take the oldest bounded candidates without locking in deadline order.
        // Skip contended keys and recheck expiry after acquiring the ordered rows.
        const candidates = await db.prepare(`SELECT canonical FROM username_registry
            WHERE expires_at <= ${CLOCK_SQL} ORDER BY expires_at, canonical LIMIT 200`).pluck().all();
        const rows = await lockRegistry(db, candidates, { skipLocked: true });
        if (!rows.length) return 0;
        await setReuse(db, p);
        const result = await db.prepare(`DELETE FROM username_registry
            WHERE canonical = ANY(${nameArray}) AND expires_at <= ${CLOCK_SQL}`)
            .run(JSON.stringify(rows.map(row => row.canonical)));
        return result.changes;
    }, { retries: 1 }) : 0;
    // The users-row invalidation stage below must never inherit registry locks.
    const receipts = await db.prepare(`DELETE FROM username_receipts WHERE (user_id, key_hash) IN (
        SELECT user_id, key_hash FROM username_receipts WHERE committed_at < ${CLOCK_SQL} - ?
        ORDER BY committed_at LIMIT 2000 FOR UPDATE SKIP LOCKED)`).run(p.receipt_days * DAY);
    const sent = await db.tx(async () => {
        const users = await db.prepare(`SELECT u.id, u.username, u.display_name, u.subject_id, u.identity_version,
            u.deleted_at, u.merged_into, u.is_anon, q.kind, q.required_version, ${CLOCK_SQL} AS at
            FROM username_pending q JOIN users u ON u.id = q.user_id WHERE u.subject_id IS NOT NULL
            ORDER BY q.user_id, q.kind LIMIT 100 FOR UPDATE OF u SKIP LOCKED`).all();
        let n = 0;
        for (const user of users) {
            const consumed = await db.prepare('DELETE FROM username_pending WHERE user_id = ? AND kind = ?').run(user.id, user.kind);
            if (!consumed.changes || user.deleted_at || user.merged_into || user.is_anon ||
                (user.required_version !== null && user.required_version !== user.identity_version)) continue;
            if (user.kind === 'reservation_expired') {
                user.identity_version = await db.prepare('UPDATE users SET identity_version = identity_version + 1 WHERE id = ? RETURNING identity_version').pluck().get(user.id);
            }
            await events.publish(db, user, user.kind, user.at);
            n++;
        }
        return n;
    });
    await require('./name-deal').sweep(db);
    return { expired, receipts: receipts.changes, sent };
}

module.exports = { fail, maintenance, restrict, policy, publicFields, NAME_RE, canonical, validation, problemWith, status, availability, historyOf,
    lookup, resolveLegacyLink, renamedTo, inspect, change, retire, handleError, UsernameError, auditReason, setReuse };
