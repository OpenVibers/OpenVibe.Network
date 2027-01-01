'use strict';
// Connected accounts (12-31): places a person links but never signs in with (TikTok, Reddit, GitLab, …), against fake
// providers of each kind — an OAuth2 one that names its client id client_key (TikTok), an OAuth2 one with Basic auth
// and a fixed authorize extra (Reddit), and an OIDC one (GitLab). No test reaches the network. Covers:
//   · a link-only place is never on the sign-in page or its list, and a sign-in start or a sign-in state is refused;
//   · linking it works, one outside account belongs to one person, and no token is kept;
//   · it is never a way in: it never keeps the last sign-in, and it can always be unlinked;
//   · every link-only preset has its kind, docs, app page, owner steps and terms, and maps a recorded profile;
//   · the owner's Setup row says "Link …", with the redirect, the docs and the terms.
//   node --import ./test/helpers/pg-preload.mjs test/link-only-providers.test.js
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
const stateStore = require('../server/auth/providers/state');
const { signInPage } = require('../server/auth/providers/page');

const ISSUER = 'https://openvibe.network';
const BASE = ISSUER;
const keys = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const KID = 'link-key-1';
const jwk = (() => { const j = crypto.createPublicKey(keys.publicKey).export({ format: 'jwk' }); j.kid = KID; j.use = 'sig'; j.alg = 'RS256'; return j; })();

function jar(token = null) {
    const cookies = new Map();
    if (token) cookies.set('ov_token', token);
    return {
        header() { return [...cookies].map(([k, v]) => `${k}=${v}`).join('; '); },
        set(k, v) { cookies.set(k, v); },
        absorb(res) {
            for (const line of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
                const [pair] = String(line).split(';');
                const at = pair.indexOf('=');
                const name = pair.slice(0, at).trim();
                const value = pair.slice(at + 1).trim();
                if (!value || /expires=Thu, 01 Jan 1970/i.test(line)) cookies.delete(name); else cookies.set(name, value);
            }
        },
        token() { return cookies.get('ov_token'); },
    };
}

