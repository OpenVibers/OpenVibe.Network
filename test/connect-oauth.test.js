'use strict';
/**
 * Sign in with an app (plan 3.5, 12-11), Notion first: Connect with Notion sends the person to Notion with a signed
 * state tied to this browser by a cookie; the callback checks it, trades the code with the client secret (HTTP Basic,
 * server-side) and seals the tokens (the access token where a pasted one goes, the refresh token beside it). A state
 * that is forged, late, from another browser or account, or a cancelled sign-in stores nothing. A call Notion refuses
 * (401) trades the refresh token once and is retried with the new token. The refresh token is never a row of its own,
 * and revoking the app takes it too.
 */
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const subjects = require('../server/identity/subjects');
const vault = require('../server/connect/vault');
const callers = require('../server/connect/callers');
const oauth = require('../server/connect/oauth');
const registry = require('../server/connect/apps');
const { createGateway } = require('../server/connect/gateway');
const { startApp } = require('./helpers/connect-app');

(async () => {
    const quiet = console.log;
    const warn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    const db = getDb();
    await db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (40, 'notioner', 'x', 'user'), (41, 'someone', 'x', 'user')`).run();
    const person = await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = 40').get());
    const other = await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = 41').get());
    const config = { baseUrl: 'https://openvibe.network', secrets: { key: crypto.randomBytes(32).toString('base64') } };
    const env = { NOTION_OAUTH_CLIENT_ID: 'client-id-0123', NOTION_OAUTH_CLIENT_SECRET: 'client-secret-4567', LINEAR_OAUTH_CLIENT_ID: 'lin-client-89', LINEAR_OAUTH_CLIENT_SECRET: 'lin-secret-10' };

    let failures = 0;
    const check = async (name, fn) => { try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); } };

    // Notion's token endpoint, faked: it answers the code it issued, and rotates both tokens on a refresh.
    const tokenCalls = [];
    let refreshCount = 0;
    // Linear's token endpoint, faked: a form with the client in the body and PKCE's verifier; tokens last a day.
    const linearCalls = [];
    let linearRefreshes = 0;
    const linearToken = async (init) => {
        const body = Object.fromEntries(new URLSearchParams(init.body));
        linearCalls.push({ type: init.headers['content-type'], body });
        const ok = (data) => ({ ok: true, status: 200, json: async () => data });
        if (body.client_id !== 'lin-client-89' || body.client_secret !== 'lin-secret-10') return { ok: false, status: 401, json: async () => ({ error: 'invalid_client' }) };
        if (body.grant_type === 'authorization_code' && body.code === 'lin-code') return ok({ access_token: 'lin_oauth_1', token_type: 'Bearer', expires_in: 86399, scope: 'read write', refresh_token: 'lin_ref_1' });
        if (body.grant_type === 'refresh_token' && body.refresh_token === `lin_ref_${linearRefreshes + 1}`) { linearRefreshes++; return ok({ access_token: `lin_oauth_${linearRefreshes + 1}`, expires_in: 86399, refresh_token: `lin_ref_${linearRefreshes + 1}` }); }
        return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
    };
    const fetchImpl = async (url, init) => {
        if (url === 'https://api.linear.app/oauth/token') return linearToken(init);
        if (url === 'https://api.linear.app/graphql') {
            linearCalls.push({ type: 'graphql', auth: init.headers.authorization, body: JSON.parse(init.body) });
            return { ok: true, status: 200, json: async () => ({ data: { organization: { name: 'OpenVibe Network' } } }) };
        }
        const body = JSON.parse(init.body);
        tokenCalls.push({ url, auth: init.headers.authorization, body });
        const ok = (data) => ({ ok: true, status: 200, json: async () => data });
        if (init.headers.authorization !== `Basic ${Buffer.from('client-id-0123:client-secret-4567').toString('base64')}`) return { ok: false, status: 401, json: async () => ({ error: 'invalid_client' }) };
        if (body.grant_type === 'authorization_code' && body.code === 'good-code') return ok({ access_token: 'ntn_access_1', refresh_token: 'ntn_refresh_1', token_type: 'bearer', bot_id: 'b', workspace_id: 'w', workspace_name: 'Studio' });
        if (body.grant_type === 'refresh_token' && body.refresh_token === `ntn_refresh_${refreshCount + 1}`) { refreshCount++; return ok({ access_token: `ntn_access_${refreshCount + 1}`, refresh_token: `ntn_refresh_${refreshCount + 1}` }); }
        return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) };
    };

    // The routes on a stand-in site: the person is named by a test header (the real site reads its session).
    const app = express();
    app.use(oauth.createOAuthRoutes({ db, config, env, fetchImpl, userOf: async (req) => (req.headers['x-test-subject'] ? { subject_id: req.headers['x-test-subject'] } : null) }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    // http.request, not fetch: fetch drops a Host header, and the start route checks the host it was asked on.
    const getAt = (port, path, headers = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, headers: { host: 'openvibe.network', ...headers } }, (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode, headers: { get: (k) => { const v = res.headers[k.toLowerCase()]; return Array.isArray(v) ? v.join(', ') : (v == null ? null : v); } } }));
        });
        req.on('error', reject); req.end();
    });
    const get = (path, headers = {}) => getAt(server.address().port, path, headers);
    const cookieFrom = (res) => (res.headers.get('set-cookie') || '').split(';')[0];
    const start = async (subject = person) => {
        const res = await get('/apps/notion/oauth/start', { 'x-test-subject': subject });
        const to = new URL(res.headers.get('location'));
        return { res, to, state: to.searchParams.get('state'), cookie: cookieFrom(res) };
    };
    const stored = async (subject = person) => (await vault.list(db, subject)).filter((c) => c.app === 'notion').map((c) => c.label).sort();

    try {
        await check('Connect with Notion: to Notion\'s own page, with the client, our one callback and a state tied to this browser', async () => {
            const { res, to, state, cookie } = await start();
            assert.strictEqual(res.status, 302);
            assert.strictEqual(to.origin + to.pathname, 'https://api.notion.com/v1/oauth/authorize');
            assert.strictEqual(to.searchParams.get('client_id'), 'client-id-0123');
            assert.strictEqual(to.searchParams.get('response_type'), 'code');
            assert.strictEqual(to.searchParams.get('owner'), 'user');
            assert.strictEqual(to.searchParams.get('redirect_uri'), 'https://openvibe.network/apps/oauth/callback');
            assert.ok(state && state.includes('.'), 'a signed state');
            assert.ok(!String(to).includes('client-secret'), 'the secret never leaves the server');
            assert.match(res.headers.get('set-cookie'), /^ov_connect_oauth=[^;]+; Path=\/apps\/oauth; HttpOnly; SameSite=Lax; Max-Age=600; Secure/);
            assert.ok(cookie.length > 20);
        });

        await check('signed out: sign in first, then back to the start', async () => {
            const res = await get('/apps/notion/oauth/start');
            assert.strictEqual(res.status, 302);
            assert.strictEqual(res.headers.get('location'), '/login?next=%2Fapps%2Fnotion%2Foauth%2Fstart');
        });

        await check('started on connect.openvibe.network: moved to the callback\'s host first, so the cookie comes back', async () => {
            const res = await get('/apps/notion/oauth/start', { host: 'connect.openvibe.network', 'x-test-subject': person });
            assert.strictEqual(res.headers.get('location'), 'https://openvibe.network/apps/notion/oauth/start');
        });

        await check('no client on this Network: back to the page, which says to paste a token', async () => {
            const bare = express();
            bare.use(oauth.createOAuthRoutes({ db, config, env: {}, fetchImpl, userOf: async () => ({ subject_id: person }) }));
            const s = http.createServer(bare); await new Promise((r) => s.listen(0, '127.0.0.1', r));
            try {
                const res = await getAt(s.address().port, '/apps/notion/oauth/start');
                assert.strictEqual(res.headers.get('location'), '/apps?oauth=off&app=notion#app-notion');
            } finally { s.close(); }
            assert.strictEqual(oauth.available(registry.get('notion'), {}), false);
            assert.strictEqual(oauth.available(registry.get('notion'), env), true);
        });

        await check('a forged, another browser\'s or a cancelled sign-in stores nothing', async () => {
            const { state, cookie } = await start();
            const [body] = state.split('.');
            const forged = `${Buffer.from(JSON.stringify({ s: other, a: 'notion', n: 'x', e: Date.now() + 60000 })).toString('base64url')}.${state.split('.')[1]}`;
            let res = await get(`/apps/oauth/callback?code=good-code&state=${encodeURIComponent(forged)}`, { cookie });
            assert.match(res.headers.get('location'), /oauth=expired/, 'a state we did not sign');
            res = await get(`/apps/oauth/callback?code=good-code&state=${encodeURIComponent(state)}`);
            assert.match(res.headers.get('location'), /oauth=browser&app=notion/, 'no cookie: another browser');
            res = await get(`/apps/oauth/callback?code=good-code&state=${encodeURIComponent(state)}`, { cookie: 'ov_connect_oauth=someone-elses' });
            assert.match(res.headers.get('location'), /oauth=browser/, 'a cookie with another nonce');
            res = await get(`/apps/oauth/callback?code=good-code&state=${encodeURIComponent(state)}`, { cookie, 'x-test-subject': other });
            assert.match(res.headers.get('location'), /oauth=browser/, 'signed in as someone else since');
            res = await get(`/apps/oauth/callback?error=access_denied&state=${encodeURIComponent(state)}`, { cookie });
            assert.match(res.headers.get('location'), /oauth=declined&app=notion/);
            const late = oauth.signState(oauth.stateKey(config), { s: person, a: 'notion', n: 'late', e: Date.now() - 1 });
            res = await get(`/apps/oauth/callback?code=good-code&state=${encodeURIComponent(late)}`, { cookie: 'ov_connect_oauth=late' });
            assert.match(res.headers.get('location'), /oauth=expired/, 'ten minutes are up');
            assert.ok(body);
            assert.deepStrictEqual(await stored(), [], 'nothing stored');
            assert.strictEqual(tokenCalls.length, 0, 'Notion never asked');
        });

        await check('the callback trades the code with the client secret and seals both tokens', async () => {
            const { state, cookie } = await start();
            const res = await get(`/apps/oauth/callback?code=good-code&state=${encodeURIComponent(state)}`, { cookie });
            assert.strictEqual(res.headers.get('location'), '/apps?tab=connected&connected=notion');
            assert.match(res.headers.get('set-cookie'), /^ov_connect_oauth=; Path=\/apps\/oauth;.*Max-Age=0/, 'the cookie is spent');
            const call = tokenCalls.at(-1);
            assert.strictEqual(call.url, 'https://api.notion.com/v1/oauth/token');
            assert.deepStrictEqual(call.body, { grant_type: 'authorization_code', code: 'good-code', redirect_uri: 'https://openvibe.network/apps/oauth/callback' });
            assert.deepStrictEqual(await stored(), ['default', 'oauth.refresh']);
            assert.strictEqual(await vault.open(db, person, 'notion', 'default', { config }), 'ntn_access_1', 'the access token is where a pasted one goes');
            const row = (await vault.list(db, person)).find((c) => c.app === 'notion' && c.label === 'default');
            assert.deepStrictEqual(row.scopes, ['Signed in with Notion', 'Workspace: Studio']);
        });

        await check('a call Notion refuses gets one refresh (both tokens rotate) and is retried with the new token', async () => {
            const seen = [];
            const fake = await startApp((req, res) => {
                seen.push(req.headers.authorization);
                const okNow = req.headers.authorization === 'Bearer ntn_access_2';
                res.writeHead(okNow ? 200 : 401, { 'content-type': 'application/json' });
                res.end(JSON.stringify(okNow ? { object: 'user', name: 'Studio bot' } : { code: 'unauthorized' }));
            });
            try {
                const def = { ...registry.get('notion'), apiHost: fake.host, actions: [{ name: 'notion.me', title: 'Me', risk: 'read', description: 'me', input: { type: 'object', properties: {}, additionalProperties: false }, request: { method: 'GET', path: '/v1/users/me' } }] };
                const gateway = createGateway({ db, config, defs: [def], defaultRequestOptions: fake.options, oauthRefresh: (subject, d) => oauth.refresh(db, subject, d, { config, env, fetchImpl }) });
                const caller = await callers.ensurePersonCaller(db, person, 'Notion test');
                await callers.setGrant(db, caller.id, 'notion', 'read', person);
                const out = await gateway.call({ subject: person, callerId: caller.id, callerName: 'Notion test', actionName: 'notion.me', input: {} });
                assert.strictEqual(out.status, 200);
                assert.deepStrictEqual(seen, ['Bearer ntn_access_1', 'Bearer ntn_access_2'], 'refused, refreshed, retried once');
                assert.strictEqual(await vault.open(db, person, 'notion', 'default', { config }), 'ntn_access_2');
                assert.strictEqual(await vault.open(db, person, 'notion', 'oauth.refresh', { config }), 'ntn_refresh_2', 'the rotated refresh token is kept');
                // A refresh Notion refuses: the call fails as the app's answer, nothing loops.
                await vault.store(db, person, 'notion', 'default', 'ntn_access_dead', { config });
                await vault.store(db, person, 'notion', 'oauth.refresh', 'ntn_refresh_dead', { config });
                seen.length = 0;
                await assert.rejects(gateway.call({ subject: person, callerId: caller.id, callerName: 'Notion test', actionName: 'notion.me', input: {} }), (e) => e.code === 'connect.app_error' && e.appStatus === 401);
                assert.deepStrictEqual(seen, ['Bearer ntn_access_dead'], 'one try, no retry without new tokens');
            } finally { await fake.stop(); }
        });

        await check('Linear: PKCE and its scopes on the way out; the form, the client and the verifier on the way back', async () => {
            const res = await get('/apps/linear/oauth/start', { 'x-test-subject': person });
            const to = new URL(res.headers.get('location'));
            assert.strictEqual(to.origin + to.pathname, 'https://linear.app/oauth/authorize');
            assert.strictEqual(to.searchParams.get('scope'), 'read,write');
            assert.strictEqual(to.searchParams.get('actor'), 'user');
            assert.strictEqual(to.searchParams.get('code_challenge_method'), 'S256');
            const challenge = to.searchParams.get('code_challenge');
            assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
            const back = await get(`/apps/oauth/callback?code=lin-code&state=${encodeURIComponent(to.searchParams.get('state'))}`, { cookie: cookieFrom(res) });
            assert.strictEqual(back.headers.get('location'), '/apps?tab=connected&connected=linear');
            const call = linearCalls.filter((c) => c.type !== 'graphql').at(-1);
            assert.strictEqual(call.type, 'application/x-www-form-urlencoded');
            assert.strictEqual(call.body.redirect_uri, 'https://openvibe.network/apps/oauth/callback');
            assert.strictEqual(crypto.createHash('sha256').update(call.body.code_verifier).digest('base64url'), challenge, 'the verifier answers the challenge');
            assert.strictEqual(await vault.open(db, person, 'linear', 'default', { config }), 'Bearer lin_oauth_1', 'sent as Bearer, unlike a pasted key');
            // Its workspace by name, read once with the new token (UI note #485).
            const ws = linearCalls.find((c) => c.type === 'graphql');
            assert.deepStrictEqual([ws.auth, ws.body.query], ['Bearer lin_oauth_1', '{ organization { name } }']);
            const named = (await vault.list(db, person)).find((c) => c.app === 'linear' && c.label === 'default');
            assert.deepStrictEqual(named.scopes, ['Signed in with Linear', 'Workspace: OpenVibe Network']);
            const row = (await vault.list(db, person)).find((c) => c.app === 'linear' && c.label === 'oauth.refresh');
            const at = Date.parse(String(row.scopes.find((x) => x.startsWith('expires:'))).slice(8));
            assert.ok(Math.abs(at - (Date.now() + 86399000)) < 60000, 'it runs out in a day');
        });

        await check('Linear: a token about to run out is refreshed before the call, not after a refusal', async () => {
            await vault.store(db, person, 'linear', 'oauth.refresh', 'lin_ref_1', { scopes: ['refresh', `expires:${new Date(Date.now() + 30000).toISOString()}`], config });
            const seen = [];
            const fake = await startApp((req, res) => {
                seen.push(req.headers.authorization);
                const okNow = req.headers.authorization === 'Bearer lin_oauth_2';
                res.writeHead(okNow ? 200 : 401, { 'content-type': 'application/json' });
                res.end(JSON.stringify(okNow ? { data: { viewer: { name: 'Studio' } } } : { errors: [{ message: 'expired' }] }));
            });
            try {
                const def = { ...registry.get('linear'), apiHost: fake.host, actions: [{ name: 'linear.me', title: 'Me', risk: 'read', description: 'me', input: { type: 'object', properties: {}, additionalProperties: false }, request: { method: 'POST', path: '/graphql' } }] };
                const opts = { config, env, fetchImpl };
                const gateway = createGateway({ db, config, defs: [def], defaultRequestOptions: fake.options, oauthRefresh: (subject, d) => oauth.refresh(db, subject, d, opts), oauthRefreshIfDue: (subject, d) => oauth.refreshIfDue(db, subject, d, opts) });
                const caller = await callers.ensurePersonCaller(db, person, 'Linear test');
                await callers.setGrant(db, caller.id, 'linear', 'read', person);
                const out = await gateway.call({ subject: person, callerId: caller.id, callerName: 'Linear test', actionName: 'linear.me', input: {} });
                assert.strictEqual(out.status, 200);
                assert.deepStrictEqual(seen, ['Bearer lin_oauth_2'], 'refreshed first, one call');
                assert.strictEqual(await vault.open(db, person, 'linear', 'oauth.refresh', { config }), 'lin_ref_2');
                seen.length = 0;
                await gateway.call({ subject: person, callerId: caller.id, callerName: 'Linear test', actionName: 'linear.me', input: {} });
                assert.deepStrictEqual(seen, ['Bearer lin_oauth_2'], 'a fresh token is not refreshed again');
                assert.strictEqual(linearRefreshes, 1);
            } finally { await fake.stop(); }
        });

        await check('the refresh token is never a row of its own, and revoking the app takes it too', async () => {
            assert.strictEqual(oauth.isHiddenLabel('oauth.refresh'), true);
            assert.strictEqual(oauth.isHiddenLabel('default'), false);
            const { createConnectRoutes } = require('../server/connect/routes');
            const api = express();
            api.use(express.json());
            api.use('/api/v1/connect', createConnectRoutes({ db, config, requireAuth: (req, _res, next) => { req.user = { subject_id: person }; next(); }, gateway: { test: async () => ({ ok: true }) } }));
            api.use((err, _req, res, _next) => res.status(err.status || 500).json({ code: err.code }));
            const s = http.createServer(api); await new Promise((r) => s.listen(0, '127.0.0.1', r));
            const at = `http://127.0.0.1:${s.address().port}/api/v1/connect`;
            try {
                const listed = await (await fetch(`${at}/credentials`)).json();
                assert.deepStrictEqual(listed.credentials.filter((c) => c.app === 'notion').map((c) => c.label), ['default']);
                const one = await (await fetch(`${at}/apps/notion`)).json();
                assert.deepStrictEqual(one.credentials.map((c) => c.label), ['default']);
                assert.strictEqual(one.app.oauth.start, '/apps/notion/oauth/start');
                const del = await fetch(`${at}/credentials/notion/default`, { method: 'DELETE' });
                assert.strictEqual(del.status, 200);
                assert.deepStrictEqual(await stored(), [], 'both gone');
                // A pasted-token app still revokes cleanly: no refresh token to take.
                await vault.store(db, person, 'linear', 'default', 'lin_api_x', { config });
                assert.strictEqual((await fetch(`${at}/credentials/linear/default`, { method: 'DELETE' })).status, 200);
            } finally { s.close(); }
        });

        await check('the Apps page: Connect with Notion first, pasting folded under it, and a sentence after the sign-in', async () => {
            const { renderPage } = require('../server/connect/page');
            const saved = { id: process.env.NOTION_OAUTH_CLIENT_ID, secret: process.env.NOTION_OAUTH_CLIENT_SECRET };
            Object.assign(process.env, env);
            try {
                const gateway = { listLog: async () => [] };
                let html = await renderPage({ db, config, gateway, query: {} }, { subject_id: person });
                const fold = html.slice(html.indexOf('id="app-notion"'), html.indexOf('id="app-notion"') + 6000);
                assert.match(fold, /href="\/apps\/notion\/oauth\/start"[^>]*>[\s\S]*?Connect with Notion/);
                assert.match(fold, /<details class="ovk-alt"><summary>Or paste a key instead<\/summary>/);
                assert.ok(fold.indexOf('Connect with Notion') < fold.indexOf('data-ovk-connect="notion"'), 'the sign-in comes before the paste box');
                html = await renderPage({ db, config, gateway, query: { tab: 'connected', connected: 'notion' } }, { subject_id: person });
                assert.match(html, /Notion is connected\. Grant it to your agents below\./);
                html = await renderPage({ db, config, gateway, query: { oauth: 'declined', app: 'notion' } }, { subject_id: person });
                assert.match(html, /Nothing was connected: the sign-in was cancelled\./);
                delete process.env.NOTION_OAUTH_CLIENT_ID;
                html = await renderPage({ db, config, gateway, query: {} }, { subject_id: person });
                assert.ok(!html.includes('/apps/notion/oauth/start'), 'no client: no sign-in button, the paste box as before');
            } finally {
                for (const [k, v] of [['NOTION_OAUTH_CLIENT_ID', saved.id], ['NOTION_OAUTH_CLIENT_SECRET', saved.secret]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
            }
        });
    } finally {
        server.close();
        console.log = quiet;
        console.warn = warn;
    }
    if (failures) { console.log(`connect-oauth: ${failures} failed`); process.exit(1); }
    console.log('connect-oauth: sign in with Notion, sealed, refreshed once, nothing stored on a bad state');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
