'use strict';

// ═══════════════════════════════════════════════════════════════
// openvibe.network — OpenCoins Wallet Core
// Atomic wallet operations backed by database transactions.
// user_id here is ALWAYS the Network (SSO) user id.
//
// Idempotency: every mutation carries an idempotency_key stored on
// its coin_transactions row, unique per app (UNIQUE(COALESCE(app_id, ''),
// idempotency_key), migration 0141). Replaying a key for the same app,
// person, amount and direction returns the original result without
// re-applying the mutation; the same key with any of those different is
// 409 idempotency_mismatch, with no balance. Balances only
// ever change through coin_transactions rows, so the balance right
// after transaction N equals SUM(delta) of the user's rows with
// id <= N — which is how replays reconstruct the original result.
// ═══════════════════════════════════════════════════════════════

const { ids, validate } = require('openvibe-contracts');
const eventRelay = require('../developer/event-relay');

class WalletError extends Error {
    constructor(status, body) {
        super(body.error || 'wallet_error');
        this.status = status;
        this.body = body;
    }
}

/**
 * Ask 273: one subject-visible network.balance.changed per person whose OpenCoins moved, enqueued
 * in the same transaction as the movement (relayed by server/developer/event-relay.js, at least
 * once), so an open page updates without a reload. Guests and accounts without a usr_ subject get
 * no event — Events could not address them. The payload is what the bar needs, never what it
 * shows: delta, balance, and the ledger's own reason.
 */
async function announceBalanceChange(db, { user_id, delta, balance, reason, app_id, ref }) {
    const u = await db.prepare('SELECT subject_id FROM users WHERE id = ?').get(user_id);
    const subjectId = u && u.subject_id;
    if (typeof subjectId !== 'string' || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subjectId)) return null;
    const ms = Date.now();
    const env = {
        event_id: ids.newId('event', ms), event_type: 'network.balance.changed', version: 1, source: 'network',
        actor: { type: 'service', id: 'network' }, timestamp: new Date(ms).toISOString(),
        visibility: 'subject', subject: { type: 'user', id: subjectId },
        payload: { currency: 'opencoins', delta, balance, reason: reason || null, app_id: app_id || null, ref: ref || null },
    };
    const v = validate('events.event-envelope@1', env);
    if (!v.valid) throw new Error(`coins: bad balance.changed envelope: ${v.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`);
    await eventRelay.writerFor(db).enqueue(env);
    return env;
}

function isPositiveInt(value) {
    return Number.isInteger(value) && value > 0;
}

async function assertUser(db, userId, label = 'user_id') {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) {
        throw new WalletError(400, { error: `invalid_${label}` });
    }
    const user = await db.prepare('SELECT id FROM users WHERE id = ?').get(id);
    if (!user) {
        throw new WalletError(404, { error: 'user_not_found', [label]: id });
    }
    return id;
}

async function getBalance(db, userId) {
    const row = await db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(userId);
    return row ? row.balance : 0;
}

async function balanceAfterTx(db, tx) {
    const row = await db.prepare(
        'SELECT COALESCE(SUM(delta), 0)::bigint AS bal FROM coin_transactions WHERE user_id = ? AND id <= ?'
    ).get(tx.user_id, tx.id);
    return row.bal;
}

/** The app a ledger row belongs to: a missing or empty app_id is the app '' (the index coalesces it the same way). */
function appOf(appId) {
    return appId == null || appId === '' ? '' : String(appId);
}

async function findByIdempotencyKey(db, appId, key) {
    if (!key) return null;
    return await db.prepare("SELECT * FROM coin_transactions WHERE COALESCE(app_id, '') = ? AND idempotency_key = ?").get(appOf(appId), key);
}

/**
 * Two requests with one key at once both find no row; the second's insert then waits on the first's and fails on the
 * per-app key index. Run it once more, from the start, so it is answered from the row that won (deduped, or 409
 * idempotency_mismatch) instead of a 500. Inside a caller's transaction the failed statement has spoiled that
 * transaction, so the error goes to the caller.
 */
