'use strict';
// The term mentions table (migrations/0137_term_mentions.sql) reaches a database that production already migrated.
// Review of b308922a: the file was numbered 0111, below 0127-0129 already on main, and the openvibe-sdk/db runner
// refuses a pending file numbered below an applied one ("0111 is older than applied migration 0129"), so the issuer
// would not boot after deploy. This test migrates a database with every other migration first (what production ran
// before this release), then runs the real directory: the term mentions migration must apply on top, once, and the
// statements server/terms runs must work on the result.
//   node test/term-mentions-migration.test.js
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
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    const mine = files.filter((f) => /^\d{4}_term_mentions\.sql$/.test(f));
    assert.strictEqual(mine.length, 1, 'one term mentions migration');
    const others = files.filter((f) => f !== mine[0]);
    // It is numbered after every other migration, so a database that applied them all can still take it.
    assert.ok(mine[0] > others[others.length - 1], `${mine[0]} sorts after ${others[others.length - 1]}`);
    assert.strictEqual(new Set(files.map((f) => f.slice(0, 4))).size, files.length, 'every migration number is unique');

    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-term-mentions-'));
    for (const f of others) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const t = await createTestDb({ migrations: before, store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: quiet });
    // Schema changes run as the owner (DATABASE_DIRECT_URL), as server/db/database.js does; PGlite has one role.
    const asOwner = async (fn) => {
        if (!t.directUrl) return fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: quiet });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    try {
        const last = others[others.length - 1].slice(0, 4);
        assert.strictEqual((await t.db.prepare('SELECT id FROM ov_migrations ORDER BY id').all()).pop().id, last);

        const first = await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }));
        assert.deepStrictEqual(first.applied.map((m) => [m.id, m.name, m.phase]), [[mine[0].slice(0, 4), 'term_mentions', 'expand']]);
        assert.deepStrictEqual(first.held, []);
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: MIGRATIONS, log: quiet }))).applied, [], 'already applied');

        // The module's own statements on the migrated table: record, re-record (one row per term and page), read back.
        const terms = T.createTerms({ db: t.db, sites: [{ id: 'live', name: 'Live', host: 'openvibe.live', status: 'open' }], log: quiet });
        await terms.refresh();
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.wiki/Streaming', site: 'wiki', title: 'Streaming' }]), { ok: true, recorded: 1 });
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.wiki/Streaming', site: 'wiki', title: 'Streaming, again' }]), { ok: true, recorded: 1 });
        const links = await terms.backlinks('connect');
        assert.deepStrictEqual(links.map((l) => [l.url, l.site, l.title]), [['https://openvibe.wiki/Streaming', 'wiki', 'Streaming, again']]);
        assert.ok(links[0].seen_at);
        console.log('term-mentions-migration: ok');
    } finally {
        await t.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
