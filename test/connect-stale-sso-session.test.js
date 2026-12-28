'use strict';
// The Apps page (server/connect/page.js createAppsPage) and "Connect with <app>" (server/connect/oauth.js) are drawn
// and started as the page cookie's session (or a Bearer), the one the page's own calls and its Needs you poll go as
// (public/js/connect.js), never as the cross-site ov_sso cookie. A page load always carries the Lax page cookie, so
// ov_sso without it is a sign-out whose httpOnly ov_sso was left behind (server/auth/session.js silentSignInToken):
// the browser is signed out, and no account's apps, log, asks or new connection belong to it.
// A stand-in database and an HS256 key; no network.
//   node test/connect-stale-sso-session.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { createAppsPage } = require('../server/connect/page');
const oauth = require('../server/connect/oauth');

const KEY = 'connect-stale-sso-key';
const ISS = 'https://openvibe.network';
const config = { baseUrl: ISS, jwt: { issuer: ISS }, secrets: { key: crypto.randomBytes(32).toString('base64') } };
const person = { id: 7, username: 'bea', subject_id: 'usr_bea', role: 'user', is_banned: 0, token_valid_after: null };
// users answers the person; connect_approvals one private ask of theirs; every other table is empty.
const db = { prepare: (sql) => ({
    get: async () => (/FROM users/i.test(sql) ? person : null),
    all: async () => (/connect_approvals/.test(sql) ? [{ id: 'apr_b', subject: 'usr_bea', app: 'slack', action: 'send', summary: 'B’s private ask', state: 'pending', created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600e3).toISOString() }] : []),
    run: async () => ({ changes: 0 }),
}) };
const authCtx = { db, publicKey: KEY, config };
const B = jwt.sign({ sub: 7, id: 7, subject_id: 'usr_bea', username: 'bea' }, KEY, { algorithm: 'HS256', issuer: ISS, expiresIn: '1h' });

(async () => {
    const app = express();
    app.use(cookieParser());
    app.use(oauth.createOAuthRoutes({ db, config, authCtx, env: { NOTION_OAUTH_CLIENT_ID: 'id-1', NOTION_OAUTH_CLIENT_SECRET: 'secret-2' } }));
    app.get('/apps', createAppsPage({ db, config, gateway: { listLog: async () => [] }, authCtx }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    // http.request, not fetch: the start route checks the host it was asked on, and fetch drops a Host header.
    const get = (path, cookie, extra = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, headers: { host: 'openvibe.network', 'sec-fetch-dest': 'document', ...(cookie ? { cookie } : {}), ...extra } }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || null, body }));
        });
        req.on('error', reject); req.end();
    });
    try {
        // The page cookie: B's own page, with B's ask.
        let r = await get('/apps', `ov_token=${B}; ov_sso=${B}`);
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.includes('id="ovk-needs-you"') && r.body.includes('B’s private ask'), 'signed in: B’s page');

        // ov_sso alone (B signed out here; the httpOnly cookie was left behind). Before, the page was drawn for B from
        // ov_sso: B's apps, log and private ask on a browser signed out of B. Now it is the visitors' page.
        r = await get('/apps', `ov_sso=${B}`);
        assert.strictEqual(r.status, 200);
        assert.ok(!r.body.includes('id="ovk-needs-you"'), 'no Needs you for a signed-out browser');
        assert.ok(!r.body.includes('B’s private ask'), 'nothing of B’s');
        // A frame or a browser without fetch metadata: the same (the page is never drawn from ov_sso).
        r = await get('/apps', `ov_sso=${B}`, { 'sec-fetch-dest': '' });
        assert.ok(!r.body.includes('B’s private ask'), 'no fetch metadata: nothing of B’s either');

        // Connect with Notion as the page cookie's person: it goes to Notion with a state for B.
        r = await get('/apps/notion/oauth/start', `ov_token=${B}`);
        assert.strictEqual(r.status, 302);
        assert.ok(/^https:\/\/api\.notion\.com\//.test(r.location), `signed in: on to Notion (${r.location})`);
        // ov_sso alone. Before, the start took it for B and sent the browser on to connect Notion to B's account. Now
        // nobody is signed in: the sign-in page first.
        r = await get('/apps/notion/oauth/start', `ov_sso=${B}`);
        assert.strictEqual(r.status, 302);
        assert.ok(/^\/login\?next=/.test(r.location), `signed out: sign in first (${r.location})`);
    } finally { server.close(); }
    console.log('connect-stale-sso-session: the Apps page and Connect with an app go as the page cookie, never a leftover ov_sso');
})().catch((e) => { console.error(e); process.exit(1); });
