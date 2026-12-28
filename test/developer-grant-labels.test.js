'use strict';
// The developer catalog and an app's grants say what the installed contracts say (plan 33): which calls are
// sensitive, read from the contract and never from the id, and whether an approved grant is in the app's tokens
// now, with the reason when it is not. The labels must agree with what /oauth/token actually mints.
//   node test/developer-grant-labels.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');

(async () => {
    const db = getDb();
    await db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (10, 'owner', 'x', 'user'), (11, 'dev', 'x', 'user')`).run();
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const ISSUER = 'https://openvibe.network';
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.locals.db = db;
    app.locals.config = {
        baseUrl: ISSUER, loginUrl: ISSUER, jwt: { issuer: ISSUER, accessTokenExpiry: '1h' },
        developer: { sandboxAudiences: 'openvibe.media', sandboxAllowance: 'media.object.read,media.object.delete' },
    };
    app.locals.privateKey = keys.privateKey;
    app.locals.publicKey = keys.publicKey;
    app.use('/oauth', require('../server/auth/oauth-routes'));
    app.use('/api/v1/projects', require('../server/developer/routes').router());
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const T = { owner: jwt.sign({ sub: 10, id: 10 }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' }),
        dev: jwt.sign({ sub: 11, id: 11 }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' }) };
    const api = async (who, method, p, body) => {
        const r = await fetch(`${base}/api/v1/projects${p}`, { method, headers: { authorization: `Bearer ${T[who]}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        return { status: r.status, text, body: text ? JSON.parse(text) : null };
    };
    const mint = async (appId, secret) => {
        const r = await fetch(`${base}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'client_credentials', client_id: appId, client_secret: secret, audience: 'openvibe.media' }) });
        const body = await r.json();
        if (r.status !== 200) return { status: r.status, cap: [], error: body.error };
        return { status: 200, cap: serviceAuth.verifyServiceToken(body.access_token, { publicKey: keys.publicKey, issuer: ISSUER, audience: 'openvibe.media', acceptSandbox: true }).claims.cap };
    };
    const byCap = (grants) => Object.fromEntries(grants.map((g) => [g.capability, g]));
    // The labels and the mint must agree: what in_tokens says is exactly what a token minted now carries.
    const agrees = async (P, A, secret, label) => {
        const grants = (await api('owner', 'GET', `/${P}/apps/${A}/grants`)).body.grants;
        const said = grants.filter((g) => g.in_tokens).map((g) => g.capability).sort();
        const got = await mint(A, secret);
        assert.deepStrictEqual([...got.cap].sort(), said, `${label}: in_tokens matches the minted cap`);
        return { grants: byCap(grants), got };
    };

    try {
        // ── The catalog: sensitive is the contract's mark, never a guess from the id; the pinned release is named ──
        let r = await api('owner', 'GET', '/catalog');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.contracts_version, require('openvibe-contracts/package.json').version, 'the catalog names the installed contracts release');
        const cat = Object.fromEntries(r.body.capabilities.map((c) => [c.id, c]));
        assert.ok(r.body.capabilities.every((c) => typeof c.sensitive === 'boolean'), 'every catalog entry says sensitive or not');
        assert.strictEqual(cat['media.object.delete'].sensitive, true, 'a delete the contract marks sensitive is labelled so');
        assert.strictEqual(cat['media.object.read'].sensitive, false);
        assert.strictEqual(cat['blog.post.publish'].sensitive, true, 'a publish the contract marks sensitive is labelled so');
        assert.strictEqual(cat['trade.alert.delete'].sensitive, false, 'a "delete" in the id alone does not make it sensitive');
        assert.strictEqual(cat['services.release.manage'].sensitive, false, 'nor does "manage": the contract decides');

        // ── A sandbox app's grants: labelled at once, and in step with the token ──
        r = await api('owner', 'POST', '', { name: 'Labels' });
        const P = r.body.id;
        assert.strictEqual((await api('owner', 'POST', `/${P}/members`, { username: 'dev', role: 'developer' })).status, 201);
        r = await api('owner', 'POST', `/${P}/apps`, { name: 'Uploader', environment: 'sandbox', type: 'confidential' });
        assert.strictEqual(r.status, 201, r.text);
        const A = r.body.id; const secret = r.body.credential.client_secret;

        r = await api('owner', 'POST', `/${P}/apps/${A}/grants`, { capability: 'media.object.delete' });
        assert.strictEqual(r.status, 201, r.text);
        assert.deepStrictEqual([r.body.status, r.body.sensitive, r.body.in_tokens, r.body.held_back], ['approved', true, true, null], 'the approval answer marks it sensitive');
        r = await api('owner', 'POST', `/${P}/apps/${A}/grants`, { capability: 'media.object.delete' });
        assert.deepStrictEqual([r.body.status, r.body.sensitive, r.body.in_tokens], ['approved', true, true], 'asking again answers the same labels');
        r = await api('dev', 'POST', `/${P}/apps/${A}/grants`, { capability: 'media.object.read' });
        assert.deepStrictEqual([r.body.status, r.body.sensitive, r.body.in_tokens, r.body.held_back], ['requested', false, false, null], 'a request is not in tokens and is not "held back"');
        let { grants } = await agrees(P, A, secret, 'before approval');
        assert.deepStrictEqual(Object.keys(grants).sort(), ['media.object.delete', 'media.object.read']);
        r = await api('owner', 'POST', `/${P}/apps/${A}/grants/media.object.read/approve`);
        assert.deepStrictEqual([r.body.status, r.body.sensitive, r.body.in_tokens], ['approved', false, true], 'the approve answer is labelled');
        ({ grants } = await agrees(P, A, secret, 'both approved'));
        assert.strictEqual(grants['media.object.read'].in_tokens, true);

        // A developer's request for a sensitive capability waits, and its audit row says sensitive like every other change.
        r = await api('dev', 'POST', `/${P}/apps/${A}/grants`, { capability: 'blog.post.publish' });
        assert.deepStrictEqual([r.body.status, r.body.sensitive, r.body.in_tokens], ['requested', true, false], r.text);

        const auditRows = (await api('owner', 'GET', `/${P}/audit`)).body.entries;
        const asked = auditRows.find((e) => e.action === 'grant.requested' && e.detail && e.detail.capability === 'blog.post.publish');
        assert.ok(asked && asked.detail.sensitive === true, `the audit of a request for a sensitive capability says so: ${JSON.stringify(asked && asked.detail)}`);
        const askedRead = auditRows.find((e) => e.action === 'grant.requested' && e.detail && e.detail.capability === 'media.object.read');
        assert.ok(askedRead && askedRead.detail.sensitive === undefined, 'an ordinary request is not marked');
        const del = auditRows.find((e) => e.action === 'grant.approved' && e.detail && e.detail.capability === 'media.object.delete');
        assert.ok(del && del.detail.sensitive === true, 'the audit of a sensitive approval says so');
        const read = auditRows.find((e) => e.action === 'grant.approved' && e.detail && e.detail.capability === 'media.object.read');
        assert.ok(read && read.detail.sensitive === undefined, 'an ordinary approval is not marked');

        // ── Approved but held back: the sandbox allowance shrinks under a row made earlier ──
        app.locals.config.developer.sandboxAllowance = 'media.object.read';
        ({ grants } = await agrees(P, A, secret, 'allowance shrank'));
        assert.deepStrictEqual([grants['media.object.delete'].status, grants['media.object.delete'].in_tokens, grants['media.object.delete'].held_back],
            ['approved', false, 'grant.beyond_allowance'], 'approved is a decision; held_back says why the token lacks it');
        assert.strictEqual(grants['media.object.read'].held_back, null);

        // ── A row the installed catalog no longer knows: unknown, not "not sensitive", and not in tokens ──
        await db.prepare(`INSERT INTO dev_grants (app_id, capability, audience, status, requested_by, requested_at, decided_by, decided_at)
            VALUES (?, 'media.object.gone', 'openvibe.media', 'approved', 'user:test', ?, 'user:test', ?)`).run(A, new Date().toISOString(), new Date().toISOString());
        ({ grants } = await agrees(P, A, secret, 'retired capability'));
        assert.deepStrictEqual([grants['media.object.gone'].sensitive, grants['media.object.gone'].in_tokens, grants['media.object.gone'].held_back],
            [null, false, 'grant.unknown_capability'], 'an unknown capability is never read as safe');

        // ── The audience stops taking sandbox tokens: every grant is held back, and the mint refuses ──
        app.locals.config.developer.sandboxAudiences = '';
        ({ grants } = await agrees(P, A, secret, 'sandbox audience off'));
        assert.strictEqual(grants['media.object.read'].held_back, 'audience.sandbox_off');
        app.locals.config.developer.sandboxAudiences = 'openvibe.media';

        // ── The app's last credential is revoked while the app stays active: no secret mints, so nothing is in tokens ──
        let creds = (await api('owner', 'GET', `/${P}/apps/${A}/credentials`)).body.credentials;
        assert.strictEqual(creds.length, 1, 'the app has one credential');
        r = await api('owner', 'POST', `/${P}/apps/${A}/credentials/${creds[0].id}/revoke`);
        assert.strictEqual(r.status, 200, r.text);
        ({ grants } = await agrees(P, A, secret, 'last credential revoked'));
        assert.strictEqual((await mint(A, secret)).error, 'invalid_client', 'the revoked secret no longer mints');
        assert.deepStrictEqual([grants['media.object.read'].status, grants['media.object.read'].in_tokens, grants['media.object.read'].held_back],
            ['approved', false, 'app.no_credential'], 'an eligible grant of an app with no live secret is held back, not "minted now"');
        assert.strictEqual(grants['media.object.delete'].held_back, 'app.no_credential', 'the app-wide reason comes first');
        // A new secret brings it back, and the labels follow at once.
        r = await api('owner', 'POST', `/${P}/apps/${A}/credentials/rotate`, { overlap_seconds: 0 });
        assert.strictEqual(r.status, 201, r.text);
        let secret2 = r.body.credential.client_secret;
        ({ grants } = await agrees(P, A, secret2, 'a new credential'));
        assert.deepStrictEqual([grants['media.object.read'].in_tokens, grants['media.object.read'].held_back], [true, null]);
        // The clock moves past the only secret's expiry (an overlap that ran out): the same as revoked.
        await db.prepare('UPDATE dev_credentials SET expires_at = ? WHERE app_id = ? AND revoked_at IS NULL').run(new Date(Date.now() - 1000).toISOString(), A);
        ({ grants } = await agrees(P, A, secret2, 'only credential expired'));
        assert.strictEqual(grants['media.object.read'].held_back, 'app.no_credential', 'an expired secret is no live credential');
        r = await api('owner', 'POST', `/${P}/apps/${A}/credentials/rotate`, { overlap_seconds: 0 });
        assert.strictEqual(r.status, 201, r.text);
        secret2 = r.body.credential.client_secret;
        ({ grants } = await agrees(P, A, secret2, 'credential again'));
        assert.strictEqual(grants['media.object.read'].in_tokens, true);
        // A public app has no secret to lose: its grants are not held back for want of one.
        r = await api('owner', 'POST', `/${P}/apps`, { name: 'Browser', environment: 'sandbox', type: 'public', redirect_uris: ['https://example.com/cb'] });
        assert.strictEqual(r.status, 201, r.text);
        const PUB = r.body.id;
        r = await api('owner', 'POST', `/${P}/apps/${PUB}/grants`, { capability: 'media.object.read' });
        assert.deepStrictEqual([r.body.status, r.body.in_tokens, r.body.held_back], ['approved', true, null], r.text);

        // ── Revoking the app: nothing is in tokens, and the reason is the app ──
        assert.strictEqual((await api('owner', 'DELETE', `/${P}/apps/${A}`)).status < 300, true);
        ({ grants } = await agrees(P, A, secret2, 'app revoked'));
        assert.ok(['media.object.read', 'media.object.gone'].every((c) => grants[c].in_tokens === false && grants[c].held_back === 'app.revoked'), 'a revoked app holds nothing');
        assert.strictEqual((await mint(A, secret2)).status, 401, 'and its secret no longer mints');

        console.log('developer-grant-labels: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
