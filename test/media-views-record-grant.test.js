/**
 * Community records a reply as a chat for the person who posted it (12-17, M11): it holds
 * media.views.record on the media audience, scoped to its own namespace, and nobody else does.
 *
 * This test exercises the REAL mint (batch 7 review): principals.issueToken for community asking
 * for exactly that scope must hand back a signed service token whose claims carry the capability
 * and ns ['community'] only — and the same ask from live must be refused. Inspecting the
 * DEFAULT_GRANTS constant alone proved nothing about issuance.
 *
 * It is also the released-contract gate: the first assertions fail loudly until Contracts #527
 * (media.views.record) has merged and released and the pin in package.json names that release.
 * Until then the conditional seed in principals.js stays empty, the mint refuses the scope, and
 * the caller (Community's recordChat) stays inert — no token carrying the record cap can exist.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/media-views-record-grant.test.js
 */
'use strict';
const assert = require('assert');
const crypto = require('crypto');

(async () => {
    const contracts = require('openvibe-contracts');
    const known = contracts.capabilities.get('media.views.record');
    assert.ok(known, 'the pinned contracts know media.views.record (release carrying Contracts #527)');
    assert.strictEqual(known.status, 'active', 'media.views.record is active');
    assert.strictEqual(known.visibility, 'internal', 'internal: no outside app records views as a person');

    const { getDb } = require('../server/db/database');
    const principals = require('../server/identity/principals');
    const rows = principals.DEFAULT_GRANTS.filter((g) => g[1] === 'media.views.record');
    assert.deepStrictEqual(rows, [['community', 'media.views.record', 'openvibe.media', ['community']]],
        'Community — and only Community — may record views for its people, in its own namespace only');

    const db = getDb();
    for (const id of ['community', 'live']) {
        await db.prepare("INSERT INTO oauth_clients (client_id, client_secret, name, redirect_uris) VALUES (?, ?, ?, '[]') ON CONFLICT (client_id) DO NOTHING")
            .run(id, `${id}-test-secret`, id);
        await db.prepare('UPDATE oauth_clients SET client_secret = ? WHERE client_id = ?').run(`${id}-test-secret`, id);
    }
    await principals.ensureSchema(db);

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const mint = (clientId) => principals.issueToken(db, {
        clientId, clientSecret: `${clientId}-test-secret`, audience: 'openvibe.media', scope: 'media.views.record',
        privateKey: keys.privateKey, issuer: 'https://openvibe.network',
    });
    const decode = (jwt) => JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8'));

    const ok = await mint('community');
    assert.strictEqual(ok.status, 200, `community mints the record scope (${JSON.stringify(ok.body)})`);
    const claims = decode(ok.body.access_token);
    assert.strictEqual(claims.sub, 'svc:community');
    assert.deepStrictEqual(claims.aud, ['openvibe.media']);
    assert.deepStrictEqual(claims.cap, ['media.views.record'], 'the minted token carries exactly the scoped grant asked for');
    assert.deepStrictEqual(claims.ns, ['community'], 'scoped to Community\u2019s own namespace only');

    const denied = await mint('live');
    assert.strictEqual(denied.status, 400, 'live cannot mint a grant it does not hold');
    assert.strictEqual(denied.body.error, 'invalid_scope');

    console.log('media views record grant: real mint emits the scoped grant to community only');
})().catch((e) => { console.error(e); process.exit(1); });
