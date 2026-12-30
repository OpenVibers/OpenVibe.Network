'use strict';
// The egress assignment migration (Network#1572) reaches databases that are already migrated: production and every
// long-lived database have applied every migration main had when it was numbered (up to 0180_history_ai_pending).
// The SDK runner refuses two files with one number ("two migrations numbered …") and a file numbered below an applied
// one ("… is older than applied migration …"); either way Network does not boot. So it takes a number after all of
// those, applies once on top of that ledger, and adds the columns and the table it names. A fresh database (CI's)
// never shows the second refusal.
//   ov test test/link-egress-migration.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const quiet = { log() {}, warn() {}, error() {} };
const OURS = 'link_egress_assign_gen';
// The last migration main had when this one was numbered: every database that runs a release has applied it.
const RELEASED_UP_TO = 180;
const num = (f) => Number(f.slice(0, f.indexOf('_')));
const nameOf = (f) => f.slice(f.indexOf('_') + 1, -'.sql'.length);

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_.*\.sql$/.test(f)).sort();
    const ours = files.filter((f) => nameOf(f) === OURS);
    assert.strictEqual(ours.length, 1, 'one link_egress_assign_gen migration');
    const [mine] = ours;
    const numbers = files.map((f) => f.slice(0, f.indexOf('_')));
    assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number');
    const released = files.filter((f) => f !== mine && num(f) <= RELEASED_UP_TO);
    const later = files.filter((f) => f !== mine && num(f) > RELEASED_UP_TO).filter((f) => num(f) > num(mine)).map(nameOf);
    const releasedMax = Math.max(...released.map(num));
    assert.strictEqual(releasedMax, RELEASED_UP_TO, 'the released ledger ends where main did');

    // A database the release without this migration made, then this release's migrations on it.
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-link-egress-migration-'));
    for (const f of released) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const t = await createTestDb({ migrations: before, store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: quiet });
    const asOwner = async (fn) => {
        if (!t.directUrl) return fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: quiet });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    const columns = async (table) => (await t.db.prepare("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? ORDER BY column_name").all(table))
        .map((r) => r.column_name);
    try {
        const latest = await t.db.prepare('SELECT id FROM ov_migrations ORDER BY id DESC LIMIT 1').get();
        assert.strictEqual(Number(latest.id), releasedMax, 'the simulated ledger is the release without it');
        // A session the running release made has no assign_gen yet; it keeps working with generation 0.
        await t.db.prepare(`INSERT INTO link_egress_sessions(session_id,owner_subject,machine,desk,node_id,credential_hash,expires_at)
            VALUES ('ses_before','usr_before','machine','desk',NULL,'hash',1)`).run();
        const first = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }));
        assert.deepStrictEqual(first.held, []);
        assert.deepStrictEqual(first.applied.map((m) => m.name), [OURS, ...later], 'it applies on top of the released ledger');
        assert.ok((await columns('link_egress_sessions')).includes('assign_gen'), 'link_egress_sessions has assign_gen');
        assert.ok((await columns('link_egress_route_sessions')).includes('assign_gen'), 'link_egress_route_sessions has assign_gen');
        assert.deepStrictEqual(await columns('link_egress_meta'), ['k', 'v'], 'link_egress_meta exists with its columns');
        assert.strictEqual(Number((await t.db.prepare("SELECT assign_gen FROM link_egress_sessions WHERE session_id = 'ses_before'").get()).assign_gen), 0,
            'a session from before the migration starts at generation 0');
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }))).applied, [], 'already applied');
        console.log(`link egress migration: ${mine} upgrades the released ledger (last ${releasedMax}) without being refused`);
    } finally {
        await t.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
