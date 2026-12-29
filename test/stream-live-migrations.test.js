'use strict';
// The stream-live resume proof and serialization migrations reach a database already migrated by current main:
// they sit after every migration main has applied, so the SDK runner never refuses them as older or collides with
// a main migration number. They then apply once, are idempotent and create the tables/column they name.
//   node --import ./test/helpers/pg-preload.mjs test/stream-live-migrations.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const quiet = { log() {}, warn() {}, error() {} };

(async () => {
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-stream-live-migrations-'));
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_.*\.sql$/.test(f));
    const OURS = ['0130_stream_live_resume_proof.sql', '0131_stream_live_serialize.sql'];
    assert.ok(OURS.every((f) => files.includes(f)), 'our two migrations are named');
    // Migrations numbered after ours (added by later changes) are not part of the ledger this test simulates.
    const num = (f) => Number(f.slice(0, f.indexOf('_')));
    assert.strictEqual(new Set(files.map(num)).size, files.length, 'no two migrations share a number');
    const lastOurs = Math.max(...OURS.map(num));
    const mainFiles = files.filter((f) => !OURS.includes(f) && num(f) < lastOurs);
    const mainMax = Math.max(...mainFiles.map(num));
    assert.ok(mainMax < Number(OURS[0].slice(0, 4)), 'our migrations take free slots after main');
    const later = files.filter((f) => !OURS.includes(f) && num(f) > lastOurs).sort();
    for (const f of mainFiles) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));

    const t = await createTestDb({ migrations: before, store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: quiet });
    const asOwner = async (fn) => {
        if (!t.directUrl) return fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: quiet });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    try {
        const latest = await t.db.prepare('SELECT id FROM ov_migrations ORDER BY id DESC LIMIT 1').get();
        assert.strictEqual(Number(latest.id), mainMax, 'the simulated ledger is current main');
        const hasTable = async (name) => !!await t.db.prepare("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?").get(name);
        assert.strictEqual(await hasTable('stream_live_ends'), false);
        assert.strictEqual(await hasTable('stream_live_locks'), false);

        const dry = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet, dryRun: true }));
        assert.deepStrictEqual(dry.applied, []);
        const ours = (list) => list.filter((m) => Number(m.id) <= lastOurs).map((m) => [m.id, m.name, m.phase]);
        assert.deepStrictEqual(ours(dry.pending), [
            ['0130', 'stream_live_resume_proof', 'expand'],
            ['0131', 'stream_live_serialize', 'expand'],
        ], 'the two new migrations are pending after the current-main ledger, never refused as older');
        const first = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }));
        assert.deepStrictEqual(ours(first.applied), [
            ['0130', 'stream_live_resume_proof', 'expand'],
            ['0131', 'stream_live_serialize', 'expand'],
        ]);
        assert.deepStrictEqual(first.applied.filter((m) => Number(m.id) > lastOurs).map((m) => `${m.id}_${m.name}.sql`), later, 'a later migration runs after them');
        assert.strictEqual(await hasTable('stream_live_ends'), true);
        assert.strictEqual(await hasTable('stream_live_locks'), true);
        const col = await t.db.prepare("SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'stream_live_announcements' AND column_name = 'broadcast_id'").get();
        assert.ok(col, 'stream_live_announcements gains broadcast_id');
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }))).applied, [], 'already applied');
        console.log('stream-live migrations: 0130/0131 upgrade a current-main ledger without being refused');
    } finally {
        await t.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
