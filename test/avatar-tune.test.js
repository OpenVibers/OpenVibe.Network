'use strict';
// POST /api/profile/avatar/tune (12-12, the owner on a feed card of a new profile picture: "ask auto AI enhance avatar
// with preview on upload new image"). A new photo, as a small data:image URL, is looked at once by OpenVibe.AI's
// network.avatar_tune with Network's own token (its network.* namespace, this workflow only) and the person named in the
// attribution; the answer is corrections and a crop the page applies, each kept in its range. Anything but a JPEG, PNG or
// WebP data URL under 1 MB is refused; 30 looks a person a day; an AI that fails leaves the photo as it is (502, said
// plainly), and so does one that is not set up (503).
const assert = require('assert');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createAvatarService, tuneOut } = require('../server/profile/avatar');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

(async () => {
    const db = getDb();
    const { privateKey } = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const selfToken = require('../server/identity/self-token').createSelfTokens({ privateKey, issuer: 'https://openvibe.network' });
    const asked = [];
    let answer = { status: 200, body: { run: { status: 'succeeded', output: { worth: true, exposure: 0.15, contrast: 0.9, saturation: 0.1, warmth: 0.05, crop: { x: 0.2, y: 0.1, size: 0.6 }, note: 'Brighter and centred on the face' } } } };
    const fetchImpl = async (u, o) => { asked.push({ url: String(u), headers: o.headers, body: JSON.parse(o.body) }); return { ok: answer.status < 300, status: answer.status, json: async () => answer.body }; };
    const user = { id: 7, username: 'Ada', subject_id: 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RM' };
    let day = Date.parse('2026-12-12T10:00:00Z');
    const svc = createAvatarService({ db, config: { services: {} }, selfToken, aiUrl: 'http://ai.test/', fetchImpl, now: () => day, log: { warn() {} },
        requireAuth: (req, _res, next) => { req.user = user; next(); } });
    const app = express(); app.use(express.json({ limit: '1mb' })); app.use('/api/profile/avatar', svc.api);
    const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (image) => { const r = await fetch(`${base}/api/profile/avatar/tune`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image }) }); return { status: r.status, body: await r.json() }; };
    try {
        let r = await post(PNG);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(r.body, { worth: true, exposure: 0.15, contrast: 0.4, saturation: 0.1, warmth: 0.05, crop: { x: 0.2, y: 0.1, size: 0.6 }, note: 'Brighter and centred on the face' }, 'the corrections, each in its range');
        const call = asked[0];
        assert.strictEqual(call.url, 'http://ai.test/api/v1/runs?wait=30000');
        assert.deepStrictEqual([call.body.workflow, call.body.input.image.data_url, call.body.attribution], ['network.avatar_tune', PNG, { service: 'network', type: 'user', id: user.subject_id }]);
        const claims = JSON.parse(Buffer.from(String(call.headers.Authorization).split(' ')[1].split('.')[1], 'base64url').toString());
        assert.deepStrictEqual([claims.sub, claims.aud, claims.ns, [...claims.cap].sort()], ['svc:network', ['openvibe.ai'], ['network.avatar_tune'], ['ai.run.create', 'ai.run.read']], "Network's own token, this workflow only");

        // Refused: not a picture, a GIF, too big.
        for (const bad of ['https://example.com/me.png', 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', `data:image/jpeg;base64,${'A'.repeat(1_000_001)}`]) {
            r = await post(bad);
            assert.deepStrictEqual([r.status, r.body.code], [422, 'avatar.tune_invalid'], `refused: ${bad.slice(0, 40)}`);
        }

        // The AI failed: the photo stays as it is, said plainly.
        answer = { status: 200, body: { run: { status: 'failed', error: { code: 'provider.down' } } } };
        r = await post(PNG);
        assert.deepStrictEqual([r.status, r.body.code], [502, 'avatar.tune_failed']);
        assert.match(r.body.error, /your photo is fine as it is/);

        // 30 looks a day, then tomorrow again.
        answer = { status: 200, body: { run: { status: 'succeeded', output: { worth: false } } } };
        const before = asked.length;
        let last = null;
        for (let i = 0; i < 30; i++) last = await post(PNG);
        assert.deepStrictEqual([last.status, last.body.code], [429, 'avatar.tune_limit'], 'the 31st look of the day');
        assert.strictEqual(asked.length - before, 28, 'the AI was not asked past the limit (2 looks were earlier today)');
        day += 86400000;
        r = await post(PNG);
        assert.deepStrictEqual([r.status, r.body.worth], [200, false], 'a new day');

        // Not set up: no token, no call.
        const off = createAvatarService({ db, config: { services: {} }, selfToken: () => null, fetchImpl, now: () => day, log: { warn() {} }, requireAuth: (req, _res, next) => { req.user = user; next(); } });
        const app2 = express(); app2.use(express.json({ limit: '1mb' })); app2.use('/api/profile/avatar', off.api);
        const s2 = await new Promise((ok) => { const s = app2.listen(0, '127.0.0.1', () => ok(s)); });
        const r2 = await fetch(`http://127.0.0.1:${s2.address().port}/api/profile/avatar/tune`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image: PNG }) });
        assert.strictEqual(r2.status, 503);
        s2.close();

        // tuneOut keeps every value in range whatever comes back.
        assert.deepStrictEqual(tuneOut({ worth: 'yes', exposure: 'x', crop: { size: 9, x: -1 }, note: 5 }), { worth: false, exposure: 0, contrast: 0, saturation: 0, warmth: 0, crop: { x: 0, y: 0, size: 1 }, note: '' });
        console.log('avatar tune: one look as Network for this workflow only, values in range, refusals, 30 a day, a failure leaves the photo as it is');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
