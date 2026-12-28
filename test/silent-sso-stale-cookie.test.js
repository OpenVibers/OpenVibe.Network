'use strict';
// GET /oauth/authorize?prompt=none (a site's silent sign-in) and an ov_sso cookie left behind by a sign-out.
//
// The sign-in page clears the ov_token page cookie itself; only the server moves the httpOnly ov_sso one. When the
// account chooser's late /sso/sync answer names the account before a sign-out and the connection drops before the
// correction (public/js/login.js carrySessionCookies), ov_sso still names that account with no page cookie beside it.
// A page load in the browser's own window always carries the Lax page cookie, so such a load with ov_sso alone is that
// sign-out: no code is issued, and ov_sso is cleared so /sso/check stops showing the account to other sites. A hidden
// frame from another site (no Lax cookie there) and a browser that sends no Sec-Fetch-Dest keep the ov_sso fallback.
//   node --import ./test/helpers/pg-preload.mjs test/silent-sso-stale-cookie.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const { newUserSubjectId } = require('../server/identity/subjects');

(async () => {
    const db = getDb();
    const KEY = 'silent-sso-stale-test-key';
    const ISS = 'https://openvibe.network';
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    Object.assign(app.locals, { db, privateKey: KEY, publicKey: KEY,
        config: { baseUrl: ISS, loginUrl: ISS, networkUrl: ISS, jwt: { issuer: ISS, accessTokenExpiry: '1h', refreshTokenExpiry: '30d' } } });
    app.use('/oauth', require('../server/auth/oauth-routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const u = await db.prepare("INSERT INTO users (username, password_hash, subject_id, email_verified, created_at) VALUES (?, 'x', ?, 1, '2026-01-01 00:00:00') RETURNING *")
            .get('silentstale', newUserSubjectId());
        const T = Math.floor(Date.now() / 1000);
        const B = jwt.sign({ sub: u.id, id: u.id, subject_id: u.subject_id, username: u.username, role: u.role, iat: T - 60, exp: T + 3600 }, KEY, { algorithm: 'HS256', issuer: ISS });
        const REDIRECT = 'https://openvibe.live/api/auth/callback';
        const authorize = `/oauth/authorize?${new URLSearchParams({ client_id: 'live', redirect_uri: REDIRECT, response_type: 'code', scope: 'profile', state: 's', prompt: 'none' })}`;
        const silent = async (cookie, dest) => {
            const r = await fetch(base + authorize, { redirect: 'manual', headers: { cookie, ...(dest ? { 'sec-fetch-dest': dest } : {}) } });
            await r.text();
            const loc = new URL(r.headers.get('location') || 'x:/');
            const set = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
            return { status: r.status, code: loc.searchParams.get('code'), error: loc.searchParams.get('error'), sso: set.find((c) => c.startsWith('ov_sso=')) || null, login: r.headers.get('set-login') };
        };

        // The sign-out's leftover: a page load with ov_sso and no page cookie. Before, ov_sso was taken for the session
        // and the site got a code for the account the person had just signed out of.
        let r = await silent(`ov_sso=${B}`, 'document');
        assert.strictEqual(r.status, 302);
        assert.strictEqual(r.code, null, 'no sign-in code for a session the browser signed out of');
        assert.strictEqual(r.error, 'login_required');
        assert.ok(r.sso && /^ov_sso=;/.test(r.sso) && /Expires=Thu, 01 Jan 1970/.test(r.sso), `the leftover ov_sso is cleared: ${r.sso}`);
        assert.strictEqual(r.login, 'logged-out');

        // The page cookie on a page load: signed in as before.
        r = await silent(`ov_token=${B}; ov_sso=${B}`, 'document');
        assert.ok(r.code, 'the page cookie still signs in silently');
        r = await silent(`ov_token=${B}`, 'document');
        assert.ok(r.code, 'with the page cookie alone too');

        // A hidden frame from another site sends no Lax cookie: ov_sso is its only session, as before.
        r = await silent(`ov_sso=${B}`, 'iframe');
        assert.ok(r.code, 'a hidden frame still signs in through ov_sso');
        assert.strictEqual(r.sso && /^ov_sso=;/.test(r.sso), false, 'and it is not cleared');
        // A browser that sends no Sec-Fetch-Dest: unchanged.
        r = await silent(`ov_sso=${B}`, null);
        assert.ok(r.code, 'no fetch metadata: the fallback stays');

        // No cookie at all: nobody.
        r = await silent('', 'document');
        assert.strictEqual(r.error, 'login_required');
        assert.strictEqual(r.sso, null, 'nothing to clear');
    } finally { server.close(); }
    console.log('silent-sso-stale-cookie: a page load with ov_sso alone signs no one in and clears it; frames and the page cookie unchanged');
})().catch((e) => { console.error(e); process.exit(1); });
