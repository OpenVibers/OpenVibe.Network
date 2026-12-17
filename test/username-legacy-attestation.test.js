'use strict';
// Only the synthetic, fully known installation created by the test preload.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { newUserSubjectId } = require('../server/identity/subjects');
const { inventory, reconcile } = require('../scripts/username-legacy-attestation');

const hash = value => createHash('sha256').update(value).digest('hex');
const entry = (name, owner) => hash(name.toLowerCase()) + '\t' + (owner ? hash(owner) : 'deny') + '\n';
const header = 'openvibe-legacy-links-v1\n';
const verified = text => inventory(Buffer.from(text), hash(text));

(async () => {
    const db = globalThis.__ovNetworkTestDb;
    const add = (name, subject) => db.prepare(`INSERT INTO users (username, subject_id, password_hash)
        VALUES (?, ?, 'x') RETURNING id`).pluck().get(name, subject);
    const covered = () => db.value('SELECT count(*) FROM username_legacy_coverage');
    const rewriteFixture = sql => db.tx(async t => {
        await t.exec("SELECT set_config('openvibe.username_reuse', pg_current_xact_id()::text, true)");
        return t.exec(sql);
    });
    const a = newUserSubjectId(), b = newUserSubjectId();
    const claims = header + entry('FirstName', a) + entry('SecondName', b);
    const evidence = verified(claims);
    assert.throws(() => inventory(Buffer.from(claims), hash(claims + 'changed')), /digest/);
    for (const bad of ['', header, claims.slice(0, -1), claims + entry('FIRSTNAME', b),
        claims + entry('FirstName'), claims + 'not-evidence\n']) assert.throws(() => verified(bad));

    const cli = (env, ...args) => spawnSync(process.execPath, [require.resolve('../scripts/username-legacy-attestation'), ...args],
        { input: claims, env, encoding: 'utf8', timeout: 10000 });
    const off = { NETWORK_USERNAME_ENABLED: '0' };
    const invalid = { ...off, DATABASE_DIRECT_URL: 'postgres://private-value@[invalid-host' };
    for (const run of [cli({}), cli({ NETWORK_USERNAME_ENABLED: '1' }, '--apply'), cli(off), cli(invalid, '--force'),
        cli(invalid, '--apply'), cli({ ...invalid, NETWORK_LEGACY_INVENTORY_SHA256: hash(claims) })]) {
        assert.equal(run.status, 1);
        assert.equal(run.stdout, '');
        assert.match(run.stderr, /^HOLD:/);
        assert.doesNotMatch(run.stderr, /usr_|private-value|FirstName|[a-f0-9]{64}/);
    }

    await assert.rejects(reconcile(db, new Map(), true), /inventory required/);
    await add('FirstName', a);
    const second = await add('SecondName', b);
    assert.match(await reconcile(db, evidence), /Read-only/);
    assert.equal(await covered(), 0);
    for (const mismatch of [
        header + entry('FirstName', a), claims + entry('ErasedBeforeRegistry'),
        header + entry('FirstName', b) + entry('SecondName', b),
        header + entry('FirstName') + entry('SecondName', b),
    ]) await assert.rejects(reconcile(db, verified(mismatch), true), /inventory and continuity/);

    await globalThis.__ovNetworkDdl('ALTER TABLE username_registry DISABLE TRIGGER username_legacy_continuity');
    await assert.rejects(reconcile(db, evidence, true), /triggers/);
    await globalThis.__ovNetworkDdl('ALTER TABLE username_registry ENABLE TRIGGER username_legacy_continuity');
    for (const pair of [['FirstName', 'SecondName'], ['SecondName', 'FirstName'], ['Missing', 'SecondName']]) {
        await db.prepare('INSERT INTO username_history (user_id, old_username, new_username) VALUES (?, ?, ?)').run(second, ...pair);
        await assert.rejects(reconcile(db, evidence, true), /history/);
        await db.exec('DELETE FROM username_history');
    }
    // A previously unseen sign-up racing the read-only check invalidates the proof.
    const c = newUserSubjectId();
    const racing = { async tx(fn, opts) {
        if (!opts.readOnly) await add('Racer', c);
        return db.tx(fn, opts);
    } };
    await assert.rejects(reconcile(racing, evidence, true), /inventory and continuity/);
    assert.equal(await covered(), 0);
    await db.prepare('DELETE FROM users WHERE subject_id = ?').run(c);
    await rewriteFixture("DELETE FROM username_registry WHERE canonical = 'racer'");
    await assert.rejects(reconcile(db, verified(claims + entry('Racer', c)), true), /inventory and continuity/);
    const complete = verified(claims + entry('Racer'));
    await rewriteFixture("UPDATE username_registry SET canonical = 'detached' WHERE canonical = 'firstname'");
    await assert.rejects(reconcile(db, complete, true), /anchors/);
    assert.equal(await covered(), 0);
    await rewriteFixture("UPDATE username_registry SET canonical = 'firstname' WHERE canonical = 'detached'");
    // No repair: disconnecting and reconnecting even the same account burned both spellings.
    await assert.rejects(reconcile(db, complete, true), /inventory and continuity/);
    const audited = verified(header + entry('FirstName') + entry('Detached') + entry('Racer') + entry('SecondName', b));
    assert.match(await reconcile(db, audited, true), /Coverage attested/);
    assert.match(await reconcile(db, audited, true), /Already attested/);
    assert.equal(await covered(), 1);
    assert.equal(await db.value('SELECT count(*) FROM username_legacy_links WHERE NOT continuous'), 3);
    console.log('username-legacy-attestation: independent inventory, read-only check, locked recheck, one insert');
    process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
