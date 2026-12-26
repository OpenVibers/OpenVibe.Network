'use strict';
// AI activity consent check for first-party services (plan-ai-activity-1217): the two account choices are
// show_ai_activity and show_me_as_lender in user_preferences.site_prefs.ai_activity, both off by default.
// A producer/renderer rechecks them through POST /internal/consent/ai-activity/check behind the dedicated
// network.ai_activity.read service guard (not the legacy content/likeness network.consent.read grant); unknown,
// malformed, deleted, merged and banned subjects answer false without revealing whether an account exists; only exact
// boolean true counts as on.
//   node --import ./test/helpers/pg-preload.mjs test/ai-activity-consent.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { ids, capabilities, serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const principals = require('../server/identity/principals');
const consentMod = require('../server/consent');
const AI_ACTIVITY_CAPABILITY = require('../server/consent/ai-activity-capability');
const { check, choicesFromSitePrefs, normalizeSubjects, MAX_SUBJECTS } = require('../server/consent/ai-activity');

(async () => {
    const db = getDb();
    await principals.ensureSchema(db);
    const nowMs = Date.parse('2026-12-20T12:34:56.000Z');
    const consent = consentMod.createConsent({ db, now: () => nowMs, emit: async () => {} });

    const mk = async (name, subjectId = null, opts = {}) => {
        const subject = subjectId || `usr_${ids.ulid()}`;
        const out = await db.prepare('INSERT INTO users (username, email, password_hash, subject_id, deleted_at, merged_into) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
            .run(name, `${name}@example.test`, 'x', subject, opts.deleted_at || null, opts.merged_into || null);
        return await db.prepare('SELECT * FROM users WHERE id = ?').get(out.lastInsertRowid);
    };
    const setPrefs = async (userId, sitePrefs) => {
        const raw = typeof sitePrefs === 'string' ? sitePrefs : JSON.stringify(sitePrefs);
        await db.prepare(`INSERT INTO user_preferences (user_id, site_prefs, updated_at) VALUES (?, ?, ov_now())
            ON CONFLICT(user_id) DO UPDATE SET site_prefs = excluded.site_prefs, updated_at = ov_now()`).run(userId, raw);
    };

    const plain = await mk('aiconsent_plain');
    const showOnly = await mk('aiconsent_show');
    const lenderOnly = await mk('aiconsent_lender');
    const both = await mk('aiconsent_both');
    const badValues = await mk('aiconsent_badvalues');
    const badJson = await mk('aiconsent_badjson');
    const badShape = await mk('aiconsent_badshape');
    const deleted = await mk('aiconsent_deleted', null, { deleted_at: '2026-12-20T00:00:00.000Z' });
    const merged = await mk('aiconsent_merged', null, { merged_into: plain.id });
    const banned = await mk('aiconsent_banned');
    await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(banned.id);
    await setPrefs(showOnly.id, { feed_previews: 'off', ai_activity: { show_ai_activity: true } });
    await setPrefs(lenderOnly.id, { ai_activity: { show_me_as_lender: true } });
    await setPrefs(both.id, { ai_activity: { show_ai_activity: true, show_me_as_lender: true } });
    await setPrefs(badValues.id, { ai_activity: { show_ai_activity: 'true', show_me_as_lender: 1 } });
    await setPrefs(badJson.id, '{not json');
    await setPrefs(badShape.id, { ai_activity: ['show_ai_activity'] });
    await setPrefs(deleted.id, { ai_activity: { show_ai_activity: true, show_me_as_lender: true } });
    await setPrefs(merged.id, { ai_activity: { show_ai_activity: true, show_me_as_lender: true } });
    await setPrefs(banned.id, { ai_activity: { show_ai_activity: true, show_me_as_lender: true } });
    const unknown = `usr_${ids.ulid()}`;
    const off = { show_ai_activity: false, show_me_as_lender: false };

    // ── Pure parsing: malformed input is always off. ──
    assert.deepStrictEqual(choicesFromSitePrefs(null), off);
    assert.deepStrictEqual(choicesFromSitePrefs('[bad'), off);
    assert.deepStrictEqual(choicesFromSitePrefs('{"ai_activity":{"show_ai_activity":true}}'), { show_ai_activity: true, show_me_as_lender: false });
    assert.deepStrictEqual(choicesFromSitePrefs({ ai_activity: { show_ai_activity: 'true', show_me_as_lender: true } }), { show_ai_activity: false, show_me_as_lender: true });
    assert.throws(() => normalizeSubjects([]), (e) => e.status === 422 && e.code === 'consent.invalid');
    assert.throws(() => normalizeSubjects('nope'), (e) => e.status === 422 && e.code === 'consent.invalid');
    assert.throws(() => normalizeSubjects([1]), (e) => e.status === 422 && e.code === 'consent.invalid');
    assert.throws(() => normalizeSubjects(Array.from({ length: MAX_SUBJECTS + 1 }, () => `usr_${ids.ulid()}`)), (e) => e.status === 422 && e.code === 'consent.too_many_subjects');

    // ── Direct helper: defaults, both switches, malformed storage and gone accounts. ──
    const direct = await check(db, { subjects: [plain.subject_id, showOnly.subject_id, lenderOnly.subject_id, both.subject_id, badValues.subject_id, badJson.subject_id, badShape.subject_id, deleted.subject_id, merged.subject_id, banned.subject_id, unknown] }, { now: () => nowMs });
    assert.strictEqual(direct.checked_at, '2026-12-20T12:34:56.000Z');
    assert.deepStrictEqual(direct.subjects[plain.subject_id], off, 'never chosen: both off');
    assert.deepStrictEqual(direct.subjects[showOnly.subject_id], { show_ai_activity: true, show_me_as_lender: false }, 'show_ai_activity is separate from lending');
    assert.deepStrictEqual(direct.subjects[lenderOnly.subject_id], { show_ai_activity: false, show_me_as_lender: true }, 'lending needs its own switch');
    assert.deepStrictEqual(direct.subjects[both.subject_id], { show_ai_activity: true, show_me_as_lender: true });
    assert.deepStrictEqual(direct.subjects[badValues.subject_id], off, 'string/number values are not consent');
    assert.deepStrictEqual(direct.subjects[badJson.subject_id], off, 'broken stored JSON is off');
    assert.deepStrictEqual(direct.subjects[badShape.subject_id], off, 'wrong stored shape is off');
    assert.deepStrictEqual(direct.subjects[deleted.subject_id], off, 'deleted account is off');
    assert.deepStrictEqual(direct.subjects[merged.subject_id], off, 'merged-away account is off');
    assert.deepStrictEqual(direct.subjects[banned.subject_id], off, 'banned account is off even with both switches on');
    assert.deepStrictEqual(direct.subjects[unknown], off, 'unknown subject answers false, never an error');

    // ── Malformed subjects stay out of the database and keep a safe default for every key. ──
    let queried = null;
    const fakeDb = { prepare: () => ({ all: async (subjects) => { queried = subjects; return []; } }) };
    const validA = `usr_${ids.ulid()}`, validB = `usr_${ids.ulid()}`;
    const mixed = await check(fakeDb, { subjects: ['not-a-subject', '__proto__', 'constructor', validA, 'usr_bad', validB, '__proto__'] }, { now: () => nowMs });
    assert.deepStrictEqual(queried, [validA, validB], 'only canonical subjects reach the database query');
    assert.deepStrictEqual(Object.keys(mixed.subjects), ['not-a-subject', '__proto__', 'constructor', validA, 'usr_bad', validB], 'every accepted key is preserved');
    for (const key of Object.keys(mixed.subjects)) assert.deepStrictEqual(mixed.subjects[key], off, `${key} has the safe false default`);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(mixed.subjects, '__proto__'), true, '__proto__ is an own data key, not prototype mutation');
    assert.strictEqual(({}).show_ai_activity, undefined, 'no prototype pollution');
    let touchedDb = false;
    const malformedOnly = await check({ prepare: () => { touchedDb = true; return { all: async () => [] }; } }, { subjects: ['not-a-subject', '__proto__'] }, { now: () => nowMs });
    assert.strictEqual(touchedDb, false, 'a malformed-only request does not touch the database');
    assert.deepStrictEqual(malformedOnly.subjects['not-a-subject'], off);
    assert.deepStrictEqual(malformedOnly.subjects['__proto__'], off);

    // ── Service route behind the dedicated network.ai_activity.read guard. ──
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const capability = capabilities.get(AI_ACTIVITY_CAPABILITY.id);
    assert.ok(capability && capability.owner === 'network' && capability.status === 'active' && capability.visibility === 'first-party',
        'the dedicated AI activity consent capability comes from the pinned Contracts release');
    assert.deepStrictEqual(capability.implementedBy, ['POST /internal/consent/ai-activity/check']);
    assert.ok(/legacy network\.consent\.read grants do not authorize/.test(capability.description),
        'the Contracts manifest states that the legacy consent grant does not carry over');
    assert.strictEqual(AI_ACTIVITY_CAPABILITY.description, capability.description,
        'the local helper exposes the Contracts manifest without registering its own copy');
    assert.deepStrictEqual(
        principals.DEFAULT_GRANTS.filter(([, cap]) => cap === AI_ACTIVITY_CAPABILITY.id).map(([client, , aud]) => [client, aud]).sort(),
        AI_ACTIVITY_CAPABILITY.approvedCallers.map((client) => [client, principals.SELF_AUDIENCE]).sort(),
        'only approved AI activity callers hold the dedicated grant');
    const app = express();
    app.use(express.json());
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/internal/consent', consentMod.internalRouter({ consent }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const serviceToken = async (client) => {
        await db.prepare('UPDATE oauth_clients SET client_secret = ? WHERE client_id = ?').run(`${client}-secret`, client);
        const out = await principals.issueToken(db, { clientId: client, clientSecret: `${client}-secret`, audience: 'openvibe.network', privateKey: keys.privateKey, issuer: config.jwt.issuer });
        assert.strictEqual(out.status, 200, `${client} token: ${JSON.stringify(out.body)}`);
        return out.body.access_token;
    };
    const call = async (body, token) => {
        const headers = { 'content-type': 'application/json' };
        if (token) headers.authorization = `Bearer ${token}`;
        const r = await fetch(`${base}/internal/consent/ai-activity/check`, { method: 'POST', headers, body: JSON.stringify(body) });
        return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json().catch(() => ({})) };
    };

    try {
        const live = await serviceToken('live');
        let r = await call({ subjects: [both.subject_id, showOnly.subject_id, both.subject_id, unknown] }, live);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.cache, 'no-store');
        assert.strictEqual(r.body.checked_at, '2026-12-20T12:34:56.000Z');
        assert.deepStrictEqual(r.body.subjects, {
            [both.subject_id]: { show_ai_activity: true, show_me_as_lender: true },
            [showOnly.subject_id]: { show_ai_activity: true, show_me_as_lender: false },
            [unknown]: off,
        }, 'duplicates collapse, current choices returned, unknown is false');

        r = await call({ subjects: [both.subject_id] });
        assert.ok([401, 403].includes(r.status), `no service token is refused (${r.status})`);
        r = await call({ subjects: [both.subject_id] }, await serviceToken('quest'));
        assert.strictEqual(r.status, 403, 'a service without the dedicated grant is refused');
        assert.strictEqual(r.body.code, 'capability.denied');
        // Legacy content/likeness consent holders (network.consent.read) do not read private AI activity settings.
        for (const legacy of ['vision', 'cam', 'media-hub', 'actor']) {
            const denied = await call({ subjects: [both.subject_id] }, await serviceToken(legacy));
            assert.strictEqual(denied.status, 403, `${legacy} holds only network.consent.read and is refused`);
            assert.strictEqual(denied.body.code, 'capability.denied');
        }
        // An approved producer that does not hold the legacy consent grant can still use this dedicated check.
        const blog = await serviceToken('blog');
        r = await call({ subjects: [both.subject_id, showOnly.subject_id] }, blog);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(r.body.subjects[both.subject_id], { show_ai_activity: true, show_me_as_lender: true });
        assert.deepStrictEqual(r.body.subjects[showOnly.subject_id], { show_ai_activity: true, show_me_as_lender: false });

        // Malformed keys are preserved and answer false, and a fresh mounted on→off recheck changes the answer.
        r = await call({ subjects: ['not-a-subject', '__proto__', 'constructor', both.subject_id] }, live);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(Object.prototype.hasOwnProperty.call(r.body.subjects, '__proto__'), true, '__proto__ key survives the JSON response');
        for (const key of ['not-a-subject', '__proto__', 'constructor']) assert.deepStrictEqual(r.body.subjects[key], off, `${key} answers false`);
        assert.deepStrictEqual(r.body.subjects[both.subject_id], { show_ai_activity: true, show_me_as_lender: true });
        await setPrefs(both.id, { ai_activity: { show_ai_activity: false, show_me_as_lender: false } });
        r = await call({ subjects: [both.subject_id] }, live);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(r.body.subjects[both.subject_id], off, 'mounted route reflects a fresh on→off update without caching');

        // A banned person is never named, whatever they chose; lifting the ban answers their kept choices again.
        r = await call({ subjects: [banned.subject_id, showOnly.subject_id] }, live);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(r.body.subjects[banned.subject_id], off, 'mounted route answers a banned account off');
        assert.deepStrictEqual(r.body.subjects[showOnly.subject_id], { show_ai_activity: true, show_me_as_lender: false });
        await db.prepare('UPDATE users SET is_banned = 0 WHERE id = ?').run(banned.id);
        r = await call({ subjects: [banned.subject_id] }, live);
        assert.deepStrictEqual(r.body.subjects[banned.subject_id], { show_ai_activity: true, show_me_as_lender: true }, 'unbanned: stored choices answer again');
        await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(banned.id);
        r = await call({ subjects: [banned.subject_id] }, live);
        assert.deepStrictEqual(r.body.subjects[banned.subject_id], off, 'banned again: the next fresh check is off at once');

        for (const bad of [{}, { subjects: [] }, { subjects: 'nope' }, { subjects: [123] }, { subjects: [''] }]) {
            r = await call(bad, live);
            assert.strictEqual(r.status, 422, `invalid body refused: ${JSON.stringify(bad)}`);
            assert.strictEqual(r.body.code, 'consent.invalid');
        }
        r = await call({ subjects: Array.from({ length: MAX_SUBJECTS + 1 }, () => `usr_${ids.ulid()}`) }, live);
        assert.strictEqual(r.status, 422, 'at most 500 subjects a call');
        assert.strictEqual(r.body.code, 'consent.too_many_subjects');

        // Wildcard refusal at the actual issuance boundary: a valid wildcard scope names no exact grant, and a
        // malformed wildcard row in principal_grants (e.g. network.*) is never minted into a token cap claim
        // that capabilities.grants would expand over network.ai_activity.read.
        const mint = (client, scope) => principals.issueToken(db, {
            clientId: client, clientSecret: `${client}-secret`, audience: 'openvibe.network', scope,
            privateKey: keys.privateKey, issuer: config.jwt.issuer,
        });
        let minted = await mint('live', 'network.*');
        assert.strictEqual(minted.status, 400, 'a valid wildcard scope is refused at issuance');
        assert.strictEqual(minted.body.error, 'invalid_scope');
        assert.match(minted.body.error_description, /not granted: network\.\*/);
        await db.prepare('UPDATE oauth_clients SET client_secret = ? WHERE client_id = ?').run('vision-secret', 'vision');
        await db.prepare("INSERT INTO principal_grants (client_id, capability, audience, namespaces, granted_by) VALUES ('vision', 'network.*', 'openvibe.network', '[]', 'default')").run();
        try {
            minted = await mint('vision', 'network.*');
            assert.strictEqual(minted.status, 400, 'a wildcard grant row cannot be requested as a scope');
            assert.strictEqual(minted.body.error, 'invalid_scope');
            minted = await mint('vision');
            assert.strictEqual(minted.status, 200, JSON.stringify(minted.body));
            const claims = serviceAuth.verifyServiceToken(minted.body.access_token, {
                publicKey: keys.publicKey, issuer: config.jwt.issuer, audience: 'openvibe.network',
            });
            assert.ok(claims.ok, claims.reason);
            assert.ok(!claims.claims.cap.some((cap) => String(cap).includes('*')), 'wildcard grant rows are never minted into cap claims');
            assert.strictEqual(capabilities.check(claims.claims, AI_ACTIVITY_CAPABILITY.id).allowed, false,
                'the minted token cannot satisfy the private AI activity check');
            assert.ok(!claims.claims.cap.includes(AI_ACTIVITY_CAPABILITY.id), 'legacy Vision still has no exact dedicated grant');
            r = await call({ subjects: [both.subject_id] }, minted.body.access_token);
            assert.strictEqual(r.status, 403, 'a wildcard grant row does not authorize the route');
            assert.strictEqual(r.body.code, 'capability.denied');
        } finally {
            await db.prepare("DELETE FROM principal_grants WHERE client_id = 'vision' AND capability = 'network.*' AND audience = 'openvibe.network'").run();
        }
    } finally {
        server.close();
    }
    console.log('ai-activity-consent: current show_ai_activity/lender choices checked by service token; defaults off, malformed/deleted/merged/banned/unknown false');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
