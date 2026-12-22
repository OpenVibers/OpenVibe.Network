'use strict';
const { levelOf, reasons, reasonName } = require('openvibe-contracts').levels;
const ACTIVE = 'COALESCE(u.is_anon, 0) = 0 AND COALESCE(u.is_banned, 0) = 0 AND u.deleted_at IS NULL AND u.merged_into IS NULL';
const PERSON_DAILY = 10000;
const SERVICE_DAILY = 1000000;
/** The one owner fence. Erasure locks the account and every account folded into it FOR UPDATE, in id order, before
 * it deletes Levels rows; a writer locks the same rows FOR SHARE, in the same order, before any Levels or wallet row.
 * So an award, a coin earn, a backfill or a settings write either commits first (and is erased with the person) or
 * waits and then sees the tombstone. A folded account is followed to the account it was folded into: the path is
 * read, then locked in one statement, then read again under the lock.
 * If a fold changed the path in between, the fence takes no further lock: it throws levels.owner_changed (409)
 * and the transaction that owns it rolls back, releasing what it holds, and starts again
 * (ownerTx). Locking the new owner on top of the old ones would take a lower id after a higher one, the order
 * erasure never uses, and could deadlock with it.
 * Returns { state: 'active', id } or { state } of 'missing', 'erased' or 'inactive' (banned, guest or a fold cycle).
 * `lock: false` is the same answer without locks (a dry run), re-read up to three times. The caller owns the
 * transaction. */
async function fence(db, userId, { lock = true } = {}) {
    const start = Number(userId);
    if (!Number.isSafeInteger(start) || start <= 0) return { state: 'missing' };
    for (let attempt = 0; attempt < (lock ? 1 : 3); attempt++) {
        const path = []; let missing = null;
        for (let id = start; !path.includes(id);) {
            const row = await db.prepare('SELECT id, merged_into FROM users WHERE id = ?').get(id);
            if (!row) { missing = id; break; }
            path.push(id);
            if (row.merged_into == null) break;
            id = Number(row.merged_into);
        }
        if (!path.length) return { state: 'missing' };
        const ids = [...path].sort((a, b) => a - b);
        const rows = await db.prepare(`SELECT id, merged_into, deleted_at, is_banned, is_anon FROM users
            WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id${lock ? ' FOR SHARE' : ''}`).all(...ids);
        const byId = new Map(rows.map(r => [Number(r.id), r]));
        const chain = [];
        let at = byId.get(start); let moved = false; let state = null;
        while (at) {
            if (chain.includes(at)) { state = 'inactive'; break; }
            chain.push(at);
            if (at.merged_into == null) break;
            const next = Number(at.merged_into);
            if (next === missing) { state = 'missing'; break; }
            at = byId.get(next);
            if (!at) moved = true;
        }
        // Under the lock the path must be the one that was read: the same accounts, in the same order.
        if (moved || !chain.length || (!state && (chain.length !== path.length || chain.some((u, i) => Number(u.id) !== path[i])))) continue;
        if (chain.some(u => u.deleted_at)) return { state: 'erased' };
        if (state) return { state };
        const owner = chain[chain.length - 1];
        if (Number(owner.is_banned) || Number(owner.is_anon)) return { state: 'inactive' };
        return { state: 'active', id: Number(owner.id) };
    }
    const e = new Error('levels.owner_changed'); e.status = 409; e.code = 'levels.owner_changed';
    throw e;
}
/** Run fn as a transaction that the owner fence may restart: on levels.owner_changed it rolls back (dropping every
 * lock it took) and runs again from the start, up to three times. Inside a running transaction it cannot release
 * that transaction's locks, so it does not retry: the error goes to the code that owns the outer transaction. */
