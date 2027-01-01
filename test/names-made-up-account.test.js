'use strict';
// The one change of a made-up name, offered with the dealt cards (item 124): the names of a signed-in person are held
// for the account, not for the visit's cookie, because the account page on openvibe.my calls Network with its Bearer
// token and no cookie at all. Covers: off says nothing and deals nothing; on, GET /api/auth/username says names_dealt
// only while the offer is open; a deal with the Bearer token alone holds three names for the account (no cookie made),
// another visit cannot sign up with one, the account's own availability and rename take one with no cookie, the other
// two go back, the old name keeps leading to the person; after that, or for a name the person chose, nothing is dealt.
//   node --import ./test/helpers/pg-preload.mjs test/names-made-up-account.test.js
process.env.NETWORK_USERNAME_REGISTRATIONS_PER_HOUR = '1000';
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const authRoutes = require('../server/auth/routes');
const nameDeal = require('../server/identity/name-deal');
const madeUp = require('../server/identity/made-up');
const usernames = require('../server/identity/usernames');
let names = null;
try { names = require('openvibe-shared/names'); } catch { /* a Shared release before names.js */ }

const BASE = 'https://openvibe.network';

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
    // As openvibe.my asks: the Bearer token, never a cookie. `cookie` is for a visit signing up.
    const send = async (method, path, { body, token, cookie } = {}) => {
        const r = await fetch(base + path, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(cookie ? { cookie } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
        return { status: r.status, json: await r.json().catch(() => null), cookies: r.headers.getSetCookie() };
    };
    const register = (username, cookie) => send('POST', '/api/auth/register', { body: { username, password: 'a long password' }, cookie });
    const state = async (token) => (await send('GET', '/api/auth/username', { token })).json;
    const deal = (token) => send('POST', '/api/auth/names/deal', { body: { offset: 60 }, token });
    const setMode = (value) => db.prepare("UPDATE site_settings SET value = ? WHERE key = 'names_dealt'").run(value);
    const heldFor = async (userId) => (await db.prepare('SELECT name_key FROM name_holds WHERE visit_hash = ?')
        .all(nameDeal.accountOf({ app }, userId))).map((h) => h.name_key).sort();
    const person = async (username, offered) => {
        const r = await register(username);
        assert.strictEqual(r.status, 201, JSON.stringify(r.json));
        if (offered) await db.tx(() => madeUp.offer(db, r.json.user.id));
        return { id: r.json.user.id, token: r.json.token };
    };

    try {
        // ── Off, the default: the offer is the line as before, and nothing is dealt to an account ──
        const sam = await person('vibe_k3x9', true);
        let s = await state(sam.token);
        assert.ok(s.made_up, 'the one change is open');
        assert.ok(!('names_dealt' in s), 'off: the answer says nothing of names');
        assert.strictEqual((await deal(sam.token)).status, 404, 'off: nothing is dealt');
        if (!names) {
            await setMode('on');
            assert.ok(!('names_dealt' in await state(sam.token)), 'no names library: still off');
            console.log('names-made-up-account: ok (openvibe-shared/names is not installed: only the off path was checked)');
            return;
        }
        await setMode('staff');
        assert.ok(!('names_dealt' in await state(sam.token)), 'staff: a person who is not staff sees the line as before');

        // ── On: the line opens the cards ──
        await setMode('on');
        s = await state(sam.token);
        assert.strictEqual(s.names_dealt, true, 'on: the offer comes with the cards');
        let r = await deal(sam.token);
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        const dealt = r.json.names.map((c) => c.name);
        assert.strictEqual(dealt.length, 3);
        assert.ok(!r.cookies.some((c) => c.startsWith(nameDeal.COOKIE + '=')), 'held for the account: no visit cookie is made');
        assert.deepStrictEqual(await heldFor(sam.id), dealt.map((n) => n.toLowerCase()).sort(), 'the three are held for the account');

        // Held for this account: another visit cannot sign up with one, another account cannot take one.
        assert.strictEqual((await register(dealt[0])).status, 409, 'not free for a new person');
        const other = await person('other_person', true);
        r = await send('GET', '/api/auth/username/availability?username=' + dealt[0], { token: other.token });
        assert.strictEqual(r.json.available, false, 'not free for another account');

        // The account's own: free for it with its token alone, from any browser.
        r = await send('GET', '/api/auth/username/availability?username=' + dealt[1], { token: sam.token });
        assert.deepStrictEqual(r.json, { available: true, kind: 'rename' }, 'free for the account it is held for');

        // A tap: the one change, no cookie; the other two go back; the old name still leads to the person.
        r = await send('POST', '/api/auth/username', { token: sam.token, body: { subject_id: s.subject_id, identity_version: s.identity_version,
            username: dealt[1], confirm: true, idempotency_key: crypto.randomUUID() } });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.strictEqual(r.json.display_name, dealt[1]);
        assert.deepStrictEqual(await heldFor(sam.id), [], 'the rest of the account\'s names go back');
        assert.strictEqual((await register(dealt[0])).status, 201, 'and are free for anybody again');
        const before = await usernames.lookup(db, 'vibe_k3x9');
        assert.strictEqual(before && before.subject_id, s.subject_id, 'the old name keeps leading to the person');

        // ── Changed: no more cards, and nothing is dealt to the account ──
        s = await state(sam.token);
        assert.strictEqual(s.made_up, null);
        assert.ok(!('names_dealt' in s), 'the line is gone, and its cards with it');
        r = await deal(sam.token);
        assert.strictEqual(r.status, 404, 'nothing is dealt once the name is chosen');
        assert.strictEqual(r.json.code, 'names.none');

        // ── A name the person chose (no offer), or "Keep it" pressed: nobody is offered anything ──
        const own = await person('my_own_name', false);
        assert.ok(!('names_dealt' in await state(own.token)), 'a chosen name: no cards');
        assert.strictEqual((await deal(own.token)).status, 404, 'and nothing dealt');
        assert.strictEqual(await madeUp.dismiss(db, other.id), true);
        assert.ok(!('names_dealt' in await state(other.token)), 'kept: no cards');
        assert.strictEqual((await deal(other.token)).status, 404, 'and nothing dealt');

        // ── A bad token is refused, never taken for a visit ──
        assert.strictEqual((await deal('not-a-token')).status, 401);
        console.log('names-made-up-account: ok');
    } finally {
        server.close();
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
