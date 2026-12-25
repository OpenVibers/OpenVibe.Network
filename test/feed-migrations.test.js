'use strict';
// The feed migrations of plan 30 W3-FEED-02 (#1595) reach a database the current release already migrated: they take
// numbers no other migration has and sit after every migration main has applied, so the SDK runner neither refuses to
// boot ("two migrations numbered …", "… is older than applied migration …") nor skips them. They then apply once and
// create the columns and table they name.
//   node --import ./test/helpers/pg-preload.mjs test/feed-migrations.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const quiet = { log() {}, warn() {}, error() {} };
const OURS = ['feed_content_at', 'feed_field_clocks', 'feed_wiki_one_row', 'feed_withdrawals'];
// Unreleased migrations numbered after these (topic feed alerts, #1555): neither in the released ledger nor before ours.
const LATER = ['topic_follows', 'topic_alert_sent', 'topic_alert_items', 'topic_alert_retention'];
const num = (f) => Number(f.slice(0, f.indexOf('_')));
const nameOf = (f) => f.slice(f.indexOf('_') + 1, -'.sql'.length);

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_.*\.sql$/.test(f)).sort();
    const ours = files.filter((f) => OURS.includes(nameOf(f)));
    assert.deepStrictEqual(ours.map(nameOf), OURS, 'the four feed migrations are there, in this order');
    const numbers = files.map((f) => f.slice(0, f.indexOf('_')));
    assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number');
    const later = files.filter((f) => LATER.includes(nameOf(f)));
    assert.ok(later.every((f) => ours.every((o) => num(f) > num(o))), 'the later unreleased migrations come after the feed ones');
    const released = files.filter((f) => !ours.includes(f) && !later.includes(f));
    const releasedMax = Math.max(...released.map(num));
    assert.ok(ours.every((f) => num(f) > releasedMax), `the feed migrations come after every released one (last: ${releasedMax})`);

    // A database the release without these migrations made, then this release's migrations on it.
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-feed-migrations-'));
    for (const f of released) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const t = await createTestDb({ migrations: before, store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: quiet });
    const asOwner = async (fn) => {
        if (!t.directUrl) return fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: quiet });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    try {
        const latest = await t.db.prepare('SELECT id FROM ov_migrations ORDER BY id DESC LIMIT 1').get();
        assert.strictEqual(Number(latest.id), releasedMax, 'the simulated ledger is the release without them');
        const first = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }));
        assert.deepStrictEqual(first.held, []);
        assert.deepStrictEqual(first.applied.map((m) => m.name), [...OURS, ...later.map(nameOf)], 'the four apply on top of the released ledger, in order (then the later ones)');
        const column = async (c) => !!await t.db.prepare("SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'feed_items' AND column_name = ?").get(c);
        for (const c of ['content_at', 'title_at', 'text_at']) assert.ok(await column(c), `feed_items gains ${c}`);
        assert.ok(await t.db.prepare("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'feed_withdrawals'").get(), 'feed_withdrawals exists');
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }))).applied, [], 'already applied');
        console.log(`feed migrations: ${ours.join(', ')} upgrade the released ledger (last ${releasedMax}) without being refused`);
    } finally {
        await t.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
