'use strict';
/**
 * Trade sends the companies its people follow to the SEC watchlist of OpenVibe.Sources (PUT /api/v1/sources/:key/
 * watchlist, capability sources.watchlist.write, contracts 0.518.0, internal, services only). Network grants it to
 * Trade for the audience openvibe.sources and nothing more: Trade's whole set of default grants is the one before plus
 * exactly this row, a token for sources.source.manage is still refused with invalid_scope, no other client holds or can
 * mint the new capability, and a developer app can never be granted it.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/trade-sources-watchlist-grant.test.js
 */
const assert = require('assert');
const crypto = require('crypto');

const CAP = 'sources.watchlist.write';
const AUDIENCE = 'openvibe.sources';

// Trade's default grants before this change, across every audience.
const BEFORE = [
    ['trade', 'ai.run.create', 'openvibe.ai', ['trade.*']],
    ['trade', 'events.event.publish', 'openvibe.events', []],
    ['trade', 'events.subscription.manage', 'openvibe.events', []],
    ['trade', 'network.account.deletion.confirm', 'openvibe.network', []],
    ['trade', 'network.account.export.contribute', 'openvibe.network', []],
    ['trade', 'sources.item.read', 'openvibe.sources', []],
    ['trade', 'sources.source.read', 'openvibe.sources', []],
];
const key = (g) => `${g[2]}|${g[1]}`;
const sorted = (rows) => rows.map((g) => [g[0], g[1], g[2], g[3]]).sort((a, b) => key(a).localeCompare(key(b)));

(async () => {
    const contracts = require('openvibe-contracts');
    const cap = contracts.capabilities.get(CAP);
    assert.ok(cap, 'the pinned openvibe-contracts knows sources.watchlist.write');
    assert.strictEqual(cap.owner, 'sources');
    assert.strictEqual(cap.status, 'active');
    assert.strictEqual(cap.visibility, 'internal', 'services only');

    const { DEFAULT_GRANTS, ensureSchema, grantsFor, issueToken, isExplicitScopeOnly } = require('../server/identity/principals');
    const trade = sorted(DEFAULT_GRANTS.filter((g) => g[0] === 'trade'));
    assert.deepStrictEqual(trade, sorted([...BEFORE, ['trade', CAP, AUDIENCE, []]]),
        "Trade's default grants are the ones it had plus exactly sources.watchlist.write for openvibe.sources");
    assert.strictEqual(trade.length, BEFORE.length + 1, 'exactly one more grant');
    assert.ok(!trade.some((g) => g[1] === 'sources.source.manage' || g[1].includes('*')), 'Trade holds no source management and no wildcard');
    assert.deepStrictEqual(DEFAULT_GRANTS.filter((g) => g[1] === CAP), [['trade', CAP, AUDIENCE, []]], 'no other client holds the new capability');
    assert.strictEqual(isExplicitScopeOnly('trade', AUDIENCE, CAP), false);
    assert.strictEqual(require('../server/developer/policy').grantability(CAP).grantable, false, 'an app can never be granted it');

    const { getDb } = require('../server/db/database');
    const db = getDb();
    const clients = (await db.prepare('SELECT client_id FROM oauth_clients ORDER BY client_id').all()).map((r) => r.client_id);
    assert.ok(clients.includes('trade') && clients.includes('reviews') && clients.includes('sources'), 'the seeded clients are there');
    const secrets = {};
    for (const client of clients) {
        secrets[client] = `${client}-watchlist-secret`;
        await db.prepare('UPDATE oauth_clients SET client_secret = ? WHERE client_id = ?').run(secrets[client], client);
    }
    await ensureSchema(db);

    const seeded = await db.prepare('SELECT client_id, audience, namespaces FROM principal_grants WHERE capability = ? AND revoked_at IS NULL').all(CAP);
    assert.deepStrictEqual(seeded, [{ client_id: 'trade', audience: AUDIENCE, namespaces: '[]' }], 'the boot seed inserts the row for Trade alone');
    assert.deepStrictEqual((await grantsFor(db, 'trade', AUDIENCE)).map((g) => g.capability),
        ['sources.item.read', 'sources.source.read', CAP], "Trade's grants for openvibe.sources");

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const issuer = 'https://openvibe.network';
    const mint = (clientId, scope) => issueToken(db, { clientId, clientSecret: secrets[clientId], audience: AUDIENCE, scope, privateKey: keys.privateKey, issuer });

    const narrow = await mint('trade', CAP);
    assert.strictEqual(narrow.status, 200, JSON.stringify(narrow.body));
    const claims = contracts.serviceAuth.verifyServiceToken(narrow.body.access_token, { publicKey: keys.publicKey, issuer, audience: AUDIENCE });
    assert.ok(claims.ok, claims.reason);
    assert.deepStrictEqual([claims.claims.sub, claims.claims.cap, claims.claims.ns], ['svc:trade', [CAP], []]);

    const manage = await mint('trade', 'sources.source.manage');
    assert.strictEqual(manage.status, 400, JSON.stringify(manage.body));
    assert.strictEqual(manage.body.error, 'invalid_scope', 'Trade still may not manage sources');
    const both = await mint('trade', `${CAP} sources.source.manage`);
    assert.strictEqual(both.body.error, 'invalid_scope', 'naming the new grant does not carry source management along');

    for (const other of clients.filter((c) => c !== 'trade')) {
        const asked = await mint(other, CAP);
        assert.strictEqual(asked.status, 400, `${other}: ${JSON.stringify(asked.body)}`);
        assert.strictEqual(asked.body.error, 'invalid_scope', `${other} cannot ask for sources.watchlist.write`);
    }
    console.log('trade sources watchlist grant: one more grant for Trade, source management still refused, nobody else (' + require('openvibe-contracts/package.json').version + ')');
})().catch((err) => { console.error(err); process.exit(1); });
