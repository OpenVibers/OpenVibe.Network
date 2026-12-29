'use strict';
// migrations/0166_profile_pictures_on_pics.sql on a database that production already migrated.
//
// Review of 8d94a093, point 2: the file was numbered 0164, beside main's 0164_online_listed.sql, and the openvibe-sdk/db
// runner refuses two migrations with one number, so the merged tree did not migrate or boot. This test migrates a
// database with the ledger production has before this change (every file numbered below 0166, main's last being 0165),
// writes the feed rows that release left, then runs the real directory plus a later migration: 0166 applies on top,
// once, and a later valid migration does not break the test (the ledger is pinned by number, not "every file but mine").
//
// Review of 8d94a093, point 4: the reads leave a test account (users.is_test) out, but the migration's cleanup and its
// trigger did not, so clearing the flag brought back a picture the account never published again. Now the cleanup drops
// a test account's avatar rows and the trigger withdraws them when the flag is set.
//   node test/profile-pictures-migration.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');
const { upsertItem } = require('../server/feed/store');
const pictures = require('../server/profile/pictures');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const quiet = { log() {}, warn() {}, error() {} };
const FIRST = '0166';           // this change's migration
const MAIN_LAST = '0165';       // main's last migration below it (0165_wiki_feed_reconciliation.sql): production's ledger before it

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    assert.strictEqual(new Set(files.map((f) => f.slice(0, 4))).size, files.length, 'every migration number is unique');
    assert.ok(files.includes('0166_profile_pictures_on_pics.sql'));
    assert.deepStrictEqual(files.filter((f) => f.slice(0, 4) === '0165'), ['0165_wiki_feed_reconciliation.sql'], 'this change does not reuse main\'s 0164');
    const before = files.filter((f) => f.slice(0, 4) < FIRST);
    assert.strictEqual(before[before.length - 1].slice(0, 4), MAIN_LAST, 'the fixture is the ledger production had before this change');

    const dir = (list, extra = {}) => {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-profile-pictures-'));
        for (const f of list) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(d, f));
        for (const [f, sql] of Object.entries(extra)) fs.writeFileSync(path.join(d, f), sql);
        return d;
    };
    const t = await createTestDb({ migrations: dir(before), store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: quiet });
    // Schema changes run as the owner (DATABASE_DIRECT_URL), as server/db/database.js does; PGlite has one role.
    const asOwner = async (fn) => {
        if (!t.directUrl) return fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: quiet });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    const db = t.db;
    let server = null;
    try {
        assert.strictEqual((await db.prepare('SELECT id FROM ov_migrations ORDER BY id').all()).pop().id, MAIN_LAST);

        // Rows the release before this change left: one card per person keyed by the account id, linking to Network.
        const media = (id) => `https://openvibe.media/o/${id}`;
        const A = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RN', B = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RP', T = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RQ';
        const pub = 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RM', priv = 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RS', tester = 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RT', legacy = 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RV';
        const legacyUrl = 'https://openvibe.network/avatars/legacy.png';
        await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, avatar_url, profile_public, is_test) VALUES
            (71, 'publicface', 'PublicFace', 'x', ?, ?, 1, 0), (72, 'privateface', 'PrivateFace', 'x', ?, ?, 0, 0),
            (74, 'testface', 'TestFace', 'x', ?, ?, 1, 1), (75, 'legacyface', 'LegacyFace', 'x', ?, ?, 1, 0)`)
            .run(pub, media(A), priv, media(B), tester, media(T), legacy, legacyUrl);
        // Today's store writes the seed rows and knows columns later migrations (0168, 0175) bring: they stand here first.
        await asOwner((o) => o.exec(`ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS achievements jsonb NOT NULL DEFAULT '[]'::jsonb;
            ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS alike_key text COLLATE "C";
            ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS alike_count integer;`));
        const old = (id, subject, picture) => ({ source_service: 'network', source_type: 'avatar', source_id: String(id), kind: 'pic', title: 'A new profile picture',
            url: `https://openvibe.network/u/${subject}`, picture_url: picture, actor_subject: subject, site: 'network', visibility: 'public', occurred_at: new Date().toISOString() });
        await upsertItem(db, old(71, pub, media(A)));
        await upsertItem(db, { ...old(71, pub, media(B)), source_id: 'stale' });
        await upsertItem(db, old(72, priv, media(B)));
        await upsertItem(db, old(74, tester, media(T)));
        await upsertItem(db, old(75, legacy, legacyUrl));

        // The real directory plus a later migration: 0166 applies on top, and a later number is fine.
        const later = { '9999_later_example.sql': '-- phase: expand\nCREATE TABLE IF NOT EXISTS later_example (id integer);\n' };
        const all = dir(files, later);
        const first = await asOwner((o) => o.migrate({ dir: all, log: quiet }));
        assert.deepStrictEqual(first.applied.slice(0, 1).map((m) => [m.id, m.name, m.phase]), [['0166', 'profile_pictures_on_pics', 'expand']]);
        assert.strictEqual(first.applied[first.applied.length - 1].id, '9999', 'a migration after this change applies after it');
        assert.deepStrictEqual(first.held, []);
        assert.deepStrictEqual((await asOwner((o) => o.migrate({ dir: all, log: quiet }))).applied, [], 'already applied');

        const rows = await db.prepare("SELECT source_id, url, visibility FROM feed_items WHERE source_service = 'network' AND source_type = 'avatar' ORDER BY source_id").all();
        assert.deepStrictEqual(rows.map((r) => [r.source_id, r.url, r.visibility]), [
            ['71', `https://openvibe.pics/faces/${A}`, 'public'],
            ['75', `https://openvibe.network/u/${legacy}`, 'public'],
        ], 'only current public pictures stay; a test account\'s, a private one\'s and a replaced one go; a legacy file stays Network-only');
        assert.deepStrictEqual((await db.prepare('SELECT id, profile_pics_share FROM users WHERE id IN (71, 74) ORDER BY id').all()).map((r) => r.profile_pics_share), [true, true],
            'accounts born before this change start with sharing on');

        // Existing likes and comments keep their historical key on Pics.
        const app = express();
        app.use('/pictures', pictures.createPictureRoutes({ db, requireAuth: (_q, s) => s.sendStatus(401),
            fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'image/png' }) }) }));
        server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
        const get = async (p) => { const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`); return { status: res.status, body: await res.json() }; };
        const out = await get('/pictures/' + A);
        assert.equal(out.status, 200);
        assert.deepStrictEqual(out.body.ref, { service: 'network', type: 'avatar', id: '71' });

        // The trigger: flagging an account as a test account withdraws its picture, and clearing the flag does not bring it back.
        await db.prepare('UPDATE users SET is_test = 1 WHERE id = 71').run();
        assert.equal((await get('/pictures/' + A)).status, 404);
        await db.prepare('UPDATE users SET is_test = 0 WHERE id = 71').run();
        assert.equal((await get('/pictures/' + A)).status, 404, 'clearing the test flag does not resurrect the picture');
        assert.equal((await db.prepare("SELECT visibility FROM feed_items WHERE source_service = 'network' AND source_type = 'avatar' AND source_id = '71'").get()).visibility, 'withdrawn');
        // A test account flagged before the migration has nothing left to resurrect either.
        await db.prepare('UPDATE users SET is_test = 0 WHERE id = 74').run();
        assert.equal((await get('/pictures/' + T)).status, 404);
        console.log('0166 applies on the ledger before it, keeps historical keys, and leaves test accounts\' pictures out');
    } finally {
        if (server) await new Promise((r) => server.close(r));
        await t.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
