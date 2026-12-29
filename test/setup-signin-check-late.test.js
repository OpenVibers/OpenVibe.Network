'use strict';
// Setup's "Check all now" and Test on a row, one after the other (plan new 31): the newest answer about an app's keys is
// the one its rows show.
//   1. Google's answer is about its client id and secret together, so once either is saved anew, the old answer no
//      longer counts on either row (from Check all now, and from Test on a row).
//   2. A Test pressed on Google's row while Check all now still waits on a later app answers first and is kept: the
//      check's older answer about Google does not overwrite it when the check ends.
//   4. A Test pressed on Google's row before Check all now began Google's check, that only finishes while the check
//      runs (as `unknown`: the check's newer answer took its place in line), is the older answer: the check's pass is
//      still kept, and the row does not stay on the old failure.
// Recorded provider answers only: no network.
//   node --import ./test/helpers/pg-preload.mjs test/setup-signin-check-late.test.js
const assert = require('node:assert/strict');
const crypto = require('crypto');
const express = require('express');
const { getDb } = require('../server/db/database');
const configNs = require('../server/auth/providers/config');
const { testProvider } = require('../server/auth/providers/internal');
const { createSetupRoutes } = require('../server/admin/setup');
const { createAiConfigProxy } = require('../server/admin/ai-config-proxy');