async function onceMoreIfRaced(db, run) {
    try { return await run(); } catch (e) {
        const lost = e && e.code === '23505' && String(e.constraint || e.message || '').includes('coin_transactions_app_key');
        if (!lost || db.inTransaction?.()) throw e;
        return await run();
    }
}

/** The accounts a person's id leads to through folds (merged_into), the id itself first: where a Quest earn for
 * them may have landed (levels/coins.js lockEarner credits the account they were folded into). */
async function foldPath(db, userId) {
    const path = [];
    for (let id = Number(userId); Number.isSafeInteger(id) && id > 0 && !path.includes(id) && path.length < 32;) {
        path.push(id);
        const row = await db.prepare('SELECT merged_into FROM users WHERE id = ?').get(id);
        if (!row || row.merged_into == null) break;
        id = Number(row.merged_into);
    }
    return path;
}

/**
 * A stored row answers a request only when it is the same movement: the same app, the same signed amount and the
 * requested person (for a Quest earn, the account the person was folded into). Anything else reusing the key is
 * 409 idempotency_mismatch and shows no balance: not the other row's, not the requested person's.
 */
async function assertSameMovement(db, row, { user_id, app_id, delta }) {
    let same = appOf(row.app_id) === appOf(app_id) && Number(row.delta) === delta;
    if (same && Number(row.user_id) !== user_id) {
        same = delta > 0 && require('../levels/coins').earned(row) && (await foldPath(db, user_id)).includes(Number(row.user_id));
    }
    if (!same) throw new WalletError(409, { error: 'idempotency_mismatch', message: 'this idempotency_key was already used for a different movement' });
}

/**
 * Apply a signed delta to a user's wallet inside the caller's transaction.
 * Inserts the coin_transactions row and updates the wallets row.
 * Throws WalletError(409, insufficient_funds) on overdraft.
 * @returns {number} the new balance
 */
