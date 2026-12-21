'use strict';
// OAuth platform adapters (plan-restream B3): Twitch/Kick/YouTube sign-in on Network stores the token bundle
// as an encrypted connection; targets resolve the ingest key with refresh-on-expiry. Platform HTTP is faked;
// the mounted routes are asserted against request results and stored rows.
//   node --import ./test/helpers/pg-preload.mjs test/connections-oauth.test.js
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
        (41, 'oauthann', 'Ann', 'x', ?, 'user'), (42, 'oauthbob', 'Bob', 'x', ?, 'user')`).run(ANN, BOB);

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const ISSUER = 'https://openvibe.network';
    const config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' }, secrets: { key: crypto.randomBytes(32).toString('base64') }, baseUrl: ISSUER };
    const { signToken } = require('../server/auth/routes');
    const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
    const connections = require('../server/connections/connections');
    const oauth = require('../server/connections/oauth');

    // Fake platform HTTP: routes by URL, records every call (url + parsed form).
    const calls = [];
    let twitchUnavailable = false;
    let nextTwitchId = 123;
    let onTwitchTargets = null;
    let youtubeStream = null;
    let youtubeCreateCalls = 0;
    const providerEnv = {
        TWITCH_CLIENT_ID: 'env-tw-client', TWITCH_CLIENT_SECRET: 'env-tw-secret',
        GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '',
    };
    const savedClients = Object.keys(providerEnv).map((name) => [name, process.env[name]]);
    Object.assign(process.env, providerEnv);
    const reply = (body, status = 200) => ({ ok: status < 300, status, statusText: status === 200 ? 'OK' : 'Err', text: async () => JSON.stringify(body), json: async () => body });
    const fakeFetch = async (url, opts = {}) => {
        const form = opts.body ? Object.fromEntries(new URLSearchParams(String(opts.body))) : null;
        calls.push({ url: String(url), method: opts.method || 'GET', form });
        const u = String(url);
        if (u.includes('id.twitch.tv/oauth2/token')) {
            if (form.grant_type === 'refresh_token') return reply({ access_token: 'tw-at-2', refresh_token: 'tw-rt-2', expires_in: 3600 });
            return reply({ access_token: 'tw-at-1', refresh_token: 'tw-rt-1', expires_in: 3600, scope: 'channel:read:stream_key' });
        }
        if (u.includes('api.twitch.tv/helix/users')) {
            if (twitchUnavailable) return reply({}, 503);
            const id = nextTwitchId;
            if (id !== 123) nextTwitchId++;
            return reply({ data: [{ id, login: 'annplays', display_name: 'Ann Plays', profile_image_url: 'https://img.example/ann.png' }] });
        }
        if (u.includes('api.twitch.tv/helix/streams/key')) {
            if (onTwitchTargets) await onTwitchTargets();
            return reply({ data: [{ stream_key: 'twitch-key-1' }] });
        }
        if (u.includes('id.kick.com/oauth/token')) return reply({ access_token: 'kick-at', refresh_token: 'kick-rt', expires_in: 7200, scope: 'user:read channel:read streamkey:read' });
        if (u.includes('api.kick.com/public/v1/channels')) return reply({ data: [{ slug: 'annkick', broadcaster_user_id: 77, stream: { url: 'rtmp://ingest.kick.example/live', key: 'kick-key-1' } }] });
        if (u.includes('api.kick.com/public/v1/users')) return reply({ data: [{ name: 'Ann Kick', user_id: 77 }] });
        if (u.includes('oauth2.googleapis.com/token')) return reply({ access_token: 'yt-at', refresh_token: 'yt-rt', expires_in: 3600, scope: 'https://www.googleapis.com/auth/youtube' });
        if (u.includes('googleapis.com/youtube/v3/channels')) return reply({ items: [{ id: 'UCann1', snippet: { title: 'Ann Streams', customUrl: '@annstreams', thumbnails: { default: { url: 'https://img.example/yt.png' } } } }] });
        if (u.includes('googleapis.com/youtube/v3/liveStreams')) {
            if (opts.method === 'POST') {
                youtubeCreateCalls++;
                youtubeStream = { cdn: { ingestionType: 'rtmp', ingestionInfo: { ingestionAddress: 'rtmp://a.rtmp.youtube.com/live2', streamName: 'yt-key-1' } } };
                return reply(youtubeStream);
            }
            return reply({ items: youtubeStream ? [youtubeStream] : [] });
        }
        return reply({ error: 'unexpected url ' + u }, 500);
    };
    const adapters = oauth.createAdapters({
        fetchImpl: fakeFetch,
        clients: {
            twitch: { clientId: 'tw-client', clientSecret: 'tw-secret' },
            kick: { clientId: 'kick-client', clientSecret: 'kick-secret' },
            youtube: { clientId: 'yt-client', clientSecret: 'yt-secret' },
        },
    });

    const app = express();
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/env', oauth.router({ requireAuth }));
    app.use('/api/v1/connections', oauth.router({ requireAuth, adapters, maxPerPlatform: 1 }));
    app.use('/api/v1/connections', connections.router({ requireAuth }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tok = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);
    const as = async (id) => ({ authorization: `Bearer ${await tok(id)}` });
    const now = Math.floor(Date.now() / 1000);
    const svc = (site, cap = ['network.connections.use']) => serviceAuth.signServiceToken({
        iss: ISSUER, sub: `svc:${site}`, actor_type: 'service', aud: ['openvibe.network'], cap, iat: now, exp: now + 300,
        jti: `tok_${site}_${crypto.randomBytes(4).toString('hex')}`,
    }, keys.privateKey);
    const call = async (method, path, { headers = {}, body, redirect = 'manual' } = {}) => {
        const r = await fetch(base + path, {
            method, redirect,
            headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await r.text();
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* redirect body */ }
        return { status: r.status, headers: r.headers, text, body: parsed };
    };
    const startState = async (platform, who = 41, body = {}) => {
        const r = await call('POST', `/api/v1/connections/oauth/${platform}/start`, { headers: await as(who), body });
        assert.strictEqual(r.status, 200, `start ${platform}: ${r.text}`);
        const url = new URL(r.body.url);
        const state = url.searchParams.get('state');
        const setCookie = r.headers.get('set-cookie');
        assert.match(state, /^[A-Za-z0-9_-]{43}$/, 'provider receives only an opaque state identifier');
        assert.match(setCookie || '', /HttpOnly; Secure; SameSite=Lax/);
        return { url, state, cookie: setCookie.split(';')[0] };
    };
    const callback = (platform, start, code = 'test-code') =>
        call('GET', `/api/v1/connections/oauth/${platform}/callback?code=${code}&state=${start.state}`, {
            headers: start.cookie ? { cookie: start.cookie } : {},
        });

    try {
        const mounted = await call('POST', '/env/oauth/twitch/start', { headers: await as(41), body: {} });
        assert.strictEqual(mounted.status, 200, 'the default router uses configured provider clients');
        assert.strictEqual(new URL(mounted.body.url).searchParams.get('client_id'), 'env-tw-client');
        const absent = await call('POST', '/env/oauth/youtube/start', { headers: await as(41), body: {} });
        assert.strictEqual(absent.status, 503);
        assert.strictEqual(absent.body.code, 'connections.oauth_unconfigured');
        for (const path of ['/api/v1/connections', '/api/v1/connections/oauth/twitch/start']) {
            const oversized = await call('POST', path, { headers: await as(41), body: { label: 'x'.repeat(33000) } });
            assert.strictEqual(oversized.status, 413, path);
        }

        const tw = await startState('twitch');
        assert.strictEqual(tw.url.origin + tw.url.pathname, 'https://id.twitch.tv/oauth2/authorize');
        assert.strictEqual(tw.url.searchParams.get('client_id'), 'tw-client');
        assert.strictEqual(tw.url.searchParams.get('redirect_uri'), 'https://openvibe.network/api/v1/connections/oauth/twitch/callback');
        assert.strictEqual(tw.url.searchParams.get('code_challenge'), null);

        const kick = await startState('kick');
        assert.ok(kick.url.searchParams.get('code_challenge'));
        assert.strictEqual(kick.url.searchParams.get('code_challenge_method'), 'S256');
        const noBrowser = await callback('twitch', { state: tw.state });
        assert.strictEqual(noBrowser.status, 400);
        assert.strictEqual(noBrowser.body.code, 'connections.oauth_state');
        const external = await call('POST', '/api/v1/connections/oauth/twitch/start', {
            headers: await as(41), body: { return_to: 'https://example.com/studio' },
        });
        assert.strictEqual(external.status, 422);

        // Callback (no session): exchange + identity + sealed bundle stored; label is the display name.
        calls.length = 0;
        const cb = await callback('twitch', tw, 'code123');
        assert.strictEqual(cb.status, 200, cb.text);
        assert.strictEqual(cb.body.linked, true);
        assert.strictEqual(cb.body.created, true);
        const tokenCall = calls.find((c) => c.url.includes('id.twitch.tv/oauth2/token'));
        assert.strictEqual(tokenCall.form.grant_type, 'authorization_code');
        assert.strictEqual(tokenCall.form.code, 'code123');
        assert.strictEqual(tokenCall.form.client_secret, 'tw-secret');
        const row = await db.prepare(`SELECT * FROM connections WHERE subject_id = ? AND platform = 'twitch'`).get(ANN);
        assert.ok(row, 'connection row stored');
        assert.strictEqual(row.account_id, '123');
        assert.strictEqual(row.label, 'Ann Plays');
        assert.strictEqual(JSON.parse(connections.openSecret(config, row)).access_token, 'tw-at-1');
        assert.ok(!String(row.secret_enc).includes('tw-at-1'), 'secret is sealed, not plaintext');

        const consumed = await db.prepare('SELECT state FROM connection_oauth_states WHERE state = ?').get(tw.state);
        assert.ok(!consumed, 'completed authorization releases its pending state');

        calls.length = 0;
        const kcb = await callback('kick', kick, 'kcode');
        assert.strictEqual(kcb.status, 200, kcb.text);
        const kickToken = calls.find((c) => c.url.includes('id.kick.com/oauth/token'));
        assert.strictEqual(crypto.createHash('sha256').update(kickToken.form.code_verifier).digest('base64url'),
            kick.url.searchParams.get('code_challenge'), 'Kick exchange sends the server-held PKCE verifier');
        const kickRow = await db.prepare(`SELECT * FROM connections WHERE subject_id = ? AND platform = 'kick'`).get(ANN);
        assert.strictEqual(kickRow.account_id, '77');
        assert.strictEqual(kickRow.label, 'annkick');

        // Re-link Twitch: same row id, token rotated (upsert, not duplicate).
        const tw2 = await startState('twitch');
        const cb2 = await callback('twitch', tw2, 'code999');
        assert.strictEqual(cb2.status, 200);
        assert.strictEqual(cb2.body.created, false);
        assert.strictEqual(cb2.body.connection_id, cb.body.connection_id);
        const count = Number((await db.prepare(`SELECT COUNT(*) AS n FROM connections WHERE subject_id = ? AND platform = 'twitch'`).get(ANN)).n);
        assert.strictEqual(count, 1);

        // Targets: owner reads ingest key; other person gets 404; granted site reads, ungranted site 403.
        const targets = await call('GET', `/api/v1/connections/${cb.body.connection_id}/targets`, { headers: await as(41) });
        assert.strictEqual(targets.status, 200, targets.text);
        assert.strictEqual(targets.body.stream_key, 'twitch-key-1');
        assert.strictEqual(targets.body.server_url, 'rtmps://live.twitch.tv/app');
        assert.strictEqual(targets.body.needs_manual_key, false);

        const bobs = await call('GET', `/api/v1/connections/${cb.body.connection_id}/targets`, { headers: await as(42) });
        assert.strictEqual(bobs.status, 404);

        const noGrant = await call('GET', `/api/v1/connections/${cb.body.connection_id}/targets`, { headers: { authorization: `Bearer ${svc('evil')}`, 'x-ov-subject': ANN } });
        assert.strictEqual(noGrant.status, 403);

        const grant = await call('POST', '/api/v1/connections/grants', { headers: await as(41), body: { site: 'live', platform: 'twitch' } });
        assert.strictEqual(grant.status, 201, grant.text);
        const noCapability = await call('GET', `/api/v1/connections/${cb.body.connection_id}/targets`, {
            headers: { authorization: `Bearer ${svc('live', [])}`, 'x-ov-subject': ANN },
        });
        assert.strictEqual(noCapability.body.code, 'connections.service_capability');
        const siteRead = await call('GET', `/api/v1/connections/${cb.body.connection_id}/targets`, { headers: { authorization: `Bearer ${svc('live')}`, 'x-ov-subject': ANN } });
        assert.strictEqual(siteRead.status, 200, siteRead.text);
        assert.strictEqual(siteRead.body.stream_key, 'twitch-key-1');

        // Expired bundle: targets refreshes once, persists the new bundle, returns the key.
        const expiredBundle = oauth.bundleOf({ accessToken: 'tw-old', refreshToken: 'tw-rt-1', expiresAt: Date.now() - 1000, scope: 'channel:read:stream_key' });
        const kr = connections.keyring(config);
        const sealedExpired = connections.sealSecret(kr, { subject_id: ANN, platform: 'twitch', account_id: '123' }, expiredBundle);
        await db.prepare('UPDATE connections SET secret_enc = ? WHERE id = ?').run(sealedExpired, cb.body.connection_id);
        calls.length = 0;
        const targetsPath = `/api/v1/connections/${cb.body.connection_id}/targets`;
        const ownerHeaders = await as(41);
        twitchUnavailable = true;
        const unavailable = await Promise.all([call('GET', targetsPath, { headers: ownerHeaders }), call('GET', targetsPath, { headers: ownerHeaders })]);
        assert.deepStrictEqual(unavailable.map((result) => result.status), [502, 502]);
        const refreshes = calls.filter((c) => c.form?.grant_type === 'refresh_token');
        assert.strictEqual(refreshes.length, 1, 'concurrent requests serialize token rotation');
        const afterRow = await db.prepare('SELECT * FROM connections WHERE id = ?').get(cb.body.connection_id);
        const afterBundle = JSON.parse(connections.openSecret(config, afterRow));
        assert.strictEqual(afterBundle.access_token, 'tw-at-2');
        assert.strictEqual(afterBundle.refresh_token, 'tw-rt-2');
        assert.strictEqual(afterRow.state, 'linked', 'lookup outage leaves the sign-in active');
        twitchUnavailable = false;
        assert.strictEqual((await call('GET', targetsPath, { headers: ownerHeaders })).body.stream_key, 'twitch-key-1');

        onTwitchTargets = async () => {
            const revoked = await call('DELETE', '/api/v1/connections/grants/live/twitch', { headers: ownerHeaders });
            assert.strictEqual(revoked.status, 200);
        };
        const revokedDuringRead = await call('GET', targetsPath, {
            headers: { authorization: `Bearer ${svc('live')}`, 'x-ov-subject': ANN },
        });
        assert.strictEqual(revokedDuringRead.status, 403);
        assert.strictEqual(revokedDuringRead.body.code, 'connections.grant_required');
        onTwitchTargets = async () => {
            const newSecret = connections.sealSecret(kr, afterRow, oauth.bundleOf({
                accessToken: 'tw-at-new', refreshToken: 'tw-rt-new', expiresAt: Date.now() + 3600000,
            }));
            await db.prepare('UPDATE connections SET secret_enc = ? WHERE id = ?').run(newSecret, afterRow.id);
        };
        const replacedDuringRead = await call('GET', targetsPath, { headers: ownerHeaders });
        assert.strictEqual(replacedDuringRead.status, 409);
        assert.strictEqual(replacedDuringRead.body.code, 'connections.oauth_changed');
        onTwitchTargets = null;

        const yt = await startState('youtube', 41, { return_to: '/studio?tab=accounts' });
        const ytLinked = await callback('youtube', yt);
        assert.strictEqual(ytLinked.status, 302);
        const returned = new URL(ytLinked.headers.get('location'));
        assert.strictEqual(returned.origin + returned.pathname, 'https://openvibe.network/studio');
        assert.strictEqual(returned.searchParams.get('tab'), 'accounts');
        const ytPath = `/api/v1/connections/${returned.searchParams.get('connection')}/targets`;
        const ytRead = await call('GET', ytPath, { headers: ownerHeaders });
        assert.strictEqual(ytRead.body.stream_key, null);
        assert.strictEqual(youtubeCreateCalls, 0, 'linking and reading are read-only at YouTube');
        const created = await Promise.all([call('POST', ytPath, { headers: ownerHeaders }), call('POST', ytPath, { headers: ownerHeaders })]);
        assert.ok(created.some((result) => result.body?.stream_key === 'yt-key-1'));
        assert.ok(created.every((result) => [200, 409].includes(result.status)));
        assert.strictEqual((await call('POST', ytPath, { headers: ownerHeaders })).body.stream_key, 'yt-key-1');
        assert.strictEqual(youtubeCreateCalls, 1, 'concurrent and repeated requests create one stream');

        nextTwitchId = 200;
        const [bobFirst, bobSecond] = await Promise.all([startState('twitch', 42), startState('twitch', 42)]);
        const links = await Promise.all([callback('twitch', bobFirst), callback('twitch', bobSecond)]);
        assert.deepStrictEqual(links.map((link) => link.status).sort(), [200, 409], 'concurrent links obey the account limit');
        const bobCount = await db.prepare("SELECT COUNT(*) AS n FROM connections WHERE subject_id = ? AND platform = 'twitch'").get(BOB);
        assert.strictEqual(Number(bobCount.n), 1);

        await globalThis.__ovNetworkDdl(`ALTER TABLE audit_log ADD CONSTRAINT test_stop_oauth_audit
            CHECK (action <> 'connection.oauth_link') NOT VALID`);
        const failedKick = await startState('kick', 42);
        assert.strictEqual((await callback('kick', failedKick)).status, 500);
        const noKick = await db.prepare("SELECT id FROM connections WHERE subject_id = ? AND platform = 'kick'").get(BOB);
        assert.ok(!noKick, 'audit failure rolls back the linked credential');
        const failedRelink = await startState('kick', 41);
        assert.strictEqual((await callback('kick', failedRelink)).status, 500);
        const unchangedKick = await db.prepare('SELECT secret_enc FROM connections WHERE id = ?').get(kickRow.id);
        assert.strictEqual(unchangedKick.secret_enc, kickRow.secret_enc, 'audit failure rolls back a relink');

        quiet('connections-oauth: start/callback/upsert/targets/refresh/grants all pass');
    } finally {
        console.log = quiet;
        for (const [name, value] of savedClients) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
