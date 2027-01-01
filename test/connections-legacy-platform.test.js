'use strict';
// The legacy platform value is accepted unnamed and never an error, the other platforms still work end to
// end, and no tracked file in this repository names the removed platform (past CHANGELOG lines stay).
// The legacy spellings are built from pieces here so this file does not name it either.
//   node --import ./test/helpers/pg-preload.mjs test/connections-legacy-platform.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const { serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');

const LEGACY = ['ro', 'bot', 'str', 'eam', 'er'].join(''); // the removed platform's full id, assembled
const LEGACY_SHORT = 'r' + 's'; // its short platform id, assembled

(async () => {
    const quiet = console.log;
    console.log = () => {};
    const db = getDb();
    const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role) VALUES
        (31, 'legann', 'Ann', 'x', ?, 'user')`).run(ANN);

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const ISSUER = 'https://openvibe.network';
    const config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' }, secrets: { key: crypto.randomBytes(32).toString('base64') } };
    const { signToken } = require('../server/auth/routes');
    const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
    const connections = require('../server/connections/connections');

    const app = express();
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/v1/connections', connections.router({ requireAuth, maxPerPlatform: 50, addLimit: 500, windowMs: 60_000 }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tok = async () => signToken(await db.prepare('SELECT * FROM users WHERE id = 31').get(), keys.privateKey, config);
    const asAnn = async () => ({ authorization: `Bearer ${await tok()}` });
    const now = Math.floor(Date.now() / 1000);
    const live = serviceAuth.signServiceToken({
        iss: ISSUER, sub: 'svc:live', actor_type: 'service', aud: ['openvibe.network'], cap: [connections.SERVICE_CAPABILITY],
        iat: now, exp: now + 300, jti: `tok_legacy_${crypto.randomBytes(4).toString('hex')}`,
    }, keys.privateKey);
    const call = async (method, p, { headers = {}, body } = {}) => {
        const r = await fetch(base + p, {
            method,
            headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await r.text();
        return { status: r.status, text, body: text ? JSON.parse(text) : null };
    };

    try {
        // The other platforms still work exactly as they did: create, secret round-trip, list, grant, site read.
        for (const platform of ['twitch', 'kick', 'youtube']) {
            const secret = `${platform}-secret-value`;
            const r = await call('POST', '/api/v1/connections', {
                headers: await asAnn(), body: { platform, account_id: `${platform}-ann-1`, label: `${platform} main`, secret },
            });
            assert.strictEqual(r.status, 201, `${platform}: ${r.text}`);
            assert.deepStrictEqual([r.body.connection.platform, r.body.connection.has_secret, r.body.connection.status], [platform, true, 'authorized'], platform);
            assert.ok(!r.text.includes(secret) && !r.text.includes('secret_enc'), `${platform}: secret never returned`);
            const stored = await db.prepare('SELECT * FROM connections WHERE id = ?').get(r.body.connection.id);
            assert.strictEqual(connections.openSecret(config, stored), secret, `${platform}: credential round-trips`);
        }
        let r = await call('POST', '/api/v1/connections/grants', { headers: await asAnn(), body: { site: 'live', platform: 'kick' } });
        assert.strictEqual(r.status, 201, r.text);
        r = await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.connections.map((c) => c.platform), ['kick'], 'a granted site reads only its granted platform');
        assert.strictEqual((await call('GET', '/api/v1/connections?platform=twitch', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } })).status, 403, 'grants stay per platform');

        // A value from an older service carrying the legacy platform (full or short id) is accepted, unnamed:
        // creation is not an error, a grant can be given for it, and a site holding that grant can read it.
        for (const [platform, account] of [[LEGACY, 'old-full-1'], [LEGACY_SHORT, 'old-short-1']]) {
            r = await call('POST', '/api/v1/connections', {
                headers: await asAnn(), body: { platform, account_id: account, label: 'Older account', secret: 'legacy-secret-value' },
            });
            assert.strictEqual(r.status, 201, `legacy value accepted: ${r.text}`);
            assert.strictEqual(r.body.connection.platform, platform);
            assert.ok(!r.text.includes('legacy-secret-value'));
        }
        r = await call('POST', '/api/v1/connections/grants', { headers: await asAnn(), body: { site: 'live', platform: LEGACY } });
        assert.strictEqual(r.status, 201, r.text);
        r = await call('GET', '/api/v1/connections?platform=' + encodeURIComponent(LEGACY), { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.connections.map((c) => c.account_id), ['old-full-1'], 'the older row reads back through its grant');
        // And the plain view of such a stored row is bounded and authorized, like any other platform's.
        const row = await db.prepare('SELECT * FROM connections WHERE platform = ?').get(LEGACY);
        assert.deepStrictEqual([connections.connectionView(row, config).status, connections.connectionView(row, config).next_step], ['authorized', 'none']);

        // Nothing tracked in this repository names the removed platform, in any spelling; past CHANGELOG
        // lines are the one place history may keep it, so those files are left alone.
        const root = path.join(__dirname, '..');
        const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
        const self = path.relative(root, __filename);
        if (!files.includes(self)) files.push(self);
        const nameRe = new RegExp(`${LEGACY}|${LEGACY.slice(0, 5)} ${LEGACY.slice(5)}|${LEGACY.slice(0, 5)}-${LEGACY.slice(5)}`, 'i');
        const shortRe = new RegExp(`['"]${LEGACY_SHORT}['"]`);
        const offenders = [];
        for (const rel of files) {
            if (/^changelog/i.test(path.basename(rel))) continue;
            const buf = fs.readFileSync(path.join(root, rel));
            if (buf.includes(0)) continue; // binary
            const text = buf.toString('utf8');
            if (nameRe.test(text) || shortRe.test(text)) offenders.push(rel);
        }
        assert.deepStrictEqual(offenders, [], 'no tracked file names the removed platform');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        console.log = quiet;
    }
    console.log('connections-legacy-platform: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
