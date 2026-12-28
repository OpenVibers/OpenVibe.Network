'use strict';
// The sign-in provider health migration (plan new 31, #1604) reaches a database that is already migrated: production
// and every long-lived database have applied every migration main had when it was numbered (up to
// 0148_feed_site_sweep). The SDK runner refuses a migration numbered below one already applied ("… is older than
// applied migration …"), and Network then does not boot. So it takes a number after all of those, applies once on
// top of that ledger, and creates the table it names. A fresh database (CI's) never shows the refusal.
//   node --import ./test/helpers/pg-preload.mjs test/signin-provider-health-migration.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const quiet = { log() {}, warn() {}, error() {} };
const OURS = 'signin_provider_health';
// The last migration main had when this one was numbered: every database that runs a release has applied it.
const RELEASED_UP_TO = 148;
const num = (f) => Number(f.slice(0, f.indexOf('_')));
const nameOf = (f) => f.slice(f.indexOf('_') + 1, -'.sql'.length);

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_.*\.sql$/.test(f)).sort();
    const ours = files.filter((f) => nameOf(f) === OURS);
    assert.strictEqual(ours.length, 1, 'one signin_provider_health migration');
    const [mine] = ours;
    const numbers = files.map((f) => f.slice(0, f.indexOf('_')));
    assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number');
    const released = files.filter((f) => f !== mine && num(f) <= RELEASED_UP_TO);
    const later = files.filter((f) => f !== mine && num(f) > RELEASED_UP_TO).filter((f) => num(f) > num(mine)).map(nameOf);
    const releasedMax = Math.max(...released.map(num));
    assert.strictEqual(releasedMax, RELEASED_UP_TO, 'the released ledger ends where main did');

    // A database the release without this migration made, then this release's migrations on it.
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-signin-health-migration-'));
    for (const f of released) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const t = await createTestDb({ migrations: before, store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: quiet });
    const asOwner = async (fn) => {
        if (!t.directUrl) return fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: quiet });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    try {
        const latest = await t.db.prepare('SELECT id FROM ov_migrations ORDER BY id DESC LIMIT 1').get();
        assert.strictEqual(Number(latest.id), releasedMax, 'the simulated ledger is the release without it');
        const first = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }));
        assert.deepStrictEqual(first.held, []);
        assert.deepStrictEqual(first.applied.map((m) => m.name), [OURS, ...later], 'it applies on top of the released ledger');
        const columns = (await t.db.prepare("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'signin_provider_health' ORDER BY column_name").all())
            .map((r) => r.column_name);
        assert.deepStrictEqual(columns, ['checked_at', 'provider', 'reason', 'settings', 'since'], 'signin_provider_health exists with its columns');
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }))).applied, [], 'already applied');
        console.log(`signin provider health migration: ${mine} upgrades the released ledger (last ${releasedMax}) without being refused`);
    } finally {
        await t.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
