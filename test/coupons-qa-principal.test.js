'use strict';

const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const principals = require('../server/identity/principals');

(async () => {
    const db = getDb();
    const qa = ids.newId('user');
    const ordinary = ids.newId('user');
    const deleted = ids.newId('user');
    const missing = ids.newId('user');
    for (const [subject, username, isTest] of [[qa, 'local-qa-fixture', 1], [ordinary, 'local-reader', 0], [deleted, 'local-tombstone', 1]]) {
        await db.prepare(`INSERT INTO users (subject_id, username, display_name, password_hash, is_test)
            VALUES (?, ?, ?, 'unused', ?)`).run(subject, username, username, isTest);
    }
    const retired = await db.prepare('SELECT id FROM users WHERE subject_id = ?').get(deleted);
    await require('../server/identity/usernames').retire(db, retired, Date.UTC(2026, 11, 20, 14));
    await db.prepare("UPDATE users SET deleted_at = '2026-12-20 14:00:00' WHERE subject_id = ?").run(deleted);
    const clients = ['coupons', 'deals', 'fun'];
    for (const name of clients) await db.prepare('UPDATE oauth_clients SET client_secret = ? WHERE client_id = ?').run('local-fixture-' + name, name);
    const issuer = 'https://openvibe.network';
    const app = express();
    app.use(express.json(), express.urlencoded({ extended: true }));
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    Object.assign(app.locals, keys, { db, config: { jwt: { issuer, accessTokenExpiry: '1h' } } });
    app.use('/oauth', require('../server/auth/oauth-routes'));
    app.use('/internal', require('../server/internal/routes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const scope = 'identity.subject.resolve';
    async function token(client, requested, audience = 'openvibe.network') {
        const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: client, client_secret: 'local-fixture-' + client, audience });
        if (requested) form.set('scope', requested);
        const res = await fetch(base + '/oauth/token', { method: 'POST', body: form });
        return [res.status, await res.json()];
    }
    async function read(path, token, body) {
        const headers = token ? { Authorization: 'Bearer ' + token } : {};
        const options = body ? { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { headers };
        const res = await fetch(base + '/internal/identity/' + path, options);
        return { status: res.status, cache: res.headers.get('Cache-Control'), body: await res.json() };
    }
    const proof = (id, is_test, erased) => ({ subject: { type: 'user', id }, is_test, ...(erased ? { deleted: true } : {}) });
    try {
        const [status, t] = await token('coupons', scope);
        assert.equal(status, 200, 'new boot grant can explicitly mint the required scope');
        assert.equal(t.scope, scope, 'explicit token contains only the QA lookup grant');
        const [defaultStatus, defaults] = await token('coupons');
        assert.equal(defaultStatus, 200);
        assert.ok(!defaults.scope.split(' ').includes(scope));
        assert.equal((await token('coupons', scope, 'openvibe.events'))[0], 400);
        assert.equal((await token('fun', scope))[0], 400, 'an unrelated client gains no capability');
        assert.equal((await token('coupons', scope + ' network.coins.read'))[0], 400, 'the new grant does not add unrelated capability');
        const l = await read('test-subjects', t.access_token);
        assert.equal(l.status, 200);
        assert.equal(l.cache, 'no-store');
        assert.deepEqual(l.body.subjects, [proof(qa, true), proof(deleted, true, true)]);
        const r = await read('resolve-batch', t.access_token, { subject_ids: [qa, ordinary, deleted, missing] });
        assert.equal(r.status, 200);
        assert.equal(r.cache, 'no-store');
        assert.deepEqual(r.body.results, { [qa]: proof(qa, true), [ordinary]: proof(ordinary, false),
            [deleted]: proof(deleted, true, true), [missing]: null });
        assert.equal((await read('test-subjects', defaults.access_token)).status, 403);
        assert.equal((await read('test-subjects', null)).status, 401);
        assert.equal((await read('resolve?subject_id=' + ordinary, t.access_token)).status, 403, 'Coupon scope cannot use general identity resolution');
        assert.equal((await read('resolve-batch', t.access_token, { system: 'network', ids: ['1'] })).status, 400,
            'only subject-ID QA reads are available to this service, not site identity mapping');
        const [s, d] = await token('deals', scope);
        assert.equal(s, 200);
        const unchanged = await read('resolve?subject_id=' + ordinary, d.access_token);
        assert.equal(unchanged.status, 200);
        assert.equal(unchanged.body.username, 'local-reader', 'existing identity client keeps its existing projection');
        await db.prepare(`UPDATE principal_grants SET revoked_at = ov_now()
            WHERE client_id = 'coupons' AND capability = ? AND audience = 'openvibe.network'`).run(scope);
        await principals.ensureSchema(db);
        assert.equal((await token('coupons', scope))[0], 400, 'a disabled grant cannot be minted or reset by seeding');
        assert.equal((await read('test-subjects', t.access_token)).status, 403, 'disabling a QA grant also closes its in-flight token');
    } finally {
        await new Promise(resolve => server.close(resolve));
        await globalThis.__ovNetworkTestDbClose?.();
    }
    console.log('Coupons-only explicit QA authority reads and revocation; other principals unchanged');
})().catch(err => { console.error(err); process.exit(1); });