(async () => {
    const quiet = console.log; console.log = () => {};
    const hush = async (fn) => { console.log = () => {}; try { return await fn(); } finally { console.log = quiet; } };
    const db = getDb();
    process.env.OV_CONFIG_KEKS = `k1:${crypto.randomBytes(32).toString('base64')}`;
    process.env.OV_CONFIG_KEK_CURRENT = 'k1';
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB';
    process.env.OWNER_SUBJECT = OWNER;
    await db.prepare("INSERT INTO users (id, username, password_hash, role, subject_id) VALUES (1, 'boss', 'x', 'admin', ?)").run(OWNER);

    const BASE = 'https://openvibe.network';
    const store = await configNs.forDb(db, BASE);
    const actor = { type: 'service', id: 'network' };
    await store.apply({ 'google.client_id': 'google-client-idsentinel' }, { merge: true, actor, reason: 'test' });
    await store.setSecret('google.client_secret', 'google-secret-sentinel', { actor, reason: 'test' });
    console.log = quiet;

    // Google, recorded: disabled until the owner fixes it in Google's console (`googleFixed`, no key changes here) or
    // saves the fixed secret. `steamGate` holds Steam's answer back, so Check all now is still running after Google's.
    let googleFixed = false;
    let steamGate = null;
    let steamAsked = 0;
    let googleGate = null;   // holds back the next answer from Google's token service only, as it was when asked
    let googleAsked = null;   // when that held request came in
    const fakeFetch = async (url, init = {}) => {
        const href = String(url);
        if (href === 'https://accounts.google.com/.well-known/openid-configuration') return new Response(JSON.stringify({ issuer: 'https://accounts.google.com', token_endpoint: 'https://oauth2.googleapis.com/token' }), { status: 200 });
        if (href === 'https://oauth2.googleapis.com/token') {
            const fixed = googleFixed || new URLSearchParams(String(init.body || '')).get('client_secret') === 'google-secret-fixed';
            if (googleGate) { const g = googleGate; googleGate = null; googleAsked = Date.now(); await g.wait; }
            if (fixed) {
                return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Malformed auth code.' }), { status: 400 });
            }
            return new Response(JSON.stringify({ error: 'disabled_client', error_description: 'The OAuth client was disabled.' }), { status: 401 });
        }
        if (href === 'https://steamcommunity.com/openid/login') { steamAsked += 1; if (steamGate) await steamGate.wait; return new Response('ok', { status: 200 }); }
        throw new Error(`no recorded answer for ${href}`);
    };

    const app = express();
    app.locals.db = db;
    app.locals.config = { baseUrl: BASE };
    app.locals.signIn = { fetch: fakeFetch };   // Test on a row asks providers with the sign-in router's fetch
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 1, username: 'boss', role: 'admin', subject_id: OWNER }; next(); });
    app.use('/api/admin/setup', createSetupRoutes({ db, baseUrl: BASE, signinFetch: fakeFetch, services: ['network'] }));
    app.use('/api/admin/ai/config', createAiConfigProxy({ db }));
    const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const root = `http://127.0.0.1:${srv.address().port}/api/admin`;
    const press = async () => { const res = await fetch(`${root}/setup/sign-in-check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); assert.equal(res.status, 200); return JSON.parse(await res.text()); };
    const testRow = async (key) => {
        const res = await fetch(`${root}/ai/config/network/network.signin/test/${encodeURIComponent(key)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        const b = JSON.parse(await res.text());
        assert.equal(res.status, 200, JSON.stringify(b));
        return b;
    };
    const googleRows = async () => {
        const res = await fetch(`${root}/setup`);
        const b = JSON.parse(await res.text());
        assert.equal(res.status, 200);
        return b.rows.filter((r) => r.key === 'google.client_id' || r.key === 'google.client_secret').map((r) => [r.key, r.state, r.last_test && r.last_test.passed]);
    };
    const hold = () => { let open; const wait = new Promise((resolve) => { open = resolve; }); return { wait, open }; };
    const until = async (fn, what) => {
        for (let i = 0; !fn(); i += 1) {
            if (i > 500000) throw new assert.AssertionError({ message: `never happened: ${what}` });
            await new Promise((resolve) => setImmediate(resolve));
        }
    };

    // ── 1. The client id and the secret are checked together: a new secret makes the old failure stale on both rows ──
    let body = await press();
    assert.equal(body.apps.find((a) => a.id === 'google').recorded, true);
    assert.deepEqual(await googleRows(), [['google.client_id', 'not_working', false], ['google.client_secret', 'not_working', false]]);
    await hush(() => store.setSecret('google.client_secret', 'google-secret-fixed', { actor, reason: 'test' }));
    // Stale on both rows, so both are Not tested again (main's #1619: a saved key with no test of it is Not tested).
    assert.deepEqual(await googleRows(), [['google.client_id', 'untested', null], ['google.client_secret', 'untested', null]],
        'the answer was about the old secret too: it no longer counts on the client id row');

    // The same through Test on the client id row (the twin path), then a new client id: the secret row's answer goes too.
    await hush(() => store.setSecret('google.client_secret', 'google-secret-sentinel', { actor, reason: 'test' }));
    assert.equal((await testRow('google.client_id')).passed, false);
    assert.deepEqual((await googleRows()).find((r) => r[0] === 'google.client_id'), ['google.client_id', 'not_working', false]);
    await hush(() => store.setSecret('google.client_secret', 'google-secret-fixed', { actor, reason: 'test' }));
    assert.deepEqual((await googleRows()).find((r) => r[0] === 'google.client_id'), ['google.client_id', 'untested', null], 'Test\'s answer was about the old secret too');
    assert.equal((await testRow('google.client_secret')).passed, true);
    await hush(() => store.apply({ 'google.client_id': 'google-client-other' }, { merge: true, actor, reason: 'test' }));
    assert.deepEqual((await googleRows()).find((r) => r[0] === 'google.client_secret'), ['google.client_secret', 'untested', null], 'a new client id makes the secret row\'s pass stale');

    // Back to the disabled app's secret, for the next case.
    await hush(() => store.apply({ 'google.client_id': 'google-client-idsentinel' }, { merge: true, actor, reason: 'test' }));
    await hush(() => store.setSecret('google.client_secret', 'google-secret-sentinel', { actor, reason: 'test' }));

    // ── 2. Late: Check all now has Google's (disabled) answer and waits on Steam; meanwhile the owner fixes the app in
    //    Google's console and presses Test on Google's row, which passes. The check ends after: the rows keep the pass ──
    steamAsked = 0;
    steamGate = hold();
    const pending = press();
    await until(() => steamAsked === 1, 'the check reaches Steam, after Google answered');
    googleFixed = true;
    const tested = await testRow('google.client_id');
    assert.equal(tested.passed, true);
    assert.deepEqual((await googleRows()).find((r) => r[0] === 'google.client_id'), ['google.client_id', 'connected', true]);
    steamGate.open(); steamGate = null;
    const late = await pending;
    assert.equal(late.apps.find((a) => a.id === 'google').ok, false, 'the check itself saw Google disabled');
    assert.equal(late.apps.find((a) => a.id === 'google').recorded, false, 'and did not keep that older answer over the newer Test');
    assert.match(late.not_recorded || '', /Test/);
    assert.deepEqual((await googleRows()).find((r) => r[0] === 'google.client_id'), ['google.client_id', 'connected', true], 'Test answered last: its pass is the row\'s last test');

    // A press with nothing newer beside it still keeps its answer (the guard is about newer tests only).
    body = await press();
    assert.equal(body.apps.find((a) => a.id === 'google').recorded, true);
    assert.equal(body.not_recorded, undefined);
    assert.deepEqual(await googleRows(), [['google.client_id', 'connected', true], ['google.client_secret', 'connected', true]]);

    // ── 3. Where the audit log stood cannot be read as a check begins (Setup's shared auditMark answers null): nothing
    //    is saved for that app, and the press still answers; an unread mark is never "nothing newer" ──
    googleFixed = false;
    const testsBefore = Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'ai_config_test'").get()).n);
    const prepare = db.prepare;
    db.prepare = function (sql) { if (/MAX\(id\)/.test(sql)) throw new Error('audit down'); return prepare.call(this, sql); };
    try { body = await press(); } finally { db.prepare = prepare; }
    assert.equal(body.apps.find((a) => a.id === 'google').ok, false);
    assert.equal(body.apps.find((a) => a.id === 'google').recorded, false, 'no mark: Google\'s answer is not saved');
    assert.match(body.not_recorded || '', /could not be saved/);
    assert.equal(Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'ai_config_test'").get()).n), testsBefore, 'no test row written');
    assert.deepEqual(await googleRows(), [['google.client_id', 'connected', true], ['google.client_secret', 'connected', true]], 'the rows keep their last test');

    // A row from before main's #1604 (its digest of the tested key alone, no outcome) is not about what a sign-in Test
    // reads now (every field of the provider, testedDigest): it decides nothing, so the newest pass stands.
    const { triedDigest } = require('../server/admin/ai-config-proxy');
    await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(1, 'ai_config_test', JSON.stringify({
        service: 'network', namespace: 'network.signin', key: 'google.client_id', passed: false, message: 'old release',
        tried: triedDigest('network', 'network.signin', 'google.client_id', 'google-client-idsentinel'),
        tested_at: new Date(Date.now() + 1000).toISOString(),
    }));
    assert.deepEqual((await googleRows()).find((r) => r[0] === 'google.client_id'), ['google.client_id', 'connected', true], 'an own-key digest decides nothing on a sign-in row');

    // ── 4. An earlier Test finishes late: the owner presses Test on Google's row while the app is still disabled, and its
    //    answer is held back. The owner fixes the app in Google's console and presses Check all now, which passes for
    //    Google and waits on Steam. The earlier Test then answers (disabled, behind the check's newer answer: unknown) and
    //    is kept first; the check ends after. The check began Google later, so its pass is the rows' last test ──
    googleFixed = false;
    body = await press();
    assert.deepEqual(await googleRows(), [['google.client_id', 'not_working', false], ['google.client_secret', 'not_working', false]]);
    googleAsked = null;
    googleGate = hold();
    const gate = googleGate;
    const earlier = testRow('google.client_id');
    await until(() => googleAsked !== null, 'the earlier Test asks Google');
    // The Test began no later than its request reached Google; the check begins after that, on a later millisecond.
    await until(() => Date.now() > googleAsked, 'a later millisecond');
    googleFixed = true;
    steamAsked = 0;
    steamGate = hold();
    const checking = press();
    await until(() => steamAsked === 1, 'the check reaches Steam, after Google passed');
    gate.open();
    const old = await earlier;
    assert.deepEqual([old.passed, old.unknown, old.outcome], [false, true, 'unverified'], 'the earlier Test finished behind the check\'s newer answer');
    steamGate.open(); steamGate = null;
    const fresh = await checking;
    assert.deepEqual([fresh.apps.find((a) => a.id === 'google').ok, fresh.apps.find((a) => a.id === 'google').recorded], [true, true],
        'a Test begun before the check is older: the check\'s pass is kept');
    assert.equal(fresh.not_recorded, undefined);
    assert.deepEqual(await googleRows(), [['google.client_id', 'connected', true], ['google.client_secret', 'connected', true]], 'not the old failure');

    srv.close();
    console.log('setup sign-in check: the newest answer is the row\'s, and it is about the id and secret together: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
