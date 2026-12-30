'use strict';
// The email delivery outcome migration (plan card 78, OPS-05) reaches a database already migrated by current main.
// Production Network has applied every main migration through 0180 (history_ai_pending). The SDK runner refuses a
// directory where two files share a number ("two migrations numbered 0132": main has 0132_today_event_states.sql)
// and any unapplied migration numbered below an applied one ("older than applied migration"), and
// server/db/database.js then stops Network booting. So this migration must take a free number after that ledger,
// apply once, add its columns and its waiting-reports table, and be a no-op on the next boot. The simulated ledger is
// every migration numbered below this one, so a later migration anyone adds does not change it.
//   node --import ./test/helpers/pg-preload.mjs test/email-delivery-outcome-migration.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
// The last migration current main has applied in production when this one ships.
const MAIN_APPLIED_THROUGH = 180;
const quiet = { log() {}, warn() {}, error() {} };

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_.*\.sql$/.test(f));
    const num = (f) => Number(f.slice(0, f.indexOf('_')));
    const ours = files.filter((f) => /^\d{4,}_email_delivery_outcome\.sql$/.test(f));
    assert.strictEqual(ours.length, 1, 'one email_delivery_outcome migration');
    const OURS = ours[0];
    const id = OURS.slice(0, OURS.indexOf('_'));
    assert.deepStrictEqual(files.filter((f) => num(f) === num(OURS)), [OURS], `${id} is not shared with another migration`);
    assert.ok(num(OURS) > MAIN_APPLIED_THROUGH, `${OURS} is numbered after main's applied ${MAIN_APPLIED_THROUGH}`);

    // The ledger production holds before this one ships: every migration numbered below it.
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-email-delivery-outcome-migration-'));
    const mainFiles = files.filter((f) => num(f) < num(OURS));
    const below = Math.max(...mainFiles.map(num));
    for (const f of mainFiles) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));

    const t = await createTestDb({ migrations: before, store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: quiet });
    const asOwner = async (fn) => {
        if (!t.directUrl) return fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: quiet });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    try {
        const latest = await t.db.prepare('SELECT id FROM ov_migrations ORDER BY id DESC LIMIT 1').get();
        assert.strictEqual(Number(latest.id), below, 'the simulated ledger is every migration below this one');
        assert.ok(below >= MAIN_APPLIED_THROUGH, 'the simulated ledger includes current main');
        const columns = async () => (await t.db.prepare(`SELECT column_name FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'email_delivery_log'
              AND column_name IN ('provider_id', 'outcome', 'outcome_at', 'outcome_reason', 'outcome_received_at')
            ORDER BY column_name`).all()).map((r) => r.column_name);
        const hasReports = async () => !!await t.db.prepare("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'email_provider_reports'").get();
        assert.deepStrictEqual(await columns(), [], 'main has no outcome columns yet');
        assert.strictEqual(await hasReports(), false);

        const mine = (list) => list.filter((m) => m.id === id).map((m) => [m.id, m.name, m.phase]);
        const dry = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet, dryRun: true }));
        assert.deepStrictEqual(dry.applied, []);
        assert.deepStrictEqual(mine(dry.pending), [[id, 'email_delivery_outcome', 'expand']], 'pending after the current-main ledger, never refused as older');
        const first = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }));
        assert.deepStrictEqual(mine(first.applied), [[id, 'email_delivery_outcome', 'expand']]);
        assert.deepStrictEqual(await columns(), ['outcome', 'outcome_at', 'outcome_reason', 'outcome_received_at', 'provider_id'], 'the outcome columns are created');
        assert.strictEqual(await hasReports(), true, 'the waiting-reports table is created');
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }))).applied, [], 'already applied');
        console.log(`email delivery outcome migration: ${OURS} upgrades a current-main ledger without being refused`);
    } finally {
        await t.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