(async () => {
    const db = getDb();
    const quiet = console.log; console.log = () => {};
    process.env.OV_CONFIG_KEKS = `k1:${crypto.randomBytes(32).toString('base64')}`;
    process.env.OV_CONFIG_KEK_CURRENT = 'k1';
    const config = { baseUrl: BASE, loginUrl: BASE, jwt: { issuer: ISSUER, accessTokenExpiry: '1h', refreshExpiry: '30d' } };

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
    // TikTok: client_key, never client_id, in the token request too.
    answers.set('https://open.tiktokapis.com/v2/oauth/token/', (h, opts) => {
        const f = form(opts);
        if (f.get('client_key') !== 'tiktok-client' || f.has('client_id') || f.get('client_secret') !== 'tiktok-secret') return { status: 400, body: { error: 'invalid_client' } };
        return { access_token: 'tt-token', open_id: 'tt-open-1' };
    });
    answers.set('https://open.tiktokapis.com/v2/user/info/', () => ({ data: { user: { open_id: 'tt-open-1', display_name: 'Alice Tok', avatar_url: 'https://p16.tiktok.test/a.jpg' } }, error: { code: 'ok' } }));
    // Reddit: the id and secret only as Basic.
    answers.set('https://www.reddit.com/api/v1/access_token', (h, opts) => {
        const basic = `Basic ${Buffer.from('reddit-client:reddit-secret').toString('base64')}`;
        if (opts.headers.authorization !== basic || form(opts).has('client_secret')) return { status: 401, body: { error: 'invalid_client' } };
        return { access_token: 'rd-token' };
    });
    answers.set('https://oauth.reddit.com/api/v1/me', () => ({ id: 'rd1', name: 'alice_rd', icon_img: 'https://styles.redditmedia.test/a.png?w=1&amp;s=2' }));
    // GitLab: OIDC discovery, JWKS, and a token answer carrying an id_token for the nonce the start sent.
    let gitlabNonce = null;
    answers.set('https://gitlab.com/.well-known/openid-configuration', () => ({
        issuer: 'https://gitlab.com', authorization_endpoint: 'https://gitlab.com/oauth/authorize', token_endpoint: 'https://gitlab.com/oauth/token',
        jwks_uri: 'https://gitlab.com/oauth/discovery/keys', id_token_signing_alg_values_supported: ['RS256'],
    }));
    answers.set('https://gitlab.com/oauth/discovery/keys', () => ({ keys: [jwk] }));
    answers.set('https://gitlab.com/oauth/token', (h, opts) => {
        if (!form(opts).get('code_verifier')) return { status: 400, body: { error: 'invalid_grant' } };
        const now = Math.floor(Date.now() / 1000);
        const idToken = jwt.sign({ iss: 'https://gitlab.com', aud: 'gitlab-client', sub: '314', nonce: gitlabNonce, iat: now, exp: now + 300, nickname: 'alice-gl', name: 'Alice GL', picture: 'https://gitlab.test/a.png' }, keys.privateKey, { algorithm: 'RS256', keyid: KID });
        return { access_token: 'gl-token', id_token: idToken };
    });

    // ── The owner's keys: one sign-in provider and three places only linked ──
    const store = await configNs.forDb(db, BASE);
    const setKey = async (key, value, secret = false) => {
        if (secret) await store.setSecret(key, value, { actor: { type: 'service', id: 'network' }, reason: 'test' });
        else await store.apply({ [key]: value }, { merge: true, actor: { type: 'service', id: 'network' }, reason: 'test' });
    };
    for (const id of ['google', 'tiktok', 'reddit', 'gitlab']) {
        await setKey(`${id}.client_id`, `${id}-client`);
        await setKey(`${id}.client_secret`, `${id}-secret`, true);
    }

    const addUser = async (id, username, password) => {
        await db.prepare('INSERT INTO users (id, username, email, password_hash, display_name, role) VALUES (?, ?, NULL, ?, ?, \'user\')').run(id, username, password, username);
        const u = await db.prepare('SELECT * FROM users WHERE id = ?').get(id);
        return jwt.sign({ sub: u.id, id: u.id, username: u.username, subject_id: u.subject_id, role: 'user' }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' });
    };
    // Alice has no password and one way in, Google.
    const aliceToken = await addUser(31, 'alicelink', providers.NO_PASSWORD);
    const bobToken = await addUser(32, 'boblink', 'x');
    await db.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username) VALUES (31, 'google', 'g-31', 'alice')").run();

    const requireAuth = makeRequireAuth(async () => ({ db, publicKey: keys.publicKey, config }), authRoutes.signToken);
    const app = express();
    app.use(express.json());
    app.use(require('cookie-parser')());
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    const signIn = providers.createRouter({ requireAuth, signToken: authRoutes.signToken, config, fetch: fakeFetch, log: { info() {}, warn() {}, error() {} } });
    app.use('/api/auth/connect', signIn.router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (path, j) => fetch(base + path, { redirect: 'manual', headers: { cookie: j.header(), ...(j.token() ? { authorization: `Bearer ${j.token()}` } : {}) } })
        .then(async (r) => { j.absorb(r); return { status: r.status, location: r.headers.get('location'), text: await r.text() }; });
    const del = (path, j) => fetch(base + path, { method: 'DELETE', headers: { cookie: j.header(), authorization: `Bearer ${j.token()}` } }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const link = async (id, j, code) => {
        const start = await get(`/api/auth/connect/${id}?mode=link`, j);
        assert.strictEqual(start.status, 302, `${id}: ${start.text}`);
        const to = new URL(start.location);
        const done = await get(`/api/auth/connect/${id}/callback?${new URLSearchParams({ code, state: to.searchParams.get('state') })}`, j);
        return { to, done };
    };

    try {
        // ── Never on the sign-in page ──
        let r = await get('/api/auth/connect', jar());
        assert.deepStrictEqual(JSON.parse(r.text).providers.map((p) => p.id), ['google', 'steam'], 'set up, yet no place that is only linked is a sign-in button');
        const page = await signInPage({ db, baseUrl: BASE });
        assert.ok(page.html.includes('data-provider="google"') && !/data-provider="(tiktok|reddit|gitlab)"/.test(page.html), 'nor on the served sign-in page');

        // ── A sign-in start is refused, with or without a session ──
        for (const j of [jar(), jar(aliceToken)]) {
            r = await get('/api/auth/connect/tiktok', j);
            assert.strictEqual(r.status, 400);
            assert.strictEqual(JSON.parse(r.text).code, 'link_only');
            assert.ok(!j.header().includes(stateStore.COOKIE), 'and no flow was started');
        }

        // ── Linking: TikTok (client_key), Reddit (Basic, duration), GitLab (OIDC) ──
        const alice = jar(aliceToken);
        let out = await link('tiktok', alice, 'tt-code');
        assert.strictEqual(out.to.origin + out.to.pathname, 'https://www.tiktok.com/v2/auth/authorize/');
        assert.strictEqual(out.to.searchParams.get('client_key'), 'tiktok-client', 'TikTok gets its client_key');
        assert.ok(!out.to.searchParams.has('client_id'), 'and no client_id');
        assert.strictEqual(out.to.searchParams.get('scope'), 'user.info.basic', 'the least scope that names the person');
        assert.match(out.done.location, /\/my\?linked=tiktok&result=success/, out.done.location);

        out = await link('reddit', alice, 'rd-code');
        assert.strictEqual(out.to.searchParams.get('duration'), 'temporary', 'Reddit\'s required duration, fixed');
        assert.strictEqual(out.to.searchParams.get('scope'), 'identity');
        assert.match(out.done.location, /linked=reddit&result=success/, out.done.location);

        const glStart = await get('/api/auth/connect/gitlab?mode=link', alice);
        const glTo = new URL(glStart.location);
        assert.strictEqual(glTo.origin, 'https://gitlab.com');
        assert.ok(glTo.searchParams.get('code_challenge'), 'PKCE where the provider has it');
        gitlabNonce = glTo.searchParams.get('nonce');
        r = await get(`/api/auth/connect/gitlab/callback?${new URLSearchParams({ code: 'gl-code', state: glTo.searchParams.get('state') })}`, alice);
        assert.match(r.location, /linked=gitlab&result=success/, r.location);

        const rows = await db.prepare('SELECT * FROM linked_accounts WHERE user_id = 31 ORDER BY service').all();
        assert.deepStrictEqual(rows.map((x) => [x.service, x.service_user_id, x.service_username]),
            [['gitlab', '314', 'alice-gl'], ['google', 'g-31', 'alice'], ['reddit', 'rd1', 'alice_rd'], ['tiktok', 'tt-open-1', 'Alice Tok']]);
        assert.ok(!JSON.stringify(rows).includes('tt-token') && !JSON.stringify(rows).includes('rd-token'), 'no token is kept');

        // ── One outside account belongs to one person ──
        out = await link('tiktok', jar(bobToken), 'tt-code-2');
        assert.match(out.done.location, /result=already_linked_other/);
        assert.strictEqual(Number((await db.prepare("SELECT user_id FROM linked_accounts WHERE service = 'tiktok'").get()).user_id), 31, 'it stays where it was');

        // ── A state that says "sign in" for a link-only place is refused before its code is used ──
        const forged = jar();
        const state = await stateStore.create({ db, provider: 'tiktok', mode: 'signin', returnTo: '/my', seal: stateStore.sealer(keys.privateKey) });
        forged.set(stateStore.COOKIE, state);
        const before = calls.filter((c) => c.url.startsWith('https://open.tiktokapis.com/v2/oauth/token/')).length;
        r = await get(`/api/auth/connect/tiktok/callback?${new URLSearchParams({ code: 'tt-code', state })}`, forged);
        assert.match(r.location, /\/login\?error=link_only/, r.location);
        assert.strictEqual(calls.filter((c) => c.url.startsWith('https://open.tiktokapis.com/v2/oauth/token/')).length, before, 'TikTok was never asked');
        assert.ok(!forged.token(), 'nobody was signed in');

        // ── Never a way in ──
        r = await get('/api/auth/connect/apps/status', alice);
        const st = JSON.parse(r.text);
        assert.deepStrictEqual(st.ways_in.usable_linked, ['google'], 'three linked places, still one way in');
        assert.deepStrictEqual({ signin: st.apps.tiktok.signin, group: st.apps.tiktok.group, icon: st.apps.tiktok.icon, can_unlink: st.apps.tiktok.can_unlink },
            { signin: false, group: 'Social', icon: { brand: 'tiktok' }, can_unlink: true });
        assert.strictEqual(st.apps.google.signin, true);
        assert.strictEqual(st.apps.google.can_unlink, false, 'Google is still the only way in');
        let gone = await del('/api/auth/connect/google/link', alice);
        assert.strictEqual(gone.status, 409, 'a linked TikTok does not let the last sign-in go');
        assert.strictEqual(gone.body.code, 'last_way_in');
        gone = await del('/api/auth/connect/tiktok/link', alice);
        assert.deepStrictEqual([gone.status, gone.body.unlinked], [200, true], 'a place only linked goes whenever the person says');

        // ── Every link-only preset is data with its kind, docs, app page, steps and terms ──
        const KINDS = ['Streaming', 'Social', 'Games', 'Music', 'Code', 'Work'];
        const only = presets.PROVIDERS.filter((p) => p.signin === false);
        assert.ok(only.length >= 9, 'the first places to link');
        for (const p of presets.PROVIDERS) assert.ok(KINDS.includes(p.group), `${p.id}: one of the page's kinds`);
        assert.strictEqual(new Set(presets.PROVIDERS.map((p) => p.rank)).size, presets.PROVIDERS.length, 'one rank each: the owner\'s order');
        const recorded = {
            youtube: { items: [{ id: 'UC1', snippet: { title: 'Chan', customUrl: '@chan', thumbnails: { default: { url: 'https://yt.test/t.jpg' } } } }] },
            tiktok: { data: { user: { open_id: 'o1', display_name: 'T', avatar_url: 'https://t.test/a' } } },
            reddit: { id: 'r1', name: 'red' },
            spotify: { id: 's1', display_name: 'Spo', images: [{ url: 'https://s.test/i.jpg' }] },
            patreon: { data: { id: 'p1', attributes: { full_name: 'Pat', vanity: 'pat', image_url: 'https://p.test/i.png' } } },
            linkedin: { sub: 'li1', name: 'Lin' },
            slack: { sub: 'U1', 'https://slack.com/team_id': 'T1', name: 'Sla' },
            gitlab: { sub: '1', nickname: 'gl', name: 'Git' },
            huggingface: { sub: 'hf1', preferred_username: 'hug', name: 'Hug' },
            // The fifteen of 01-01 (test/link-more-providers.test.js links four of them end to end).
            instagram: { user_id: '1784', username: 'ig' }, threads: { id: 't1', username: 'th' }, pinterest: { id: 'p1', username: 'pin' },
            amazon: { user_id: 'amzn1', name: 'Ama' }, yahoo: { sub: 'Y1', name: 'Yah' }, zoom: { id: 'z1', display_name: 'Zo' },
            soundcloud: { urn: 'soundcloud:users:7', username: 'sc' }, tumblr: { response: { user: { name: 'tum', blogs: [{ uuid: 't:1', primary: true }] } } },
            vimeo: { uri: '/users/1', name: 'Vim' }, strava: { id: 5, firstname: 'St' }, battlenet: { sub: 'b1', battle_tag: 'Bn#1' },
            figma: { id: 'f1', handle: 'Fig' }, wordpress: { ID: 7, display_name: 'Word' }, deviantart: { userid: 'D1', username: 'dev' },
            dribbble: { id: 3, login: 'dri' },
        };
        for (const p of only) {
            for (const k of ['docs', 'apps']) assert.match(String(p[k]), /^https:\/\//, `${p.id}: ${k}`);
            assert.ok(p.how && p.terms, `${p.id}: the owner's steps and what its terms rule out`);
            assert.ok(['none', 'supported', 'required'].includes(p.pkce), `${p.id}: PKCE named`);
            assert.ok(!p.scopes.some((s) => /email|offline|write|upload|post/i.test(s)), `${p.id}: no scope beyond who the person is`);
            for (const u of [p.authorize, p.token, p.profile, p.issuer].filter(Boolean)) assert.match(u, /^https:\/\//, `${p.id}: fixed https host`);
            assert.ok(recorded[p.id], `${p.id}: a recorded profile`);
            const id = p.kind === 'oidc' ? p.map(recorded[p.id]) : (({ id: x, name }) => ({ provider_user_id: x, display_name: name }))(p.profileOf(recorded[p.id]));
            assert.ok(id.provider_user_id && id.display_name, `${p.id}: maps to an id and a name`);
        }
        assert.strictEqual(presets.BY_ID.get('slack').map(recorded.slack).provider_user_id, 'T1:U1', 'a Slack user is one workspace\'s');

        // ── The owner's Setup rows ──
        const schema = configNs.schemaFor(BASE).properties;
        const row = schema['tiktok.client_id'];
        assert.strictEqual(row['x-owner-input'].unlocks, 'Link TikTok under Connected accounts');
        assert.strictEqual(row['x-owner-input'].get_it_at, 'https://developers.tiktok.com/apps/');
        assert.ok(row.description.includes(`${BASE}/api/auth/connect/tiktok/callback`), 'the redirect to copy');
        assert.ok(row.description.includes('https://developers.tiktok.com/doc/login-kit-web/') && row.description.includes('TikTok Developer Terms'), 'the docs and the terms');
        assert.strictEqual(schema['tiktok.enabled'].title, 'Link TikTok');
        assert.strictEqual(schema['google.client_id']['x-owner-input'].unlocks, 'Sign in with Google', 'sign-in rows read as before');

        console.log = quiet;
        console.log('link-only providers: all checks passed');
    } finally {
        await new Promise((res) => server.close(res));
    }
})().catch((err) => { console.log = console.error.bind(console); console.error(err); process.exit(1); });
