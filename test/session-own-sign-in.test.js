'use strict';
// A Network session is only what Network's own sign-in made (server/auth/session.js isUserSessionClaims): every such
// token names openvibe.network among its audiences. Each real kind still works where it worked:
//  - the sign-in session (signToken), its refresh, the account switch (POST /api/auth/sessions)
//  - a site's OAuth access token and the phone app's session token (issueTokenPair)
//  - the extension's (companion) token on the Dock guard
//  - a delegated token at the service it names, a Connect key and a service token at Connect
//  - a session signed before this change and still inside its renewal window
// and a person token made for another reader (an app's id_token, a shared item's viewer token) is no session route's.
//   node test/session-own-sign-in.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const { verifySession, isUserSessionClaims } = require('../server/auth/session');
const { verifyDockSession } = require('../server/auth/dock-tokens');
const { signToken } = require('../server/auth/routes');
const { issueTokenPair } = require('../server/auth/oauth-routes');
const { idToken } = require('../server/auth/oidc');
const { mintViewerToken } = require('../server/sharing/item');
const { resolveCaller } = require('../server/connect/auth');
const callers = require('../server/connect/callers');
const { verifyUserToken } = require('openvibe-sdk/auth');
const { delegatedClaims } = require('openvibe-sdk/auth/delegated');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    await db.prepare("UPDATE oauth_clients SET client_secret = 'live-secret' WHERE client_id = 'live'").run();
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id) VALUES (7, 'viewer', 'x', 'usr_01JTEST0000000000000000007')").run();

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const ISSUER = 'https://openvibe.network';
    const config = { baseUrl: ISSUER, loginUrl: ISSUER, networkUrl: ISSUER, jwt: { issuer: ISSUER, accessTokenExpiry: '1h', refreshTokenExpiry: '30d' } };
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/oauth', require('../server/auth/oauth-routes'));
    app.use('/api/auth', require('../server/auth/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (method, p, token, body) => fetch(base + p, {
        method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
    const me = (token) => call('GET', '/api/auth/me', token);

    const ctx = { db, publicKey: keys.publicKey, config };
    const user = await db.prepare('SELECT * FROM users WHERE id = 7').get();
    const req = { app: { locals: { privateKey: keys.privateKey } }, headers: {} };
    const client = (id) => db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(id);
    const nowS = Math.floor(Date.now() / 1000);

    try {
        // ── Sign-in: the session signToken makes is a session on the guard ──
        const session = signToken(user, keys.privateKey, config);
        assert.ok(jwt.decode(session).aud.includes('openvibe.network'), 'the sign-in session names Network');
        let r = await me(session);
        assert.strictEqual(r.status, 200, `the sign-in session opens /api/auth/me (${JSON.stringify(r.body)})`);
        assert.strictEqual(r.body.user.id, 7);

        // ── Refresh: an expired session inside its window is renewed, and the new one works ──
        const expired = jwt.sign({ ...jwt.decode(session), iat: nowS - 7200, exp: nowS - 3600 }, keys.privateKey, { algorithm: 'RS256' });
        r = await call('POST', '/api/auth/refresh', expired);
        assert.strictEqual(r.status, 200, `an expired session is refreshed (${JSON.stringify(r.body)})`);
        assert.ok(r.body.token);
        assert.strictEqual((await me(r.body.token)).status, 200, 'the refreshed session opens /api/auth/me');

        // ── Account switch: the session POST /api/auth/sessions hands back works ──
        r = await call('POST', '/api/auth/sessions', session, { device_name: 'test' });
        assert.strictEqual(r.status, 200, `the account switch answers (${JSON.stringify(r.body)})`);
        assert.strictEqual((await me(r.body.token)).status, 200, 'the account-switch session opens /api/auth/me');

        // ── A site's sign-in (OAuth code flow with openid): the access token is a session, its id_token is not ──
        const REDIRECT = 'https://openvibe.live/api/auth/callback';
        r = await call('POST', '/oauth/confirm', null, { token: session, client_id: 'live', redirect_uri: REDIRECT, scope: 'openid profile' });
        assert.strictEqual(r.status, 200, `the site sign-in is confirmed (${JSON.stringify(r.body)})`);
        const code = new URL(r.body.redirect).searchParams.get('code');
        r = await call('POST', '/oauth/token', null, { grant_type: 'authorization_code', client_id: 'live', client_secret: 'live-secret', code, redirect_uri: REDIRECT });
        assert.strictEqual(r.status, 200, `the code is redeemed (${JSON.stringify(r.body)})`);
        assert.ok(r.body.id_token, 'scope openid gives an id_token');
        assert.strictEqual((await me(r.body.access_token)).status, 200, 'a site\'s OAuth access token opens /api/auth/me');
        const siteIdToken = r.body.id_token;
        r = await call('POST', '/oauth/token', null, { grant_type: 'refresh_token', client_id: 'live', client_secret: 'live-secret', refresh_token: r.body.refresh_token });
        assert.strictEqual(r.status, 200, `the site's refresh token still turns (${JSON.stringify(r.body)})`);
        assert.strictEqual((await me(r.body.access_token)).status, 200, 'the refreshed site access token opens /api/auth/me');

        // ── The phone app's session token (issueTokenPair, session client) ──
        const phone = await issueTokenPair(db, config, req, user, await client('link'), {}, 'profile theme', { session: true });
        assert.ok(!(await verifySession(phone.accessToken, ctx)).error, 'the phone app\'s session token is a session');
        assert.strictEqual((await me(phone.accessToken)).status, 200, 'the phone app\'s session token opens /api/auth/me');

        // ── The extension (companion): its token works on the Dock guard and stays off the session guard ──
        const companion = await issueTokenPair(db, config, req, user, await client('companion'), {}, 'dock', {});
        assert.ok(!(await verifyDockSession(companion.accessToken, ctx)).error, 'the companion token works on the Dock guard');
        assert.ok((await verifySession(companion.accessToken, ctx)).error, 'the companion token is not a full session (as before)');

        // ── A delegated token works at the service it names, and is not a Network session (as before) ──
        const del = jwt.sign(delegatedClaims({ user, by: 'svc:codes', services: ['design'], issuer: ISSUER }), keys.privateKey, { algorithm: 'RS256' });
        const delOk = await verifyUserToken(del, { publicKey: keys.publicKey, issuer: ISSUER, audience: 'openvibe.network', delegated: { service: 'design' } });
        assert.strictEqual(String(delOk.sub), '7', 'a delegated token is accepted by the service it names');
        assert.ok((await verifySession(del, ctx)).error, 'a delegated token is not a Network session (as before)');

        // ── API tokens at Connect: a key, a service token for a person, and the person's own session ──
        const connectReq = (t) => ({ headers: { authorization: `Bearer ${t}` } });
        const { key } = await callers.createKeyCaller(db, user.subject_id, 'test key');
        let c = await resolveCaller(db, connectReq(key), { config, publicKey: keys.publicKey, issuer: ISSUER });
        assert.ok(c.ok && c.kind === 'key', `a Connect key still works (${JSON.stringify(c)})`);
        const svc = require('openvibe-contracts').serviceAuth.signServiceToken({
            iss: ISSUER, sub: 'svc:codes', actor_type: 'service', aud: ['openvibe.network'], cap: ['network.connect.act'],
            on_behalf_of: user.subject_id, iat: nowS, exp: nowS + 300, jti: `tok_${crypto.randomBytes(8).toString('hex')}`,
        }, keys.privateKey);
        c = await resolveCaller(db, connectReq(svc), { config, publicKey: keys.publicKey, issuer: ISSUER });
        assert.ok(c.ok && c.kind === 'service', `a service token for a person still works at Connect (${JSON.stringify(c)})`);
        c = await resolveCaller(db, connectReq(session), { config, publicKey: keys.publicKey, issuer: ISSUER });
        assert.ok(c.ok && c.kind === 'person', 'the person\'s session still works at Connect');

        // ── A session signed before this change, still inside its renewal window ──
        // signToken and issueTokenPair have named openvibe.network since this repository began, so an old session has
        // the same audience as a new one: nothing to sign anybody out over. Seven-day tokens, 60-day window.
        const old = jwt.sign({ sub: 7, id: 7, username: 'viewer', role: 'user', iat: nowS - 40 * 86400, exp: nowS - 33 * 86400 },
            keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, audience: ['openvibe.live', 'openvibe.tools', 'openvibe.games', 'openvibe.media', 'openvibe.network'] });
        const oldOut = await verifySession(old, ctx);
        assert.ok(!oldOut.error && oldOut.renew, 'a session from before this change is still a session, and renews');
        r = await call('POST', '/api/auth/refresh', old);
        assert.strictEqual(r.status, 200, 'a session from before this change still refreshes');
        assert.ok(isUserSessionClaims({ sub: 7 }), 'claims with no audience at all (a hand-made test token) still count');

        // ── A person token for another reader is not a session ──
        const viewer = mintViewerToken({ privateKey: keys.privateKey, issuer: ISSUER }, user, 'openvibe.media');
        const foreign = {
            'a site\'s id_token': siteIdToken,
            'an app\'s id_token': idToken({ user, clientId: 'live', nonce: 'n', privateKey: keys.privateKey, issuer: ISSUER }),
            'a shared item\'s viewer token': viewer,
            'a token for one other reader, expired': jwt.sign({ sub: 7, id: 7, username: 'viewer', iat: nowS - 7200, exp: nowS - 3600 }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, audience: 'openvibe.media' }),
        };
        for (const [label, token] of Object.entries(foreign)) {
            assert.ok(token, label);
            const v = await verifySession(token, ctx);
            assert.ok(v.error && !v.renew, `${label} is not a Network session`);
            r = await me(token);
            assert.strictEqual(r.status, 401, `${label} does not open /api/auth/me`);
            r = await call('POST', '/api/auth/refresh', token);
            assert.strictEqual(r.status, 401, `${label} is not refreshed into a session`);
            assert.ok(!r.body.token, `${label}: no session comes back`);
            r = await call('POST', '/oauth/confirm', null, { token, client_id: 'live', redirect_uri: REDIRECT });
            assert.strictEqual(r.status, 401, `${label} does not start a sign-in`);
        }
        console.log('session-own-sign-in: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
