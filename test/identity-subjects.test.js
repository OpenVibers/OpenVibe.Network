'use strict';
// Canonical subject ids + identity_legacy_map (server/identity/*), roadmap Wave 1.
//   node test/identity-subjects.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const contracts = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const subjects = require('../server/identity/subjects');

(async () => {
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-subjects-'));
const dbPath = path.join(dir, 'network.db');
let db = getDb();
const quiet = console.log; console.log = () => {};

// ── An existing database: rows without subject ids, a Live-migrated account ──
await db.prepare("INSERT INTO users (id, username, password_hash, created_at, legacy_source, legacy_id) VALUES (1, 'alex', 'x', '2026-01-02 03:04:05', 'live', 77)").run();
await db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (2, 'beth', 'x', '2026-05-01 00:00:00')").run();
await db.prepare("INSERT INTO anon_users (id, anon_number, session_token) VALUES (5, 9, 'tok')").run();
await db.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id) VALUES (2, 'live', '321'), (1, 'tools', 'network:1')").run();
await db.exec("UPDATE users SET subject_id = NULL; UPDATE anon_users SET subject_id = NULL; DELETE FROM identity_legacy_map");
await subjects.ensureSchema(db);                         // the boot's backfill + seed (server/db/database.js seedDb)
console.log = quiet;

const alex = await db.prepare('SELECT * FROM users WHERE id = 1').get();
const beth = await db.prepare('SELECT * FROM users WHERE id = 2').get();
const guest = await db.prepare('SELECT * FROM anon_users WHERE id = 5').get();
assert.ok(contracts.validate('identity.subject-ref', { type: 'user', id: alex.subject_id }).valid, 'backfilled user subject is a valid SubjectRef');
assert.ok(contracts.validate('identity.subject-ref', { type: 'guest', id: guest.subject_id }).valid, 'backfilled guest subject is gst_');
assert.ok(alex.subject_id < beth.subject_id, 'backfilled ids sort by account age');
assert.strictEqual(alex.subject_id.slice(4, 14), contracts.ids.ulid(Date.parse('2026-01-02T03:04:05Z')).slice(0, 10), 'ULID time part comes from created_at');

// Rebooting changes nothing.
const before = alex.subject_id;
console.log = () => {}; await subjects.ensureSchema(db); console.log = quiet;   // boot again: nothing changes
assert.strictEqual((await db.prepare('SELECT subject_id FROM users WHERE id = 1').get()).subject_id, before, 'subject ids are stable across boots');
// The set-based seed: network users 1 and 2, Live's legacy 77, guest 5 and Live's reported 321; the OAuth exchange's
// 'network:1' says nothing about Tools' ids. A second boot adds nothing.
const mapRows = await db.prepare('SELECT source_system, source_type, source_id FROM identity_legacy_map ORDER BY 1, 2, 3').all();
assert.deepStrictEqual(mapRows.map((r) => `${r.source_system}:${r.source_type}:${r.source_id}`),
    ['live:user:321', 'live:user:77', 'network:anon_user:5', 'network:user:1', 'network:user:2']);

// Seeded map: network self ids and the Live legacy id.
assert.strictEqual((await subjects.resolve(db, { source_system: 'network', source_type: 'user', source_id: 1 })).subject.id, before);
const viaLive = await subjects.resolve(db, { source_system: 'live', source_type: 'user', source_id: '77' });
assert.strictEqual(viaLive.subject.id, before, 'Live-migrated account resolves by its Live id');
assert.strictEqual(viaLive.username, 'alex');
assert.ok(!('email' in viaLive) && !('password_hash' in viaLive), 'projection carries no private fields');
assert.strictEqual((await subjects.resolve(db, { subject_id: guest.subject_id })).subject.type, 'guest');
assert.strictEqual((await subjects.resolve(db, { source_system: 'live', source_id: '321' })).subject.id, beth.subject_id, 'seeded from a reported Live link');
assert.strictEqual((await db.prepare("SELECT COUNT(*) n FROM identity_legacy_map WHERE source_system = 'tools'").get()).n, 0, "OAuth 'network:<id>' links say nothing about site ids");
assert.strictEqual(await subjects.resolve(db, { source_system: 'live', source_id: '999' }), null);
assert.strictEqual((await subjects.resolve(db, { source_system: 'network', source_type: 'user', source_id: 1 })).is_test, false, 'a person is not a test account');

// Test accounts: the flag is in every projection, and the internal list names only the test accounts.
await db.prepare("INSERT INTO users (id, username, password_hash, is_test) VALUES (4, 'ovprobe_merge_keep', 'x', 1)").run();
const probeProjection = await subjects.resolve(db, { source_system: 'network', source_type: 'user', source_id: 4 });
assert.strictEqual(probeProjection.is_test, true, 'the projection says the account is a test one');
assert.deepStrictEqual((await subjects.testProjections(db)).map((p) => p.username), ['ovprobe_merge_keep']);
assert.ok(subjects.isTestUsername('ovprobe_call') && subjects.isTestUsername('OVPROBE_new'), 'the probe sign-up prefix marks a new account');
assert.ok(!subjects.isTestUsername('alex') && !subjects.isTestUsername('probe_alex'), 'an ordinary name is not a test account');
assert.ok(subjects.isTestUsername('ovqa1208walk') && subjects.isTestUsername('OVQA_x'), 'a QA walk account is a test account (12-11)');
assert.ok(!subjects.isTestUsername('qa_alex') && !subjects.isTestUsername('aovqa'), 'only the prefix marks one');

// A row inserted by a path that forgot subject_id is fixed lazily.
await db.prepare("INSERT INTO users (id, username, password_hash) VALUES (3, 'cat', 'x')").run();
await db.prepare('UPDATE users SET subject_id = NULL WHERE id = 3').run();
const cat = await db.prepare('SELECT * FROM users WHERE id = 3').get();
const catSid = await subjects.ensureUserSubject(db, cat);
assert.ok(/^usr_/.test(catSid) && cat.subject_id === catSid);
assert.strictEqual(await subjects.ensureUserSubject(db, cat), catSid, 'idempotent');

// Batches preserve the single resolver's response, including guests and unknown references.
await assert.rejects(db.prepare("UPDATE users SET display_name = 'Someone Else' WHERE id = 1").run(), /display must be username capitalization/);
await db.prepare("UPDATE users SET display_name = 'ALex', identity_version = 7 WHERE id = 1").run();
const userResult = await subjects.resolve(db, { subject_id: before });
assert.strictEqual(userResult.display_name, 'ALex', 'the authoritative projection preserves capitalization');
assert.strictEqual(userResult.identity_version, 7);
await db.prepare("UPDATE users SET display_name = 'Alex' WHERE id = 1").run();
assert.strictEqual((await subjects.resolveUsername(db, 'ALEX')).display_name, 'Alex');
const weird = ['__proto__', 'constructor', 'usr_unknown'];
const batch = await subjects.resolveBatch(db, { subject_ids: [before, catSid, guest.subject_id, before, ...weird] });
for (const sid of [before, catSid, guest.subject_id]) assert.deepStrictEqual(batch[sid], await subjects.resolve(db, { subject_id: sid }));
for (const key of weird) assert.ok(Object.hasOwn(batch, key) && batch[key] === null);
const projected = await subjects.resolveBatch(db, { source_system: 'network', source_ids: ['1', '01', '2', 'missing'] });
assert.strictEqual(projected['1'].subject.id, before);
assert.deepStrictEqual(projected['01'], projected['1']);
assert.strictEqual(projected.missing, null);

// Count SQL statements without depending on local machine timing; one projection query and one legacy-map query.
let statements = 0;
const counted = { prepare(sql) { statements++; return db.prepare(sql); } };
const large = await subjects.resolveBatch(counted, {
    subject_ids: [before, ...Array.from({ length: 499 }, (_, i) => `usr_unknown_${i}`)],
});
assert.strictEqual(Object.keys(large).length, 500);
assert.strictEqual(statements, 2, 'batch uses a constant number of SQL queries');

// ── Legacy map writes ──
let r = await subjects.upsertLegacy(db, [
    { network_user_id: 2, source_system: 'live', source_type: 'user', source_id: 88, verified: true },
    { network_user_id: 2, source_system: 'live', source_type: 'user', source_id: 88 },                 // repeat
    { network_user_id: 1, source_system: 'live', source_type: 'user', source_id: 88 },                 // someone else's id
    { network_user_id: 1, source_system: 'network', source_type: 'user', source_id: 2 },              // not writable
    { network_user_id: 404, source_system: 'live', source_type: 'user', source_id: 1 },               // unknown account
    { subject_id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', source_system: 'live', source_type: 'user', source_id: 2 }, // unknown subject
    { network_user_id: 1, source_system: 'Live!', source_type: 'user', source_id: 3 },                // fails the contract
]);
assert.strictEqual(r.inserted, 1);
assert.strictEqual(r.unchanged, 1);
assert.deepStrictEqual(r.conflicts.map(c => c.index), [2], 'a mapped id is never repointed');
assert.deepStrictEqual(r.rejected.map(c => c.index), [3, 4, 5, 6]);
assert.strictEqual((await subjects.resolve(db, { source_system: 'live', source_id: '88' })).subject.id, beth.subject_id);

// ── HTTP: /internal/identity behind a service token (the retired shared key is not accepted) ──
const app = express();
const { privateKey, publicKey } = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const ISSUER = 'https://openvibe.network';
app.locals.db = db;
app.locals.config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' } };
app.locals.publicKey = publicKey;
app.use(express.json());
app.use('/internal', require('../server/internal/routes'));
const server = http.createServer(app);

// Live's own token: sub svc:live, openvibe.network, identity.subject.resolve (what these routes perform).
const { serviceAuth } = contracts;
const t0 = Math.floor(Date.now() / 1000);
const LIVE_TOKEN = serviceAuth.signServiceToken({ iss: ISSUER, sub: 'svc:live', actor_type: 'service', aud: ['openvibe.network'], cap: ['identity.subject.resolve'], iat: t0, exp: t0 + 300, jti: 'tok_identity_subjects' }, privateKey);
const { signToken } = require('../server/auth/routes');

(async () => {
    await new Promise(res => server.listen(0, '127.0.0.1', res));
    const base = `http://127.0.0.1:${server.address().port}/internal/identity`;
    const call = (p, opts = {}) => fetch(base + p, { ...opts, headers: { authorization: `Bearer ${LIVE_TOKEN}`, 'content-type': 'application/json', ...(opts.headers || {}) } })
        .then(async x => ({ status: x.status, type: x.headers.get('content-type'), cache: x.headers.get('cache-control'), body: await x.json() }));

    let h = await call('/resolve?system=live&id=77');
    assert.strictEqual(h.status, 200);
    assert.strictEqual(h.body.subject.id, before);
    assert.ok(h.body.legacy_ids.some(l => l.source_system === 'live' && l.source_id === '77'));
    h = await call('/resolve?system=live&id=12345');
    assert.strictEqual(h.status, 404);
    assert.ok(h.type.startsWith('application/problem+json') && contracts.validate('errors.problem', h.body).valid, '404 is a problem+json');
    assert.strictEqual(h.body.code, 'identity.subject_not_found');
    h = await call('/resolve');
    assert.strictEqual(h.status, 400);
    const old = '/resolve?legacy_username=AlEx';
    assert.strictEqual((await fetch(base + old)).status, 401);
    h = await call(old);
    assert.strictEqual(h.status, 200, 'the default dark release keeps intact links available before attestation');
    assert.strictEqual(h.cache, 'no-store');
    assert.deepStrictEqual(h.body, { network_id: 1, subject_id: before, current: 'alex', renamed: false, legacy_link: true });
    await db.exec('INSERT INTO username_legacy_coverage VALUES (true)'); // isolated, known fixture
    h = await call(old);
    assert.strictEqual(h.status, 200);
    assert.strictEqual(h.cache, 'no-store');
    assert.deepStrictEqual(h.body, { network_id: 1, subject_id: before, current: 'alex', renamed: false, legacy_link: true });
    for (const extra of ['&username=beth', '&subject_id=' + before, '&legacy_username=alex', '&trust=1']) {
        assert.strictEqual((await call(old + extra)).status, 400);
    }
    await db.exec("UPDATE username_legacy_links SET continuous = false WHERE name_hash = sha256(convert_to('alex', 'UTF8'))");
    h = await call(old);
    assert.strictEqual(h.status, 404);
    assert.strictEqual(h.cache, 'no-store');
    assert.strictEqual(h.body.code, 'identity.subject_not_found');
    assert.ok(!JSON.stringify(h.body).includes(before));
    assert.strictEqual((await call('/resolve?username=alex')).body.subject.id, before, 'ordinary lookup unchanged');
    app.locals.db = { prepare() { throw Error('unavailable private schema'); } };
    try {
        h = await call(old);
        assert.strictEqual(h.status, 503);
        assert.strictEqual(h.cache, 'no-store');
        assert.ok(!JSON.stringify(h.body).includes('private schema'));
    } finally { app.locals.db = db; }
    h = await call('/resolve-batch', { method: 'POST', body: JSON.stringify({ system: 'live', type: 'user', ids: ['77', '321', '404404'] }) });
    assert.strictEqual(h.status, 200);
    assert.strictEqual(h.body.results['77'].subject.id, before);
    assert.strictEqual(h.body.results['77'].identity_version, 7);
    assert.strictEqual(h.body.results['321'].subject.id, beth.subject_id);
    assert.strictEqual(h.body.results['404404'], null, 'unknown ids resolve to null, not an error');
    h = await call('/resolve-batch', { method: 'POST', body: JSON.stringify({ subject_ids: [before, 'usr_01JAB2C3D4E5F6G7H8J9K0ZZZZ'] }) });
    assert.strictEqual(h.body.results[before].username, 'alex');
    assert.strictEqual(h.body.results['usr_01JAB2C3D4E5F6G7H8J9K0ZZZZ'], null);
    h = await call('/resolve-batch', { method: 'POST', body: JSON.stringify({ ids: ['1'] }) });
    assert.strictEqual(h.status, 400, 'ids need a system');
    h = await call('/resolve-batch', { method: 'POST', body: JSON.stringify({ subject_ids: Array.from({ length: 501 }, (_, i) => String(i)) }) });
    assert.strictEqual(h.status, 413);
    h = await call('/legacy-map', { method: 'POST', body: JSON.stringify({ entries: [{ network_user_id: 3, source_system: 'live', source_id: 99 }] }) });
    assert.strictEqual(h.status, 200); assert.strictEqual(h.body.inserted, 1);
    h = await fetch(base.replace('/identity', '/link-account'), { method: 'POST', headers: { authorization: `Bearer ${LIVE_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ user_id: 3, service: 'live', service_user_id: '555' }) });
    assert.strictEqual(h.status, 200);
    assert.strictEqual((await subjects.resolve(db, { source_system: 'live', source_id: '555' })).network_user_id, 3, '/internal/link-account also writes the legacy map');
    h = await call('/legacy-map', { method: 'POST', body: JSON.stringify({ entries: [] }) });
    assert.strictEqual(h.status, 400);
    h = await call('/test-subjects');
    assert.strictEqual(h.status, 200);
    assert.deepStrictEqual(h.body.subjects.map((p) => [p.username, p.is_test]), [['ovprobe_merge_keep', true]]);
    h = await fetch(base + '/test-subjects').then(async x => ({ status: x.status, body: await x.json() }));
    assert.strictEqual(h.status, 401, 'the test-account list is internal');
    h = await fetch(base + '/resolve?system=live&id=77').then(x => ({ status: x.status, code: x.headers.get('content-type') }));
    assert.strictEqual(h.status, 401, 'no service token, no identity data');
    h = await fetch(base + '/resolve?system=live&id=77', { headers: { 'x-internal-key': 'k-test' } }).then(async x => ({ status: x.status, body: await x.json() }));
    assert.strictEqual(h.status, 401, 'the retired internal key opens nothing');
    assert.strictEqual(h.body.code, 'token.missing');

    if (signToken) {
        const token = signToken(await db.prepare('SELECT * FROM users WHERE id = 1').get(), privateKey, { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } });
        const claims = jwt.decode(token);
        assert.strictEqual(claims.sub, 1, 'sub stays the integer id');
        assert.strictEqual(claims.subject_id, before, 'token carries the subject id');
    }

    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('identity subjects: all checks passed');
})().catch(err => { console.error(err); process.exit(1); });
})().catch(err => { console.error(err); process.exit(1); });
