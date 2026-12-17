'use strict';
// A detached, synthetic legacy database. Exercise the real SDK migration runner,
// including its N-1 contract window and the independently committed expand step.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS, migrateNetwork } = require('../server/db/database');
const { newUserSubjectId } = require('../server/identity/subjects');
const names = require('../server/identity/usernames');
const { preflight } = require('../scripts/username-preflight');
const DAY = 86400000;
const quiet = { log() {}, warn() {}, error() {} };

(async () => {
    // The preload is already on the latest schema. Release it before creating
    // a pre-upgrade fixture (especially the in-memory WASM database).
    await globalThis.__ovNetworkTestDbClose?.();
    const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-username-migrations-'));
    function copyThrough(id) {
        for (const file of fs.readdirSync(MIGRATIONS)) {
            if (/^\d{4}_.*\.sql$/.test(file) && file.slice(0, 4) <= id) {
                fs.copyFileSync(path.join(MIGRATIONS, file), path.join(staged, file));
            }
        }
    }
    copyThrough('0091');
    const fixture = await createTestDb({ migrations: null, store: process.env.NETWORK_TEST_STORE || 'pglite',
        service: 'network', log: quiet });
    const db = fixture.db;
    const owner = fixture.directUrl ? createDb({ url: fixture.directUrl, service: 'network-test-owner',
        max: 1, queryTimeoutMs: 120000, log: quiet }) : db;
    const migrate = () => migrateNetwork(owner, quiet);
    const versions = async () => (await db.prepare('SELECT id FROM ov_migrations ORDER BY id DESC LIMIT 1').get()).id;
    const add = (username, display = username) => db.prepare(`INSERT INTO users (username, display_name, subject_id, password_hash)
        VALUES (?, ?, ?, 'x') RETURNING id, username, subject_id`).get(username, display, newUserSubjectId());
    const hold = (person, old, at) => db.prepare(`INSERT INTO username_history
        (user_id, old_username, new_username, changed_at) VALUES (?, ?, ?, ?) RETURNING id`).pluck().get(person.id, old, person.username, at);
    const claim = name => db.prepare('SELECT user_id, state, expires_at FROM username_registry WHERE canonical = ?').get(name);

    const checkCli = () => spawnSync(process.execPath, [path.join(__dirname, '../scripts/username-preflight.js')], {
        env: { ...process.env, DATABASE_DIRECT_URL: fixture.directUrl }, encoding: 'utf8',
    });

    try {
        assert.equal(await preflight(db), 'empty');
        await owner.migrate({ dir: staged, log: quiet });
        await assert.rejects(migrate, /migration 0097 is required \(held: 0092\)/);
        await assert.rejects(preflight(db), /preceding Network release through 0095/);
        assert.equal(await versions(), '0091', 'an old contract is never bypassed by boot');
        // Model an installation past the old contract window, in this disposable database only.
        copyThrough('0095');
        await owner.migrate({ dir: staged, log: quiet, now: () => Date.now() + 8 * DAY });
        assert.equal(await versions(), '0095');
        const current = await add('CurrentOne', 'An unrelated label');
        const other = await add('SecondOne', 'SECONDONE');
        const merged = await add('legacy.old');
        const gone = await add('deleted-legacy');
        await db.prepare('UPDATE users SET deleted_at = ov_now() WHERE id = ?').run(gone.id);
        const anonymous = await add('anon-123');
        await db.prepare('UPDATE users SET is_anon = 1 WHERE id = ?').run(anonymous.id);
        const now = Date.now();
        const date = days => new Date(now - days * DAY).toISOString();
        await hold(current, 'Original', date(175));
        await hold(current, 'Original', date(135));
        await hold(current, 'Expired', date(182));
        await hold(current, 'CURRENTONE', date(8)); // capitalization, not an alias
        const conflict = await hold(other, 'original', date(12));
        const missingDate = await hold(current, 'Undated', null);

        // 0096 succeeded but 0097 could not. The pre-existing promise still binds
        // N-1 account inserts, and no partially selected account or backfill survives.
        await assert.rejects(preflight(db), /legacy handle outside the common grammar/);
        if (fixture.directUrl) {
            const result = checkCli();
            assert.equal(result.status, 1, result.stderr || result.stdout);
            assert.match(result.stderr, /legacy handle outside the common grammar/);
            assert.doesNotMatch(result.stderr, /legacy\.old|CurrentOne|An unrelated label/);
        }
        assert.equal(await versions(), '0095', 'the preflight does not advance the migration');
        await assert.rejects(migrate, /legacy handle outside the common grammar/);
        // Only a known historic merge is exempt; never infer or merge on the user's behalf.
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(current.id, merged.id);
        await assert.rejects(preflight(db), /undated username history/);
        await assert.rejects(migrate, /undated username history/);
        assert.equal(await versions(), '0096');
        await db.prepare('DELETE FROM username_history WHERE id = ?').run(missingDate);
        await assert.rejects(add('ORIGINAL'), { code: '23505' });
        const concurrent = await add('OtherSignup');
        await hold(current, 'OtherSignup', date(182)); // prior claimant, now outside the old hold
        await db.prepare('INSERT INTO username_history (user_id, old_username, new_username, changed_at) VALUES (?, ?, ?, ?)')
            .run(current.id, 'AncientOwner', 'SecondOne', date(186)); // only the new side disagrees
        await assert.rejects(preflight(db), /conflicting legacy username holds/);
        await assert.rejects(migrate, /conflicting legacy username holds/);
        assert.equal(await versions(), '0096');
        assert.equal(await claim('original'), undefined);
        assert.equal(await claim('currentone'), undefined);
        assert.equal((await claim('othersignup')).user_id, concurrent.id);
        assert.equal(await db.prepare('SELECT count(*) FROM username_legacy_display').pluck().get(), 0);
        await db.prepare('DELETE FROM username_history WHERE id = ?').run(conflict);
        const activeConflict = await hold(current, 'SECONDONE', date(10));
        await assert.rejects(preflight(db), /conflicting legacy username holds/);
        await assert.rejects(migrate, /conflicting legacy username holds/);
        await db.prepare('DELETE FROM username_history WHERE id = ?').run(activeConflict);

        assert.equal(await preflight(db), 'ready');
        assert.equal(await versions(), '0096');
        assert.equal(await claim('currentone'), undefined, 'a successful preflight must not backfill claims');
        const applied = await migrate();
        assert.equal(await preflight(db), 'already-applied');
        if (fixture.directUrl) {
            const result = checkCli();
            assert.equal(result.status, 0, result.stderr || result.stdout);
            assert.match(result.stdout, /0097 already applied/);
        }
        assert.equal(applied.applied[0].id, '0097');
        assert.deepEqual((await migrate()).applied, [], 'a restart does not extend claims or recreate migration events');
        assert.deepEqual(await claim('original'), { user_id: current.id, state: 'reserved', expires_at: now + 45 * DAY });
        assert.equal((await claim('currentone')).state, 'active');
        assert.equal(await claim('expired'), undefined);
        assert.equal(await claim('deleted-legacy'), undefined);
        assert.equal((await names.lookup(db, 'ORIGINAL')).subject_id, current.subject_id);
        const enabled = names.policy({ NETWORK_USERNAME_ENABLED: '1' });
        assert.equal((await names.resolveLegacyLink(db, 'Original', names.policy({}))).subject_id, current.subject_id);
        assert.equal(await names.resolveLegacyLink(db, 'OtherSignup', names.policy({})), null, 'known reuse denied while off');
        assert.equal(await names.resolveLegacyLink(db, 'Original', enabled), null, 'history cannot certify the deleted account');
        await db.exec('INSERT INTO username_legacy_coverage VALUES (true)'); // controlled fixture only
        assert.deepEqual(await names.resolveLegacyLink(db, 'Original', enabled), {
            network_id: current.id, subject_id: current.subject_id, current: 'currentone', renamed: true, legacy_link: true,
        });
        await db.prepare('DELETE FROM username_history WHERE user_id = ?').run(current.id);
        assert.equal(await names.resolveLegacyLink(db, 'OtherSignup'), null);
        assert.equal(await names.resolveLegacyLink(db, 'SecondOne'), null);
        // 0102 preserves remembered vacant spellings even if 0097 did not
        // retain their already elapsed registry holds.
        await assert.rejects(add('Expired'), { code: '23505' });
        await db.tx(async () => {
            await names.setReuse(db, enabled);
            await add('Expired');
        });
        assert.equal(await names.resolveLegacyLink(db, 'Expired'), null, 'history with no registry row was not lost');
        assert.deepEqual((await migrate()).applied, []);
        assert.equal(await names.resolveLegacyLink(db, 'OtherSignup'), null, 'restart cannot bless ambiguous history');
        assert.equal(await names.lookup(db, 'legacy.old'), null);
        const corrected = await db.prepare('SELECT subject_id, display_name, identity_version FROM users WHERE id = ?').get(current.id);
        assert.deepEqual(corrected, { subject_id: current.subject_id, display_name: current.username, identity_version: 2 });
        assert.equal(await db.prepare('SELECT display_name FROM users WHERE id = ?').pluck().get(other.id), 'SECONDONE');
        assert.deepEqual(await db.prepare('SELECT user_id, legacy_value FROM username_legacy_display').all(),
            [{ user_id: current.id, legacy_value: 'An unrelated label' }]);
        assert.equal((await names.maintenance(db)).sent, 1);
        assert.equal((await names.maintenance(db)).sent, 0);
        const event = await db.prepare("SELECT envelope FROM network_event_outbox WHERE envelope->>'event_type' = 'network.username.changed'").pluck().get();
        assert.equal(event.payload.identity_version, 2);
        assert.equal(event.payload.subject_id, current.subject_id);
        assert.ok(!JSON.stringify(event).includes('An unrelated label'));
        console.log('username-backfill: N-1 window, legacy holds, conflicting claims, private labels, events and restart passed');
    } finally {
        if (owner !== db) await owner.close();
        await fixture.close();
        fs.rmSync(staged, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exit(1); });
