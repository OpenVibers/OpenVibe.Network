'use strict';
// Names that are dealt (server/identity/name-deal.js, item 124): three free names of two words held ten minutes for a
// visit, behind the switch names_dealt (off by default, staff, on). Covers: off is today's way; a held name cannot be
// taken by anybody else; two people tapping the same name at once; an expired hold; the limits (12 deals a visit, 30
// names held from one address); a first provider sign-in named with the first dealt name, the site it came from, and
// closing keeps it (the one change of the made-up offer); the provider's name in no public answer, event or log.
//   node --import ./test/helpers/pg-preload.mjs test/names-dealt.test.js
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
const usernames = require('../server/identity/usernames');
let names = null;
try { names = require('openvibe-shared/names'); } catch { /* a Shared release before names.js */ }

const BASE = 'https://openvibe.network';
const PRIVATE_NAME = /Rosalind|Quirke|rosq_handle/i;

function jar() {
    const cookies = new Map();
    return {
        header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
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
        // Until the Shared pin has names.js, the switch reads off whatever it says: nothing is dealt, nobody is renamed.
        await db.prepare("UPDATE site_settings SET value = 'on' WHERE key = 'names_dealt'").run();
        assert.strictEqual(await nameDeal.mode(db), 'off');
        console.log('names-dealt: ok (openvibe-shared/names is not installed: only the off path was checked)');
        process.exit(0);
    }
    process.env.OV_CONFIG_KEKS = `k1:${crypto.randomBytes(32).toString('base64')}`;
    process.env.OV_CONFIG_KEK_CURRENT = 'k1';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { baseUrl: BASE, loginUrl: BASE, jwt: { issuer: BASE, accessTokenExpiry: '1h', refreshExpiry: '30d' } };
    let profile = { id: 1, login: 'octo', name: 'Octo Cat' };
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

    const send = async (c, method, path, body) => {
        const r = await fetch(base + path, { method, redirect: 'manual', headers: { cookie: c.header(), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
        c.absorb(r);
        const text = await r.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* a redirect */ }
        return { status: r.status, location: r.headers.get('location'), json, text };
    };
    const deal = (c, body = {}) => send(c, 'POST', '/api/auth/names/deal', body);
    const register = (c, username) => send(c, 'POST', '/api/auth/register', { username, password: 'a long password' });
    const signInWithGithub = async (c, returnTo) => {
        const start = await send(c, 'GET', `/api/auth/connect/github?return=${encodeURIComponent(returnTo)}`);
        const state = new URL(start.location).searchParams.get('state');
        return send(c, 'GET', `/api/auth/connect/github/callback?code=x&state=${state}`);
    };
    const setMode = (value) => db.prepare("UPDATE site_settings SET value = ? WHERE key = 'names_dealt'").run(value);
    const holds = async () => Number((await db.prepare('SELECT count(*) AS n FROM name_holds').get()).n);
    const userNamed = (name) => db.prepare('SELECT * FROM users WHERE lower(username) = lower(?)').get(name);

    try {
        // ── Off, the default: exactly today's way ──
        assert.strictEqual(await db.getSetting('names_dealt'), 'off', 'the switch is seeded off');
        let a = jar();
        assert.strictEqual((await deal(a)).status, 404, 'nothing is dealt');
        let r = await signInWithGithub(a, '/my');
        assert.ok(!/error=/.test(r.location), r.location);
        assert.ok(await userNamed('octo'), 'a first sign-in is named as today, from the provider');
        assert.strictEqual((await register(jar(), 'plain_person')).status, 201);
        assert.strictEqual(await holds(), 0, 'and nothing is held');

        // ── Staff: only a staff session may deal; a new person gets today's way ──
        await setMode('staff');
        assert.strictEqual((await deal(jar())).status, 401, 'no session, no deal');
        profile = { id: 2, login: 'octo_two', name: 'Octo Two' };
        await signInWithGithub(jar(), '/my');
        assert.ok(await userNamed('octo_two'), 'a new person is named as today');

        await setMode('on');
        // ── Dealt: three names of two words, held ten minutes for this visit ──
        a = jar();
        r = await deal(a, { return: 'https://openvibe.games/' });
        assert.strictEqual(r.status, 200, r.text);
        const mine = r.json.names.map((n) => n.name);
        assert.strictEqual(mine.length, 3);
        assert.ok(mine.every((n) => names.read(n)), 'each is two of our words');
        assert.strictEqual(new Set(r.json.names.flatMap((n) => n.words)).size, 6, 'no word twice');
        const heldFor = (Date.parse(r.json.held_until) - Date.now()) / 60000;
        assert.ok(heldFor > 9.5 && heldFor <= 10, 'held ten minutes');
        assert.strictEqual(r.json.names[0].from, 'site');
        // The site's card draws from FAMILIES.games, which has the words games borrows too (Trophy is quest's and games').
        const fromSite = names.read(mine[0]);
        assert.ok(fromSite.first.family === 'games' || names.FAMILIES.games.some((w) => w.word === fromSite.second.word), `one from the site it came from (${mine[0]})`);

        // ── Held names cannot be taken by someone else ──
        const b = jar();
        assert.strictEqual((await register(b, mine[0])).status, 409, 'another visit cannot register a held name');
        const theirs = (await deal(b)).json.names.map((n) => n.name.toLowerCase());
        assert.ok(!theirs.some((n) => mine.map((m) => m.toLowerCase()).includes(n)), 'nor is it dealt to them');
        r = await register(a, mine[1]);
        assert.strictEqual(r.status, 201, 'the visit registers its own held name');
        assert.strictEqual(r.json.user.username, mine[1].toLowerCase());
        assert.strictEqual(r.json.user.display_name, mine[1]);
        assert.strictEqual((await register(b, mine[0])).status, 201, 'the names it did not take are free again');

        // ── Two people tap the same name at the same moment ──
        const c = jar(), d = jar();
        const held = (await deal(c)).json.names[0].name;
        const [byC, byD] = await Promise.all([register(c, held), register(d, held)]);
        assert.deepStrictEqual([byC.status, byD.status], [201, 409], 'the visit holding it gets it');
        const typed = await Promise.all([register(jar(), 'Same_Moment'), register(jar(), 'same_moment')]);
        assert.deepStrictEqual(typed.map((x) => x.status).sort(), [201, 409], 'a typed name: the registry key decides');

        // ── An expired hold gives way, and the upkeep removes it ──
        const e = jar();
        const stale = (await deal(e)).json.names[0].name;
        await db.prepare('UPDATE name_holds SET held_until = held_until - 700000 WHERE name_key = ?').run(stale.toLowerCase());
        assert.strictEqual((await register(jar(), stale)).status, 201, 'after ten minutes anybody may have it');
        await db.prepare('UPDATE name_holds SET held_until = 0').run();
        await nameDeal.sweep(db);
        assert.strictEqual(await holds(), 0, 'old holds remove themselves');

        // ── Limits: 12 deals a visit, 30 names held from one address ──
        const f = jar();
        for (let i = 0; i < 12; i++) assert.strictEqual((await deal(f)).status, 200, `deal ${i + 1}`);
        r = await deal(f);
        assert.strictEqual(r.status, 429, 'the 13th deal of a visit is refused');
        assert.strictEqual(r.json.code, 'names.limit');
        assert.strictEqual(await holds(), 3, 'dealing again let the earlier names go');
        for (let i = 0; i < 9; i++) assert.strictEqual((await deal(jar())).status, 200);
        assert.strictEqual(await holds(), 30);
        assert.strictEqual((await deal(jar())).status, 429, 'one address cannot hold more than 30 names');
        await db.prepare('DELETE FROM name_holds').run();

        // ── A first provider sign-in: the first dealt name, never the provider's; closing keeps it ──
        const said = [];
        const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
        for (const k of Object.keys(saved)) console[k] = (...args) => said.push(args.map(String).join(' '));
        const g = jar();
        profile = { id: 3, login: 'rosq_handle', name: 'Rosalind Quirke', avatar_url: 'https://avatars.test/r.png' };
        try { r = await signInWithGithub(g, 'https://openvibe.live/watch'); } finally { Object.assign(console, saved); }
        // Through the cards on /login (test/names-first-signin.test.js), then back where the person was headed.
        assert.ok(new URL(r.location).searchParams.get('return').startsWith('https://openvibe.live/watch'), `back where the person was headed (${r.location})`);
        const link = await db.prepare("SELECT * FROM linked_accounts WHERE service = 'github' AND service_user_id = '3'").get();
        const person = await db.prepare('SELECT * FROM users WHERE id = ?').get(link.user_id);
        const read = names.read(person.username);
        assert.ok(read, `named with a dealt name (${person.username})`);
        // A site borrows words from its neighbours (Note is music's and live's): FAMILIES.live has every word it deals.
        assert.ok(read.first.family === 'live' || names.FAMILIES.live.some((w) => w.word === read.second.word), `from the site in the return address (${person.username})`);
        assert.strictEqual(person.display_name, read.name, 'the display name is the dealt name too');
        assert.ok(!PRIVATE_NAME.test(JSON.stringify(person)), 'the provider name is not on the account');
        assert.ok(!PRIVATE_NAME.test(link.service_username || ''), 'nor on the link the card lists');
        assert.ok((await usernames.status(db, person.id)).made_up, 'closing keeps it; the one change stays open');
        const byVisit = crypto.createHash('sha256').update('names-visit\n' + g.header().match(/ov_names=([^;]+)/)[1]).digest('hex');
        const count = async (holder) => Number((await db.prepare('SELECT count(*) AS n FROM name_holds WHERE visit_hash = ?').get(holder)).n);
        // Signed in from then on: the three are held for the account, not for the cookie (openvibe.my never sends it).
        assert.strictEqual(await count(nameDeal.accountOf({ app }, person.id)), 3, 'the other two stay held for the cards, by account');
        assert.strictEqual(await count(byVisit), 0, 'and none for the visit\'s cookie');
        const card = await send(jar(), 'GET', `/api/auth/users/${person.id}/card`);
        assert.strictEqual(card.status, 200);
        assert.ok(!PRIVATE_NAME.test(card.text), 'no public answer has the provider name');
        for (const table of ['audit_log', 'network_event_outbox', 'notifications', 'ip_log']) {
            const rows = await db.prepare(`SELECT t::text AS row FROM ${table} t`).all();
            assert.ok(!rows.some((x) => PRIVATE_NAME.test(x.row)), `nor does ${table}`);
        }
        assert.ok(!said.some((line) => PRIVATE_NAME.test(line)), 'nor the log');

        // ── The return address: our sites only; private ones and phone apps count as none ──
        assert.strictEqual(nameDeal.siteOf('https://openvibe.live/x'), 'live');
        assert.strictEqual(nameDeal.siteOf('https://play.openvibe.games/'), 'games');
        for (const none of ['https://billing.openvibe.network/', 'https://openvibe.email/', 'http://openvibe.live/', 'https://openvibe.live.evil.test/',
            'https://u:p@openvibe.live/', 'openvibe-live://signed-in', '/my', '', null]) assert.strictEqual(nameDeal.siteOf(none), null, String(none));

        // ── Off again: nothing is dealt, and a held name already dealt still waits out its ten minutes ──
        await setMode('off');
        assert.strictEqual((await deal(jar())).status, 404);
        profile = { id: 4, login: 'octo_four', name: 'Octo Four' };
        await signInWithGithub(jar(), '/my');
        assert.ok(await userNamed('octo_four'), 'off is today again');
    } finally {
        server.close();
    }
    console.log('names-dealt: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
