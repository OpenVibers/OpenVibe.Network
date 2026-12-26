'use strict';
// The term click counts (migrations/0162_term_clicks.sql) on a real database (review of b7e1ebdf, points 1 and 4).
//   1. The file was numbered 0112, below 0119-0129 that production already applied, and the openvibe-sdk/db runner
//      refuses a pending file numbered below an applied one ("0112 is older than applied migration 0129"), so the
//      boot after deploy would fail and roll back; main later took 0138 to 0161 (its 0141 is coin_keys_per_app, which
//      collided with this file's old 0141, and its 0156 is ai_activity_rollups, which collided with this file's old
//      0156), so the file is 0162. This migrates a database with every file numbered below this one, then adds the
//      click migration: it must apply on top, once. Files numbered above it are left out of both steps, so one
//      landing after this does not break the test.
//   2. The fake database in test/terms.test.js matches SQL by pattern, so the real statements never ran. Here
//      terms.click() and terms.clicks() run on PGlite: the upsert adds to one row per term per day, and the 30-day
//      window counts today and the 29 days behind it, nothing older.
//   node test/term-clicks-migration.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');
const T = require('../server/terms');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const quiet = { log() {}, warn() {}, error() {} };

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_.*\.sql$/.test(f)).sort();
    const mine = files.filter((f) => /^\d{4,}_term_clicks\.sql$/.test(f));
    assert.strictEqual(mine.length, 1, 'one term clicks migration');
    assert.strictEqual(new Set(files.map((f) => f.split('_')[0])).size, files.length, 'every migration number is unique');
    const number = mine[0].split('_')[0];
    // Only the files numbered below this one: production's ledger before it. A later migration stays out.
    const applied = files.filter((f) => f.split('_')[0] < number);
    assert.ok(applied.includes('0161_term_mentions_publication.sql'), 'this file is numbered after main\'s 0161');
    assert.ok(!files.some((f) => f !== mine[0] && f.split('_')[0] === number), 'no other migration uses this number');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-term-clicks-'));
    const before = path.join(tmp, 'before');
    const after = path.join(tmp, 'after');
    fs.mkdirSync(before);
    fs.mkdirSync(after);
    for (const f of applied) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    for (const f of [...applied, mine[0]]) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(after, f));
    const t = await createTestDb({ migrations: before, store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: quiet });
    // Schema changes run as the owner (DATABASE_DIRECT_URL), as server/db/database.js does; PGlite has one role.
    const asOwner = async (fn) => {
        if (!t.directUrl) return fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: quiet });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    try {
        const first = await asOwner((db) => db.migrate({ dir: after, log: quiet }));
        assert.deepStrictEqual(first.applied.map((m) => [m.id, m.name, m.phase]), [[mine[0].split('_')[0], 'term_clicks', 'expand']],
            'the click table applies on a database that already ran every migration below it');
        assert.deepStrictEqual(first.held, []);
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: after, log: quiet }))).applied, [], 'already applied');

        // The module's own statements on the migrated table, with its injected clock.
        let clock = Date.parse('2026-12-22T12:00:00Z');
        const terms = T.createTerms({ db: t.db, sites: [], now: () => clock, log: quiet });
        await terms.refresh();
        const at = (iso) => { clock = Date.parse(iso); };

        // The upsert: the first click inserts the day's row, the next ones add to it and return the committed count.
        assert.deepStrictEqual(await terms.click('connect'), { ok: true, term_id: 'connect', day: '2026-12-22', clicks: 1 });
        assert.deepStrictEqual(await terms.click('connect'), { ok: true, term_id: 'connect', day: '2026-12-22', clicks: 2 });
        assert.deepStrictEqual(await terms.click('no-such-term'), { ok: false }, 'an unknown term records nothing');
        assert.deepStrictEqual(await t.db.prepare("SELECT term_id, day::text AS day, clicks FROM term_clicks_daily ORDER BY term_id, day").all(),
            [{ term_id: 'connect', day: '2026-12-22', clicks: 2 }], 'one row per term per day, nothing about who clicked');

        // The 30-day window: today and the 29 days behind it count, the 30th day back and later days do not.
        for (const [iso, n] of [['2026-11-22T08:00:00Z', 100], ['2026-11-23T08:00:00Z', 3], ['2026-12-17T08:00:00Z', 7], ['2026-12-23T08:00:00Z', 50]]) {
            at(iso);
            for (let i = 0; i < n; i++) await terms.click('connect');
        }
        at('2026-12-22T23:59:00Z');
        assert.deepStrictEqual(await terms.clicks('connect'), { today: 2, last_30d: 12 }, '11-23 (29 days back) counts; 11-22 and 12-23 do not');
        assert.deepStrictEqual(await terms.clicks('whip'), { today: 0, last_30d: 0 }, 'a term never clicked reads zero');
        at('2026-12-23T00:00:00Z');
        assert.deepStrictEqual(await terms.clicks('connect'), { today: 50, last_30d: 59 }, 'the window moves with the day: 11-23 is now 30 days back');
        console.log('term-clicks-migration: ok');
    } finally {
        await t.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
