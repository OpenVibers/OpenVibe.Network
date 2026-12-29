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
const other = { id: 8, username: 'ada', subject_id: 'usr_ada', role: 'user', is_banned: 0, token_valid_after: null };
// `usersDown`: the users table fails (the session cannot be checked).
let usersDown = false;
// users answers the person by id; connect_approvals one private ask of theirs; every other table is empty.
const db = { prepare: (sql) => ({
    get: async (id) => {
        if (!/FROM users/i.test(sql)) return null;
        if (usersDown) throw new Error('database unavailable');
        return Number(id) === 8 ? other : person;
    },
    all: async () => (/connect_approvals/.test(sql) ? [{ id: 'apr_b', subject: 'usr_bea', app: 'slack', action: 'send', summary: 'B’s private ask', state: 'pending', created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600e3).toISOString() }] : []),
    run: async () => ({ changes: 0 }),
}) };
const authCtx = { db, publicKey: KEY, config };
const B = jwt.sign({ sub: 7, id: 7, subject_id: 'usr_bea', username: 'bea' }, KEY, { algorithm: 'HS256', issuer: ISS, expiresIn: '1h' });
const A = jwt.sign({ sub: 8, id: 8, subject_id: 'usr_ada', username: 'ada' }, KEY, { algorithm: 'HS256', issuer: ISS, expiresIn: '1h' });
// Notion's token endpoint, stubbed: every exchange is recorded and refused, so a callback that would store tokens ends
// 'failed' after one call, and one that refuses first makes none.
const tokenCalls = [];
const fetchImpl = async (url) => { tokenCalls.push(String(url)); return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } }); };

(async () => {
    const app = express();
    app.use(cookieParser());
    app.use(oauth.createOAuthRoutes({ db, config, authCtx, fetchImpl, env: { NOTION_OAUTH_CLIENT_ID: 'id-1', NOTION_OAUTH_CLIENT_SECRET: 'secret-2' } }));
    app.get('/apps', createAppsPage({ db, config, gateway: { listLog: async () => [] }, authCtx }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    // http.request, not fetch: the start route checks the host it was asked on, and fetch drops a Host header.
    const get = (path, cookie, extra = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, headers: { host: 'openvibe.network', 'sec-fetch-dest': 'document', ...(cookie ? { cookie } : {}), ...extra } }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || null, body, cookies: res.headers['set-cookie'] || [] }));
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

        // The callback (review 12-28 point 4). A starts linking Notion; the provider's consent is finished in this browser
        // by B, whose ov_sso is the only session it carries now, with the original nonce cookie. Main took ov_sso for the
        // person and saw the mismatch; the head looked at the page cookie alone, found nobody and stored B's Notion
        // tokens in A's account. Now every session the request carries must be the account the link started as.
        const startAs = async (cookie) => {
            const s = await get('/apps/notion/oauth/start', cookie);
            const state = new URL(s.location).searchParams.get('state');
            const nonce = s.cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith(`${oauth.COOKIE}=`));
            assert.ok(state && nonce, 'the start set a state and its nonce cookie');
            return { state, nonce };
        };
        const callback = async ({ state, nonce }, cookie) => {
            const before = tokenCalls.length;
            const c = await get(`/apps/oauth/callback?${new URLSearchParams({ state, code: 'code-1' })}`, [nonce, cookie].filter(Boolean).join('; '));
            assert.strictEqual(c.status, 302);
            return { outcome: new URL(c.location, ISS).searchParams.get('oauth') || 'connected', exchanged: tokenCalls.length - before };
        };
        let link = await startAs(`ov_token=${A}; ov_sso=${A}`);
        assert.deepStrictEqual(await callback(link, `ov_sso=${B}`), { outcome: 'browser', exchanged: 0 }, 'B’s ov_sso alone: refused, nothing exchanged or stored for A');
        // B on ov_sso beside A's page cookie (B signed in on another site's frame flow, the page cookie still A): refused too.
        link = await startAs(`ov_token=${A}`);
        assert.deepStrictEqual(await callback(link, `ov_token=${A}; ov_sso=${B}`), { outcome: 'browser', exchanged: 0 }, 'A’s page cookie beside B’s ov_sso: refused');
        link = await startAs(`ov_token=${A}`);
        assert.deepStrictEqual(await callback(link, `ov_token=${B}`), { outcome: 'browser', exchanged: 0 }, 'B’s page cookie: refused, as on main');
        // A session that cannot be checked is not read as nobody.
        link = await startAs(`ov_token=${A}`);
        usersDown = true;
        try { assert.deepStrictEqual(await callback(link, `ov_sso=${B}`), { outcome: 'failed', exchanged: 0 }, 'the check failed: nothing exchanged'); }
        finally { usersDown = false; }
        // A's own sessions, on either cookie or none (as on main): the exchange goes on (the stub refuses it: 'failed').
        for (const cookie of [`ov_token=${A}; ov_sso=${A}`, `ov_sso=${A}`, '']) {
            link = await startAs(`ov_token=${A}`);
            assert.deepStrictEqual(await callback(link, cookie), { outcome: 'failed', exchanged: 1 }, `A (${cookie || 'no session'}): exchanged`);
        }
    } finally { server.close(); }
    console.log('connect-stale-sso-session: the Apps page and Connect with an app go as the page cookie, never a leftover ov_sso; the callback stores nothing while any session is another account');
})().catch((e) => { console.error(e); process.exit(1); });