async function ownerTx(db, fn, { attempts = 3 } = {}) {
    if (db.inTransaction?.()) return db.tx(fn);
    for (let attempt = 1; ; attempt++) {
        try { return await db.tx(fn); }
        catch (e) { if (e?.code !== 'levels.owner_changed' || attempt >= attempts) throw e; }
    }
}
function fail(status, code) { const e = new Error(code); e.status = status; e.code = code; throw e; }
async function total(db, userId) {
    const row = await db.prepare('SELECT xp, level, leaderboard FROM person_levels WHERE user_id = ?').get(userId);
    const xp = Number(row?.xp || 0);
    return { xp, ...levelOf(xp) };
}
/** Caller owns the transaction. `user_id` may be a folded account: the progress goes to its owner. The service quota and person rows serialize concurrent awards. */
async function append(db, { user_id, service, reason, amount, idempotency_key, at, backfill = false }) {
    if (!reasons[reason] || !Number.isSafeInteger(amount) || amount < 1 || amount > (backfill ? 1000000000000 : PERSON_DAILY)) fail(400, 'levels.invalid_award');
    if (typeof idempotency_key !== 'string' || !idempotency_key.length || idempotency_key.length > 200) fail(400, 'levels.invalid_key');
    const owner = await fence(db, user_id);
    if (owner.state !== 'active') fail(404, 'levels.person_not_found');
    user_id = owner.id;
    const duplicate = await db.prepare('SELECT 1 FROM experience_events WHERE service = ? AND idempotency_key = ?').get(service, idempotency_key);
    if (duplicate) fail(409, 'levels.duplicate');
    if (!backfill) {
        const quota = await db.prepare(`INSERT INTO experience_service_days(service, day, amount) VALUES (?, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date, ?)
            ON CONFLICT(service, day) DO UPDATE SET amount = experience_service_days.amount + EXCLUDED.amount
            WHERE experience_service_days.amount + EXCLUDED.amount <= ? RETURNING amount`).get(service, amount, SERVICE_DAILY);
        if (!quota) fail(429, 'levels.service_daily_limit');
    }
    await db.prepare('INSERT INTO person_levels(user_id) VALUES (?) ON CONFLICT DO NOTHING').run(user_id);
    const current = await db.prepare('SELECT xp FROM person_levels WHERE user_id = ? FOR UPDATE').get(user_id);
    if (!backfill) {
        const today = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS amount FROM experience_events WHERE user_id = ? AND earned_at >= date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'").get(user_id);
        if (Number(today.amount) + amount > PERSON_DAILY) fail(429, 'levels.person_daily_limit');
    }
    const xp = Number(current.xp) + amount;
    if (xp > 1000000000000) fail(429, 'levels.total_limit');
    const added = await db.prepare(`INSERT INTO experience_events(user_id, service, reason, amount, idempotency_key, earned_at)
        VALUES (?, ?, ?, ?, ?, COALESCE(?::timestamptz, CURRENT_TIMESTAMP)) ON CONFLICT DO NOTHING RETURNING id`).get(user_id, service, reason, amount, idempotency_key, at || null);
    if (!added) fail(409, 'levels.duplicate');
    await db.prepare('UPDATE person_levels SET xp = ?, level = ? WHERE user_id = ?').run(xp, levelOf(xp).level, user_id);
    return { user_id, xp, ...levelOf(xp) };
}
async function award(db, service, body) {
    if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(body.subject || '')) fail(400, 'levels.invalid_subject');
    if (typeof body.idempotency_key !== 'string' || body.idempotency_key.length > 160) fail(400, 'levels.invalid_key');
    const user = await db.prepare('SELECT id FROM users WHERE subject_id = ?').get(body.subject);
    if (!user) fail(404, 'levels.person_not_found');
    // An alias subject (a folded account) earns for the account it was folded into, as the backfill does.
    // A fold that moves the owner while this waits restarts the whole transaction (ownerTx), never locks a second owner.
    const added = await ownerTx(db, () => append(db, { user_id: user.id, service, reason: body.reason, amount: body.amount, idempotency_key: body.idempotency_key }));
    return person(db, added.user_id);
}
async function person(db, userId) {
    const progress = await total(db, userId);
    // The board's own all-time rank: the same people (live, with a subject, on the board, test accounts left out
    // except the person themself), so the rank here is the one the board shows.
    const rank = await db.prepare(`WITH ranked AS (SELECT u.id, ROW_NUMBER() OVER (ORDER BY COALESCE(l.xp, 0) DESC, u.id) AS rank
        FROM users u LEFT JOIN person_levels l ON l.user_id = u.id WHERE ${ACTIVE} AND u.subject_id IS NOT NULL AND COALESCE(l.leaderboard, true)
          AND (COALESCE(u.is_test, 0) = 0 OR u.id = ?)) SELECT rank FROM ranked WHERE id = ?`).get(userId, userId);
    const recent = await db.prepare('SELECT reason, amount, earned_at FROM experience_events WHERE user_id = ? ORDER BY earned_at DESC, id DESC LIMIT 5').all(userId);
    return { ...progress, rank: rank ? Number(rank.rank) : null, recent: recent.map(e => ({ name: reasonName(e.reason), amount: Number(e.amount), at: new Date(e.earned_at).toISOString() })) };
}
async function byUsername(db, username) {
    const user = await db.prepare(`SELECT u.id FROM users u WHERE LOWER(u.username) = LOWER(?) AND ${ACTIVE}`).get(username);
    if (!user) fail(404, 'levels.person_not_found');
    return person(db, user.id);
}
async function batch(db, subjects) {
    if (!Array.isArray(subjects) || subjects.length > 100 || subjects.some(s => !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(s))) fail(400, 'levels.invalid_batch');
    if (!subjects.length) return { levels: {} };
    const rows = await db.prepare(`SELECT u.subject_id, COALESCE(l.level, 1) AS level FROM users u LEFT JOIN person_levels l ON l.user_id = u.id WHERE ${ACTIVE} AND u.subject_id IN (${subjects.map(() => '?').join(',')})`).all(...subjects);
    return { levels: Object.fromEntries(rows.map(r => [r.subject_id, r.level])) };
}
async function board(db, userId) {
    async function period(weekly) {
        const score = weekly ? 'COALESCE(w.xp, 0)' : 'COALESCE(l.xp, 0)';
        const rows = await db.prepare(`WITH ranked AS (
            SELECT u.id, u.subject_id AS subject, u.username, u.display_name, COALESCE(l.level, 1) AS level, ${score} AS xp,
            ROW_NUMBER() OVER (ORDER BY ${score} DESC, u.id) AS rank
            FROM users u LEFT JOIN person_levels l ON l.user_id = u.id
            ${weekly ? "LEFT JOIN (SELECT user_id, SUM(amount) AS xp FROM experience_events WHERE earned_at >= date_trunc('week', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' GROUP BY user_id) w ON w.user_id = u.id" : ''}
            WHERE ${ACTIVE} AND u.subject_id IS NOT NULL AND COALESCE(l.leaderboard, true)
              AND (COALESCE(u.is_test, 0) = 0 OR u.id = ?)
        ) SELECT * FROM ranked WHERE rank <= 50 OR ABS(rank - (SELECT rank FROM ranked WHERE id = ?)) <= 5 ORDER BY rank`).all(userId || 0, userId || 0);
        const me = rows.find(r => Number(r.id) === Number(userId));
        const clean = r => ({ subject: r.subject, username: r.username, display_name: r.display_name || r.username, level: Number(r.level), xp: Number(r.xp), rank: Number(r.rank) });
        return { top: rows.filter(r => Number(r.rank) <= 50).map(clean), me: me ? clean(me) : null, around: me ? rows.filter(r => Math.abs(Number(r.rank) - Number(me.rank)) <= 5).map(clean) : [] };
    }
    return { all_time: await period(false), week: await period(true) };
}
module.exports = { fence, ownerTx, fail, total, append, award, person, byUsername, batch, board, ACTIVE, PERSON_DAILY, SERVICE_DAILY };
