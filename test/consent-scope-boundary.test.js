'use strict';
// Purpose-specific consent at the service boundary (plan card 08, ID-04). What this proves:
//   - a check that names a scope its purpose does not take (a kind on face.recognize, a feature on any other
//     purpose) is refused with 422, and the SDK consent client then answers false for everyone (fails closed);
//   - a check with no kind counts only a choice that covers every kind; a narrower choice answers false;
//   - on → off while the "on" event still waits in the outbox: the next check is already false, and the queued
//     events carry the contract's fields only (no licence, no options);
//   - public-content and likeness choices never imply AI activity, lending, another purpose or a guest's choice;
//   - the five Contracts purposes and Network's four account purposes are unchanged.
//   node test/consent-scope-boundary.test.js   (loads the test database itself when run alone)
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');

(async () => {
    if (!globalThis.__ovNetworkTestDb) await import('./helpers/pg-preload.mjs');
    const { ids, validate, schema } = require('openvibe-contracts');
    const { createConsent: sdkConsent } = require('openvibe-sdk/consent');
    const { getDb } = require('../server/db/database');
    const principals = require('../server/identity/principals');
    const consentMod = require('../server/consent');
    const aiActivity = require('../server/consent/ai-activity');
    const db = getDb();
    await principals.ensureSchema(db);
    const log = console.log; console.log = () => {};

    const mk = async (name) => {
        const subject = `usr_${ids.ulid()}`;
        await db.prepare('INSERT INTO users (username, email, password_hash, subject_id) VALUES (?, ?, ?, ?)').run(name, `${name}@example.test`, 'x', subject);
        return { subject };
    };
    const creator = await mk('scopecreator');
    const guest = await mk('scopeguest');
    const narrow = await mk('scopenarrow');
    const text = consentMod.TEXT_VERSION;
    const consent = consentMod.createConsent({ db });   // the default emit: the outbox, with no relay running

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const app = express();
    app.use(express.json());
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/internal/consent', consentMod.internalRouter({ consent }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    await db.prepare('UPDATE oauth_clients SET client_secret = ? WHERE client_id = ?').run('live-secret', 'live');
    const issued = await principals.issueToken(db, { clientId: 'live', clientSecret: 'live-secret', audience: 'openvibe.network', privateKey: keys.privateKey, issuer: config.jwt.issuer });
    assert.strictEqual(issued.status, 200, JSON.stringify(issued.body));
    const token = issued.body.access_token;
    const ask = async (body) => {
        const r = await fetch(`${base}/internal/consent/check`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const sdk = sdkConsent({ networkUrl: base, token: () => token, ttlMs: 0, log: null });
    const queued = async (subject) => (await db.prepare('SELECT envelope FROM network_event_outbox ORDER BY id').all())
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope))
        .filter((e) => e.event_type === 'network.consent.changed' && e.payload.subject === subject);

    try {
        // ── The purposes themselves are unchanged. ──
        assert.deepStrictEqual(schema('network.consent@1').properties.purpose.enum, ['ai.train', 'data.public', 'face.recognize', 'ai.looks', 'app.data']);
        assert.deepStrictEqual(consentMod.PURPOSES.map((p) => p.id), ['ai.train', 'data.public', 'face.recognize', 'app.data']);
        assert.deepStrictEqual(consentMod.PURPOSE_BY_ID.get('face.recognize').kinds, [], 'a likeness choice covers no content kind');
        assert.strictEqual((await ask({ purpose: 'ai.looks', subjects: [creator.subject] })).status, 400, 'the retired purpose answers nobody');

        // The creator turns on likeness (one feature) and public content; the guest chooses nothing.
        await consent.choose({ subject: creator.subject }, 'face.recognize', { on: true, text_version: text, adult: true, options: { features: ['cast'] } });
        await consent.choose({ subject: creator.subject }, 'data.public', { on: true, text_version: text, adult: true, options: { licence: 'cc0-1.0' } });
        await consent.choose({ subject: narrow.subject }, 'ai.train', { on: true, text_version: text, adult: true, kinds: ['vods'] });

        // ── A scope the purpose does not take is refused, and the consumer fails closed. ──
        let r = await ask({ purpose: 'face.recognize', feature: 'cast', kind: 'streams', subjects: [creator.subject] });
        assert.strictEqual(r.status, 422, 'a likeness check that names content is refused');
        assert.strictEqual(r.body.code, 'consent.kind_not_allowed');
        r = await ask({ purpose: 'data.public', feature: 'cast', subjects: [creator.subject] });
        assert.strictEqual(r.status, 422, 'a content check that names a recognition is refused');
        assert.strictEqual(r.body.code, 'consent.feature_not_allowed');
        assert.strictEqual(await sdk.allowed(creator.subject, 'face.recognize', { feature: 'cast', kind: 'streams' }), false, 'the SDK answers no');
        assert.strictEqual(await sdk.allowed(creator.subject, 'data.public', { feature: 'cast' }), false, 'the SDK answers no');
        assert.strictEqual(await sdk.allowed(creator.subject, 'face.recognize', { feature: 'cast' }), true, 'the right scope still answers');
        assert.strictEqual(await sdk.allowed(creator.subject, 'data.public', { kind: 'clips' }), true, 'a choice with no kinds covers each kind');

        // No kind: only a choice that covers every kind counts.
        assert.strictEqual(await sdk.allowed(narrow.subject, 'ai.train', { kind: 'vods' }), true);
        assert.strictEqual(await sdk.allowed(narrow.subject, 'ai.train'), false, 'a choice for VODs is not a choice for everything');

        // ── One person's choice never answers for another purpose, a guest, AI activity or lending. ──
        r = await ask({ purpose: 'face.recognize', feature: 'cast', subjects: [creator.subject, guest.subject] });
        assert.deepStrictEqual(r.body.allowed, { [creator.subject]: true, [guest.subject]: false }, 'the guest keeps their own choice');
        r = await ask({ purpose: 'ai.train', subjects: [creator.subject] });
        assert.deepStrictEqual(r.body.allowed, { [creator.subject]: false }, 'public content is not model training');
        r = await ask({ purpose: 'face.recognize', feature: 'find', subjects: [creator.subject] });
        assert.deepStrictEqual(r.body.allowed, { [creator.subject]: false }, 'one recognition is not another');
        const activity = await aiActivity.check(db, { subjects: [creator.subject, guest.subject] });
        for (const s of [creator.subject, guest.subject]) {
            assert.deepStrictEqual(activity.subjects[s], { show_ai_activity: false, show_me_as_lender: false }, 'no AI activity or lending implied');
        }

        // ── On → off while the "on" event still waits in the outbox. ──
        const before = await queued(creator.subject);
        assert.ok(before.some((e) => e.payload.purpose === 'data.public' && e.payload.on === true), 'the "on" event is queued, not delivered');
        await consent.choose({ subject: creator.subject }, 'data.public', { on: false });
        r = await ask({ purpose: 'data.public', subjects: [creator.subject] });
        assert.deepStrictEqual(r.body.allowed, { [creator.subject]: false }, 'the next check is off at once');
        assert.deepStrictEqual(r.body.licence, {}, 'no licence for someone who is off');
        assert.strictEqual(await sdk.allowed(creator.subject, 'data.public', { kind: 'vods' }), false);
        const after = (await queued(creator.subject)).filter((e) => e.payload.purpose === 'data.public');
        assert.deepStrictEqual(after.map((e) => e.payload.on), [true, false], 'on then off, in order');
        for (const e of await queued(creator.subject)) {
            assert.strictEqual(e.visibility, 'internal');
            assert.ok(validate('network.consent.changed@1', e.payload).valid);
            assert.deepStrictEqual(Object.keys(e.payload).sort(), ['changed_at', 'client', 'consent_id', 'kinds', 'on', 'purpose', 'subject', 'text_version'], 'no licence, options or features in an event');
        }
    } finally {
        server.close();
        console.log = log;
    }
    console.log('consent-scope-boundary: a wrong scope fails closed, off is off before its event goes out, and no choice answers for another');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
