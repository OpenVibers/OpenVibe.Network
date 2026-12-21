'use strict';
// RobotStreamer adapter (plan-restream B2a): password sign-in against
// robotstreamer.com stores the returned token as an encrypted Network
// connection. The secret never reaches a response; a failed upstream sign-in
// is a generic 502; signing in the same account twice is 409; sites (service
// tokens) cannot use the person sign-in endpoint.
//   node --import ./test/helpers/pg-preload.mjs test/connections-robotstreamer.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');

(async () => {
    const quiet = console.log;
    console.log = () => {};
    const db = getDb();
    const EVE = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPE';
    await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role) VALUES (61, 'conneve', 'Eve', 'x', ?, 'user') ON CONFLICT (id) DO NOTHING`).run(EVE);

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const ISSUER = 'https://openvibe.network';
    const config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' }, secrets: { key: crypto.randomBytes(32).toString('base64') } };
    const { signToken } = require('../server/auth/routes');
    const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
    const connections = require('../server/connections/connections');
    const adapter = require('../server/connections/robotstreamer');

    // Adapter unit: a stubbed upstream.
    const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok', token: 'rs-token-xyz', user_id: 4242, user_name: 'eve-bot' }) });
    const signed = await adapter.signInWithPassword({ user_name: 'eve-bot', password: 'pw' }, okFetch);
    assert.strictEqual(signed.account_id, '4242');
    assert.strictEqual(signed.secret, 'rs-token-xyz');
    assert.strictEqual(signed.label, 'eve-bot');
    await assert.rejects(adapter.signInWithPassword({ user_name: 'eve-bot', password: 'bad' }, async () => ({ ok: false, status: 401, json: async () => ({}) })), /RobotStreamer sign-in failed/);
    await assert.rejects(adapter.signInWithPassword({ user_name: 'eve-bot', password: 'bad' }, async () => ({ ok: true, status: 200, json: async () => ({ status: 'error', detail: 'upstream secret detail' }) })), (err) => !String(err.message).includes('upstream secret detail'));

    // Request hardening: redirects refused, deadline present, body bounded.
    let seenInit = null;
    await adapter.signInWithPassword({ user_name: 'eve-bot', password: 'pw' }, async (_url, init) => { seenInit = init; return { ok: true, status: 200, json: async () => ({ status: 'ok', token: 't', user_id: 7, user_name: 'n' }) }; });
    assert.strictEqual(seenInit.redirect, 'error', 'redirects are refused');
    assert.ok(seenInit.signal instanceof AbortSignal, 'a deadline signal is set');
    await assert.rejects(adapter.signInWithPassword({ user_name: 'eve-bot', password: 'pw' }, async () => ({ ok: true, status: 200, text: async () => 'x'.repeat(70 * 1024) })), /RobotStreamer sign-in failed/, 'an oversized body is refused');

    // Upstream field types are validated before anything is written.
    const badBodies = [
        { status: 'ok', token: 't', user_id: { id: 7 } },
        { status: 'ok', token: 't', user_id: 1.5 },
        { status: 'ok', token: 't', user_id: -3 },
        { status: 'ok', token: 42, user_id: 7 },
        { status: 'ok', token: 'a b', user_id: 7 },
    ];
    for (const bad of badBodies) {
        await assert.rejects(adapter.signInWithPassword({ user_name: 'eve-bot', password: 'pw' }, async () => ({ ok: true, status: 200, json: async () => bad })), /RobotStreamer sign-in failed/, `malformed upstream refused: ${JSON.stringify(bad)}`);
    }
    const stringId = await adapter.signInWithPassword({ user_name: 'eve-bot', password: 'pw' }, async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok', token: 't', user_id: '777', user_name: 'n' }) }));
    assert.strictEqual(stringId.account_id, '777', 'a canonical numeric-string id is accepted');

    // The 64 KiB cap is enforced while streaming: an oversized chunked reply
    // is cut off at the cap, not after buffering; the deadline holds through
    // body reads; an interrupted stream and a refused redirect fail generically.
    const bigChunks = Array.from({ length: 20 }, () => Buffer.alloc(8192, 'x'));
    let pulled = 0;
    const chunkedRes = () => ({ ok: true, status: 200, body: {
        getReader: () => {
            let i = 0;
            return {
                read: async () => { if (i >= bigChunks.length) return { done: true }; pulled++; return { done: false, value: bigChunks[i++] }; },
                cancel: async () => { i = bigChunks.length; },
            };
        },
    } });
    await assert.rejects(adapter.signInWithPassword({ user_name: 'e', password: 'pw' }, async () => chunkedRes()), /RobotStreamer sign-in failed/, 'oversized chunked body refused');
    assert.ok(pulled <= 9, `streaming stopped at the cap (pulled ${pulled} of 20 chunks)`);
    const interruptedRes = () => ({ ok: true, status: 200, body: { getReader: () => { let n = 0; return {
        read: async () => { n++; if (n === 2) throw new Error('socket reset'); return { done: false, value: Buffer.from('{"status"') }; },
        cancel: async () => {},
    }; } } });
    await assert.rejects(adapter.signInWithPassword({ user_name: 'e', password: 'pw' }, async () => interruptedRes()), /RobotStreamer sign-in failed/, 'interrupted reply refused');
    const slowRes = () => ({ ok: true, status: 200, body: { getReader: () => ({
        read: async () => { await new Promise((r) => setTimeout(r, 400)); return { done: false, value: Buffer.from('{}') }; },
        cancel: async () => {},
    }) } });
    const slowStart = Date.now();
    await assert.rejects(adapter.signInWithPassword({ user_name: 'e', password: 'pw' }, async () => slowRes(), { timeoutMs: 120 }), /RobotStreamer sign-in failed/, 'deadline holds through body reads');
    assert.ok(Date.now() - slowStart < 1500, 'slow body cut near the deadline, not at stream end');
    await assert.rejects(adapter.signInWithPassword({ user_name: 'e', password: 'pw' }, async () => { throw new TypeError('redirect mode is error'); }), /RobotStreamer sign-in failed/, 'a refused redirect fails generically');

    // Malformed credential inputs are type-checked (never coerced) and never
    // reach upstream; malformed upstream labels are refused too.
    let fetchCalls = 0;
    const countingFetch = async (...a) => { fetchCalls++; return okFetch(...a); };
    const badInputs = [
        { user_name: 42, password: 'pw' }, { user_name: 'e', password: 42 },
        { user_name: {}, password: 'pw' }, { user_name: ['e'], password: 'pw' },
        { user_name: '   ', password: 'pw' }, { user_name: 'x'.repeat(257), password: 'pw' },
        { user_name: 'e', password: '' }, { user_name: 'e', password: 'x'.repeat(1025) },
    ];
    for (const bad of badInputs) {
        await assert.rejects(adapter.signInWithPassword(bad, countingFetch), /RobotStreamer sign-in failed/, `malformed credentials refused: ${JSON.stringify(bad).slice(0, 44)}`);
    }
    assert.strictEqual(fetchCalls, 0, 'malformed credentials never reach upstream');
    for (const badLabel of [42, 'x'.repeat(257), 'bad\x01label']) {
        await assert.rejects(adapter.signInWithPassword({ user_name: 'e', password: 'pw' }, async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok', token: 't', user_id: 7, user_name: badLabel }) })), /RobotStreamer sign-in failed/, 'malformed upstream label refused');
    }

    let upstreamImpl = okFetch;
    let servedCalls = 0;
    const app = express();
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/v1/connections', connections.router({ requireAuth, robotstreamerFetch: (...a) => { servedCalls++; return upstreamImpl(...a); } }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tok = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);
    const as = async (id) => ({ authorization: `Bearer ${await tok(id)}` });
    const now = Math.floor(Date.now() / 1000);
    const svc = serviceAuth.signServiceToken({
        iss: ISSUER, sub: 'svc:live', actor_type: 'service', aud: ['openvibe.network'], cap: [connections.SERVICE_CAPABILITY],
        iat: now, exp: now + 300, jti: `tok_live_${crypto.randomBytes(4).toString('hex')}`,
    }, keys.privateKey);
    const call = async (method, path, { headers = {}, body } = {}) => {
        const r = await fetch(base + path, {
            method,
            headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await r.text();
        return { status: r.status, text, body: text ? JSON.parse(text) : null };
    };

    try {
        assert.strictEqual((await call('POST', '/api/v1/connections/robotstreamer/sign-in', { body: { user_name: 'eve-bot', password: 'pw' } })).status, 401, 'signed out is refused');

        const siteAttempt = await call('POST', '/api/v1/connections/robotstreamer/sign-in', {
            headers: { authorization: `Bearer ${svc}` }, body: { user_name: 'eve-bot', password: 'pw' },
        });
        assert.strictEqual(siteAttempt.status, 403, 'a site token cannot use person sign-in');

        const created = await call('POST', '/api/v1/connections/robotstreamer/sign-in', {
            headers: await as(61), body: { user_name: 'eve-bot', password: 'pw' },
        });
        assert.strictEqual(created.status, 201, `sign-in creates the connection (${created.text})`);
        assert.strictEqual(created.body.connection.platform, 'robotstreamer');
        assert.strictEqual(created.body.connection.account_id, '4242');
        assert.ok(!created.text.includes('rs-token-xyz'), 'the token is never served');

        const listed = await call('GET', '/api/v1/connections?platform=robotstreamer', { headers: await as(61) });
        assert.strictEqual(listed.body.connections.length, 1);
        assert.ok(!listed.text.includes('rs-token-xyz'), 'listings never serve the token');

        const again = await call('POST', '/api/v1/connections/robotstreamer/sign-in', {
            headers: await as(61), body: { user_name: 'eve-bot', password: 'pw' },
        });
        assert.strictEqual(again.status, 409, 'the same account cannot be linked twice');

        // Storage readiness is checked before any upstream call.
        const savedKey = config.secrets.key;
        delete config.secrets.key;
        let upstreamCalls = 0;
        const noKeyApp = express();
        Object.assign(noKeyApp.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
        noKeyApp.use('/api/v1/connections', connections.router({
            requireAuth,
            robotstreamerFetch: async () => { upstreamCalls++; return { ok: true, status: 200, json: async () => ({ status: 'ok', token: 't', user_id: 1, user_name: 'n' }) }; },
        }));
        const noKeyServer = http.createServer(noKeyApp);
        await new Promise((resolve) => noKeyServer.listen(0, '127.0.0.1', resolve));
        try {
            const r = await fetch(`http://127.0.0.1:${noKeyServer.address().port}/api/v1/connections/robotstreamer/sign-in`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(await as(61)) },
                body: JSON.stringify({ user_name: 'eve-bot', password: 'pw' }),
            });
            assert.ok(r.status >= 500, `without a storage key the sign-in cannot start (${r.status})`);
            assert.strictEqual(upstreamCalls, 0, 'no upstream call runs before storage readiness');
        } finally {
            noKeyServer.close();
            config.secrets.key = savedKey;
        }

        // Malformed label/credentials are refused before any upstream call.
        const callsBeforeMalformed = servedCalls;
        const badLabelRes = await call('POST', '/api/v1/connections/robotstreamer/sign-in', {
            headers: await as(61), body: { user_name: 'eve-bot', password: 'pw', label: 42 },
        });
        assert.strictEqual(badLabelRes.status, 422, 'a non-string label is refused');
        const badCredRes = await call('POST', '/api/v1/connections/robotstreamer/sign-in', {
            headers: await as(61), body: { user_name: 42, password: 'pw' },
        });
        assert.strictEqual(badCredRes.status, 422, 'a non-string username is refused');
        assert.strictEqual(servedCalls, callsBeforeMalformed, 'malformed sign-in never reaches upstream');

        // A sign-in finishing after the account ceased to be active inserts
        // nothing: the owner ceases active WHILE the upstream call is in flight,
        // and the create transaction's locked owner check refuses the write.
        // (The reverse order — write first, erase after — is erasure's delete.)
        const LATE = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPF';
        await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role) VALUES (63, 'connlate', 'Late', 'x', ?, 'user') ON CONFLICT (id) DO NOTHING`).run(LATE);
        await db.prepare(`UPDATE users SET merged_into = NULL, deleted_at = NULL WHERE subject_id = ?`).run(LATE);
        upstreamImpl = async (...a) => {
            await db.prepare(`UPDATE users SET merged_into = 61 WHERE subject_id = ?`).run(LATE);
            return okFetch(...a);
        };
        try {
            const afterErase = await call('POST', '/api/v1/connections/robotstreamer/sign-in', {
                headers: await as(63), body: { user_name: 'eve-bot', password: 'pw' },
            });
            assert.strictEqual(afterErase.status, 403, 'a sign-in completing after the owner ceased active is refused');
            const rows = await db.prepare(`SELECT COUNT(*) AS n FROM connections WHERE subject_id = ?`).get(LATE);
            assert.strictEqual(Number(rows.n), 0, 'no credential was inserted for the inactive owner');
        } finally {
            upstreamImpl = okFetch;
        }

        // Real erasure (account-data schedule + erase under the owner lock),
        // both completion orders against a real sign-in.
        const accountData = require('../server/identity/account-data');
        const erasePerson = async (userId) => {
            const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
            const deletion = await accountData.scheduleDeletion(db, user, { auth_time: Math.floor(Date.now() / 1000) }, user.username);
            const row = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(deletion.body.deletion_id);
            return accountData.erase(db, row, { now: Date.parse(row.delete_after) });
        };
        const connCount = async (subject) => Number((await db.prepare('SELECT COUNT(*) AS n FROM connections WHERE subject_id = ?').get(subject)).n);

        // Sign-in completes first, then real erasure removes the credential.
        const SUBJ_B = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPH';
        await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role) VALUES (65, 'connb', 'B', 'x', ?, 'user') ON CONFLICT (id) DO NOTHING`).run(SUBJ_B);
        const signB = await call('POST', '/api/v1/connections/robotstreamer/sign-in', {
            headers: await as(65), body: { user_name: 'eve-bot', password: 'pw' },
        });
        assert.strictEqual(signB.status, 201, 'sign-in before erasure stores the credential');
        assert.strictEqual(await connCount(SUBJ_B), 1);
        await erasePerson(65);
        assert.strictEqual(await connCount(SUBJ_B), 0, 'real erasure after sign-in removes the credential');

        // Real erasure lands while the upstream sign-in is still in flight:
        // the completing sign-in must insert nothing.
        const SUBJ_A = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
        await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role) VALUES (64, 'conna', 'A', 'x', ?, 'user') ON CONFLICT (id) DO NOTHING`).run(SUBJ_A);
        let releaseUp = null;
        let enteredUpstream = false;
        upstreamImpl = () => new Promise((resolve) => { enteredUpstream = true; releaseUp = () => resolve(okFetch()); });
        const inflight = call('POST', '/api/v1/connections/robotstreamer/sign-in', {
            headers: await as(64), body: { user_name: 'eve-bot', password: 'pw' },
        });
        for (let i = 0; i < 200 && !enteredUpstream; i++) await new Promise((r) => setTimeout(r, 10));
        assert.ok(enteredUpstream, 'upstream sign-in is in flight');
        await erasePerson(64);
        releaseUp();
        const signA = await inflight;
        assert.strictEqual(signA.status, 403, 'a sign-in completing after real erasure is refused');
        assert.strictEqual(await connCount(SUBJ_A), 0, 'no credential inserted after real erasure');
        upstreamImpl = okFetch;
    } finally {
        server.close();
    }
    quiet('all passed');
})().catch((e) => { console.error(e); process.exit(1); });
