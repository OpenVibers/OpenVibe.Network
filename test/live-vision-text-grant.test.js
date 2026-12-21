'use strict';
/**
 * Live's ephemeral on-screen OCR reader (OpenVibe.Live #1650, server/ai/viewers/ocr-ephemeral.js) requests a service
 * token as client id live (svc:live) with audience openvibe.vision and scope vision.text.read. Vision #377's TLS
 * receiver checks svc:live plus that narrow capability; its companion route-scoped enforcement refuses svc:live on
 * ordinary POST /api/v1/ocr and MCP vision.read_text, so the grant only authorizes the non-retaining socket. An
 * image-review grant is not enough and no wildcard or substitution is allowed. The grant is static because pinned
 * openvibe-contracts 0.482.0 defines vision.text.read.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/live-vision-text-grant.test.js
 */
const assert = require('assert');
const crypto = require('crypto');

(async () => {
    const contracts = require('openvibe-contracts');
    const cap = contracts.capabilities.get('vision.text.read');
    assert.ok(cap, 'the pinned openvibe-contracts knows vision.text.read');
    assert.strictEqual(cap.status, 'active', 'vision.text.read is active');
    assert.strictEqual(cap.owner, 'vision', 'Vision owns vision.text.read');
    assert.strictEqual(cap.visibility, 'first-party', 'first-party capability only');
    assert.ok(cap.implementedBy.includes('POST /api/v1/ocr'), 'Vision implements the OCR route');

    const { DEFAULT_GRANTS, ensureSchema, issueToken } = require('../server/identity/principals');
    const rows = DEFAULT_GRANTS.filter((g) => g[1] === 'vision.text.read');
    assert.deepStrictEqual(rows, [['live', 'vision.text.read', 'openvibe.vision', []]],
        'only Live holds vision.text.read, unscoped on the openvibe.vision audience');
    assert.ok(!DEFAULT_GRANTS.some((g) => g[0] === 'live' && (g[1] === 'vision.*' || g[1] === 'vision.text.*'
        || (Array.isArray(g[3]) && g[3].some((n) => n === '*' || n === 'vision.*')))), 'Live holds no wildcard Vision capability or namespace');
    const liveVision = DEFAULT_GRANTS.filter((g) => g[0] === 'live' && g[2] === 'openvibe.vision')
        .map((g) => [g[0], g[1], g[2], g[3]]).sort((a, b) => a[1].localeCompare(b[1]));
    assert.deepStrictEqual(liveVision, [
        ['live', 'vision.image.review', 'openvibe.vision', []],
        ['live', 'vision.text.read', 'openvibe.vision', []],
    ], 'the existing image-review grant stays and the new OCR grant is separate, never a substitution');

    const { getDb } = require('../server/db/database');
    const db = getDb();
    const secrets = { live: 'live-ocr-test-secret', media: 'media-ocr-test-secret', community: 'community-ocr-test-secret' };
    for (const [client, secret] of Object.entries(secrets)) {
        await db.prepare('UPDATE oauth_clients SET client_secret = ? WHERE client_id = ?').run(secret, client);
    }
    await ensureSchema(db);

    const granted = await db.prepare('SELECT client_id, audience, namespaces FROM principal_grants WHERE capability = ? AND revoked_at IS NULL').all('vision.text.read');
    assert.deepStrictEqual(granted, [{ client_id: 'live', audience: 'openvibe.vision', namespaces: '[]' }],
        'the seeded grant belongs to Live for openvibe.vision alone');

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const issuer = 'https://openvibe.network';
    const mint = (clientId, audience, scope) => issueToken(db, {
        clientId, clientSecret: secrets[clientId], audience, scope, privateKey: keys.privateKey, issuer,
    });

    const narrow = await mint('live', 'openvibe.vision', 'vision.text.read');
    assert.strictEqual(narrow.status, 200, JSON.stringify(narrow.body));
    assert.strictEqual(narrow.body.scope, 'vision.text.read');
    const narrowClaims = contracts.serviceAuth.verifyServiceToken(narrow.body.access_token, {
        publicKey: keys.publicKey, issuer, audience: 'openvibe.vision',
    });
    assert.ok(narrowClaims.ok, narrowClaims.reason);
    assert.deepStrictEqual([narrowClaims.claims.sub, narrowClaims.claims.actor_type, narrowClaims.claims.aud, narrowClaims.claims.cap, narrowClaims.claims.ns],
        ['svc:live', 'service', ['openvibe.vision'], ['vision.text.read'], []],
        'Live mints exactly the narrow OCR capability, not image review or a wildcard');
    assert.ok(!Object.hasOwn(narrowClaims.claims, 'on_behalf_of'));
    assert.strictEqual(contracts.validate('identity.service-token-claims@1', narrowClaims.claims).valid, true);

    const full = await mint('live', 'openvibe.vision');
    assert.strictEqual(full.status, 200, JSON.stringify(full.body));
    assert.strictEqual(full.body.scope, 'vision.image.review vision.text.read', 'the existing image-review grant is unchanged beside the new OCR scope');
    const imageOnly = await mint('live', 'openvibe.vision', 'vision.image.review');
    assert.strictEqual(imageOnly.status, 200, JSON.stringify(imageOnly.body));
    assert.strictEqual(imageOnly.body.scope, 'vision.image.review', 'the previous image-review scope still mints alone');

    for (const [audience, scope] of [
        ['openvibe.media', 'vision.text.read'],
        ['openvibe.network', 'vision.text.read'],
        ['openvibe.vision', 'vision.*'],
        ['openvibe.vision', 'vision.text.*'],
        ['openvibe.vision', 'vision.image.review vision.text.read vision.ocr.write'],
    ]) {
        const denied = await mint('live', audience, scope);
        assert.deepStrictEqual([denied.status, denied.body.error], [400, 'invalid_scope'], `Live cannot mint ${scope} on ${audience}`);
    }
    for (const clientId of ['media', 'community']) {
        const denied = await mint(clientId, 'openvibe.vision', 'vision.text.read');
        assert.deepStrictEqual([denied.status, denied.body.error], [400, 'invalid_scope'], `${clientId} does not hold vision.text.read`);
        const image = await mint(clientId, 'openvibe.vision', 'vision.image.review');
        assert.strictEqual(image.status, 200, JSON.stringify(image.body));
        assert.strictEqual(image.body.scope, 'vision.image.review', `${clientId}'s image-review grant is unaffected`);
    }

    console.log('live vision text grant: svc:live mints only the narrow vision.text.read scope on openvibe.vision');
})().catch((err) => { console.error(err); process.exit(1); });
