'use strict';
// Session-token confusion and revocation:
//  - a FedCM assertion (typ fedcm, minted for one RP origin) is not a Network session anywhere
//  - nor is a token Network signs for another audience alone (an app's id_token, history's AI token, a viewer token)
//  - a token revoked by a password change (token_valid_after) cannot start an OAuth sign-in
//  - refresh tokens issued before a password change stop working
//   node test/security-session.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const { verifySession } = require('../server/auth/session');
const { signAssertion } = require('../server/auth/fedcm');

(async () => {
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-secsess-'));
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
await db.prepare("UPDATE oauth_clients SET client_secret = 'live-secret' WHERE client_id = 'live'").run();
await db.prepare("INSERT INTO users (id, username, password_hash) VALUES (7, 'viewer', 'x')").run();
await db.prepare("INSERT INTO users (id, username, password_hash) VALUES (8, 'changed', 'x')").run();

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const ISSUER = 'https://openvibe.network';
const config = { baseUrl: ISSUER, loginUrl: ISSUER, networkUrl: ISSUER, jwt: { issuer: ISSUER, accessTokenExpiry: '1h', refreshTokenExpiry: '30d' } };
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.locals.db = db;
app.locals.config = config;
app.locals.privateKey = keys.privateKey;
app.locals.publicKey = keys.publicKey;
app.use('/oauth', require('../server/auth/oauth-routes'));
app.use('/api/auth', require('../server/auth/routes'));
app.use('/internal', require('../server/internal/routes'));
const server = http.createServer(app);

const REDIRECT = 'https://openvibe.live/api/auth/callback';
const ctx = { db, publicKey: keys.publicKey, privateKey: keys.privateKey, config };
const user7 = await db.prepare('SELECT * FROM users WHERE id = 7').get();
const assertion = signAssertion(user7, 'https://evil.openvibe.tools', 'n', ctx);
const sign = (sub, opts = {}) => jwt.sign({ sub, id: sub, username: 'u' }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h', ...opts });

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
        .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));

    // ── FedCM assertions are not sessions ────────────────────────────
    assert.ok(!(await verifySession(sign(7), ctx)).error, 'a normal user token is a session');
    assert.ok((await verifySession(assertion, ctx)).error, 'a FedCM assertion is not a Network session');
    let r = await post('/oauth/confirm', { token: assertion, client_id: 'live', redirect_uri: REDIRECT });
    assert.strictEqual(r.status, 401, 'a FedCM assertion cannot sign in to another client through /oauth/confirm');
    r = await post('/api/auth/refresh', {}, { authorization: `Bearer ${assertion}` });
    assert.strictEqual(r.status, 401, 'a FedCM assertion cannot be refreshed into a full session');
    // ── Tokens Network signs for someone else are not sessions ───────
    // The same key signs a person's tokens for other audiences only, with their sub and no typ: an app's OIDC id_token
    // (aud = the client), history's minute-long openvibe.ai token, a shared item's viewer token for its service. None
    // is a Network session: not on the guard, not renewed after its exp, not refreshed or turned into a sign-in.
    const { idToken } = require('../server/auth/oidc');
    const { aiPersonToken } = require('../server/history/routes');
    const { mintViewerToken } = require('../server/sharing/item');
    const { signToken } = require('../server/auth/routes');
    assert.ok(!(await verifySession(signToken(user7, keys.privateKey, config), ctx)).error, 'the session Network signs names Network: still a session');
    const nowS = Math.floor(Date.now() / 1000);
    const foreign = {
        'an app\'s id_token': idToken({ user: user7, clientId: 'live', nonce: 'n', privateKey: keys.privateKey, issuer: ISSUER }),
        'history\'s AI token': aiPersonToken({ privateKey: keys.privateKey, issuer: ISSUER, user: user7, subjectId: 'usr_01JTEST0000000000000000000', nowMs: Date.now() }),
        'history\'s AI token past its minute': aiPersonToken({ privateKey: keys.privateKey, issuer: ISSUER, user: user7, subjectId: 'usr_01JTEST0000000000000000000', nowMs: Date.now() - 3600_000 }),
        'a shared item\'s viewer token': mintViewerToken({ privateKey: keys.privateKey, issuer: ISSUER }, user7, 'openvibe.media'),
        'a token for one other audience': jwt.sign({ sub: 7, id: 7, username: 'viewer', iat: nowS - 7200, exp: nowS - 3600 }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, audience: 'openvibe.ai' }),
    };
    for (const [label, token] of Object.entries(foreign)) {
        assert.ok(token, label);
        const v = await verifySession(token, ctx);
        assert.ok(v.error && !v.renew, `${label} is not a Network session (${JSON.stringify(v.error || v.user && v.user.id)})`);
        r = await post('/api/auth/refresh', {}, { authorization: `Bearer ${token}` });
        assert.strictEqual(r.status, 401, `${label} cannot be refreshed into a full session (${JSON.stringify(r.body)})`);
        assert.ok(!r.body.token, `${label}: no session token comes back`);
        r = await post('/oauth/confirm', { token, client_id: 'live', redirect_uri: REDIRECT });
        assert.strictEqual(r.status, 401, `${label} cannot start a sign-in to another client`);
    }

    // ── Whom a person follows is read only with their own session ────
    // The profile card says whether the caller follows this person. An app holding the person's id_token (or any other
    // token Network signs for another reader, or a typed one) is not that person here: the card says false for it.
    await db.prepare('INSERT INTO follows (follower_id, followed_id) VALUES (7, 8)').run();
    const card = (id, token) => fetch(`${base}/api/auth/users/${id}/card`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
        .then(async (x) => ({ status: x.status, body: await x.json().catch(() => ({})) }));
    r = await card(8, signToken(user7, keys.privateKey, config));
    assert.deepStrictEqual([r.status, r.body.user && r.body.user.is_following], [200, true], 'the follower\'s own session sees it follows');
    r = await card(8);
    assert.deepStrictEqual([r.status, r.body.user.is_following], [200, false], 'no token: not following');
    for (const [label, token] of Object.entries({ ...foreign, 'a FedCM assertion': assertion })) {
        r = await card(8, token);
        assert.deepStrictEqual([r.status, r.body.user.is_following], [200, false], `${label} cannot read whom the person follows`);
    }

    // POST /internal/verify-token (key-only, no caller left) was deleted when the shared key was retired (plan T2):
    // services verify tokens offline against the JWKS. The gate answers before routing, so the removed path
    // is indistinguishable from every other unauthenticated internal call: 401, no route behind it.
    r = await post('/internal/verify-token', { token: sign(7) }, {});
    assert.strictEqual(r.status, 401); assert.strictEqual(r.body.code, 'token.missing');
    r = await fetch(`${base}/internal/verify-token`, { headers: { 'x-internal-key': 'k'.repeat(32) } }).then((x) => x.status);
    assert.strictEqual(r, 401, 'and the retired key does not resurrect it');
    // nginx lets only loopback reach `location ~* ^/internal(/|$)` (every spelling); the app also keeps
    // the internal router to the lowercase path, so another spelling never reaches it either way.
    const get = (p, headers) => fetch(base + p, { headers }).then((x) => x.status);
    assert.strictEqual(await get('/INTERNAL/coins/stats', {}), 404, '/INTERNAL/... is not the internal API');
    assert.strictEqual(await get('/Internal/coins/stats', {}), 404);
    assert.strictEqual(await get('/internal/coins/stats', { 'x-internal-key': 'k'.repeat(32) }), 401, 'the retired internal key');
    // The equivalent check for a wrong credential: a bearer that is not one of Network's own tokens.
    assert.strictEqual(await get('/internal/coins/stats', { 'x-internal-key': 'k'.repeat(32), authorization: `Bearer ${sign(7)}` }), 401, 'a user session is not a service token');
    assert.strictEqual(await get('/internal/coins/stats', {}), 401, 'no key, no token');

    // ── Revoked tokens (password changed after iat) ──────────────────
    const old = sign(8, { expiresIn: '1h' });
    // one refresh token issued before the change
    r = await post('/oauth/confirm', { token: old, client_id: 'live', redirect_uri: REDIRECT });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const code = new URL(r.body.redirect).searchParams.get('code');
    const t = await post('/oauth/token', { grant_type: 'authorization_code', client_id: 'live', client_secret: 'live-secret', code, redirect_uri: REDIRECT });
    assert.strictEqual(t.status, 200, JSON.stringify(t.body));
    // backdate what was issued so far, then change the password now
    await db.prepare("UPDATE oauth_tokens SET created_at = datetime('now', '-10 minutes') WHERE user_id = 8").run();
    await db.prepare("UPDATE users SET token_valid_after = ov_now() WHERE id = 8").run();
    const stale = jwt.sign({ sub: 8, id: 8, username: 'changed', iat: Math.floor(Date.now() / 1000) - 600 }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' });
    assert.ok((await verifySession(stale, ctx)).error, 'the session guard refuses the revoked token');
    await db.prepare('INSERT INTO follows (follower_id, followed_id) VALUES (8, 7)').run();
    assert.strictEqual((await card(7, stale)).body.user.is_following, false, 'nor can a revoked token read whom the person follows');
    assert.strictEqual((await card(7, jwt.sign({ sub: 8, id: 8, username: 'changed', iat: Math.floor(Date.now() / 1000) + 5 }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' }))).body.user.is_following, true, 'a session signed after the change can');
    r = await post('/oauth/confirm', { token: stale, client_id: 'live', redirect_uri: REDIRECT });
    assert.strictEqual(r.status, 401, 'a revoked token cannot start an OAuth sign-in');
    r = await post('/oauth/token', { grant_type: 'refresh_token', client_id: 'live', client_secret: 'live-secret', refresh_token: t.body.refresh_token });
    assert.strictEqual(r.status, 400, 'a refresh token issued before the password change is dead');
    assert.strictEqual(r.body.error, 'invalid_grant');

    // an unaffected user keeps refreshing, and rotation still works
    r = await post('/oauth/confirm', { token: sign(7), client_id: 'live', redirect_uri: REDIRECT });
    const t7 = await post('/oauth/token', { grant_type: 'authorization_code', client_id: 'live', client_secret: 'live-secret', code: new URL(r.body.redirect).searchParams.get('code'), redirect_uri: REDIRECT });
    assert.strictEqual(t7.status, 200);
    r = await post('/oauth/token', { grant_type: 'refresh_token', client_id: 'live', client_secret: 'live-secret', refresh_token: t7.body.refresh_token });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await post('/oauth/token', { grant_type: 'refresh_token', client_id: 'live', client_secret: 'live-secret', refresh_token: t7.body.refresh_token });
    assert.strictEqual(r.status, 400, 'a rotated refresh token is single-use');
    r = await post('/oauth/token', { grant_type: 'refresh_token', client_id: 'live', client_secret: 'wrong-secret', refresh_token: t7.body.refresh_token });
    assert.strictEqual(r.status, 401, 'wrong client secret');

    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('session token confusion and revocation: all checks passed');
})().catch((err) => { console.error(err); server.close(); process.exit(1); });
})().catch(err => { console.error(err); process.exit(1); });
