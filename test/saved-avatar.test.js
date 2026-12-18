'use strict';
// GET /api/auth/saved-avatar: the sign-in chooser's refresh read (audit B round 4).
//   - Bearer-only: a cookie alone gets nothing, and the answer is the token
//     owner's own {id, avatar_url} -- two accounts, two answers, never crossed;
//   - non-renewing and cookie-less: a token past half its life (renewal due
//     under requireAuth, proven against /api/auth/me on the same token) gets
//     NO fresh token and NO session cookie here, so opening the chooser can
//     never sign a remembered account in.
// node --import ./test/helpers/pg-preload.mjs test/saved-avatar.test.js
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');

(async () => {
    const db = getDb();
    await db.prepare("INSERT INTO users (id, username, email, password_hash, email_verified, avatar_url) VALUES (9201, 'svana', 'svana@example.test', 'x', 1, 'https://cdn.example.test/ana.png'), (9202, 'svbo', 'svbo@example.test', 'x', 1, NULL)").run();
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const ana = await db.prepare('SELECT * FROM users WHERE id = 9201').get();
    const bo = await db.prepare('SELECT * FROM users WHERE id = 9202').get();
    // Renewal-due tokens: issued 2000 s ago of a 3600 s life (past half), not expired.
    const now = Math.floor(Date.now() / 1000);
    const dueToken = (u) => jwt.sign({ sub: u.id, id: u.id, username: u.username, iat: now - 2000, exp: now + 1600 }, keys.privateKey, { algorithm: 'RS256', issuer: config.jwt.issuer });
    const tokenA = dueToken(ana);
    const tokenB = dueToken(bo);
    const freshA = require('../server/auth/routes').signToken(ana, keys.privateKey, config);

    const authRoutes = require('../server/auth/routes');
    const app = express();
    app.use(express.json());
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/auth', authRoutes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, headers = {}) => {
        const res = await fetch(base + path, { headers });
        return { status: res.status, headers: res.headers, body: await res.json().catch(() => ({})) };
    };
    const bearer = (t) => ({ authorization: `Bearer ${t}` });
    try {
        // Each account gets its own answer.
        const a = await call('/api/auth/saved-avatar', bearer(tokenA));
        assert.strictEqual(a.status, 200, 'ana saved-avatar read answered');
        assert.deepStrictEqual(a.body.user, { id: 9201, avatar_url: 'https://cdn.example.test/ana.png' }, "the token owner's own id and photo");
        const b = await call('/api/auth/saved-avatar', bearer(tokenB));
        assert.strictEqual(b.status, 200, 'bo saved-avatar read answered');
        assert.deepStrictEqual(b.body.user, { id: 9202, avatar_url: null }, 'the other account, its own (empty) photo');

        // Non-renewing: no minted token, no session cookie, even though renewal is due.
        for (const [label, r] of [['ana', a], ['bo', b]]) {
            assert.strictEqual(r.headers.get('x-ov-token'), null, `${label}: no fresh token handed back`);
            assert.strictEqual(r.headers.get('set-cookie'), null, `${label}: no session cookie set`);
            assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', `${label}: private, never shared-cached`);
        }
        // The fixture really is renewal-due: the guarded /me DOES renew on it.
        const me = await call('/api/auth/me', bearer(tokenA));
        assert.strictEqual(me.status, 200, '/me answers the same token');
        assert.ok(me.headers.get('x-ov-token'), '/me renews the due token (the fixture is renewal-due)');

        // A fresh (not due) token also reads fine.
        const fresh = await call('/api/auth/saved-avatar', bearer(freshA));
        assert.strictEqual(fresh.status, 200, 'a fresh token reads too');
        assert.strictEqual(fresh.body.user.id, 9201, 'and it is still ana');

        // Bearer-only: the cookie alone gets nothing; garbage and nobody get 401.
        const cookieOnly = await call('/api/auth/saved-avatar', { cookie: `ov_token=${tokenA}` });
        assert.strictEqual(cookieOnly.status, 401, 'a cookie by itself is not this read');
        assert.strictEqual((await call('/api/auth/saved-avatar', bearer('not-a-token'))).status, 401, 'a garbage token is refused');
        assert.strictEqual((await call('/api/auth/saved-avatar')).status, 401, 'no token, no answer');
        console.log('saved-avatar: bearer-only, per-account, non-renewing (no token, no cookie) even when renewal is due');
    } finally {
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
