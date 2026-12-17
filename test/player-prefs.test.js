'use strict';
// Player preferences (M25): the account-synced player choices (captions, volume, speed, quality…)
// in user_preferences.player_prefs beside display_prefs — one record { v, at } with a timestamp per
// setting. Only the person reads/writes their own; invalid values drop (the same rule as
// openvibe-shared/player-prefs.js); a write merges per setting by stamp so a stale tab cannot
// overwrite a newer choice from another device; /me/active carries it beside display.
//   node --import ./test/helpers/pg-preload.mjs test/player-prefs.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');

(async () => {
    const db = getDb();
    const log = console.log; console.log = () => {};
    await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (71, 'nadia', 'x', 'user'), (72, 'omar', 'x', 'user')").run();
    console.log = log;

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const { signToken } = require('../server/auth/routes');
    const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
    const themes = require('../server/themes/routes');

    const app = express();
    app.use(express.json());
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    // themes/routes.js reads its auth from the app it is mounted on in production; give it the same shape label-prefs uses.
    app.use((req, _res, next) => { req.app.locals.requireAuth = requireAuth; next(); });
    app.use('/api/themes', themes);
    const server = http.createServer(app);
    const token = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);

    try {
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        const call = async (method, p, { body, as } = {}) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${await token(as)}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
            .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

        // Only the person's own, only signed in.
        assert.strictEqual((await call('GET', '/api/themes/me/player')).status, 401, 'player prefs need a session');
        assert.strictEqual((await call('PUT', '/api/themes/me/player', { body: { v: { captions: false }, at: { captions: 1 } } })).status, 401, 'and a session writes them');

        let r = await call('GET', '/api/themes/me/player', { as: 71 });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.player, null, 'no choices yet reads as null');

        // A valid write round-trips cleaned: canonical language, invalid values dropped.
        r = await call('PUT', '/api/themes/me/player', {
            as: 71,
            body: { v: { captions: false, volume: 0.4, rate: 1.3, quality: 999, captionLang: 'EN-US', captionSize: 'huge', mute: 'yes' }, at: { captions: 100, volume: 100, rate: 100, quality: 100, captionLang: 100, captionSize: 100, mute: 100 } },
        });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.player.v, { captions: false, volume: 0.4, captionLang: 'en-us' }, 'only valid values store, language canonical');
        assert.strictEqual(r.body.player.at.captions, 100);

        // Per-setting merge: a stale write cannot overwrite a newer choice; a newer one can.
        r = await call('PUT', '/api/themes/me/player', { as: 71, body: { v: { captions: true }, at: { captions: 50 } } });
        assert.strictEqual(r.body.player.v.captions, false, 'the older stamp loses');
        r = await call('PUT', '/api/themes/me/player', { as: 71, body: { v: { captions: true, volume: 0.9 }, at: { captions: 200, volume: 200 } } });
        assert.strictEqual(r.body.player.v.captions, true, 'the newer stamp wins');
        assert.strictEqual(r.body.player.v.volume, 0.9);
        assert.strictEqual(r.body.player.v.captionLang, 'en-us', 'keys the write did not touch survive');

        // Another person never sees it.
        r = await call('GET', '/api/themes/me/player', { as: 72 });
        assert.strictEqual(r.body.player, null, 'player prefs are per-person');

        // Beside display in /me/active, and writing player prefs does not clobber display.
        r = await call('PUT', '/api/themes/me/display', { as: 71, body: { motion: 'reduced', text: '112' } });
        assert.strictEqual(r.status, 200);
        r = await call('GET', '/api/themes/me/active', { as: 71 });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.player && r.body.player.v.captions, true, '/me/active carries the player record');
        assert.strictEqual(r.body.player.v.volume, 0.9);
        assert.ok(r.body.display && r.body.display.motion === 'reduced', 'the display choice is untouched');

        console.log('player-prefs: session-only, cleaned round-trip, per-setting merge, per-person, beside display');
    } finally {
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
