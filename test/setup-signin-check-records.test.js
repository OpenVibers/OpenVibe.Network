'use strict';
// Setup's "Check all now" keeps each app's answer as that app's last test (plan new 31): after the press, Google's key
// rows go from Not tested to Not working (a disabled app) or Connected (fixed), exactly as if Test had been pressed on them. Once per
// check, however many presses share it; tied to the value it tried; nothing kept when the settings moved while it
// checked, when the stored keys could not be read, when a row could not be saved (an app's rows: all or none), or when
// the check itself broke.
// Recorded provider answers only: no network.
//   node --import ./test/helpers/pg-preload.mjs test/setup-signin-check-records.test.js
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const { getDb } = require('../server/db/database');
const configNs = require('../server/auth/providers/config');
const ownerConfig = require('../server/auth/providers/owner-config');
const { testProvider } = require('../server/auth/providers/internal');
const watchLib = require('../server/auth/providers/watch');
const { createSetupRoutes } = require('../server/admin/setup');

(async () => {
    const quiet = console.log; console.log = () => {};
    const hush = async (fn) => { console.log = () => {}; try { return await fn(); } finally { console.log = quiet; } };
    const db = getDb();
    process.env.OV_CONFIG_KEKS = `k1:${crypto.randomBytes(32).toString('base64')}`;
    process.env.OV_CONFIG_KEK_CURRENT = 'k1';
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    process.env.OWNER_SUBJECT = OWNER;
    await db.prepare("INSERT INTO users (id, username, password_hash, role, subject_id) VALUES (1, 'boss', 'x', 'admin', ?)").run(OWNER);

    const BASE = 'https://openvibe.network';
    const store = await configNs.forDb(db, BASE);
    const actor = { type: 'service', id: 'network' };
    await store.apply({ 'google.client_id': 'google-client-idsentinel' }, { merge: true, actor, reason: 'test' });
    await store.setSecret('google.client_secret', 'google-secret-sentinel', { actor, reason: 'test' });
    console.log = quiet;

    // Google, recorded: a disabled app answers 401 disabled_client; the fixed secret's made-up code is refused, as it
    // should be. `tokenGate` holds Google's token answer back.
    const calls = [];
    let tokenGate = null;
    let googleOff = false;   // the app was switched off in Google's console (no key changed here)
    const fakeFetch = async (url, init = {}) => {
        const href = String(url);
        calls.push(href);
        if (href === 'https://accounts.google.com/.well-known/openid-configuration') return new Response(JSON.stringify({ issuer: 'https://accounts.google.com', token_endpoint: 'https://oauth2.googleapis.com/token' }), { status: 200 });
        if (href === 'https://oauth2.googleapis.com/token') {
            if (tokenGate) await tokenGate.wait;
            if (!googleOff && new URLSearchParams(String(init.body || '')).get('client_secret') === 'google-secret-fixed') {
                return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Malformed auth code.' }), { status: 400 });
            }
            return new Response(JSON.stringify({ error: 'disabled_client', error_description: 'The OAuth client was disabled.' }), { status: 401 });
        }
        if (href === 'https://steamcommunity.com/openid/login') return new Response('ok', { status: 200 });
        throw new Error(`no recorded answer for ${href}`);
    };
    let breakGoogle = false;   // the check itself throws for Google (not a provider's answer)
    let lateGoogle = false;   // Google's Test takes a place in line older than one already recorded (main's #1604 ticket)
    const signinTest = async (o) => {
        if (breakGoogle && o.providerId === 'google') throw new Error('boom');
        return testProvider({ ...o, fetch: fakeFetch, ...(lateGoogle && o.providerId === 'google' ? { ticket: 1 } : {}) });
    };

    const app = express();
    app.locals.db = db;
    app.locals.config = { baseUrl: BASE };
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 1, username: 'boss', role: 'admin', subject_id: OWNER }; next(); });
    app.use('/api/admin/setup', createSetupRoutes({ db, baseUrl: BASE, signinFetch: fakeFetch, signinTest, services: ['network'] }));
    const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const root = `http://127.0.0.1:${srv.address().port}/api/admin/setup`;
    const press = async () => { const res = await fetch(`${root}/sign-in-check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); assert.equal(res.status, 200); return JSON.parse(await res.text()); };
    const rows = async () => { const res = await fetch(root); const b = JSON.parse(await res.text()); assert.equal(res.status, 200); return b.rows; };
    const googleRows = async () => (await rows()).filter((r) => r.key === 'google.client_id' || r.key === 'google.client_secret')
        .map((r) => [r.key, r.state, r.last_test && r.last_test.passed, r.last_test && r.last_test.message]);
    const testRows = async () => Number((await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'ai_config_test'").get()).n);
    const hold = () => { let open; const wait = new Promise((resolve) => { open = resolve; }); return { wait, open }; };
    const tokenRequests = () => calls.filter((u) => u === 'https://oauth2.googleapis.com/token').length;
    const until = async (fn, what) => {
        for (let i = 0; !fn(); i += 1) {
            if (i > 500000) throw new assert.AssertionError({ message: `never happened: ${what}` });
            await new Promise((resolve) => setImmediate(resolve));
        }
    };

    // ── Before any press: set, not tested yet, so Not tested (main's #1619: saved is not proof it works) ──
    assert.deepEqual(await googleRows(), [['google.client_id', 'untested', null, null], ['google.client_secret', 'untested', null, null]]);

    // ── Google's app is disabled: one press, and both of Google's key rows say Not working with Google's answer ──
    let body = await press();
    const google = body.apps.find((a) => a.id === 'google');
    assert.deepEqual([google.ok, google.recorded], [false, true]);
    assert.equal(body.not_recorded, undefined);
    assert.equal(body.apps.find((a) => a.id === 'steam').recorded, false, 'Steam has no key set here: no row to update');
    // main's #1604: a switched-off app is named as such, not as wrong keys.
    const refused = "Google says this app is switched off (disabled_client). Google is hidden from the sign-in page until a Test passes: turn the app back on in Google's developer console, then press Test again.";
    assert.deepEqual(await googleRows(), [['google.client_id', 'not_working', false, refused], ['google.client_secret', 'not_working', false, refused]]);
    assert.equal(await testRows(), 2, 'one test row per key of the app');
    const kept = await db.prepare("SELECT details FROM audit_log WHERE action = 'ai_config_test'").all();
    assert.ok(kept.every((r) => !r.details.includes('sentinel')), 'the test rows hold no id or secret');
    assert.ok(kept.every((r) => /^[0-9a-f]{32}$/.test(JSON.parse(r.details).tried)), 'each says what it tried, as a digest');
    // Test's own row shape since #1619: the outcome by Test's rule, when the app's check began, and the revision tried.
    for (const r of kept) {
        const d = JSON.parse(r.details);
        assert.deepEqual([d.passed, d.outcome, d.revision], [false, 'failed', store.revision()], 'a refusal is a failed outcome, of the revision it tried');
        assert.ok(Date.parse(d.started_at) <= Date.parse(d.tested_at), 'started_at is when the app\'s check began');
    }

    // ── Main's #1777 meets this: the sign-in key watch opened Google's alert (two failed runs while it was disabled);
    //    the press that finds it fixed both keeps its answer as the rows' last test and closes that alert ──
    const notified = [];
    const watch = watchLib.createWatch({ db, baseUrl: BASE, fetch: fakeFetch, notify: async (uid, x) => { notified.push(uid, x); return { id: `n${notified.length}` }; },
        env: { OWNER_SUBJECT: OWNER, OPERATOR_ALERT_SUBJECTS: '' } });
    await hush(() => watch.run());
    await hush(() => watch.run());
    const alertState = async () => ((await db.prepare("SELECT state FROM operator_alerts WHERE source = 'signin-watch' AND fingerprint = 'signin:google'").get()) || {}).state;
    assert.equal(await alertState(), 'firing', 'the watch opened Google\'s alert');
    const rowsBeforeFix = await testRows();

    // ── The test belongs to the value it tried: a new secret is not judged by the old one's failure ──
    await hush(() => store.setSecret('google.client_secret', 'google-secret-fixed', { actor, reason: 'test' }));
    const after = await googleRows();
    assert.deepEqual(after.find((r) => r[0] === 'google.client_secret'), ['google.client_secret', 'untested', null, null]);
    assert.deepEqual(after.find((r) => r[0] === 'google.client_id'), ['google.client_id', 'untested', null, null], 'the failure was about the old secret too');

    // ── Fixed: the press makes both rows Connected with a passed test ──
    body = await press();
    assert.deepEqual(body.apps.find((a) => a.id === 'google').recorded, true);
    assert.equal(body.apps.find((a) => a.id === 'google').alert_closed, true, 'the press that finds Google fixed closes its alert');
    assert.equal(body.not_recorded, undefined);
    assert.equal(body.alerts_not_closed, undefined);
    assert.equal(await alertState(), 'resolved');
    assert.equal(await testRows(), rowsBeforeFix + 2, 'the same press kept one row per key');
    const fixedPress = JSON.parse((await db.prepare("SELECT details FROM audit_log WHERE action = 'setup_signin_check' ORDER BY id DESC LIMIT 1").get()).details);
    assert.deepEqual(fixedPress.closed, ['google'], 'the audit names the close');
    const accepted = 'Google accepted the client id and secret (a test code was refused, as it should be).';
    assert.deepEqual(await googleRows(), [['google.client_id', 'connected', true, accepted], ['google.client_secret', 'connected', true, accepted]]);
    const pass = JSON.parse((await db.prepare("SELECT details FROM audit_log WHERE action = 'ai_config_test' ORDER BY id DESC LIMIT 1").get()).details);
    assert.deepEqual([pass.passed, pass.outcome], [true, 'passed']);

    // ── Two presses at once share one check, and it is kept once ──
    let n = await testRows();
    calls.length = 0;
    tokenGate = hold();
    let p1 = press();
    await until(() => tokenRequests() === 1, 'the first press asks Google');
    let p2 = press();
    await new Promise((resolve) => setTimeout(resolve, 50));
    tokenGate.open(); tokenGate = null;
    const both = await Promise.all([p1, p2]);
    assert.equal(tokenRequests(), 1);
    assert.ok(both.every((b) => b.apps.find((a) => a.id === 'google').recorded));
    assert.equal(await testRows(), n + 2, 'two presses, one check, one row per key');

    // ── Changed while it waited: an app switched during the check keeps nothing; the page is told ──
    await hush(() => store.setSecret('google.client_secret', 'google-secret-sentinel', { actor, reason: 'test' }));
    n = await testRows();
    calls.length = 0;
    tokenGate = hold();
    p1 = press();
    await until(() => tokenRequests() === 1, 'the press asks Google');
    await hush(() => store.apply({ 'steam.enabled': false }, { merge: true, actor, reason: 'test' }));
    tokenGate.open(); tokenGate = null;
    body = await p1;
    assert.equal(body.apps.find((a) => a.id === 'google').ok, false);
    assert.equal(body.apps.find((a) => a.id === 'google').recorded, false);
    assert.equal(body.not_recorded, 'the sign-in settings changed while it checked');
    assert.equal(await testRows(), n, 'an answer about settings that moved is not kept');

    // ── The stored keys could not be read: nothing kept (a test tied to no value would judge every later key) ──
    const realLocal = ownerConfig.local;
    ownerConfig.local = async (a, q, p, o) => (/\/internal\/config\/network\.signin$/.test(p) && (!o || !o.method || o.method === 'GET') ? { status: 500, answer: { error: 'down' } } : realLocal(a, q, p, o));
    body = await press();
    ownerConfig.local = realLocal;
    assert.equal(body.apps.find((a) => a.id === 'google').recorded, false);
    assert.equal(body.not_recorded, 'the stored keys could not be read');
    assert.equal(await testRows(), n);

    // ── A row that could not be saved is not said to be saved ──
    const realPrepare = db.prepare;
    db.prepare = function (sql) {
        const st = realPrepare.call(this, sql);
        if (!/INSERT INTO audit_log/.test(sql)) return st;
        return { ...st, run: async (...args) => { if (args[1] === 'ai_config_test') throw new Error('disk full'); return st.run.apply(st, args); } };
    };
    body = await press();
    db.prepare = realPrepare;
    assert.equal(body.apps.find((a) => a.id === 'google').recorded, false);
    assert.equal(body.not_recorded, 'a row could not be saved');

    // ── The check itself broke for Google (no provider answer): not kept as a failed test ──
    breakGoogle = true;
    body = await press();
    breakGoogle = false;
    const broke = body.apps.find((a) => a.id === 'google');
    assert.deepEqual([broke.ok, broke.recorded, 'unchecked' in broke], [false, false, false]);
    assert.equal(await testRows(), n, 'nothing kept by the three cases above');
    // The secret set now is the first one again: its last real test is the first press's refusal, of this very value.
    assert.deepEqual(await googleRows(), [['google.client_id', 'not_working', false, refused], ['google.client_secret', 'not_working', false, refused]], 'the rows keep their last real test');

    // ── An answer that confirmed nothing (testProvider's `unknown`: a newer Test is already recorded) is neither a pass
    //    nor a failure, as with Test on a row: kept as unverified, the rows keep their last real answer ──
    await hush(() => store.setSecret('google.client_secret', 'google-secret-fixed', { actor, reason: 'test' }));
    assert.deepEqual(await googleRows(), [['google.client_id', 'connected', true, accepted], ['google.client_secret', 'connected', true, accepted]]);
    lateGoogle = true;
    body = await press();
    lateGoogle = false;
    const unsure = body.apps.find((a) => a.id === 'google');
    assert.deepEqual([unsure.ok, unsure.unknown, unsure.recorded], [false, true, true]);
    assert.match(unsure.message, /^Unknown: a newer Test of these settings is already recorded/);
    const unsureRow = JSON.parse((await db.prepare("SELECT details FROM audit_log WHERE action = 'ai_config_test' ORDER BY id DESC LIMIT 1").get()).details);
    assert.deepEqual([unsureRow.outcome, unsureRow.passed, unsureRow.unknown], ['unverified', false, true]);
    const pressRow = JSON.parse((await db.prepare("SELECT details FROM audit_log WHERE action = 'setup_signin_check' ORDER BY id DESC LIMIT 1").get()).details);
    assert.equal(pressRow.failing.includes('google'), false, 'an unknown answer is not audited as failing');
    assert.deepEqual((await googleRows()).map((r) => r.slice(0, 3)), [['google.client_id', 'connected', true], ['google.client_secret', 'connected', true]],
        'an unknown answer does not turn a passed row Not working');

    // ── Only the second of Google's two rows cannot be saved: neither is (one transaction), so the rows never say
    //    Connected and Not working for the same check, and the press says nothing was kept ──
    n = await testRows();
    googleOff = true;
    let inserts = 0;
    db.prepare = function (sql) {
        const st = realPrepare.call(this, sql);
        if (!/INSERT INTO audit_log/.test(sql)) return st;
        return { ...st, run: async (...args) => { if (args[1] === 'ai_config_test' && ++inserts === 2) throw new Error('disk full'); return st.run.apply(st, args); } };
    };
    try { body = await press(); } finally { db.prepare = realPrepare; googleOff = false; }
    assert.equal(inserts, 2, 'the first row was written before the second failed');
    assert.deepEqual([body.apps.find((a) => a.id === 'google').ok, body.apps.find((a) => a.id === 'google').recorded], [false, false]);
    assert.equal(body.not_recorded, 'a row could not be saved');
    assert.equal(await testRows(), n, 'the first row is rolled back with the second');
    assert.deepEqual((await googleRows()).map((r) => r.slice(0, 3)), [['google.client_id', 'connected', true], ['google.client_secret', 'connected', true]],
        'both rows keep the same last test');
    srv.close();

    // ── The page: rows are read again after a press that kept something, and it says when nothing was kept ──
    const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
    const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
    const ctx = {
        esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
        timeAgo: () => '5m ago', currentUser: null, console, document: { addEventListener() {} }, location: { hash: '' },
    };
    vm.createContext(ctx);
    vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js') + '\n;globalThis.__s = { setupSigninResultsHtml };', ctx);
    const line = ctx.__s.setupSigninResultsHtml({ master_on: true, not_recorded: 'the sign-in settings changed while it checked', apps: [{ id: 'google', name: 'Google', ok: false, recorded: false, message: 'x' }] });
    assert.match(line, /The rows below still show the last test before this one: the sign-in settings changed while it checked\. Press Check all now again\./);
    assert.doesNotMatch(ctx.__s.setupSigninResultsHtml({ master_on: true, apps: [{ id: 'google', name: 'Google', ok: true, recorded: true, message: 'x' }] }), /still show/);
    let reloads = 0;
    ctx.loadSetup = () => { reloads += 1; };
    ctx.document.querySelector = () => ({ className: '', textContent: '', innerHTML: '', hidden: true });
    for (const [answer, want] of [[{ master_on: true, apps: [{ id: 'google', name: 'Google', ok: true, recorded: true, message: 'x' }] }, 1],
        [{ master_on: true, not_recorded: 'x', apps: [{ id: 'google', name: 'Google', ok: true, recorded: false, message: 'x' }] }, 1]]) {
        ctx.api = async () => answer;
        await ctx.setupSigninCheck({ disabled: false, innerHTML: '' });
        assert.equal(reloads, want, 'the rows are read again only when a test was kept');
    }

    console.log('setup sign-in check: each app\'s answer is its last test, once, tied to its keys: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
