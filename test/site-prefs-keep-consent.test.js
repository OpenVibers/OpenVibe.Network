'use strict';
// user_preferences.site_prefs is shared by the site switcher (pinned, recent), the label choices, feed_previews and the
// AI activity consent switches. A site visit (sent by the navbar on every page load) or a label save that lands while
// a person turns a consent off must not write the old consent back. The test makes that order certain: the revocation
// is saved right after the other writer has read site_prefs and right before it writes.
//   node test/site-prefs-keep-consent.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');

const SHOW = Object.fromEntries(['nudity', 'language', 'graphic', '18+', 'flashing', 'spoilers'].map((l) => [l, 'show']));

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (81, 'ida', 'x', 'user') ON CONFLICT DO NOTHING").run();
    console.log = log;

    // Before the next write of site_prefs, run `between` once (on the real database).
    let between = null;
    const racing = {
        prepare(sql) {
            const stmt = db.prepare(sql);
            if (!/INSERT INTO user_preferences \(user_id, site_prefs/.test(sql) || !between) return stmt;
            return new Proxy(stmt, { get(t, k) {
                if (k !== 'run') { const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; }
                return async (...args) => { const go = between; between = null; await go(); return t.run(...args); };
            } });
        },
    };
    const aiActivity = require('../server/preferences/ai-activity');

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const { signToken } = require('../server/auth/routes');
    const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
    const labels = require('../server/labels');
    const app = express();
    app.use(express.json());
    Object.assign(app.locals, { db: racing, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/v1/me/label-prefs', labels.router({ labelPrefs: labels.createLabelPrefs({ db: racing }), requireAuth }));
    app.use('/api/themes', require('../server/themes/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const auth = `Bearer ${signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(81), keys.privateKey, config)}`;
    const call = (method, p, body) => fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify(body) })
        .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

    try {
        const writers = [
            ['a site visit', () => call('POST', '/api/themes/me/sites/visit', { site: 'live' }), (b) => assert.deepStrictEqual(b.recent, ['live'])],
            ['a pin', () => call('PUT', '/api/themes/me/sites', { pinned: ['chat'] }), (b) => assert.deepStrictEqual(b.pinned, ['chat'])],
            ['a label save', () => call('PUT', '/api/v1/me/label-prefs', { prefs: { ...SHOW, spoilers: 'hide' } }), (b) => assert.strictEqual(b.prefs.spoilers, 'hide')],
        ];
        for (const [name, write, check] of writers) {
            await db.prepare('DELETE FROM user_preferences WHERE user_id = 81').run();
            await aiActivity.write(db, 81, { show_ai_activity: true, show_me_as_lender: true });
            between = () => aiActivity.write(db, 81, { show_ai_activity: false });
            const r = await write();
            assert.strictEqual(r.status, 200, `${name}: ${JSON.stringify(r.body)}`);
            assert.strictEqual(between, null, `${name}: the revocation ran between its read and its write`);
            check(r.body);
            assert.deepStrictEqual(await aiActivity.read(db, 81), { show_ai_activity: false, show_me_as_lender: true }, `${name} keeps a consent turned off meanwhile`);
        }
        // Every owner's key is still there after all of them wrote, and a broken stored value is treated as empty.
        await db.prepare("UPDATE user_preferences SET site_prefs = 'not json' WHERE user_id = 81").run();
        assert.strictEqual((await call('POST', '/api/themes/me/sites/visit', { site: 'chat' })).status, 200, 'a broken value does not break a visit');
        assert.deepStrictEqual((await call('GET', '/api/themes/me/sites')).body, { pinned: [], recent: ['chat'] });
        console.log('site-prefs-keep-consent: all passed');
    } finally {
        await db.prepare('DELETE FROM user_preferences WHERE user_id = 81').run();
        server.close();
    }
})().catch((error) => { console.error(error); process.exit(1); });
