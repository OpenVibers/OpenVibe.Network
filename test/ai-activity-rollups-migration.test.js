'use strict';
// The ai_activity_rollups migration reaches a database already migrated by current main. Production Network has
// applied every main migration through 0155 (link_send_withdraw); the SDK runner refuses any unapplied migration
// numbered below an applied one ("older than applied migration") and a directory where two files share a number,
// and server/db/database.js then stops Network booting. So the rollups migration must take a free number after that
// ledger, apply once, create its table with the bigint sum column, and be a no-op on the next boot. The simulated
// ledger is every migration numbered below this one, so a later migration anyone adds does not change it.
//   node --import ./test/helpers/pg-preload.mjs test/ai-activity-rollups-migration.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
// The last migration current main has applied in production when this one ships.
const MAIN_APPLIED_THROUGH = 155;
const quiet = { log() {}, warn() {}, error() {} };

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_.*\.sql$/.test(f));
    const num = (f) => Number(f.slice(0, f.indexOf('_')));
    const ours = files.filter((f) => /^\d{4,}_ai_activity_rollups\.sql$/.test(f));
    assert.strictEqual(ours.length, 1, 'one ai_activity_rollups migration');
    const OURS = ours[0];
    const id = OURS.slice(0, OURS.indexOf('_'));
    assert.deepStrictEqual(files.filter((f) => num(f) === num(OURS)), [OURS], `${id} is not shared with another migration`);

    assert.ok(num(OURS) > MAIN_APPLIED_THROUGH, `${OURS} is numbered after main's applied ${MAIN_APPLIED_THROUGH}`);

    // The ledger production holds before this one ships: every migration numbered below it.
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-activity-rollups-migration-'));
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
        const hasTable = async () => !!await t.db.prepare("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'ai_activity_rollups'").get();
        assert.strictEqual(await hasTable(), false);

        const mine = (list) => list.filter((m) => m.id === id).map((m) => [m.id, m.name, m.phase]);
        const dry = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet, dryRun: true }));
        assert.deepStrictEqual(dry.applied, []);
        assert.deepStrictEqual(mine(dry.pending), [[id, 'ai_activity_rollups', 'expand']], 'pending after the current-main ledger, never refused as older');
        const first = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }));
        assert.deepStrictEqual(mine(first.applied), [[id, 'ai_activity_rollups', 'expand']]);
        assert.strictEqual(await hasTable(), true);
        const col = await t.db.prepare("SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'ai_activity_rollups' AND column_name = 'actions'").get();
        assert.strictEqual(col && col.data_type, 'bigint', 'actions sums past int4');
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }))).applied, [], 'already applied');
        console.log(`ai-activity rollups migration: ${OURS} upgrades a current-main ledger without being refused`);
    } finally {
        await t.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
