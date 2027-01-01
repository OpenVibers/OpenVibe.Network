'use strict';
// Connected accounts, part 2 (01-01): fifteen more places to link, against fake providers of each odd shape. No test
// reaches the network. Covers:
//   · Instagram: the token answer wrapped in data[] is read, and the professional account id is the link;
//   · SoundCloud: PKCE is sent, the profile is read with "Authorization: OAuth", and its urn is the lasting id;
//   · Battle.net: OIDC through discovery, with the BattleTag from the id_token;
//   · Strava: linked, yet never on the public card, as Strava's terms ask; another link still is;
//   · each new preset is link-only data with its docs, app page, steps, terms and a mapper for a recorded profile.
//   node --import ./test/helpers/pg-preload.mjs test/link-more-providers.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const { getDb } = require('../server/db/database');
const authRoutes = require('../server/auth/routes');
const { makeRequireAuth } = require('../server/auth/session');
const providers = require('../server/auth/providers/routes');
const presets = require('../server/auth/providers/presets');
const configNs = require('../server/auth/providers/config');

const ISSUER = 'https://openvibe.network';
const keys = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const KID = 'more-key-1';
const jwk = (() => { const j = crypto.createPublicKey(keys.publicKey).export({ format: 'jwk' }); j.kid = KID; j.use = 'sig'; j.alg = 'RS256'; return j; })();
const NEW = ['instagram', 'threads', 'pinterest', 'amazon', 'yahoo', 'zoom', 'soundcloud', 'tumblr', 'vimeo', 'strava', 'battlenet', 'figma', 'wordpress', 'deviantart', 'dribbble'];

