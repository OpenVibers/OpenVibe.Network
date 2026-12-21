'use strict';
/**
 * Live's ephemeral on-screen OCR reader (OpenVibe.Live #1650, server/ai/viewers/ocr-ephemeral.js) requests a service
 * token as client id live (svc:live) with audience openvibe.vision and explicit scope vision.text.read. The grant is
 * explicit-scope-only: a token requested without a scope keeps minting only vision.image.review, never this private
 * OCR capability. Vision #377's TLS receiver checks svc:live plus that narrow capability; Vision #378's companion
 * route-scoped enforcement refuses svc:live on ordinary POST /api/v1/ocr and MCP vision.read_text (403 / tool error
 * before image load, OCR, AI, store or event), limits the grant to the non-retaining socket, and must deploy BEFORE
 * Network grants socket access. An image-review grant is not enough and no wildcard or substitution is allowed. The
 * grant is static because pinned openvibe-contracts 0.483.0 defines vision.text.read.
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

    const { DEFAULT_GRANTS, EXPLICIT_SCOPE_ONLY_GRANTS, ensureSchema, grantsFor, issueToken, isExplicitScopeOnly } = require('../server/identity/principals');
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
    const liveRows = await grantsFor(db, 'live', 'openvibe.vision');
    assert.deepStrictEqual(liveRows.map((g) => g.capability), ['vision.image.review', 'vision.text.read'],
        'both grant rows stay visible to grantsFor and the admin/ceiling checks');

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const issuer = 'https://openvibe.network';
    const mint = (clientId, audience, scope, extra = {}) => issueToken(db, {
        clientId, clientSecret: secrets[clientId], audience, scope, privateKey: keys.privateKey, issuer, ...extra,
    });
    const verify = (token) => {
        const verified = contracts.serviceAuth.verifyServiceToken(token, { publicKey: keys.publicKey, issuer, audience: 'openvibe.vision' });
        assert.ok(verified.ok, verified.reason);
        assert.strictEqual(contracts.validate('identity.service-token-claims@1', verified.claims).valid, true);
        return verified.claims;
    };

    const narrow = await mint('live', 'openvibe.vision', 'vision.text.read');
    assert.strictEqual(narrow.status, 200, JSON.stringify(narrow.body));
    assert.strictEqual(narrow.body.scope, 'vision.text.read');
    const narrowClaims = verify(narrow.body.access_token);
    assert.deepStrictEqual([narrowClaims.sub, narrowClaims.actor_type, narrowClaims.aud, narrowClaims.cap, narrowClaims.ns],
        ['svc:live', 'service', ['openvibe.vision'], ['vision.text.read'], []],
        'Live mints exactly the narrow OCR capability, not image review or a wildcard');
    assert.ok(!Object.hasOwn(narrowClaims, 'on_behalf_of'));

    const full = await mint('live', 'openvibe.vision');
    assert.strictEqual(full.status, 200, JSON.stringify(full.body));
    assert.strictEqual(full.body.scope, 'vision.image.review',
        'omitting scope keeps the existing image-review default and never adds the private OCR capability');
    const fullClaims = verify(full.body.access_token);
    assert.deepStrictEqual(fullClaims.cap, ['vision.image.review'], 'the default Live Vision token carries no vision.text.read');
    assert.deepStrictEqual(EXPLICIT_SCOPE_ONLY_GRANTS, [['live', 'vision.text.read', 'openvibe.vision']],
        'only Live\'s private OCR capability is explicit-scope-only');
    assert.strictEqual(isExplicitScopeOnly('live', 'openvibe.vision', 'vision.text.read'), true);
    assert.strictEqual(isExplicitScopeOnly('live', 'openvibe.vision', 'vision.image.review'), false);
    assert.strictEqual(isExplicitScopeOnly('media', 'openvibe.vision', 'vision.text.read'), false);

    const combined = await mint('live', 'openvibe.vision', 'vision.image.review vision.text.read');
    assert.strictEqual(combined.status, 200, JSON.stringify(combined.body));
    assert.strictEqual(combined.body.scope, 'vision.image.review vision.text.read', 'both grants mint when both are named explicitly');
    const combinedClaims = verify(combined.body.access_token);
    assert.deepStrictEqual(combinedClaims.cap, ['vision.image.review', 'vision.text.read']);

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
        const defaulted = await mint(clientId, 'openvibe.vision');
        assert.strictEqual(defaulted.status, 200, JSON.stringify(defaulted.body));
        assert.strictEqual(defaulted.body.scope, 'vision.image.review', `${clientId}'s unscoped Vision token keeps only image review`);
    }

    // A service-hosted agent under Live follows the same explicit-scope-only rule: an unscoped agent token leaves out
    // vision.text.read; naming it in scope mints it when the agent holds the delegated grant.
    const ownerSubject = `usr_${'0'.repeat(25)}1`;
    const projectId = `prj_${'0'.repeat(25)}2`;
    const agentId = `agt_${'0'.repeat(25)}3`;
    const now = new Date().toISOString();
    await db.prepare("INSERT INTO users (username, password_hash, subject_id) VALUES (?, 'x', ?)")
        .run(`vision-ocr-agent-${crypto.randomBytes(4).toString('hex')}`, ownerSubject);
    await db.prepare("INSERT INTO dev_projects (id, owner_subject, name, created_at, created_by) VALUES (?, ?, 'Vision OCR agent project', ?, ?)")
        .run(projectId, ownerSubject, now, ownerSubject);
    await db.prepare("INSERT INTO dev_project_members (project_id, subject_id, role, added_at, added_by) VALUES (?, ?, 'owner', ?, ?)")
        .run(projectId, ownerSubject, now, ownerSubject);
    await db.prepare("INSERT INTO dev_agents (id, project_id, owner_subject, host_kind, host_service, environment, name, created_by) VALUES (?, ?, ?, 'service', 'live', 'production', 'Live OCR agent', ?)")
        .run(agentId, projectId, ownerSubject, ownerSubject);
    for (const capability of ['vision.image.review', 'vision.text.read']) {
        await db.prepare("INSERT INTO dev_agent_grants (agent_id, capability, audience, mode, status, granted_at, granted_by, updated_at) VALUES (?, ?, 'openvibe.vision', 'auto', 'active', ?, ?, ?)")
            .run(agentId, capability, now, ownerSubject, now);
    }
    const agentDefault = await mint('live', 'openvibe.vision', undefined, { agent: agentId });
    assert.strictEqual(agentDefault.status, 200, JSON.stringify(agentDefault.body));
    assert.strictEqual(agentDefault.body.scope, 'vision.image.review', 'an unscoped Live agent token does not inherit vision.text.read');
    assert.deepStrictEqual(verify(agentDefault.body.access_token).cap, ['vision.image.review']);
    const agentExplicit = await mint('live', 'openvibe.vision', 'vision.text.read', { agent: agentId });
    assert.strictEqual(agentExplicit.status, 200, JSON.stringify(agentExplicit.body));
    assert.strictEqual(agentExplicit.body.scope, 'vision.text.read', 'an agent token mints vision.text.read only when named in scope');
    assert.deepStrictEqual(verify(agentExplicit.body.access_token).cap, ['vision.text.read']);

    console.log('live vision text grant: svc:live mints the narrow vision.text.read scope only when explicitly requested on openvibe.vision');
})().catch((err) => { console.error(err); process.exit(1); });
