'use strict';
// The cards after a first sign-in (item 124): a new account made by a provider sign-in (switch names_dealt on) goes to
// /login?names=first, whose cards (GET /api/auth/names/first) are its three dealt names and the provider's name offered
// to that visit alone; then on to exactly where it went before. Real auth and provider routers, GitHub answered from a
// recorded profile. Covers: first sign-in, second sign-in (no cards), closing, an app's sign-in (the popup and the phone
// apps' return address), a name taken in the same second, the expired hold, the staff preview, and the provider's name
// in no answer to anybody else, event, table or log.
//   node --import ./test/helpers/pg-preload.mjs test/names-first-signin.test.js
process.env.NETWORK_USERNAME_REGISTRATIONS_PER_HOUR = '1000';
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const authRoutes = require('../server/auth/routes');
const { makeRequireAuth } = require('../server/auth/session');
const providers = require('../server/auth/providers/routes');
const configNs = require('../server/auth/providers/config');
const nameDeal = require('../server/identity/name-deal');
let names = null;
try { names = require('openvibe-shared/names'); } catch { /* a Shared release before names.js */ }

const BASE = 'https://openvibe.network';
const QUIET = /Rosalind|Quirke|rosq_handle|Moss Reed|mossreed/i;

function jar() {
    const cookies = new Map();
    return {
        header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        get: (k) => cookies.get(k),
        absorb(res) {
            for (const line of res.headers.getSetCookie()) {
                const [pair] = line.split(';');
                const at = pair.indexOf('=');
                const value = pair.slice(at + 1).trim();
                if (!value || /expires=Thu, 01 Jan 1970/i.test(line)) cookies.delete(pair.slice(0, at).trim());
                else cookies.set(pair.slice(0, at).trim(), value);
            }
        },
    };
}

