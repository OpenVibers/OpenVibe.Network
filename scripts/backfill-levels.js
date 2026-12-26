#!/usr/bin/env node
'use strict';
// Run with the service environment. Default dry run; --apply explicitly writes through the same ledger.
const { earned } = require('../server/levels/coins');
const store = require('../server/levels/store');
async function backfill(db, { apply = false } = {}) {
    const counts = { scanned: 0, eligible: 0, existing: 0, refused: 0, skipped: 0, awarded: 0, xp: 0 };
    let after = 0;
    while (true) {
        const rows = await db.prepare(`SELECT c.id, c.user_id, c.app_id, c.delta, c.reason, c.idempotency_key, c.created_at
            FROM coin_transactions c JOIN users u ON u.id = c.user_id
            WHERE c.id > ? AND c.delta > 0 AND u.deleted_at IS NULL ORDER BY c.id LIMIT 500`).all(after);
        if (!rows.length) break;
        for (const row of rows) {
            after = Number(row.id); counts.scanned++;
            if (!earned(row)) continue;
            // Earn history follows an existing account merge, but never resurrects a deleted person. This read is
            // only the dry run's answer: the write resolves the owner again under the owner fence (store.fence).
            if ((await store.fence(db, row.user_id, { lock: false })).state !== 'active') continue;
            counts.eligible++;
            const key = `coin:${row.idempotency_key}`;
            if (await db.prepare("SELECT 1 FROM experience_events WHERE service = 'opencoins' AND idempotency_key = ?").get(key)) { counts.existing++; continue; }
            // A live earn whose experience a Levels limit refused (server/levels/coins.js) was decided then; counting it
            // here, with no daily cap, quota or award limit, would undo that limit.
            if (await db.prepare("SELECT 1 FROM experience_refusals WHERE service = 'opencoins' AND idempotency_key = ?").get(key)) { counts.refused++; continue; }
            counts.xp += Number(row.delta);
            if (apply) {
                // An erasure, a ban or a fold may land between that read and this write. The fence re-resolves a folded
                // owner and refuses a gone one; a refused row is skipped and the rest of the ledger still runs. A fold
                // that moves the owner while the write waits on its lock restarts the write transaction (ownerTx).
                try { await store.ownerTx(db, () => store.append(db, { user_id: row.user_id, service: 'opencoins', reason: 'quest.completed', amount: Number(row.delta), idempotency_key: key, at: new Date(row.created_at).toISOString(), backfill: true })); counts.awarded++; }
                catch (e) {
                    if (e.code === 'levels.duplicate') counts.existing++;
                    else if (e.code === 'levels.person_not_found' || e.code === 'levels.owner_changed') { counts.eligible--; counts.skipped++; counts.xp -= Number(row.delta); }
                    else throw e;
                }
            }
        }
    }
    return { mode: apply ? 'apply' : 'dry-run', ...counts };
}
if (require.main === module) {
    // No migrations or seed writes: production schema changes happen only at deploy.
    const { createDb } = require('openvibe-sdk/db');
    if (!process.env.DATABASE_URL) throw new Error('run with the service environment');
    const db = createDb({ url: process.env.DATABASE_URL, service: 'network-levels-backfill', max: 1 });
    backfill(db, { apply: process.argv.includes('--apply') }).then(result => console.log(JSON.stringify(result)))
        .catch(() => { console.error('experience backfill failed'); process.exitCode = 1; }).finally(() => db.close());
}
module.exports = { backfill };