(async () => {
    const db = getDb();
    const quiet = console.log; console.log = () => {};
    process.env.OV_CONFIG_KEKS = `k1:${crypto.randomBytes(32).toString('base64')}`;
    process.env.OV_CONFIG_KEK_CURRENT = 'k1';
    const config = { baseUrl: ISSUER, loginUrl: ISSUER, jwt: { issuer: ISSUER, accessTokenExpiry: '1h', refreshExpiry: '30d' } };

    // ── The fake providers ──
    const calls = [];
    const answers = new Map();
    const fakeFetch = async (url, opts = {}) => {
        const href = String(url);
        calls.push({ url: href, opts });
        for (const [prefix, answer] of answers) {
            if (!href.startsWith(prefix)) continue;
            const a = await answer(href, opts);
            return new Response(JSON.stringify(a.body === undefined ? a : a.body), { status: a.status || 200, headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`the test has no recorded answer for ${href}`);
    };
    const form = (opts) => new URLSearchParams(String(opts.body || ''));
    // Instagram: the answer as its docs show it, in data[].
    answers.set('https://api.instagram.com/oauth/access_token', () => ({ data: [{ access_token: 'ig-token', user_id: '17841400000000001', permissions: 'instagram_business_basic' }] }));
    answers.set('https://graph.instagram.com/me', (h, opts) => (opts.headers.authorization === 'Bearer ig-token'
        ? { user_id: '17841400000000001', username: 'alice.studio', name: 'Alice Studio', profile_picture_url: 'https://cdn.instagram.test/a.jpg' }
        : { status: 401, body: { error: { message: 'bad token' } } }));
    // SoundCloud: no token without the verifier; the profile only with its own "OAuth" word.
    answers.set('https://secure.soundcloud.com/oauth/token', (h, opts) => (form(opts).get('code_verifier') ? { access_token: 'sc-token' } : { status: 400, body: { error: 'invalid_grant' } }));
    answers.set('https://api.soundcloud.com/me', (h, opts) => (opts.headers.authorization === 'OAuth sc-token'
        ? { id: 42, urn: 'soundcloud:users:42', username: 'alicesc', permalink: 'alice-sc', full_name: 'Alice Sound', avatar_url: 'https://i1.sndcdn.test/a.jpg' }
        : { status: 401, body: { errors: [{ error_message: '401 - Unauthorized' }] } }));
    // Battle.net: discovery, keys, and an id_token with the BattleTag for the nonce the start sent.
    let bnetNonce = null;
    answers.set('https://oauth.battle.net/.well-known/openid-configuration', () => ({
        issuer: 'https://oauth.battle.net', authorization_endpoint: 'https://oauth.battle.net/authorize', token_endpoint: 'https://oauth.battle.net/token',
        jwks_uri: 'https://oauth.battle.net/jwks/certs', id_token_signing_alg_values_supported: ['RS256'],
    }));
    answers.set('https://oauth.battle.net/jwks/certs', () => ({ keys: [jwk] }));
    answers.set('https://oauth.battle.net/token', () => {
        const now = Math.floor(Date.now() / 1000);
        const idToken = jwt.sign({ iss: 'https://oauth.battle.net', aud: 'battlenet-client', sub: '123456', battle_tag: 'Alice#1234', nonce: bnetNonce, iat: now, exp: now + 300 }, keys.privateKey, { algorithm: 'RS256', keyid: KID });
        return { access_token: 'bn-token', id_token: idToken };
    });
    // Strava: a plain OAuth2 answer; its approval_prompt is fixed.
    answers.set('https://www.strava.com/oauth/token', () => ({ access_token: 'st-token', athlete: { id: 9 } }));
    answers.set('https://www.strava.com/api/v3/athlete', () => ({ id: 9001, username: 'alice_runs', firstname: 'Alice', lastname: 'Runner', profile: 'https://strava.test/a.jpg' }));

    // ── The owner's keys ──
    const store = await configNs.forDb(db, ISSUER);
    for (const id of ['google', 'instagram', 'soundcloud', 'battlenet', 'strava']) {
        await store.apply({ [`${id}.client_id`]: `${id}-client` }, { merge: true, actor: { type: 'service', id: 'network' }, reason: 'test' });
        await store.setSecret(`${id}.client_secret`, `${id}-secret`, { actor: { type: 'service', id: 'network' }, reason: 'test' });
    }
    await db.prepare('INSERT INTO users (id, username, email, password_hash, display_name, role) VALUES (41, \'alicemore\', NULL, ?, \'alicemore\', \'user\')').run(providers.NO_PASSWORD);
    const u = await db.prepare('SELECT * FROM users WHERE id = 41').get();
    const token = jwt.sign({ sub: u.id, id: u.id, username: u.username, subject_id: u.subject_id, role: 'user' }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' });
    await db.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username) VALUES (41, 'google', 'g-41', 'alice')").run();

    const requireAuth = makeRequireAuth(async () => ({ db, publicKey: keys.publicKey, config }), authRoutes.signToken);
    const app = express();
    app.use(express.json());
    app.use(require('cookie-parser')());
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/auth/connect', providers.createRouter({ requireAuth, signToken: authRoutes.signToken, config, fetch: fakeFetch, log: { info() {}, warn() {}, error() {} } }).router);
    app.use('/api/auth', authRoutes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const cookies = new Map([['ov_token', token]]);
    const get = (path, signedIn = true) => fetch(base + path, { redirect: 'manual', headers: signedIn ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '), authorization: `Bearer ${token}` } : {} })
        .then(async (r) => {
            for (const line of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) {
                const [pair] = String(line).split(';');
                const at = pair.indexOf('=');
                cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
            }
            return { status: r.status, location: r.headers.get('location'), text: await r.text() };
        });
    const start = async (id) => {
        const r = await get(`/api/auth/connect/${id}?mode=link`);
        assert.strictEqual(r.status, 302, `${id}: ${r.text}`);
        return new URL(r.location);
    };
    const callback = (id, to, code) => get(`/api/auth/connect/${id}/callback?${new URLSearchParams({ code, state: to.searchParams.get('state') })}`);

    try {
        // ── Instagram: the wrapped token answer ──
        let to = await start('instagram');
        assert.strictEqual(to.origin + to.pathname, 'https://www.instagram.com/oauth/authorize');
        assert.strictEqual(to.searchParams.get('scope'), 'instagram_business_basic', 'the least scope that names the account');
        let r = await callback('instagram', to, 'ig-code');
        assert.match(r.location, /linked=instagram&result=success/, r.location);

        // ── SoundCloud: PKCE and the OAuth word ──
        to = await start('soundcloud');
        assert.strictEqual(to.searchParams.get('code_challenge_method'), 'S256', 'PKCE, which SoundCloud requires');
        r = await callback('soundcloud', to, 'sc-code');
        assert.match(r.location, /linked=soundcloud&result=success/, r.location);
        assert.ok(calls.some((c) => c.url === 'https://api.soundcloud.com/me' && c.opts.headers.authorization === 'OAuth sc-token'), 'the profile read says OAuth, not Bearer');

        // ── Battle.net: OIDC ──
        to = await start('battlenet');
        assert.strictEqual(to.origin + to.pathname, 'https://oauth.battle.net/authorize');
        assert.strictEqual(to.searchParams.get('scope'), 'openid');
        bnetNonce = to.searchParams.get('nonce');
        r = await callback('battlenet', to, 'bn-code');
        assert.match(r.location, /linked=battlenet&result=success/, r.location);

        // ── Strava: linked, but only the person sees it ──
        to = await start('strava');
        assert.strictEqual(to.searchParams.get('approval_prompt'), 'auto');
        assert.strictEqual(to.searchParams.get('scope'), 'read');
        r = await callback('strava', to, 'st-code');
        assert.match(r.location, /linked=strava&result=success/, r.location);

        const rows = await db.prepare('SELECT service, service_user_id, service_username FROM linked_accounts WHERE user_id = 41 ORDER BY service').all();
        assert.deepStrictEqual(rows.map((x) => [x.service, x.service_user_id, x.service_username]), [
            ['battlenet', '123456', 'Alice#1234'], ['google', 'g-41', 'alice'], ['instagram', '17841400000000001', 'alice.studio'],
            ['soundcloud', 'soundcloud:users:42', 'alice-sc'], ['strava', '9001', 'alice_runs'],
        ]);
        assert.ok(!/ig-token|sc-token|bn-token|st-token/.test(JSON.stringify(rows)), 'no token is kept');

        r = await get('/api/auth/users/41/card', false);
        assert.strictEqual(r.status, 200, r.text);
        const shown = JSON.parse(r.text).user.linked_services.map((l) => l.service).sort();
        assert.deepStrictEqual(shown, ['battlenet', 'google', 'instagram', 'soundcloud'], 'Strava is never on the public card; the rest are as before');
        assert.ok(!r.text.includes('alice_runs'), 'nor its name');
        r = await get('/api/auth/connect/apps/status');
        assert.strictEqual(JSON.parse(r.text).apps.strava.linked.service_username, 'alice_runs', 'the person still sees it on their own page');

        // ── Every new place is link-only data, with its docs and terms, and maps a recorded profile ──
        const recorded = {
            instagram: { user_id: '1784', username: 'ig', name: 'Insta' },
            threads: { id: 't1', username: 'th', name: 'Thr', threads_profile_picture_url: 'https://t.test/p.jpg' },
            pinterest: { id: 'p1', username: 'pin', profile_image: 'https://p.test/i.jpg' },
            amazon: { user_id: 'amzn1.account.X', name: 'Ama Zon', email: 'a@example.test' },
            yahoo: { sub: 'Y1', name: 'Yah', nickname: 'yah' },
            zoom: { id: 'z1', first_name: 'Zo', last_name: 'Om', pic_url: 'https://z.test/p.jpg' },
            soundcloud: { id: 7, username: 'sc', full_name: 'Sound' },
            tumblr: { response: { user: { name: 'tum', blogs: [{ uuid: 't:other', primary: false }, { uuid: 't:main', title: 'Tum Blog', primary: true, avatar: [{ url: 'https://tu.test/a.png' }] }] } } },
            vimeo: { uri: '/users/123', name: 'Vim', pictures: { sizes: [{ link: 'https://v.test/p.jpg' }] } },
            strava: { id: 5, firstname: 'St', lastname: 'Ra' },
            battlenet: { sub: 'b1', battle_tag: 'Bn#1' },
            figma: { id: 'f1', handle: 'Fig', img_url: 'https://f.test/i.png' },
            wordpress: { ID: 77, display_name: 'Word', username: 'wp' },
            deviantart: { userid: 'D-1', username: 'dev', usericon: 'https://d.test/i.gif' },
            dribbble: { id: 3, name: 'Dri', login: 'dri' },
        };
        for (const id of NEW) {
            const p = presets.BY_ID.get(id);
            assert.ok(p, `${id}: a preset`);
            assert.strictEqual(presets.signsIn(p), false, `${id}: linked, never a sign-in`);
            for (const k of ['docs', 'apps']) assert.match(String(p[k]), /^https:\/\//, `${id}: ${k}`);
            assert.ok(p.how && p.terms, `${id}: the owner's steps and its terms`);
            assert.ok(!p.scopes.some((s) => /email|offline|write|upload|post|publish|content/i.test(s)), `${id}: no scope beyond who the person is`);
            const mapped = p.kind === 'oidc' ? p.map(recorded[id]) : (({ id: x, name }) => ({ provider_user_id: x, display_name: name }))(p.profileOf(recorded[id]));
            assert.ok(mapped.provider_user_id && mapped.display_name, `${id}: maps to an id and a name`);
        }
        assert.strictEqual(presets.BY_ID.get('tumblr').profileOf(recorded.tumblr).id, 't:main', 'Tumblr: the primary blog, which keeps its uuid');
        assert.strictEqual(presets.BY_ID.get('vimeo').profileOf(recorded.vimeo).id, '123');
        assert.strictEqual(presets.BY_ID.get('soundcloud').profileOf(recorded.soundcloud).id, 'soundcloud:users:7', 'the same urn from an older answer');
        assert.ok(!('email' in presets.BY_ID.get('amazon').profileOf(recorded.amazon)), 'Amazon\'s address is dropped');
        assert.match(presets.BY_ID.get('strava').terms, /only to the person/, 'Strava\'s rule is written beside it');
        assert.deepStrictEqual(presets.PROVIDERS.filter((p) => !presets.shownPublicly(p.id)).map((p) => p.id), ['strava']);

        console.log = quiet;
        console.log('link more providers: all checks passed');
    } finally {
        await new Promise((res) => server.close(res));
    }
})().catch((err) => { console.log = console.error.bind(console); console.error(err); process.exit(1); });
