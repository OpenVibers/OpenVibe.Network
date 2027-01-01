'use strict';
// The layout part names migration reaches a database already migrated by current main.
// Main has applied every migration through 0202 (code_links). The SDK runner refuses any unapplied migration numbered
// below an applied one ("older than applied migration"), and server/db/database.js then stops Network booting; this
// migration was written as 0193, below main's 0195-0202. So it must take a free number after that ledger, apply once,
// add the part_names column with an empty default for the rows already there, and be a no-op on the next boot. The
// simulated ledger is every migration numbered below this one, so a later migration anyone adds does not change it.
//   node --import ./test/helpers/pg-preload.mjs test/layouts-part-names-migration.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
// The last migration current main had when this one was brought up to date with it.
const MAIN_APPLIED_THROUGH = 202;
const quiet = { log() {}, warn() {}, error() {} };

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_.*\.sql$/.test(f));
    const num = (f) => Number(f.slice(0, f.indexOf('_')));
    const ours = files.filter((f) => /^\d{4,}_layout_part_names\.sql$/.test(f));
    assert.strictEqual(ours.length, 1, 'one layout_part_names migration');
    const OURS = ours[0];
    const id = OURS.slice(0, OURS.indexOf('_'));
    assert.deepStrictEqual(files.filter((f) => num(f) === num(OURS)), [OURS], `${id} is not shared with another migration`);
    assert.ok(num(OURS) > MAIN_APPLIED_THROUGH, `${OURS} is numbered after main's applied ${MAIN_APPLIED_THROUGH}`);

    // The ledger a database holds before this one ships: every migration numbered below it.
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-layout-part-names-migration-'));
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
        const column = async () => t.db.prepare(`SELECT column_default, is_nullable FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'ui_layouts' AND column_name = 'part_names'`).get();
        assert.strictEqual(await column(), undefined, 'main has no part_names column yet');

        const mine = (list) => list.filter((m) => m.id === id).map((m) => [m.id, m.name, m.phase]);
        const dry = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet, dryRun: true }));
        assert.deepStrictEqual(dry.applied, []);
        assert.deepStrictEqual(mine(dry.pending), [[id, 'layout_part_names', 'expand']], 'pending after the current-main ledger, never refused as older');
        const first = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }));
        assert.deepStrictEqual(mine(first.applied), [[id, 'layout_part_names', 'expand']]);
        const col = await column();
        assert.ok(col, 'the part_names column is created');
        assert.strictEqual(col.is_nullable, 'NO');
        assert.match(String(col.column_default), /'\{\}'::jsonb/, 'rows already there get no names, never guessed ones');
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }))).applied, [], 'already applied');
        console.log(`layout part names migration: ${OURS} upgrades a current-main ledger without being refused`);
    } finally {
        await t.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
