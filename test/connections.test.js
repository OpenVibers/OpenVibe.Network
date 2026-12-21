'use strict';
// Linked accounts (plan-restream-accounts-1220 B1): Network stores a person's outside accounts with encrypted
// credentials, write-only secrets, per-site connections.use:<platform> grants, soft cap/rate-limited adds and
// an audit trail. A site without a grant is 403; another person never sees the rows; secrets never reach a response
// or the audit log.
//   node --import ./test/helpers/pg-preload.mjs test/connections.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');

(async () => {
    const quiet = console.log;
    console.log = () => {};
    const db = getDb();
    const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    const BOB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB';
    await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role) VALUES
        (31, 'connann', 'Ann', 'x', ?, 'user'), (32, 'connbob', 'Bob', 'x', ?, 'user')`).run(ANN, BOB);

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const ISSUER = 'https://openvibe.network';
    const SECRETS_KEY = crypto.randomBytes(32).toString('base64');
    const config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' }, secrets: { key: SECRETS_KEY } };
    const { signToken } = require('../server/auth/routes');
    const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
    const connections = require('../server/connections/connections');
    assert.strictEqual(connections.MAX_PER_PLATFORM, 50, 'soft cap default is 50 per platform');
    assert.strictEqual(connections.ADD_LIMIT, 60, 'add rate limit default');

    const app = express();
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/v1/connections', connections.router({ requireAuth, maxPerPlatform: 2, addLimit: 5, windowMs: 60_000 }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const tok = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);
    const as = async (id) => ({ authorization: `Bearer ${await tok(id)}` });
    const now = Math.floor(Date.now() / 1000);
    const svc = (site) => serviceAuth.signServiceToken({
        iss: ISSUER, sub: `svc:${site}`, actor_type: 'service', aud: ['openvibe.network'], cap: ['network.blocks.read'],
        iat: now, exp: now + 300, jti: `tok_${site}_${crypto.randomBytes(4).toString('hex')}`,
    }, keys.privateKey);
    const call = async (method, path, { headers = {}, body } = {}) => {
        const r = await fetch(base + path, {
            method,
            headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await r.text();
        return { status: r.status, headers: r.headers, text, body: text ? JSON.parse(text) : null };
    };
    const secret = 'rs-super-secret-token-value-123';
    const SECRET2 = 'another-secret-token-value-456';

    try {
        // Signed out is refused.
        assert.strictEqual((await call('GET', '/api/v1/connections')).status, 401);

        // A person creates and lists their own connection; the secret is stored encrypted and never returned.
        let r = await call('POST', '/api/v1/connections', {
            headers: await as(31),
            body: { platform: 'robotstreamer', account_id: 'rs-1', label: 'Main robot', avatar: 'https://openvibe.live/avatar/rs1.png', scopes: ['chat', 'stream'], secret },
        });
        assert.strictEqual(r.status, 201, r.text);
        const conn1 = r.body.connection;
        assert.deepStrictEqual([conn1.platform, conn1.account_id, conn1.label, conn1.state, conn1.has_secret, conn1.scopes], ['robotstreamer', 'rs-1', 'Main robot', 'linked', true, ['chat', 'stream']]);
        assert.ok(!r.text.includes(secret) && !r.text.includes('secret_enc'), 'create response never echoes the secret or ciphertext');
        assert.ok(!('secret' in conn1));
        const stored = await db.prepare('SELECT * FROM connections WHERE id = ?').get(conn1.id);
        assert.ok(stored.secret_enc && !stored.secret_enc.includes(secret) && !stored.secret_enc.includes(Buffer.from(secret).toString('base64')));
        assert.strictEqual(connections.openSecret(config, stored), secret, 'the encrypted secret round-trips internally');

        assert.deepStrictEqual((await call('POST', '/api/v1/connections', {
            headers: await as(31), body: { platform: 'robotstreamer', account_id: 'rs-1', secret: 'x' },
        })).status, 409, 'duplicate account is a conflict');
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: await as(31), body: { platform: 'Bad Platform', account_id: 'x', secret: 'x' },
        })).status, 422);
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: await as(31), body: { platform: 'twitch', account_id: 'x', secret: '' },
        })).status, 422);
        const list = await call('GET', '/api/v1/connections', { headers: await as(31) });
        assert.strictEqual(list.status, 200);
        assert.strictEqual(list.body.connections.length, 1);
        assert.ok(!list.text.includes(secret) && !list.text.includes(stored.secret_enc) && !list.text.includes('secret_enc'));

        // Another person never sees them (person tokens only ever act as themselves; DELETE another id is 404).
        assert.deepStrictEqual((await call('GET', '/api/v1/connections?subject=' + ANN, { headers: await as(32) })).body.connections, []);
        assert.strictEqual((await call('DELETE', `/api/v1/connections/${conn1.id}`, { headers: await as(32) })).status, 404);

        // Per-site grants: a site (service token) without a grant gets 403; after the person grants
        // connections.use:robotstreamer it reads only the granted platform and never sees the secret.
        const live = svc('live');
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } })).status, 403);
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${svc('tools')}`, 'x-ov-subject': ANN } })).status, 403);
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': BOB } })).status, 403, 'a site cannot read another person without their grant');
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}` } })).status, 400, 'a site request must name the subject');
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN }, body: { platform: 'robotstreamer', account_id: 'rs-x', secret: 'x' },
        })).status, 403, 'a site without a grant cannot add a connection either');
        assert.strictEqual((await call('POST', '/api/v1/connections/grants', {
            headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN }, body: { site: 'live', platform: 'robotstreamer' },
        })).status, 403, 'service tokens are not people granting themselves access');

        r = await call('POST', '/api/v1/connections/grants', { headers: await as(31), body: { site: 'live', platform: 'robotstreamer' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.deepStrictEqual([r.body.grant.site, r.body.grant.platform, r.body.grant.capability], ['live', 'robotstreamer', 'connections.use:robotstreamer']);
        const grants = await call('GET', '/api/v1/connections/grants', { headers: await as(31) });
        assert.strictEqual(grants.status, 200);
        assert.deepStrictEqual(grants.body.grants.map((g) => g.capability), ['connections.use:robotstreamer']);

        r = await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.connections.map((c) => [c.id, c.platform, c.account_id]), [[conn1.id, 'robotstreamer', 'rs-1']]);
        assert.ok(!r.text.includes(secret) && !r.text.includes('secret_enc'), 'a granted site reads metadata only, never the secret');
        assert.strictEqual((await call('GET', '/api/v1/connections?platform=twitch', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } })).status, 403, 'a grant is per platform');
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${svc('tools')}`, 'x-ov-subject': ANN } })).status, 403, 'another site still lacks its own grant');
        assert.strictEqual((await call('GET', '/api/v1/connections?subject=' + BOB, { headers: { authorization: `Bearer ${live}` } })).status, 403, 'subject in the query has no grant either');

        // A granted site may add an account for the person, then delete only that person's connection; a revoke
        // immediately removes its access.
        r = await call('POST', '/api/v1/connections', {
            headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN }, body: { platform: 'robotstreamer', account_id: 'rs-2', label: 'Second robot', secret: SECRET2 },
        });
        assert.strictEqual(r.status, 201, r.text);
        assert.ok(!r.text.includes(SECRET2));
        const conn2 = r.body.connection;
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN }, body: { platform: 'twitch', account_id: 'tw-1', secret: 'x' },
        })).status, 403, 'no grant for another platform');
        assert.strictEqual((await call('DELETE', `/api/v1/connections/${conn2.id}`, { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } })).status, 200);
        assert.strictEqual((await call('DELETE', `/api/v1/connections/${conn1.id}`, { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': BOB } })).status, 404, 'a site cannot delete another person\'s row');

        assert.strictEqual((await call('DELETE', '/api/v1/connections/grants/live/robotstreamer', { headers: await as(31) })).status, 200);
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } })).status, 403, 'revoked grant is 403');
        assert.strictEqual((await call('DELETE', `/api/v1/connections/${conn1.id}`, { headers: await as(31) })).status, 200, 'the person deletes their own connection');

        // Soft cap 2 per platform and rate-limited adds (5/min here): the 3rd same-platform add is 409; the 6th add
        // in the window is 429 with Retry-After.
        const bob = await as(32);
        assert.strictEqual((await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'twitch', account_id: 'b-1', secret: 's' } })).status, 201);
        assert.strictEqual((await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'twitch', account_id: 'b-2', secret: 's' } })).status, 201);
        assert.strictEqual((await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'twitch', account_id: 'b-3', secret: 's' } })).status, 409, 'soft cap per platform');
        assert.strictEqual((await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'kick', account_id: 'k-1', secret: 's' } })).status, 201);
        assert.strictEqual((await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'kick', account_id: 'k-2', secret: 's' } })).status, 201);
        r = await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'kick', account_id: 'k-3', secret: 's' } });
        assert.strictEqual(r.status, 429, 'sixth add in a minute is rate limited');
        assert.ok(Number(r.headers.get('retry-after')) >= 1);

        // Audit trail holds every mutation, with no secret or ciphertext.
        const audit = await db.prepare("SELECT action, details FROM audit_log WHERE action LIKE 'connection.%' ORDER BY id").all();
        const actions = audit.map((a) => a.action);
        for (const action of ['connection.create', 'connection.delete', 'connection.grant', 'connection.revoke']) assert.ok(actions.includes(action), `audit has ${action}`);
        const auditText = JSON.stringify(audit);
        assert.ok(!auditText.includes(secret) && !auditText.includes(SECRET2) && !auditText.includes(stored.secret_enc), 'the audit never carries a secret');
        assert.ok(audit.some((a) => a.details.includes('"via":"live"')), 'site mutations record the site');
    } finally {
        server.close();
    }
    quiet('connections: encrypted stored accounts, per-site grants, soft cap/rate limit, isolation and write-only secrets pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