(async () => {
    const db = getDb();
    if (!names) {
        // Until the Shared pin has names.js the switch reads off: a first sign-in goes straight on, as today.
        assert.strictEqual(await nameDeal.mode(db), 'off');
        console.log('names-first-signin: ok (openvibe-shared/names is not installed: only the off path was checked)');
        process.exit(0);
    }
    process.env.OV_CONFIG_KEKS = `k1:${crypto.randomBytes(32).toString('base64')}`;
    process.env.OV_CONFIG_KEK_CURRENT = 'k1';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { baseUrl: BASE, loginUrl: BASE, jwt: { issuer: BASE, accessTokenExpiry: '1h', refreshExpiry: '30d' } };
    let profile = null;
    const fakeFetch = async (url) => {
        const href = String(url);
        const body = href.startsWith('https://github.com/login/oauth/access_token') ? { access_token: 'gh', token_type: 'bearer' }
            : href.startsWith('https://api.github.com/user/emails') ? []
            : href.startsWith('https://api.github.com/user') ? profile : null;
        if (!body) throw new Error('no recorded answer for ' + href);
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('registration_open', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
    const store = await configNs.forDb(db, BASE);
    await store.apply({ 'github.client_id': 'github-client' }, { merge: true, actor: { type: 'service', id: 'network' }, reason: 'test' });
    await store.setSecret('github.client_secret', 'github-secret', { actor: { type: 'service', id: 'network' }, reason: 'test' });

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

    const send = async (c, method, path, body, token = c.get('ov_token')) => {
        const r = await fetch(base + path, { method, redirect: 'manual', headers: { cookie: c.header(), ...(token ? { authorization: 'Bearer ' + decodeURIComponent(token) } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
        c.absorb(r);
        const text = await r.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* a redirect */ }
        return { status: r.status, location: r.headers.get('location'), json, text };
    };
    const signIn = async (c, query) => {
        const start = await send(c, 'GET', `/api/auth/connect/github?${query}`);
        const state = new URL(start.location).searchParams.get('state');
        return send(c, 'GET', `/api/auth/connect/github/callback?code=x&state=${state}`);
    };
    const setMode = (value) => db.prepare("UPDATE site_settings SET value = ? WHERE key = 'names_dealt'").run(value);
    const first = (c, token) => send(c, 'GET', '/api/auth/names/first', null, token);
    const rename = (c, f, username) => send(c, 'POST', '/api/auth/username',
        { subject_id: f.subject_id, identity_version: f.identity_version, username, confirm: true, idempotency_key: crypto.randomUUID() });
    const meOf = async (c) => (await send(c, 'GET', '/api/auth/me')).json.user;
    // A new account's names are held for the account once it is signed in (name-deal.js accountOf), not for the cookie.
    const heldBy = async (c) => Number((await db.prepare('SELECT count(*) AS n FROM name_holds WHERE visit_hash = ?')
        .get(nameDeal.accountOf({ app }, (await meOf(c)).id))).n);

    const said = [];
    const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    for (const k of Object.keys(saved)) console[k] = (...args) => { said.push(args.map(String).join(' ')); };
    let failed = null;
    try {
        // ── Off: a first sign-in goes straight on, as today; this is the address the cards must lead back to ──
        profile = { id: 10, login: 'plain_one', name: 'Plain One' };
        let r = await signIn(jar(), `return=${encodeURIComponent('https://openvibe.live/watch')}`);
        const today = r.location;
        assert.strictEqual(today, 'https://openvibe.live/watch?welcome=1', 'today: back where the person was headed');
        assert.strictEqual((await first(jar())).status, 401, 'no cards without a session');

        await setMode('on');
        // ── A first sign-in: the cards, then exactly today's address ──
        const a = jar();
        profile = { id: 3, login: 'rosq_handle', name: 'Rosalind Quirke' };
        r = await signIn(a, `return=${encodeURIComponent('https://openvibe.live/watch')}`);
        const cardsAt = new URL(r.location);
        assert.strictEqual(cardsAt.origin + cardsAt.pathname, BASE + '/login', `the cards are on the sign-in page (${r.location})`);
        assert.strictEqual(cardsAt.searchParams.get('names'), 'first');
        assert.strictEqual(cardsAt.searchParams.get('return'), today, 'and lead on to exactly where a sign-in went before');
        let f = (await first(a)).json;
        assert.strictEqual(f.cards.length, 3, 'three cards');
        const me = await meOf(a);
        assert.strictEqual(f.cards[0].name, me.display_name, 'the first card is the name the account has now');
        assert.ok(f.cards.every((c) => names.read(c.name)), 'each is two of our words');
        assert.strictEqual(f.cards[0].from, 'site', 'the first from the site it came from');
        assert.ok(['live', null].includes(f.cards[0].family));
        assert.deepStrictEqual(f.suggested, { name: 'rosq_handle', from: 'GitHub' }, 'the quiet line: the name the sign-in gave');
        assert.strictEqual(await heldBy(a), 3, 'the three stay held for the new account');

        // ── The quiet name is an answer to this session on this visit only ──
        const other = jar();
        profile = { id: 4, login: 'moss_reed', name: 'Moss Reed' };
        await signIn(other, 'return=%2Fmy');
        const otherFirst = (await first(other)).json;
        assert.strictEqual(otherFirst.suggested.name, 'moss_reed');
        assert.ok(!/rosq|Rosalind|Quirke/i.test(JSON.stringify(otherFirst)), 'another person sees only their own cards');
        assert.strictEqual((await first(jar(), a.get('ov_token'))).status, 404, 'the same session from another visit: nothing');
        const stolen = jar();
        stolen.absorb({ headers: { getSetCookie: () => [`ov_names=${a.get('ov_names')}`] } });
        assert.strictEqual((await first(stolen, other.get('ov_token'))).status, 404, 'the same visit with another account: nothing');

        // ── Tapping a card: the name is set at once, its other names go back, the cards are forgotten ──
        const tapped = f.cards[1].name;
        r = await rename(a, f, tapped);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual((await meOf(a)).display_name, tapped, 'the tapped name is theirs');
        assert.strictEqual(await heldBy(a), 0, 'the rest are free again');
        assert.strictEqual((await first(a)).status, 404, 'and the cards are gone');

        // ── A second sign-in: no cards, as today ──
        profile = { id: 3, login: 'rosq_handle', name: 'Rosalind Quirke' };
        r = await signIn(jar(), `return=${encodeURIComponent('https://openvibe.live/watch')}`);
        assert.strictEqual(r.location, 'https://openvibe.live/watch', 'a second sign-in goes straight on');

        // ── Closing: nothing is sent; the first card stays theirs, with the one change still open ──
        const closer = jar();
        profile = { id: 5, login: 'closer_five', name: 'Closer Five' };
        await signIn(closer, 'return=%2Fmy');
        f = (await first(closer)).json;
        const kept = await meOf(closer);
        assert.strictEqual(kept.display_name, f.cards[0].name, 'closing keeps the first');
        assert.ok((await send(closer, 'GET', '/api/auth/username')).json.made_up, 'and the one change in 30 days stays open');

        // ── An app's sign-in (a popup's, a phone app's return address): the same query, the cards marked on it ──
        for (const [id, appQuery] of [[6, 'client_id=openvibe.live&redirect_uri=https%3A%2F%2Fopenvibe.live%2Fauth%2Fcallback&response_type=code&state=xyz&display=popup'],
            [7, 'client_id=openvibe.live.app&redirect_uri=openvibe-live%3A%2F%2Fsigned-in&response_type=code&state=abc&code_challenge=c&code_challenge_method=S256']]) {
            profile = { id, login: `app_person_${id}`, name: 'App Person' };
            const c = jar();
            r = await signIn(c, `app=${encodeURIComponent(appQuery)}`);
            const u = new URL(r.location);
            assert.strictEqual(u.searchParams.get('names'), 'first', r.location);
            u.searchParams.delete('names');
            const want = new URLSearchParams(appQuery);
            want.set('signed_in', '1');
            assert.strictEqual(u.toString(), `${BASE}/login?${want}`, 'the app\'s own query, untouched, for the same confirm as today');
            assert.strictEqual((await first(c)).json.cards.length, 3);
        }

        // ── A name taken in the same second: the visit holding it gets it, the other is refused ──
        const p = jar();
        profile = { id: 8, login: 'same_second', name: 'Same Second' };
        await signIn(p, 'return=%2Fmy');
        f = (await first(p)).json;
        const race = f.cards[2].name;
        const [mine, theirs] = await Promise.all([rename(p, f, race), send(jar(), 'POST', '/api/auth/register', { username: race, password: 'a long password' }, null)]);
        assert.deepStrictEqual([mine.status, theirs.status], [200, 409], 'held for the visit that was dealt it');

        // ── The expired hold: after ten minutes the names are anybody's and the cards and the quiet name are gone ──
        const q = jar();
        profile = { id: 9, login: 'late_nine', name: 'Late Nine' };
        await signIn(q, 'return=%2Fmy');
        f = (await first(q)).json;
        await db.prepare('UPDATE name_holds SET held_until = held_until - 700000').run();
        assert.strictEqual((await send(jar(), 'POST', '/api/auth/register', { username: f.cards[1].name, password: 'a long password' }, null)).status, 201, 'free after ten minutes');
        assert.strictEqual((await rename(q, f, f.cards[1].name)).status, 409, 'so a late tap is refused');
        const now = Date.now;
        Date.now = () => now() + 11 * 60000;
        try { assert.strictEqual((await first(q)).status, 404, 'the cards and the quiet name are gone after ten minutes'); } finally { Date.now = now; }

        // ── The staff preview: switch staff, staff only, real dealt names held for nobody ──
        await setMode('staff');
        assert.strictEqual((await send(q, 'GET', '/api/auth/names/preview')).status, 404, 'not for a person who is not staff');
        assert.strictEqual((await first(closer)).status, 404, 'and with the switch on staff nobody else sees cards');
        const boss = jar();
        await send(boss, 'POST', '/api/auth/register', { username: 'preview_boss', password: 'a long password' }, null);
        await db.prepare("UPDATE users SET role = 'admin' WHERE username = 'preview_boss'").run();
        const bossToken = authRoutes.signToken(await db.prepare("SELECT * FROM users WHERE username = 'preview_boss'").get(), keys.privateKey, config);
        await nameDeal.sweep(db);
        const before = Number((await db.prepare('SELECT count(*) AS n FROM name_holds').get()).n);
        r = await send(boss, 'GET', `/api/auth/names/preview?return=${encodeURIComponent('https://openvibe.games/')}`, null, bossToken);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.cards.length, 3);
        assert.ok(r.json.cards.every((c) => names.read(c.name)));
        assert.strictEqual(Number((await db.prepare('SELECT count(*) AS n FROM name_holds').get()).n), before, 'nothing is held: no name is used');
        await setMode('off');
        assert.strictEqual((await send(boss, 'GET', '/api/auth/names/preview', null, bossToken)).status, 404, 'off: no preview');

        // ── The quiet name in no table, event, public answer or log ──
        for (const table of ['users', 'linked_accounts', 'audit_log', 'network_event_outbox', 'notifications', 'ip_log', 'username_history', 'name_holds']) {
            const rows = await db.prepare(`SELECT t::text AS row FROM ${table} t`).all();
            assert.ok(!rows.some((x) => QUIET.test(x.row)), `not in ${table}: ${rows.filter((x) => QUIET.test(x.row)).map((x) => x.row).join(' | ')}`);
        }
        const link = await db.prepare("SELECT user_id FROM linked_accounts WHERE service = 'github' AND service_user_id = '3'").get();
        assert.ok(!QUIET.test((await send(jar(), 'GET', `/api/auth/users/${link.user_id}/card`, null, null)).text), 'not on the public card');
        assert.ok(!said.some((line) => QUIET.test(line)), 'not in the log');
    } catch (e) { failed = e; } finally {
        Object.assign(console, saved);
        server.close();
    }
    if (failed) throw failed;
    console.log('names-first-signin: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
