'use strict';
// Linked accounts (plan-restream-accounts-1220 B1): Network stores a person's outside accounts with encrypted
// credentials, write-only secrets, per-site connections.use:<platform> grants, soft cap/rate-limited adds and
// an audit trail. A site without a grant is 403; another person never sees the rows; secrets never reach a response
// or the audit log.
//   node --import ./test/helpers/pg-preload.mjs test/connections.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const zlib = require('zlib');
const express = require('express');
const iconv = require('iconv-lite');
const { serviceAuth, capabilities } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');

(async () => {
    const quiet = console.log;
    console.log = () => {};
    const db = getDb();
    const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    const BOB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB';
    const CAROL = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPC';
    const DAVE = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPD';
    const ERIN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPE';
    await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role) VALUES
        (31, 'connann', 'Ann', 'x', ?, 'user'), (32, 'connbob', 'Bob', 'x', ?, 'user'),
        (33, 'conncarol', 'Carol', 'x', ?, 'user'), (34, 'conndave', 'Dave', 'x', ?, 'user'),
        (35, 'connerin', 'Erin', 'x', ?, 'user')`).run(ANN, BOB, CAROL, DAVE, ERIN);

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const ISSUER = 'https://openvibe.network';
    const SECRETS_KEY = crypto.randomBytes(32).toString('base64');
    const config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' }, secrets: { key: SECRETS_KEY } };
    const { signToken } = require('../server/auth/routes');
    const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
    const connections = require('../server/connections/connections');
    assert.strictEqual(connections.MAX_PER_PLATFORM, 50, 'soft cap default is 50 per platform');
    assert.strictEqual(connections.ADD_LIMIT, 60, 'add rate limit default');
    assert.ok(capabilities.get(connections.SERVICE_CAPABILITY), 'the connections service capability is registered in Contracts (or its local proposal until the pinned release carries it)');
    assert.ok(require('../server/identity/principals').DEFAULT_GRANTS.some((g) => g[0] === 'live' && g[1] === connections.SERVICE_CAPABILITY && g[2] === 'openvibe.network'), 'normal Live service-token issuance carries the connections capability');

    const app = express();
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/v1/connections', connections.router({ requireAuth, maxPerPlatform: 2, addLimit: 5, windowMs: 60_000 }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    // A second app with room for the many add requests in the review block (the main app keeps addLimit=5 to test 429).
    const reviewApp = express();
    Object.assign(reviewApp.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    reviewApp.use('/api/v1/connections', connections.router({ requireAuth, maxPerPlatform: 50, addLimit: 500, windowMs: 60_000 }));
    const reviewServer = http.createServer(reviewApp);
    await new Promise((resolve) => reviewServer.listen(0, '127.0.0.1', resolve));
    const reviewBase = `http://127.0.0.1:${reviewServer.address().port}`;

    const tok = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);
    const as = async (id) => ({ authorization: `Bearer ${await tok(id)}` });
    const now = Math.floor(Date.now() / 1000);
    const svc = (site, cap = [connections.SERVICE_CAPABILITY]) => serviceAuth.signServiceToken({
        iss: ISSUER, sub: `svc:${site}`, actor_type: 'service', aud: ['openvibe.network'], cap,
        iat: now, exp: now + 300, jti: `tok_${site}_${crypto.randomBytes(4).toString('hex')}`,
    }, keys.privateKey);
    const call = async (method, path, { headers = {}, body } = {}) => {
        const r = await fetch(base + path, {
            method,
            headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await r.text();
        return { status: r.status, headers: r.headers, text, body: text ? JSON.parse(text) : null };
    };
    const secret = 'rs-super-secret-token-value-123';
    const SECRET2 = 'another-secret-token-value-456';

    try {
        // Signed out is refused.
        assert.strictEqual((await call('GET', '/api/v1/connections')).status, 401);

        // A person creates and lists their own connection; the secret is stored encrypted and never returned.
        let r = await call('POST', '/api/v1/connections', {
            headers: await as(31),
            body: { platform: 'robotstreamer', account_id: 'rs-1', label: 'Main robot', avatar: 'https://openvibe.live/avatar/rs1.png', scopes: ['chat', 'stream'], secret },
        });
        assert.strictEqual(r.status, 201, r.text);
        const conn1 = r.body.connection;
        assert.deepStrictEqual([conn1.platform, conn1.account_id, conn1.label, conn1.state, conn1.has_secret, conn1.scopes], ['robotstreamer', 'rs-1', 'Main robot', 'linked', true, ['chat', 'stream']]);
        assert.deepStrictEqual([conn1.status, conn1.next_step], ['authorized', 'none'], 'a linked, readable connection is authorized');
        assert.ok(!r.text.includes(secret) && !r.text.includes('secret_enc'), 'create response never echoes the secret or ciphertext');
        assert.ok(!('secret' in conn1));
        const stored = await db.prepare('SELECT * FROM connections WHERE id = ?').get(conn1.id);
        assert.ok(stored.secret_enc && !stored.secret_enc.includes(secret) && !stored.secret_enc.includes(Buffer.from(secret).toString('base64')));
        assert.strictEqual(connections.openSecret(config, stored), secret, 'the encrypted secret round-trips internally');

        assert.deepStrictEqual((await call('POST', '/api/v1/connections', {
            headers: await as(31), body: { platform: 'robotstreamer', account_id: 'rs-1', secret: 'x' },
        })).status, 409, 'duplicate account is a conflict');
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: await as(31), body: { platform: 'Bad Platform', account_id: 'x', secret: 'x' },
        })).status, 422);
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: await as(31), body: { platform: 'twitch', account_id: 'x', secret: '' },
        })).status, 422);
        const list = await call('GET', '/api/v1/connections', { headers: await as(31) });
        assert.strictEqual(list.status, 200);
        assert.strictEqual(list.body.connections.length, 1);
        assert.ok(!list.text.includes(secret) && !list.text.includes(stored.secret_enc) && !list.text.includes('secret_enc'));

        // Another person never sees them (person tokens only ever act as themselves; DELETE another id is 404).
        assert.deepStrictEqual((await call('GET', '/api/v1/connections?subject=' + ANN, { headers: await as(32) })).body.connections, []);
        assert.strictEqual((await call('DELETE', `/api/v1/connections/${conn1.id}`, { headers: await as(32) })).status, 404);

        // Per-site grants: a site (service token) without a grant gets 403; after the person grants
        // connections.use:robotstreamer it reads only the granted platform and never sees the secret.
        const live = svc('live');
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } })).status, 403);
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${svc('tools')}`, 'x-ov-subject': ANN } })).status, 403);
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': BOB } })).status, 403, 'a site cannot read another person without their grant');
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}` } })).status, 400, 'a site request must name the subject');
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN }, body: { platform: 'robotstreamer', account_id: 'rs-x', secret: 'x' },
        })).status, 403, 'a site without a grant cannot add a connection either');
        assert.strictEqual((await call('POST', '/api/v1/connections/grants', {
            headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN }, body: { site: 'live', platform: 'robotstreamer' },
        })).status, 403, 'service tokens are not people granting themselves access');

        r = await call('POST', '/api/v1/connections/grants', { headers: await as(31), body: { site: 'live', platform: 'robotstreamer' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.deepStrictEqual([r.body.grant.site, r.body.grant.platform, r.body.grant.capability], ['live', 'robotstreamer', 'connections.use:robotstreamer']);
        const grants = await call('GET', '/api/v1/connections/grants', { headers: await as(31) });
        assert.strictEqual(grants.status, 200);
        assert.deepStrictEqual(grants.body.grants.map((g) => g.capability), ['connections.use:robotstreamer']);
        const noCap = svc('live', ['network.blocks.read']);
        const noCapRead = await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${noCap}`, 'x-ov-subject': ANN } });
        assert.strictEqual(noCapRead.status, 403, 'a service token without the dedicated connections capability is refused even with a grant');
        assert.strictEqual(noCapRead.body.code, 'connections.service_capability');

        r = await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.connections.map((c) => [c.id, c.platform, c.account_id]), [[conn1.id, 'robotstreamer', 'rs-1']]);
        assert.ok(!r.text.includes(secret) && !r.text.includes('secret_enc'), 'a granted site reads metadata only, never the secret');
        assert.strictEqual((await call('GET', '/api/v1/connections?platform=twitch', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } })).status, 403, 'a grant is per platform');
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${svc('tools')}`, 'x-ov-subject': ANN } })).status, 403, 'another site still lacks its own grant');
        assert.strictEqual((await call('GET', '/api/v1/connections?subject=' + BOB, { headers: { authorization: `Bearer ${live}` } })).status, 403, 'subject in the query has no grant either');

        // A granted site may update metadata in place for the person, add an account, then delete only that person's
        // connection; a revoke immediately removes its access.
        r = await call('PATCH', `/api/v1/connections/${conn1.id}`, {
            headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN }, body: { label: 'Main robot (site edit)' },
        });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.connection.label, 'Main robot (site edit)');
        assert.ok(!r.text.includes(secret));
        r = await call('POST', '/api/v1/connections', {
            headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN }, body: { platform: 'robotstreamer', account_id: 'rs-2', label: 'Second robot', secret: SECRET2 },
        });
        assert.strictEqual(r.status, 201, r.text);
        assert.ok(!r.text.includes(SECRET2));
        const conn2 = r.body.connection;
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN }, body: { platform: 'twitch', account_id: 'tw-1', secret: 'x' },
        })).status, 403, 'no grant for another platform');
        assert.strictEqual((await call('DELETE', `/api/v1/connections/${conn2.id}`, { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } })).status, 200);
        assert.strictEqual((await call('DELETE', `/api/v1/connections/${conn1.id}`, { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': BOB } })).status, 403, 'a site with no grant for another person is refused before any lookup');

        assert.strictEqual((await call('DELETE', '/api/v1/connections/grants/live/robotstreamer', { headers: await as(31) })).status, 200);
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } })).status, 403, 'revoked grant is 403');
        assert.deepStrictEqual((await call('GET', '/api/v1/connections/grants', { headers: await as(31) })).body.grants, [], 'default list hides revoked grants');
        const revokedGrants = await call('GET', '/api/v1/connections/grants?include=revoked', { headers: await as(31) });
        assert.strictEqual(revokedGrants.status, 200);
        assert.strictEqual(revokedGrants.body.grants.length, 1);
        assert.strictEqual(revokedGrants.body.grants[0].site, 'live');
        assert.strictEqual(revokedGrants.body.grants[0].revoked, true);
        assert.strictEqual(revokedGrants.body.grants[0].next_step, 'allow_again');
        assert.ok(revokedGrants.body.grants[0].revoked_at);
        assert.strictEqual((await call('GET', '/api/v1/connections/grants?include=all', { headers: await as(31) })).status, 422);
        // Mixed historical/current grants: one revoked row with allow_again and one active row; only explicit consent restores access.
        assert.strictEqual((await call('POST', '/api/v1/connections/grants', { headers: await as(31), body: { site: 'live', platform: 'twitch' } })).status, 201);
        const mixedGrants = await call('GET', '/api/v1/connections/grants?include=revoked', { headers: await as(31) });
        assert.strictEqual(mixedGrants.status, 200);
        assert.strictEqual(mixedGrants.body.grants.length, 2);
        const mixed = Object.fromEntries(mixedGrants.body.grants.map((g) => [g.platform, g]));
        assert.deepStrictEqual([mixed.robotstreamer.revoked, mixed.robotstreamer.next_step], [true, 'allow_again']);
        assert.deepStrictEqual([mixed.twitch.revoked, mixed.twitch.next_step, mixed.twitch.revoked_at], [false, 'none', null]);
        assert.deepStrictEqual((await call('GET', '/api/v1/connections/grants', { headers: await as(31) })).body.grants.map((g) => g.platform), ['twitch'], 'default shows only the current grant');
        const allowedAgain = await call('POST', '/api/v1/connections/grants', { headers: await as(31), body: { site: 'live', platform: 'robotstreamer' } });
        assert.strictEqual(allowedAgain.status, 201);
        assert.strictEqual(allowedAgain.body.grant.revoked, false);
        assert.strictEqual(allowedAgain.body.grant.next_step, 'none');
        assert.strictEqual(allowedAgain.body.grant.revoked_at, null);
        assert.strictEqual((await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': ANN } })).status, 200, 'current consent restores site access');
        assert.strictEqual((await call('DELETE', '/api/v1/connections/grants/live/robotstreamer', { headers: await as(31) })).status, 200);
        assert.strictEqual((await call('DELETE', '/api/v1/connections/grants/live/twitch', { headers: await as(31) })).status, 200);
        assert.strictEqual((await call('DELETE', `/api/v1/connections/${conn1.id}`, { headers: await as(31) })).status, 200, 'the person deletes their own connection');

        // Soft cap 2 per platform and rate-limited adds (5/min here): the 3rd same-platform add is 409; the 6th add
        // in the window is 429 with Retry-After.
        const bob = await as(32);
        assert.strictEqual((await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'twitch', account_id: 'b-1', secret: 's' } })).status, 201);
        assert.strictEqual((await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'twitch', account_id: 'b-2', secret: 's' } })).status, 201);
        assert.strictEqual((await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'twitch', account_id: 'b-3', secret: 's' } })).status, 409, 'soft cap per platform');
        assert.strictEqual((await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'kick', account_id: 'k-1', secret: 's' } })).status, 201);
        assert.strictEqual((await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'kick', account_id: 'k-2', secret: 's' } })).status, 201);
        r = await call('POST', '/api/v1/connections', { headers: bob, body: { platform: 'kick', account_id: 'k-3', secret: 's' } });
        assert.strictEqual(r.status, 429, 'sixth add in a minute is rate limited');
        assert.ok(Number(r.headers.get('retry-after')) >= 1);

        // Audit trail holds every mutation, with no secret or ciphertext.
        const audit = await db.prepare("SELECT action, details FROM audit_log WHERE action LIKE 'connection.%' ORDER BY id").all();
        const actions = audit.map((a) => a.action);
        for (const action of ['connection.create', 'connection.update', 'connection.delete', 'connection.grant', 'connection.revoke']) assert.ok(actions.includes(action), `audit has ${action}`);
        const auditText = JSON.stringify(audit);
        assert.ok(!auditText.includes(secret) && !auditText.includes(SECRET2) && !auditText.includes(stored.secret_enc), 'the audit never carries a secret');
        assert.ok(audit.some((a) => a.details.includes('"via":"live"')), 'site mutations record the site');

        // Finding 4: the route's own parser (32 KiB cap, its own JSON error shape) and no credential in logs.
        const carol = await as(33);
        const tooBig = await call('POST', '/api/v1/connections', {
            headers: carol, body: { platform: 'kick', account_id: 'big', secret: 'big-secret', label: 'x'.repeat(34_000) },
        });
        assert.deepStrictEqual([tooBig.status, tooBig.body.code], [413, 'connections.payload_too_large']);
        assert.match(String(tooBig.headers.get('cache-control')), /no-store/, 'the size parser error is private, no-store');
        const malformed = await fetch(base + '/api/v1/connections', {
            method: 'POST', headers: { ...carol, 'content-type': 'application/json' },
            body: '{"platform":"kick","account_id":"bad-json","secret":"malformed-secret-value"',
        });
        const malformedText = await malformed.text();
        assert.strictEqual(malformed.status, 400);
        assert.strictEqual(JSON.parse(malformedText).code, 'connections.invalid_json');
        assert.match(String(malformed.headers.get('cache-control')), /no-store/, 'the JSON parser error is private, no-store');
        assert.ok(!malformedText.includes('malformed-secret-value'), 'parse errors never echo the body secret');
        // An unsupported form body must not be silently ignored into a 200 no-op update.
        const formPatch = await fetch(base + `/api/v1/connections/${conn1.id}`, {
            method: 'PATCH', headers: { ...carol, 'content-type': 'application/x-www-form-urlencoded' }, body: 'label=form-label',
        });
        const formPatchBody = await formPatch.json();
        assert.strictEqual(formPatch.status, 415);
        assert.strictEqual(formPatchBody.code, 'connections.unsupported_media_type');
        assert.match(String(formPatch.headers.get('cache-control')), /no-store/);
        const emptyPatch = await call('PATCH', '/api/v1/connections/1', { headers: carol, body: {} });
        assert.deepStrictEqual([emptyPatch.status, emptyPatch.body.code], [422, 'connections.invalid_body'], 'an empty JSON update is not a fake success');

        // Finding 6: valid OAuth URL scopes accepted, malformed scopes and rounding/unsafe numeric ids refused.
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: carol, body: { platform: 'youtube', account_id: 9007199254740992, secret: 'x' },
        })).status, 422, 'unsafe integer account_id refused');
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: carol, body: { platform: 'youtube', account_id: 12.5, secret: 'x' },
        })).status, 422, 'fractional account_id refused');
        const YT_SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.force-ssl'];
        r = await call('POST', '/api/v1/connections', {
            headers: carol, body: { platform: 'youtube', account_id: 'yt-1', label: 'YT main', scopes: YT_SCOPES, secret: 'yt-secret-one' },
        });
        assert.strictEqual(r.status, 201, r.text);
        assert.deepStrictEqual(r.body.connection.scopes, YT_SCOPES, 'YouTube OAuth scope URLs are accepted');
        const yt = r.body.connection;
        assert.strictEqual((await call('POST', '/api/v1/connections', {
            headers: carol, body: { platform: 'youtube', account_id: 'yt-bad', scopes: ['bad scope'], secret: 'x' },
        })).status, 422, 'malformed scope still refused');
        r = await call('POST', '/api/v1/connections', {
            headers: carol, body: { platform: 'custom', account_id: 12345, secret: 'x' },
        });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.body.connection.account_id, '12345', 'safe integer account_id keeps its exact spelling');

        // Finding 3: credentials can be replaced or cleared in place without a new row; metadata stays.
        r = await call('PATCH', `/api/v1/connections/${yt.id}`, {
            headers: carol, body: { label: 'YT renamed', secret: 'yt-secret-two' },
        });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([r.body.connection.id, r.body.connection.label, r.body.connection.has_secret], [yt.id, 'YT renamed', true]);
        assert.ok(!r.text.includes('yt-secret-two') && !r.text.includes('secret_enc'));
        let ytRow = await db.prepare('SELECT * FROM connections WHERE id = ?').get(yt.id);
        assert.strictEqual(connections.openSecret(config, ytRow), 'yt-secret-two', 'the credential was replaced in place');
        r = await call('PUT', `/api/v1/connections/${yt.id}`, { headers: carol, body: { secret: null } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.connection.has_secret, false, 'secret can be cleared in place');
        ytRow = await db.prepare('SELECT * FROM connections WHERE id = ?').get(yt.id);
        assert.strictEqual(ytRow.secret_enc, null);
        assert.strictEqual(connections.openSecret(config, ytRow), null);
        r = await call('PATCH', `/api/v1/connections/${yt.id}`, { headers: carol, body: { secret: 'yt-secret-three' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.connection.has_secret, true);
        r = await call('PATCH', `/api/v1/connections/${yt.id}`, { headers: carol, body: { clear_secret: true } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.connection.has_secret, false);
        assert.strictEqual((await call('PATCH', `/api/v1/connections/${yt.id}`, { headers: carol, body: { platform: 'twitch' } })).status, 422, 'platform is immutable in place');

        // Finding 3: after the Network keyring rotates, unreadable credentials are not reported as present; a new
        // secret written under the new key is readable and old/new keys agree with has_secret.
        const bobRow = await db.prepare("SELECT * FROM connections WHERE subject_id = ? AND platform = 'twitch' ORDER BY id LIMIT 1").get(BOB);
        assert.ok(bobRow && connections.openSecret(config, bobRow));
        config.secrets.key = crypto.randomBytes(32).toString('base64');
        let bobList = await call('GET', '/api/v1/connections', { headers: bob });
        assert.strictEqual(bobList.status, 200, bobList.text);
        assert.ok(bobList.body.connections.length >= 2);
        assert.ok(bobList.body.connections.every((c) => c.has_secret === false), 'unreadable rotated-away credentials are not marked present');
        r = await call('PATCH', `/api/v1/connections/${bobRow.id}`, { headers: bob, body: { secret: 'post-rotation-secret' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.connection.has_secret, true);
        assert.strictEqual(connections.openSecret(config, await db.prepare('SELECT * FROM connections WHERE id = ?').get(bobRow.id)), 'post-rotation-secret');
        config.secrets.key = SECRETS_KEY;
        bobList = await call('GET', '/api/v1/connections', { headers: bob });
        const bobViews = new Map(bobList.body.connections.map((c) => [c.id, c]));
        assert.strictEqual(bobViews.get(bobRow.id).has_secret, false, 'credential written under the rotated key is unreadable after restoring the old key');
        assert.ok(bobList.body.connections.some((c) => c.has_secret === true), 'credentials under the active key still read as present');

        // Finding 5: a failed audit record rolls the write back instead of leaving a silent un-audited connection.
        const dave = await as(34);
        const realPrepare = db.prepare.bind(db);
        db.prepare = (sql) => {
            if (String(sql).startsWith('INSERT INTO audit_log')) return { run: async () => { throw new Error('audit store unavailable'); } };
            return realPrepare(sql);
        };
        let auditFail;
        try {
            auditFail = await call('POST', '/api/v1/connections', {
                headers: dave, body: { platform: 'twitch', account_id: 'un-audited', secret: 'audit-fail-secret' },
            });
        } finally {
            db.prepare = realPrepare;
        }
        assert.strictEqual(auditFail.status, 500, auditFail.text);
        assert.ok(!auditFail.text.includes('audit-fail-secret'));
        assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM connections WHERE subject_id = ?').get(DAVE)).n), 0, 'the connection write rolled back with its failed audit');
        // And when audit works, its row exists in the same successful request.
        r = await call('POST', '/api/v1/connections', { headers: dave, body: { platform: 'twitch', account_id: 'audited', secret: 'audit-ok-secret' } });
        assert.strictEqual(r.status, 201, r.text);
        const auditRow = await db.prepare("SELECT details FROM audit_log WHERE action = 'connection.create' AND details LIKE ? ORDER BY id DESC LIMIT 1").get('%audited%');
        assert.ok(auditRow && !String(auditRow.details).includes('audit-ok-secret'));

        // Finding 3: a missing encryption key still lets metadata edits and clearing work, and cleared vs unreadable
        // credentials are distinct (unreadable has ciphertext that the current key cannot open; cleared has none).
        const clearedView = connections.connectionView(await db.prepare('SELECT * FROM connections WHERE id = ?').get(yt.id), config);
        assert.strictEqual(clearedView.secret_state, 'cleared', 'a cleared credential says cleared');
        assert.strictEqual(clearedView.secret_unreadable, false);
        assert.strictEqual(bobViews.get(bobRow.id).secret_state, 'unreadable', 'an unreadable credential says unreadable');
        assert.strictEqual(bobViews.get(bobRow.id).secret_unreadable, true);
        const savedEnvKey = process.env.NETWORK_SECRETS_KEY;
        delete process.env.NETWORK_SECRETS_KEY;
        config.secrets.key = '';
        try {
            r = await call('PATCH', `/api/v1/connections/${bobRow.id}`, { headers: bob, body: { label: 'Edited without key' } });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.body.connection.label, 'Edited without key');
            assert.deepStrictEqual([r.body.connection.has_secret, r.body.connection.secret_state], [false, 'unreadable']);
            assert.deepStrictEqual([r.body.connection.status, r.body.connection.next_step], ['unconfigured', 'wait_for_operator'], 'no key on Network is not shown as authorized');
            const beforeClear = await db.prepare('SELECT secret_enc FROM connections WHERE id = ?').get(bobRow.id);
            assert.ok(beforeClear.secret_enc, 'the unreadable credential is still stored');
            r = await call('PUT', `/api/v1/connections/${bobRow.id}`, { headers: bob, body: { secret: null } });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.body.connection.has_secret, r.body.connection.secret_state, r.body.connection.secret_unreadable], [false, 'cleared', false]);
            assert.deepStrictEqual([r.body.connection.status, r.body.connection.next_step], ['unconfigured', 'wait_for_operator'], 'a cleared credential on a Network without a key points to the operator, not to a sign-in it cannot save');
            assert.strictEqual((await db.prepare('SELECT secret_enc FROM connections WHERE id = ?').get(bobRow.id)).secret_enc, null, 'clearing removes the unreadable credential without the key');
            r = await call('PATCH', `/api/v1/connections/${bobRow.id}`, { headers: bob, body: { secret: 'new-secret-without-key' } });
            assert.strictEqual(r.status, 503, 'setting a new secret still requires the key');
            r = await call('PATCH', `/api/v1/connections/${bobRow.id}`, { headers: bob, body: { state: 'error' } });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.body.connection.status, r.body.connection.next_step], ['unconfigured', 'wait_for_operator'], 'a stored error state without a key cannot be fixed by signing in again');
            r = await call('GET', '/api/v1/connections?platform=' + encodeURIComponent(bobRow.platform), { headers: bob });
            assert.strictEqual(r.status, 200, r.text);
            const listed = r.body.connections.find((c) => c.id === bobRow.id);
            assert.deepStrictEqual([listed.status, listed.next_step], ['unconfigured', 'wait_for_operator'], 'the list says the same');
        } finally {
            config.secrets.key = SECRETS_KEY;
            if (savedEnvKey !== undefined) process.env.NETWORK_SECRETS_KEY = savedEnvKey;
        }

        // Finding 5: fractional JSON numbers that JS would round to an integer are refused before validation; a
        // fractional path id is also refused rather than rounded.
        const fractional = await fetch(base + '/api/v1/connections', {
            method: 'POST', headers: { ...carol, 'content-type': 'application/json' },
            body: '{"platform":"youtube","account_id":1.00000000000000001,"secret":"frac-secret"}',
        });
        assert.strictEqual(fractional.status, 422);
        assert.strictEqual((await fractional.json()).code, 'connections.invalid_account');
        assert.strictEqual((await call('DELETE', '/api/v1/connections/1.0000000000000001', { headers: carol })).status, 400, 'a fractional path id is refused');

        // Finding 1/2 review: effective top-level account_id is validated from the exact decoded JSON the parser
        // consumes (strings, safe integers, fractional/exponent forms, nested fields, escaped keys, duplicates,
        // accepted charsets and compressed bodies), and PATCH/PUT bodies must be supported and actually change a field.
        const erin = await as(35);
        const rawCall = async (method, path, { body, headers = {}, token } = {}) => {
            const auth = token || (await erin).authorization;
            const r = await fetch(reviewBase + path, { method, headers: { authorization: auth, ...headers }, body });
            const text = await r.text();
            return { status: r.status, body: text ? JSON.parse(text) : null };
        };
        const reviewCall = async (method, path, { headers = {}, body } = {}) => {
            const r = await fetch(reviewBase + path, {
                method,
                headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
                body: body !== undefined ? JSON.stringify(body) : undefined,
            });
            const text = await r.text();
            return { status: r.status, headers: r.headers, text, body: text ? JSON.parse(text) : null };
        };
        const postJson = async (json, { headers = {}, token } = {}) => await rawCall('POST', '/api/v1/connections', {
            body: json, headers: { 'content-type': 'application/json', ...headers }, token,
        });
        const validAccountPost = async (json, headers = {}, label = 'ordinary JSON') => {
            const r = await postJson(json, { headers });
            assert.strictEqual(r.status, 201, `${label}: ${JSON.stringify(r.body)}`);
            const del = await rawCall('DELETE', `/api/v1/connections/${r.body.connection.id}`);
            assert.strictEqual(del.status, 200);
            return r.body.connection;
        };
        assert.strictEqual((await validAccountPost(JSON.stringify({ platform: 'custom', account_id: 'plain-string', secret: 's' }))).account_id, 'plain-string', 'string account_id accepted');
        assert.strictEqual((await validAccountPost(JSON.stringify({ platform: 'custom', account_id: 42, secret: 's' }))).account_id, '42', 'safe integer account_id accepted');
        assert.strictEqual((await validAccountPost('{"platform":"custom","\\u0061ccount_id":"escaped-key","secret":"s"}')).account_id, 'escaped-key', 'escaped top-level account_id key decoded like JSON.parse');
        assert.strictEqual((await validAccountPost('{"platform":"custom","nested":{"account_id":1e3,"arr":[{"account_id":1.5}]},"account_id":"nested-ignored","secret":"s"}')).account_id, 'nested-ignored', 'nested account_id fields do not affect the top-level id');
        assert.strictEqual((await validAccountPost('{"platform":"custom","account_id":1e3,"account_id":"last-key-wins","secret":"s"}')).account_id, 'last-key-wins', 'duplicate account_id keys follow JSON.parse last-one-wins');
        assert.strictEqual((await validAccountPost(JSON.stringify({ platform: 'custom', account_id: 'acct-\u00e9', secret: 's' }))).account_id, 'acct-\u00e9', 'UTF-8 string escapes accepted');
        for (const bad of ['1e3', '1E+3', '1.0', '1.5', '1.00000000000000001', '9007199254740992']) {
            const r = await postJson(`{"platform":"custom","account_id":${bad},"secret":"s"}`);
            assert.deepStrictEqual([r.status, r.body.code], [422, 'connections.invalid_account'], `numeric account_id token ${bad} is not a plain safe integer`);
        }
        const escapedBad = await postJson('{"platform":"custom","account_id":"first-ok","\\u0061ccount_id":1e3,"secret":"s"}');
        assert.deepStrictEqual([escapedBad.status, escapedBad.body.code], [422, 'connections.invalid_account'], 'escaped duplicate key is the effective account_id');
        const encode = (charset, bom = false) => (text) => iconv.encode(text, charset, { addBOM: bom });
        const encodings = [
            ['utf-8', encode('utf-8')],
            ['utf-8', encode('utf-8', true), null, 'UTF-8 BOM'],
            ['utf-16le', encode('utf-16le')],
            ['utf-16be', encode('utf-16be')],
            ['utf-16', encode('utf-16le', true), null, 'UTF-16 with LE BOM'],
            ['utf-16', encode('utf-16be', true), null, 'UTF-16 with BE BOM'],
            ['utf-16', encode('utf-16be'), null, 'UTF-16 BE autodetection'],
            ['utf-7', encode('utf-7')],
            ['utf-7-imap', encode('utf-7-imap')],
            ['utf-8', (text) => zlib.gzipSync(encode('utf-8')(text)), 'gzip'],
            ['utf-7', (text) => zlib.deflateSync(encode('utf-7')(text)), 'deflate'],
        ];
        const scopedNumber = '{"platform":"custom","account_id":"first","meta":{"account_id":1e3},"\\u0061ccount_id":42,"secret":"s"}';
        for (const [charset, bytes, compression, description] of encodings) {
            const label = description || [charset, compression].filter(Boolean).join(' / ');
            const headers = {
                'content-type': `application/json; charset=${charset}`,
                ...(compression ? { 'content-encoding': compression } : {}),
            };
            const goodNumber = await validAccountPost(bytes(scopedNumber), headers, label);
            assert.strictEqual(goodNumber.account_id, '42', `${label}: last escaped top-level key wins; nested numbers are ignored`);
            const goodString = await validAccountPost(bytes('{"platform":"custom","account_id":"acct-é","secret":"s"}'), headers, label);
            assert.strictEqual(goodString.account_id, 'acct-é', `${label}: accepts the same string the parser returns`);
            for (const token of ['1e3', '1.0', '1.00000000000000001', '9007199254740992', '-0']) {
                const json = `{"platform":"custom","account_id":"first","\\u0061ccount_id":${token},"secret":"s"}`;
                const refused = await postJson(bytes(json), { headers });
                assert.deepStrictEqual([refused.status, refused.body.code], [422, 'connections.invalid_account'], `${label}: refuses ${token}`);
            }
        }
        const unknownCharset = await postJson(scopedNumber, { headers: { 'content-type': 'application/json; charset=utf-unknown' } });
        assert.deepStrictEqual([unknownCharset.status, unknownCharset.body.code], [415, 'connections.unsupported_encoding']);
        const unsupportedBrotli = await postJson(zlib.brotliCompressSync(Buffer.from(scopedNumber)), { headers: { 'content-encoding': 'br' } });
        assert.deepStrictEqual([unsupportedBrotli.status, unsupportedBrotli.body.code], [415, 'connections.unsupported_encoding'], 'unsupported Brotli request encoding is 415');

        // Unsupported and no-effect PATCH/PUT bodies are refused, leave the row/audit untouched, while real edits
        // (and keyless clears of an existing credential) still work.
        let erinConn = await reviewCall('POST', '/api/v1/connections', { headers: erin, body: { platform: 'custom', account_id: 'edit-me', label: 'Before', secret: 's' } });
        assert.strictEqual(erinConn.status, 201, erinConn.text);
        const erinId = erinConn.body.connection.id;
        const auditsBefore = Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'connection.update'").get()).n);
        const erinBefore = await db.prepare('SELECT * FROM connections WHERE id = ?').get(erinId);
        for (const [method, body, why] of [
            ['PATCH', { bogus: true }, 'unsupported field'],
            ['PUT', { metadata: { label: 'x' } }, 'unsupported metadata field'],
            ['PATCH', { label: 'Before' }, 'same label no effect'],
            ['PUT', { label: 'Before', platform: 'custom' }, 'same fields no effect'],
            ['PATCH', { platform: 'custom' }, 'immutable same platform no effect'],
            ['PUT', { account_id: 'edit-me' }, 'immutable same account no effect'],
            ['PATCH', { clear_secret: false }, 'clear_secret false no effect'],
            ['PATCH', { clearSecret: false }, 'clearSecret false no effect'],
        ]) {
            const r = await reviewCall(method, `/api/v1/connections/${erinId}`, { headers: erin, body });
            assert.deepStrictEqual([r.status, r.body.code], [422, 'connections.invalid_body'], `${why}: ${method} ${JSON.stringify(body)}`);
        }
        const afterBad = await db.prepare('SELECT * FROM connections WHERE id = ?').get(erinId);
        assert.strictEqual(afterBad.label, erinBefore.label, 'refused no-effect bodies leave metadata unchanged');
        assert.strictEqual(afterBad.updated_at, erinBefore.updated_at, 'refused no-effect bodies do not touch updated_at');
        assert.strictEqual(Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'connection.update'").get()).n), auditsBefore, 'refused bodies record no update audit');
        const badType = await reviewCall('PATCH', `/api/v1/connections/${erinId}`, { headers: erin, body: { clear_secret: 'yes' } });
        assert.deepStrictEqual([badType.status, badType.body.code], [422, 'connections.invalid_body'], 'clear_secret must be boolean');
        const trimLabel = await reviewCall('PATCH', `/api/v1/connections/${erinId}`, { headers: erin, body: { label: '  After  ' } });
        assert.strictEqual(trimLabel.status, 200, trimLabel.text);
        assert.strictEqual(trimLabel.body.connection.label, 'After');
        const auditAfter = await db.prepare("SELECT details FROM audit_log WHERE action = 'connection.update' ORDER BY id DESC LIMIT 1").get();
        assert.ok(String(auditAfter.details).includes('["label"]'), 'the audit names the changed field');
        // Clearing an already cleared secret is a no-effect body; clearing an existing one works without the key.
        const cleared = await reviewCall('PATCH', `/api/v1/connections/${erinId}`, { headers: erin, body: { secret: null } });
        assert.strictEqual(cleared.status, 200, cleared.text);
        const clearedAgain = await reviewCall('PUT', `/api/v1/connections/${erinId}`, { headers: erin, body: { secret: null } });
        assert.deepStrictEqual([clearedAgain.status, clearedAgain.body.code], [422, 'connections.invalid_body'], 'clearing an already cleared secret is no effect');
        erinConn = await reviewCall('POST', '/api/v1/connections', { headers: erin, body: { platform: 'kick', account_id: 'keyless-clear', secret: 'still-there' } });
        assert.strictEqual(erinConn.status, 201, erinConn.text);
        config.secrets.key = '';
        try {
            const clearNoKey = await reviewCall('PATCH', `/api/v1/connections/${erinConn.body.connection.id}`, { headers: erin, body: { clear_secret: true } });
            assert.strictEqual(clearNoKey.status, 200, clearNoKey.text);
            assert.strictEqual(clearNoKey.body.connection.secret_state, 'cleared', 'clear_secret clears an existing credential without the key');
            const keylessNoOp = await reviewCall('PATCH', `/api/v1/connections/${erinConn.body.connection.id}`, { headers: erin, body: { clear_secret: true } });
            assert.deepStrictEqual([keylessNoOp.status, keylessNoOp.body.code], [422, 'connections.invalid_body'], 'a second clear without the key is refused as no effect');
            const keylessEdit = await reviewCall('PATCH', `/api/v1/connections/${erinConn.body.connection.id}`, { headers: erin, body: { label: 'Keyless edit' } });
            assert.strictEqual(keylessEdit.status, 200, keylessEdit.text);
            assert.strictEqual(keylessEdit.body.connection.label, 'Keyless edit', 'keyless metadata edits still work');
        } finally {
            config.secrets.key = SECRETS_KEY;
        }

        // Finding 1: a tombstoned subject is refused at the operation even with a live grant row left behind.
        await db.prepare("INSERT INTO connection_grants (subject_id, site, platform, capability) VALUES (?, 'live', 'twitch', 'connections.use')").run(DAVE);
        await db.prepare('UPDATE users SET merged_into = 31 WHERE subject_id = ?').run(DAVE);
        const inactive = await call('GET', '/api/v1/connections', { headers: { authorization: `Bearer ${live}`, 'x-ov-subject': DAVE } });
        assert.strictEqual(inactive.status, 403);
        assert.strictEqual(inactive.body.code, 'connections.subject_inactive', 'a deleted account cannot be read even with a grant row');

        // A banned account is refused its own session, so a site holding its grant cannot keep acting for it either.
        const FRAN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPF';
        await db.prepare("INSERT INTO users (id, username, display_name, password_hash, subject_id, role) VALUES (36, 'connfran', 'Fran', 'x', ?, 'user')").run(FRAN);
        await db.prepare("INSERT INTO connection_grants (subject_id, site, platform, capability) VALUES (?, 'live', 'twitch', 'connections.use')").run(FRAN);
        const franHeaders = { authorization: `Bearer ${live}`, 'x-ov-subject': FRAN };
        const franConn = await reviewCall('POST', '/api/v1/connections', { headers: franHeaders, body: { platform: 'twitch', account_id: 'fran-tw', secret: 'fran-secret' } });
        assert.strictEqual(franConn.status, 201, franConn.text);
        const franId = franConn.body.connection.id;
        await db.prepare("UPDATE users SET is_banned = 1, ban_reason = 'test' WHERE subject_id = ?").run(FRAN);
        for (const [method, path, body] of [
            ['GET', '/api/v1/connections', undefined],
            ['GET', '/api/v1/connections?platform=twitch', undefined],
            ['POST', '/api/v1/connections', { platform: 'twitch', account_id: 'fran-tw-2', secret: 'another' }],
            ['PATCH', `/api/v1/connections/${franId}?platform=twitch`, { label: 'Banned edit' }],
            ['DELETE', `/api/v1/connections/${franId}?platform=twitch`, undefined],
        ]) {
            const r = await reviewCall(method, path, { headers: franHeaders, body });
            assert.deepStrictEqual([r.status, r.body && r.body.code], [403, 'connections.subject_inactive'], `a site cannot ${method} ${path} for a banned account`);
        }
        const franRow = await db.prepare('SELECT label FROM connections WHERE id = ?').get(franId);
        assert.ok(franRow && franRow.label == null, 'a banned account\'s connection is left unchanged');
        await db.prepare('UPDATE users SET is_banned = 0, ban_reason = NULL WHERE subject_id = ?').run(FRAN);
        const unbanned = await reviewCall('GET', '/api/v1/connections', { headers: franHeaders });
        assert.strictEqual(unbanned.status, 200, unbanned.text);
        assert.deepStrictEqual(unbanned.body.connections.map((c) => c.id), [franId], 'lifting the ban gives the granted site the same connection back');
    } finally {
        server.close();
        reviewServer.close();
    }
    quiet('connections: encrypted stored accounts, per-site grants, soft cap/rate limit, isolation and write-only secrets pass');
})().catch((err) => { console.error(err.stack || err); process.exit(1); });
