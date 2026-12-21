'use strict';
// OAuth platform adapters (plan-restream B3): Twitch/Kick/YouTube sign-in on Network stores the token bundle
// as an encrypted connection; targets resolve the ingest key with refresh-on-expiry. Platform HTTP is faked;
// the eight flows that matter are asserted against the call log and the stored (sealed) rows.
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
    const reply = (body, status = 200) => ({ ok: status < 300, status, statusText: status === 200 ? 'OK' : 'Err', text: async () => JSON.stringify(body), json: async () => body });
    const fakeFetch = async (url, opts = {}) => {
        const form = opts.body ? Object.fromEntries(new URLSearchParams(String(opts.body))) : null;
        calls.push({ url: String(url), method: opts.method || 'GET', form });
        const u = String(url);
        if (u.includes('id.twitch.tv/oauth2/token')) {
            if (form.grant_type === 'refresh_token') return reply({ access_token: 'tw-at-2', expires_in: 3600 });
            return reply({ access_token: 'tw-at-1', refresh_token: 'tw-rt-1', expires_in: 3600, scope: 'channel:read:stream_key' });
        }
        if (u.includes('api.twitch.tv/helix/users')) return reply({ data: [{ id: 123, login: 'annplays', display_name: 'Ann Plays', profile_image_url: 'https://img.example/ann.png' }] });
        if (u.includes('api.twitch.tv/helix/streams/key')) return reply({ data: [{ stream_key: 'twitch-key-1' }] });
        if (u.includes('id.kick.com/oauth/token')) return reply({ access_token: 'kick-at', refresh_token: 'kick-rt', expires_in: 7200, scope: 'user:read channel:read streamkey:read' });
        if (u.includes('api.kick.com/public/v1/channels')) return reply({ data: [{ slug: 'annkick', broadcaster_user_id: 77, stream: { url: 'rtmp://ingest.kick.example/live', key: 'kick-key-1' } }] });
        if (u.includes('api.kick.com/public/v1/users')) return reply({ data: [{ name: 'Ann Kick', user_id: 77 }] });
        if (u.includes('oauth2.googleapis.com/token')) return reply({ access_token: 'yt-at', refresh_token: 'yt-rt', expires_in: 3600, scope: 'https://www.googleapis.com/auth/youtube' });
        if (u.includes('googleapis.com/youtube/v3/channels')) return reply({ items: [{ id: 'UCann1', snippet: { title: 'Ann Streams', customUrl: '@annstreams', thumbnails: { default: { url: 'https://img.example/yt.png' } } } }] });
        if (u.includes('googleapis.com/youtube/v3/liveStreams')) return reply({ items: [{ cdn: { ingestionType: 'rtmp', ingestionInfo: { ingestionAddress: 'rtmp://a.rtmp.youtube.com/live2', streamName: 'yt-key-1' } } }] });
        return reply({ error: 'unexpected url ' + u }, 500);
    };
    const adapters = oauth.createAdapters({
        fetchImpl: fakeFetch,
        clients: {
            twitch: { clientId: 'tw-client', clientSecret: 'tw-secret' },
            kick: { clientId: 'kick-client', clientSecret: 'kick-secret' },
            youtube: { clientId: '', clientSecret: '' }, // unconfigured on purpose for the 503 case
        },
    });

    const app = express();
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/v1/connections', oauth.router({ requireAuth, adapters }));
    app.use('/api/v1/connections', connections.router({ requireAuth }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tok = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);
    const as = async (id) => ({ authorization: `Bearer ${await tok(id)}` });
    const now = Math.floor(Date.now() / 1000);
    const svc = (site) => serviceAuth.signServiceToken({
        iss: ISSUER, sub: `svc:${site}`, actor_type: 'service', aud: ['openvibe.network'], cap: [], iat: now, exp: now + 300,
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
    const startState = async (platform, who = 41) => {
        const r = await call('POST', `/api/v1/connections/oauth/${platform}/start`, { headers: await as(who), body: {} });
        assert.strictEqual(r.status, 200, `start ${platform}: ${r.text}`);
        return new URL(r.body.url);
    };

    try {
        // Start: Twitch authorize URL shape (no PKCE), Kick carries the PKCE challenge, YouTube unconfigured → 503.
        const tw = await startState('twitch');
        assert.strictEqual(tw.origin + tw.pathname, 'https://id.twitch.tv/oauth2/authorize');
        assert.strictEqual(tw.searchParams.get('client_id'), 'tw-client');
        assert.strictEqual(tw.searchParams.get('redirect_uri'), 'https://openvibe.network/api/v1/connections/oauth/twitch/callback');
        assert.strictEqual(tw.searchParams.get('code_challenge'), null);
        const twState = tw.searchParams.get('state');
        assert.ok(twState && twState.includes('.'), 'state is a signed token');

        const kick = await startState('kick');
        assert.ok(kick.searchParams.get('code_challenge'), 'Kick start carries a PKCE challenge');
        assert.strictEqual(kick.searchParams.get('code_challenge_method'), 'S256');
        const kickState = kick.searchParams.get('state');

        const unconfigured = await call('POST', '/api/v1/connections/oauth/youtube/start', { headers: await as(41), body: {} });
        assert.strictEqual(unconfigured.status, 503);
        assert.strictEqual(unconfigured.body.code, 'connections.oauth_unconfigured');

        // Callback (no session): exchange + identity + sealed bundle stored; label is the display name.
        calls.length = 0;
        const cb = await call('GET', `/api/v1/connections/oauth/twitch/callback?code=code123&state=${encodeURIComponent(twState)}`);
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

        // Tampered state: refused, nothing stored for Bob.
        const bad = await call('GET', `/api/v1/connections/oauth/twitch/callback?code=x&state=${twState.slice(0, -2)}AA`);
        assert.strictEqual(bad.status, 400);
        assert.strictEqual(bad.body.code, 'connections.oauth_state');

        // Kick callback: code_verifier rides along (PKCE), channel slug identity stored.
        calls.length = 0;
        const kcb = await call('GET', `/api/v1/connections/oauth/kick/callback?code=kcode&state=${encodeURIComponent(kickState)}`);
        assert.strictEqual(kcb.status, 200, kcb.text);
        const kickToken = calls.find((c) => c.url.includes('id.kick.com/oauth/token'));
        assert.ok(kickToken.form.code_verifier, 'Kick exchange sends the PKCE verifier');
        const kickRow = await db.prepare(`SELECT * FROM connections WHERE subject_id = ? AND platform = 'kick'`).get(ANN);
        assert.strictEqual(kickRow.account_id, '77');
        assert.strictEqual(kickRow.label, 'annkick');

        // Re-link Twitch: same row id, token rotated (upsert, not duplicate).
        const tw2 = await startState('twitch');
        const cb2 = await call('GET', `/api/v1/connections/oauth/twitch/callback?code=code999&state=${encodeURIComponent(tw2.searchParams.get('state'))}`);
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
        const siteRead = await call('GET', `/api/v1/connections/${cb.body.connection_id}/targets`, { headers: { authorization: `Bearer ${svc('live')}`, 'x-ov-subject': ANN } });
        assert.strictEqual(siteRead.status, 200, siteRead.text);
        assert.strictEqual(siteRead.body.stream_key, 'twitch-key-1');

        // Expired bundle: targets refreshes once, persists the new bundle, returns the key.
        const expiredBundle = oauth.bundleOf({ accessToken: 'tw-old', refreshToken: 'tw-rt-1', expiresAt: Date.now() - 1000, scope: 'channel:read:stream_key' });
        const kr = connections.keyring(config);
        const sealedExpired = connections.sealSecret(kr, { subject_id: ANN, platform: 'twitch', account_id: '123' }, expiredBundle);
        await db.prepare('UPDATE connections SET secret_enc = ? WHERE id = ?').run(sealedExpired, cb.body.connection_id);
        calls.length = 0;
        const refreshed = await call('GET', `/api/v1/connections/${cb.body.connection_id}/targets`, { headers: await as(41) });
        assert.strictEqual(refreshed.status, 200, refreshed.text);
        assert.strictEqual(refreshed.body.stream_key, 'twitch-key-1');
        assert.ok(calls.some((c) => c.url.includes('id.twitch.tv/oauth2/token') && c.form.grant_type === 'refresh_token'), 'refresh was called');
        const afterRow = await db.prepare('SELECT * FROM connections WHERE id = ?').get(cb.body.connection_id);
        assert.strictEqual(JSON.parse(connections.openSecret(config, afterRow)).access_token, 'tw-at-2', 'refreshed bundle persisted');

        // Adapter-level: YouTube identity+ingest shape (no broadcast lifecycle).
        const ytAdapters = oauth.createAdapters({ fetchImpl: fakeFetch, clients: { youtube: { clientId: 'g', clientSecret: 'gs' } } });
        const yt = await ytAdapters.fetchConnection('youtube', 'yt-at');
        assert.strictEqual(yt.accountId, 'UCann1');
        assert.strictEqual(yt.streamKey, 'yt-key-1');
        assert.strictEqual(yt.needsManualKey, false);

        quiet('connections-oauth: start/callback/upsert/targets/refresh/grants all pass');
    } finally {
        console.log = quiet;
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
