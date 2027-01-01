'use strict';
// Names dealt at sign-up by e-mail (item 124): the username policy tells the form to deal its cards only with the
// switch names_dealt on; the three names are held for that visit (another visit cannot sign up with one); a dealt name
// kept at sign-up is one we made up, so its one change stays open, while a name the person typed is theirs. Off: the
// policy and the sign-up are exactly as before.
//   node --import ./test/helpers/pg-preload.mjs test/names-signup.test.js
process.env.NETWORK_USERNAME_REGISTRATIONS_PER_HOUR = '1000';
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const authRoutes = require('../server/auth/routes');
const nameDeal = require('../server/identity/name-deal');
let names = null;
try { names = require('openvibe-shared/names'); } catch { /* a Shared release before names.js */ }

const BASE = 'https://openvibe.network';

function jar() {
    const cookies = new Map();
    return {
        header: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        absorb(res) {
            for (const line of res.headers.getSetCookie()) {
                const [pair] = line.split(';');
                const at = pair.indexOf('=');
                cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
            }
        },
    };
}

(async () => {
    const db = getDb();
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { baseUrl: BASE, loginUrl: BASE, jwt: { issuer: BASE, accessTokenExpiry: '1h', refreshExpiry: '30d' } };
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('registration_open', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
    const app = express();
    app.use(express.json());
    app.use(require('cookie-parser')());
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/auth', authRoutes);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const send = async (c, method, path, body, token) => {
        const r = await fetch(base + path, { method, headers: { cookie: c.header(), ...(token ? { authorization: 'Bearer ' + token } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
        c.absorb(r);
        return { status: r.status, json: await r.json().catch(() => null) };
    };
    const policy = async () => (await send(jar(), 'GET', '/api/auth/username/policy')).json;
    const register = (c, username) => send(c, 'POST', '/api/auth/register', { username, password: 'a long password' });
    const madeUp = async (token) => (await send(jar(), 'GET', '/api/auth/username', null, token)).json.made_up;
    const setMode = (value) => db.prepare("UPDATE site_settings SET value = ? WHERE key = 'names_dealt'").run(value);

    try {
        // ── Off, the default: the form's policy and the sign-up as before ──
        const before = await policy();
        assert.ok(!('names_dealt' in before), 'off: the policy says nothing of names');
        assert.ok(Number.isInteger(before.min_length) && Number.isInteger(before.max_length));
        let r = await register(jar(), 'plain_person');
        assert.strictEqual(r.status, 201, JSON.stringify(r.json));
        assert.strictEqual(await madeUp(r.json.token), null, 'a name typed at sign-up is the person\'s own');
        if (!names) {
            // Until the Shared pin has names.js the switch reads off whatever it says.
            await setMode('on');
            assert.ok(!('names_dealt' in await policy()), 'no names library: still off');
            console.log('names-signup: ok (openvibe-shared/names is not installed: only the off path was checked)');
            return;
        }
        await setMode('staff');
        assert.ok(!('names_dealt' in await policy()), 'staff: a new person signs up as before');

        // ── On: the form deals its cards ──
        await setMode('on');
        const on = await policy();
        assert.strictEqual(on.names_dealt, true, 'on: the form deals its cards');
        assert.deepStrictEqual({ ...on, names_dealt: undefined }, { ...before, names_dealt: undefined }, 'and the rest of the policy is the same');

        const a = jar(), b = jar();
        r = await send(a, 'POST', '/api/auth/names/deal', { return: 'https://openvibe.live/' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        const dealt = r.json.names.map((c) => c.name);
        assert.strictEqual(dealt.length, 3);

        // Held for this visit: another visit cannot sign up with it.
        r = await register(b, dealt[1]);
        assert.strictEqual(r.status, 409, 'a name dealt to another visit is not free');
        assert.strictEqual(await db.prepare('SELECT 1 FROM users WHERE lower(username) = lower(?)').get(dealt[1]), undefined);

        // This visit keeps its second card: the account has it, and the one change stays open as for any made-up name.
        r = await register(a, dealt[1]);
        assert.strictEqual(r.status, 201, JSON.stringify(r.json));
        assert.strictEqual(r.json.user.username.toLowerCase(), dealt[1].toLowerCase());
        const offer = await madeUp(r.json.token);
        assert.ok(offer && Date.parse(offer.until) > Date.now() + 29 * 86400000, 'a dealt name kept at sign-up may be changed once');
        const left = await db.prepare('SELECT name_key FROM name_holds').all();
        assert.ok(!left.some((h) => h.name_key === dealt[0].toLowerCase() || h.name_key === dealt[2].toLowerCase()), 'the other two go back');
        r = await register(b, dealt[0]);
        assert.strictEqual(r.status, 201, 'and are free for anybody again');

        // A name typed over the cards is the person's own: no offer.
        const c = jar();
        await send(c, 'POST', '/api/auth/names/deal', {});
        r = await register(c, 'my_own_name');
        assert.strictEqual(r.status, 201, JSON.stringify(r.json));
        assert.strictEqual(await madeUp(r.json.token), null, 'a typed name is theirs');

        // A dealt name whose hold has run out is not "ours" any more at sign-up: no offer from a stale hold.
        const d = jar();
        const late = (await send(d, 'POST', '/api/auth/names/deal', {})).json.names[0].name;
        await db.prepare('UPDATE name_holds SET held_until = 0 WHERE name_key = ?').run(late.toLowerCase());
        assert.strictEqual(await nameDeal.heldFor(db, nameDeal.visitOf({ cookies: {} }), late), false, 'no visit, no hold');
        r = await register(d, late);
        assert.strictEqual(r.status, 201, JSON.stringify(r.json));
        assert.strictEqual(await madeUp(r.json.token), null, 'an expired hold is not a dealt name');
        console.log('names-signup: ok');
    } finally {
        server.close();
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