async function applyDelta(db, { user_id, app_id, delta, reason, ref, idempotency_key }) {
    await db.prepare('INSERT INTO wallets (user_id, balance) VALUES(?, 0) ON CONFLICT DO NOTHING').run(user_id);
    // The balance moves with one conditional UPDATE: of two concurrent spends of one wallet exactly one
    // succeeds even at the same starting balance (decision 1, plan T2). The WHERE keeps it from going
    // negative and RETURNING-less: the caller's transaction sees its own write below.
    const moved = (await db.prepare('UPDATE wallets SET balance = balance + ?, updated_at = ov_now() WHERE user_id = ? AND balance + ? >= 0').run(delta, user_id, delta)).changes;
    if (!moved) {
        throw new WalletError(409, { error: 'insufficient_funds', balance: await getBalance(db, user_id) });
    }
    await db.prepare(`
        INSERT INTO coin_transactions (user_id, app_id, delta, reason, ref, idempotency_key)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(user_id, appOf(app_id) || null, delta, reason || null, ref || null, idempotency_key || null);
    return await getBalance(db, user_id);
}

/**
 * Credit (sign=+1) or debit (sign=-1) a wallet. Atomic + idempotent.
 * @returns {{ balance: number, deduped: boolean }}
 */
async function creditOrDebit(db, sign, { user_id, app_id, amount, reason, ref, idempotency_key }) {
    if (!isPositiveInt(amount)) {
        throw new WalletError(400, { error: 'invalid_amount', message: 'amount must be a positive integer' });
    }
    if (!idempotency_key || typeof idempotency_key !== 'string') {
        throw new WalletError(400, { error: 'missing_idempotency_key' });
    }
    const uid = await assertUser(db, user_id);

    // A Quest earn locks its owner first (server/levels/store.js fence). If a fold moves that owner meanwhile, the
    // fence rolls this transaction back and ownerTx runs it again, so no second owner is locked on top of the first.
    return await onceMoreIfRaced(db, () => require('../levels/store').ownerTx(db, async () => {
        const existing = await findByIdempotencyKey(db, app_id, idempotency_key);
        if (existing) {
            await assertSameMovement(db, existing, { user_id: uid, app_id, delta: sign * amount });
            return { balance: await balanceAfterTx(db, existing), deduped: true };
        }
        // A Quest earn the Levels fence refuses (an erased, banned or guest account) is the contract's 404, not a 500.
        // An earn for a folded account belongs to the account it was folded into: the coins, the balance notice and
        // the XP all go to that one locked owner, never split between the old account and the surviving one.
        const owner = sign > 0 ? await require('../levels/coins').lockEarner(db, { user_id: uid, app_id, delta: amount, reason, idempotency_key }) : uid;
        if (owner == null) throw new WalletError(404, { error: 'user_not_found', user_id: uid });
        const balance = await applyDelta(db, {
            user_id: owner,
            app_id,
            delta: sign * amount,
            reason,
            ref,
            idempotency_key,
        });
        if (sign > 0) await require('../levels/coins').onCredit(db, { user_id: owner, app_id, delta: amount, reason, idempotency_key });
        await announceBalanceChange(db, { user_id: owner, delta: sign * amount, balance, reason, app_id, ref });
        return { balance, deduped: false };
    }));
}

async function credit(db, opts) {
    return await creditOrDebit(db, +1, opts);
}

async function debit(db, opts) {
    return await creditOrDebit(db, -1, opts);
}

/**
 * Atomic transfer between two Network users.
 * Stores two rows: the debit side carries the idempotency_key,
 * the credit side carries `${idempotency_key}:in`.
 * @returns {{ from_balance: number, to_balance: number, deduped: boolean }}
 */
async function transfer(db, { from_user_id, to_user_id, app_id, amount, reason, ref, idempotency_key }) {
    if (!isPositiveInt(amount)) {
        throw new WalletError(400, { error: 'invalid_amount', message: 'amount must be a positive integer' });
    }
    if (!idempotency_key || typeof idempotency_key !== 'string') {
        throw new WalletError(400, { error: 'missing_idempotency_key' });
    }
    const fromId = await assertUser(db, from_user_id, 'from_user_id');
    const toId = await assertUser(db, to_user_id, 'to_user_id');
    if (fromId === toId) {
        throw new WalletError(400, { error: 'invalid_transfer', message: 'from_user_id and to_user_id must differ' });
    }

    const inKey = `${idempotency_key}:in`;
    const run = db.txFn(async () => {
        const existingOut = await findByIdempotencyKey(db, app_id, idempotency_key);
        const existingIn = await findByIdempotencyKey(db, app_id, inKey);
        if (existingOut || existingIn) {
            // A transfer is its two rows: a retry answers only when both are there and both are this movement.
            if (!existingOut || !existingIn) throw new WalletError(409, { error: 'idempotency_mismatch', message: 'this idempotency_key was already used for a different movement' });
            await assertSameMovement(db, existingOut, { user_id: fromId, app_id, delta: -amount });
            await assertSameMovement(db, existingIn, { user_id: toId, app_id, delta: amount });
            return {
                from_balance: await balanceAfterTx(db, existingOut),
                to_balance: await balanceAfterTx(db, existingIn),
                deduped: true,
            };
        }
        const from_balance = await applyDelta(db, {
            user_id: fromId, app_id, delta: -amount, reason, ref, idempotency_key,
        });
        const to_balance = await applyDelta(db, {
            user_id: toId, app_id, delta: amount, reason, ref, idempotency_key: inKey,
        });
        await announceBalanceChange(db, { user_id: fromId, delta: -amount, balance: from_balance, reason, app_id, ref });
        await announceBalanceChange(db, { user_id: toId, delta: amount, balance: to_balance, reason, app_id, ref });
        return { from_balance, to_balance, deduped: false };
    });
    return await onceMoreIfRaced(db, run);
}

module.exports = {
    WalletError,
    getBalance,
    credit,
    debit,
    transfer,
};
