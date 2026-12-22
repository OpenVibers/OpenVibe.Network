'use strict';
/** Only proven earn sources; a positive delta also includes refunds, transfers and grants. */
function earned(row) {
    return Number(row.delta) > 0 && row.app_id === 'quest' && /^quest:[a-z0-9][a-z0-9-]*$/.test(row.reason || '')
        && typeof row.idempotency_key === 'string' && !row.idempotency_key.endsWith(':in');
}
/** Before the wallet row: users then wallets, the order account erasure locks them, so the two never deadlock.
 * The account the earn belongs to, locked: the canonical owner when user_id was folded into another account, so the
 * coins, the balance notice and the XP all land on that one owner. Null when the earn has no one to credit (erased,
 * missing, banned or a guest): the wallet refuses it whole. A plain credit (not a Quest earn) keeps its user_id. */
async function lockEarner(db, row) {
    if (!earned(row)) return Number(row.user_id);
    const owner = await require('./store').fence(db, row.user_id);
    return owner.state === 'active' ? owner.id : null;
}
/** `row.user_id` is the owner lockEarner returned, already locked in this transaction. */
async function onCredit(db, row) {
    if (!earned(row)) return;
    await require('./store').append(db, { user_id: row.user_id, service: 'opencoins', reason: 'quest.completed', amount: Number(row.delta), idempotency_key: `coin:${row.idempotency_key}` });
}
module.exports = { earned, lockEarner, onCredit };
