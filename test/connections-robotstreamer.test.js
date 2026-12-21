'use strict';
// RobotStreamer adapter for Network connections (plan-restream-accounts-1220 B2): password sign-in seals the
// RobotStreamer token as a connection (never returned or logged), targets list the account's robots through a 5-minute
// per-account cache, ?refresh=1/refresh bypasses the cache, outbound calls share a global cap, sign-ins are rate
// limited per person and a tampered/rejected token marks the connection `needs_sign_in`.
//   node --import ./test/helpers/pg-preload.mjs test/connections-robotstreamer.test.js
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
        (41, 'rsann', 'Ann', 'x', ?, 'user'), (42, 'rsbob', 'Bob', 'x', ?, 'user')`).run(ANN, BOB);

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const ISSUER = 'https://openvibe.network';
    const SECRETS_KEY = crypto.randomBytes(32).toString('base64');
    const config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' }, secrets: { key: SECRETS_KEY } };
    const { signToken } = require('../server/auth/routes');
    const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
    const connections = require('../server/connections/connections');
    const rs = require('../server/connections/robotstreamer');

    const tokenPayload = (obj) => `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify(obj)).toString('base64url')}.sig`;
    const TOKEN = tokenPayload({ user_id: '4242', user_name: 'rs-owner' });
    const TAMPERED = 'tampered-robotstreamer-token';
    const PASSWORD = 'rs-password-secret-value';

    const calls = [];
    const fetchImpl = async (url, opts) => {
        const body = opts && opts.body ? JSON.parse(opts.body) : {};
        calls.push({ url: String(url), body });
        if (String(url).endsWith('/v1/login')) {
            if (body.user_name !== 'rs-owner' || body.password !== PASSWORD) {
                return { ok: false, status: 401, text: async () => JSON.stringify({ status: 'error', error: 'bad login' }) };
            }
            return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ok', token: TOKEN, user_name: 'rs-owner', user_id: 4242 }) };
        }
        if (String(url).endsWith('/v1/get_user_settings')) {
            if (body.token === TAMPERED) {
                return { ok: false, status: 401, text: async () => JSON.stringify({ status: 'error', error: 'invalid token' }) };
            }
            return {
                ok: true, status: 200,
                text: async () => JSON.stringify({
                    status: 'ok',
                    robots: [
                        { robot_id: '100', robot_name: 'Robby', status: 'online', viewers: 4 },
                        JSON.stringify({ robot_id: '101', robot_name: 'Second bot' }),
                        { robots: [{ robot_id: '102', robot_name: 'Nested bot' }] },
                    ],
                }),
            };
        }
        return { ok: false, status: 404, text: async () => '{}' };
    };

    const app = express();
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/v1/connections', connections.router({
        requireAuth, maxPerPlatform: 2, addLimit: 20, windowMs: 60_000, fetchImpl,
        robotstreamer: { outboundLimit: 7, signInLimit: 2, refreshLimit: 10 },
    }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const tok = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);
    const as = async (id) => ({ authorization: `Bearer ${await tok(id)}` });
    const now = Math.floor(Date.now() / 1000);
    const svc = (site, cap = [connections.SERVICE_CAPABILITY]) => serviceAuth.signServiceToken({
        iss: ISSUER, sub: `svc:${site}`, actor_type: 'service', aud: ['openvibe.network'], cap,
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

    try {
        // Sign in with the password: the token is stored sealed as a connection, and neither token nor password leaks.
        let r = await call('POST', '/api/v1/connections/robotstreamer/sign-in', {
            headers: await as(41), body: { user_name: 'rs-owner', password: PASSWORD },
        });
        assert.strictEqual(r.status, 200, r.text);
        const conn = r.body.connection;
        assert.deepStrictEqual([conn.platform, conn.account_id, conn.label, conn.state, conn.has_secret], ['robotstreamer', '4242', 'rs-owner', 'linked', true]);
        assert.ok(!r.text.includes(TOKEN) && !r.text.includes(PASSWORD) && !r.text.includes('secret_enc'));
        const stored = await db.prepare('SELECT * FROM connections WHERE id = ?').get(conn.id);
        assert.ok(stored.secret_enc && !stored.secret_enc.includes(TOKEN) && !stored.secret_enc.includes(PASSWORD));
        assert.strictEqual(connections.openSecret(config, stored), TOKEN, 'the RobotStreamer token round-trips under the connection keyring');
        const audit0 = await db.prepare("SELECT details FROM audit_log WHERE action = 'connection.rs_sign_in' ORDER BY id DESC LIMIT 1").get();
        assert.ok(audit0 && !String(audit0.details).includes(TOKEN) && !String(audit0.details).includes(PASSWORD), 'the sign-in audit carries no token or password');
        assert.strictEqual(calls.length, 1);
        assert.ok(calls[0].url.endsWith('/v1/login') && calls[0].body.password === PASSWORD);

        // Wrong password is refused without creating a second connection.
        assert.strictEqual((await call('POST', '/api/v1/connections/robotstreamer/sign-in', {
            headers: await as(42), body: { user_name: 'rs-owner', password: 'wrong-password' },
        })).status, 401);
        assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM connections WHERE subject_id = ?').get(BOB)).n), 0);
        calls.length = 0;

        // Targets: first read fetches robots; a second read within 5 minutes is served from the cache with no outbound call.
        r = await call('GET', `/api/v1/connections/robotstreamer/${conn.id}/targets`, { headers: await as(41) });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.cached, false);
        assert.deepStrictEqual(r.body.targets.map((t) => [t.robot_id, t.robot_name, t.status, t.viewers]), [
            ['100', 'Robby', 'online', 4], ['101', 'Second bot', 'offline', 0], ['102', 'Nested bot', 'offline', 0],
        ]);
        assert.ok(!r.text.includes(TOKEN));
        const afterFirst = calls.length;
        assert.strictEqual(afterFirst, 1, 'one get_user_settings call populates the cache');
        assert.deepStrictEqual(calls[0].body, { user_name: 'rs-owner', token: TOKEN });

        r = await call('GET', `/api/v1/connections/robotstreamer/${conn.id}/targets`, { headers: await as(41) });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.cached, true, 'a second targets read in the cache window is cached');
        assert.deepStrictEqual(r.body.targets.map((t) => t.robot_id), ['100', '101', '102']);
        assert.strictEqual(calls.length, afterFirst, 'the cached second read makes no outbound call');
        r = await call('GET', `/api/v1/connections/${conn.id}/targets`, { headers: await as(41) });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.cached, true, 'the shared /:id/targets path also serves robotstreamer targets from the cache');
        assert.strictEqual(calls.length, afterFirst);

        // Isolation and per-site grants: another person never sees the row; a granted site reads cached targets,
        // an ungranted site is refused.
        assert.strictEqual((await call('GET', `/api/v1/connections/robotstreamer/${conn.id}/targets`, { headers: await as(42) })).status, 404);
        const grant = await call('POST', '/api/v1/connections/grants', { headers: await as(41), body: { site: 'live', platform: 'robotstreamer' } });
        assert.strictEqual(grant.status, 201, grant.text);
        const live = svc('live');
        r = await call('GET', `/api/v1/connections/robotstreamer/${conn.id}/targets`, { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.cached, true);
        assert.strictEqual((await call('GET', `/api/v1/connections/robotstreamer/${conn.id}/targets`, { headers: { authorization: `Bearer ${svc('tools')}`, 'x-ov-subject': ANN } })).status, 403);
        assert.strictEqual((await call('GET', `/api/v1/connections/robotstreamer/${conn.id}/targets`, { headers: { authorization: `Bearer ${svc('live', ['network.blocks.read'])}`, 'x-ov-subject': ANN } })).status, 403);
        assert.strictEqual((await call('POST', '/api/v1/connections/robotstreamer/sign-in', {
            headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN }, body: { user_name: 'rs-owner', password: PASSWORD },
        })).status, 403, 'a site token cannot sign in a person');

        // Tampered token: the target read is refused, the connection is marked needs_sign_in, and the audit has no token.
        r = await call('PATCH', `/api/v1/connections/${conn.id}`, { headers: await as(41), body: { secret: TAMPERED } });
        assert.strictEqual(r.status, 200, r.text);
        r = await call('GET', `/api/v1/connections/robotstreamer/${conn.id}/targets`, { headers: await as(41) });
        assert.deepStrictEqual([r.status, r.body.code], [409, 'connections.needs_sign_in']);
        assert.ok(!r.text.includes(TAMPERED));
        assert.strictEqual((await db.prepare('SELECT state FROM connections WHERE id = ?').get(conn.id)).state, 'needs_sign_in');
        const failAudit = await db.prepare("SELECT details FROM audit_log WHERE action = 'connection.rs_target_failed' ORDER BY id DESC LIMIT 1").get();
        assert.ok(failAudit && !String(failAudit.details).includes(TAMPERED));

        // Re-signing in restores the connection; refresh bypasses the cache on demand until the global outbound cap.
        r = await call('POST', '/api/v1/connections/robotstreamer/sign-in', { headers: await as(41), body: { user_name: 'rs-owner', password: PASSWORD } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.connection.state, 'linked');
        assert.strictEqual((await db.prepare('SELECT state FROM connections WHERE id = ?').get(conn.id)).state, 'linked');

        r = await call('GET', `/api/v1/connections/robotstreamer/${conn.id}/targets`, { headers: await as(41) });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.cached, false);
        const beforeRefresh = calls.length;
        r = await call('POST', `/api/v1/connections/robotstreamer/${conn.id}/refresh`, { headers: await as(41) });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.cached, false);
        assert.strictEqual(calls.length, beforeRefresh + 1, 'refresh on demand makes one outbound call');
        const beforeCap = calls.length;
        r = await call('POST', `/api/v1/connections/robotstreamer/${conn.id}/refresh`, { headers: await as(41) });
        assert.deepStrictEqual([r.status, r.body.code], [429, 'connections.rate_limited'], 'the global outbound cap refuses beyond its window');
        assert.ok(Number(r.headers.get('retry-after')) >= 1);
        assert.strictEqual(calls.length, beforeCap, 'a capped call makes no outbound request');

        // Sign-ins are rate limited per person as well.
        r = await call('POST', '/api/v1/connections/robotstreamer/sign-in', { headers: await as(41), body: { user_name: 'rs-owner', password: PASSWORD } });
        assert.deepStrictEqual([r.status, r.body.code], [429, 'connections.rate_limited']);
        assert.ok(Number(r.headers.get('retry-after')) >= 1);
    } finally {
        server.close();
    }
    quiet('connections RobotStreamer: sealed password sign-in, cached robot targets, cache refresh, global outbound cap, per-site grants and tampered-token needs_sign_in pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
