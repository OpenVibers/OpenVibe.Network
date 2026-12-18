'use strict';
/**
 * Media's transcript translations endpoint (OpenVibe.Media #685) reads stored translated caption tracks from
 * OpenVibe.AI under AI's narrow internal read contract. Network grants ai.run.read to Media only for the
 * media.captions namespace, never a wildcard; AI accepts that namespace only on the caption read contract and
 * refuses it on ordinary readers. The grant must be recognizable to the normal audited grant/revoke path.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/media-captions-grant.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const { serviceAuth, capabilities, validate } = require('openvibe-contracts');
const contractsPkg = require('openvibe-contracts/package.json');

const CAP = 'ai.run.read';
const AUDIENCE = 'openvibe.ai';
const NS = 'media.captions';

(async () => {
    const { DEFAULT_GRANTS, ensureSchema, grantsFor, issueToken } = require('../server/identity/principals');
    const grants = require('../server/identity/grants-admin');
    assert.ok(capabilities.get(CAP), 'the pinned openvibe-contracts knows ai.run.read');
    const mediaGrants = DEFAULT_GRANTS.filter((g) => g[0] === 'media' && g[2] === AUDIENCE && g[1] === CAP);
    assert.deepStrictEqual(mediaGrants, [['media', CAP, AUDIENCE, [NS]]], 'Media holds ai.run.read only for media.captions');
    assert.ok(!DEFAULT_GRANTS.some((g) => g[1] === CAP && g[0] !== 'media' && Array.isArray(g[3]) && g[3].includes(NS)), 'only Media holds the media.captions namespace');
    assert.ok(!DEFAULT_GRANTS.some((g) => g[1] === CAP && g[2] !== AUDIENCE), 'the read grant belongs to AI alone');
    assert.ok(!DEFAULT_GRANTS.some((g) => g[0] === 'media' && g[3].some((n) => n === '*' || n.endsWith('.*'))), 'no wildcard namespace is granted to Media');

    // Actual issuance and audited revocation through the real grants-admin path.
    const { getDb } = require('../server/db/database');
    const db = getDb();
    await db.prepare("INSERT INTO oauth_clients (client_id, client_secret, name, redirect_uris, is_first_party) VALUES ('media', 'x', 'media', '[]', 1) ON CONFLICT(client_id) DO UPDATE SET client_secret = 'x', is_first_party = 1").run();
    await ensureSchema(db);
    const row = (await grantsFor(db, 'media', AUDIENCE)).find((g) => g.capability === CAP);
    assert.deepStrictEqual(row, { capability: CAP, namespaces: [NS] }, 'the seeded grant carries only the caption namespace');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const issuer = 'https://network.captions.test';
    const issued = await issueToken(db, { clientId: 'media', clientSecret: 'x', audience: AUDIENCE, scope: CAP, privateKey: keys.privateKey, issuer });
    assert.strictEqual(issued.status, 200, JSON.stringify(issued.body));
    const verified = serviceAuth.verifyServiceToken(issued.body.access_token, { publicKey: keys.publicKey, issuer, audience: AUDIENCE });
    assert.strictEqual(verified.ok, true, verified.reason);
    assert.deepStrictEqual(verified.claims.cap, [CAP]);
    assert.deepStrictEqual(verified.claims.ns, [NS]);
    assert.strictEqual(validate('identity.service-token-claims@1', verified.claims).valid, true);

    const OUT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const revoked = await grants.revoke(db, { client_id: 'media', capability: CAP, audience: AUDIENCE, reason: 'caption probe revoked' }, OUT);
    assert.strictEqual(revoked.change, 'revoked');
    assert.equal((await grantsFor(db, 'media', AUDIENCE)).some((g) => g.capability === CAP), false, 'the next token no longer carries the caption grant');
    const after = await issueToken(db, { clientId: 'media', clientSecret: 'x', audience: AUDIENCE, scope: CAP, privateKey: keys.privateKey, issuer });
    assert.strictEqual(after.status, 400, 'issuing the revoked caption-only scope fails');
    assert.strictEqual(after.body.error, 'invalid_scope');
    console.log('media captions grant: seeded ai.run.read/media.captions grant issues and revokes through the audited path (' + contractsPkg.version + ')');
})().catch((err) => { console.error(err); process.exit(1); });
