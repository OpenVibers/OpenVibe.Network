'use strict';
// Setup's "Check all now" under Sign-in apps (plan new 31): the owner runs the sign-in key watch's check right away
// (POST /api/admin/setup/sign-in-check) and sees each switched-on app's answer. A disabled Google app shows as Not
// working with what Google said; an answer that confirms nothing is Not known, neither; a switched-off app is not asked;
// nobody but the owner may run it; no key comes back.
// Recorded provider answers only: no network.
//   node --import ./test/helpers/pg-preload.mjs test/setup-signin-check.test.js
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const { getDb } = require('../server/db/database');
const configNs = require('../server/auth/providers/config');
const { createSetupRoutes } = require('../server/admin/setup');
const { checkAll } = require('../server/auth/providers/watch');

(async () => {
    const quiet = console.log; console.log = () => {};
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

    // Google, recorded: discovery, then the token service. A disabled app answers 401 disabled_client.
    // A fixed app's secret ('google-secret-fixed') is accepted: the made-up code is refused, as it should be.
    // `tokenGate` holds Google's token answer back (a slow provider); `discovery` is what the discovery URL answers.
    const calls = [];
    let tokenGate = null;
    let discovery = () => new Response(JSON.stringify({ issuer: 'https://accounts.google.com', token_endpoint: 'https://oauth2.googleapis.com/token' }), { status: 200 });
    const fakeFetch = async (url, init = {}) => {
        const href = String(url);
        calls.push(href);
        if (href === 'https://accounts.google.com/.well-known/openid-configuration') return discovery();
        if (href === 'https://oauth2.googleapis.com/token') {
            if (tokenGate) await tokenGate.wait;
            if (new URLSearchParams(String(init.body || '')).get('client_secret') === 'google-secret-fixed') {
                return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Malformed auth code.' }), { status: 400 });
            }
            return new Response(JSON.stringify({ error: 'disabled_client', error_description: 'The OAuth client was disabled.' }), { status: 401 });
        }
        if (href === 'https://steamcommunity.com/openid/login') return new Response('ok', { status: 200 });
        throw new Error(`no recorded answer for ${href}`);
    };

    // The admin router's place for it: /api/admin/setup, signed in as `who`.
    let who = { id: 1, username: 'boss', role: 'admin', subject_id: OWNER };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = who; next(); });
    app.use('/api/admin/setup', createSetupRoutes({ db, baseUrl: BASE, signinFetch: fakeFetch, services: [] }));
    const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const url = `http://127.0.0.1:${srv.address().port}/api/admin/setup/sign-in-check`;
    const press = async () => { const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); return { status: res.status, text: await res.text() }; };

    // ── The owner presses Check all now: each switched-on app's answer, Google's disabled app named as failing ──
    let r = await press();
    assert.equal(r.status, 200);
    let body = JSON.parse(r.text);
    assert.equal(body.master_on, true);
    assert.deepEqual(body.apps.map((a) => [a.id, a.name, a.ok]), [['google', 'Google', false], ['steam', 'Steam', true]], 'only the apps that are on, in the login page\'s order');
    assert.match(body.apps[0].message, /Google says this app is switched off \(disabled_client\)/, 'it says what Google answered');
    assert.equal(body.apps[0].unknown, undefined, 'a confirmed answer is not unknown');
    assert.ok(calls.includes('https://oauth2.googleapis.com/token'), 'the same key check as Test: a token request');
    assert.ok(!r.text.includes('sentinel'), 'no client id or secret in the answer');
    const audit = await db.prepare("SELECT details FROM audit_log WHERE action = 'setup_signin_check'").all();
    assert.equal(audit.length, 1, 'the press is in the audit log');
    assert.deepEqual(JSON.parse(audit[0].details), { checked: 2, failing: ['google'], unknown: [], closed: [] });
    const alerts = await db.prepare("SELECT COUNT(*) AS n FROM operator_alerts WHERE source = 'signin-watch'").get();
    assert.equal(Number(alerts.n), 0, 'no alert is opened');
    assert.equal(store.get()['google.enabled'] === false, false, 'and no switch changes');
    // Each Test is recorded like Setup's (main's rule, health.js): the confirmed "off" hides Google's button.
    const health = await db.prepare("SELECT reason FROM signin_provider_health WHERE provider = 'google'").get();
    assert.equal(health && health.reason, 'disabled_client', 'the check is recorded like Setup\'s Test');

    // ── A slow check, and the key fixed while it waits: a press made after the save is about the stored key ──
    const hold = () => { let open; const wait = new Promise((resolve) => { open = resolve; }); return { wait, open }; };
    const tokenRequests = () => calls.filter((u) => u === 'https://oauth2.googleapis.com/token').length;
    // Waits a bounded number of event-loop turns (no clock): a press that never gets there fails instead of hanging.
    const until = async (fn, what) => {
        for (let i = 0; !fn(); i += 1) {
            if (i > 500000) throw new assert.AssertionError({ message: `never happened: ${what}` });
            await new Promise((resolve) => setImmediate(resolve));
        }
    };
    // The owner fixes Google's secret while a check of the old one waits on Google, then presses again.
    calls.length = 0;
    tokenGate = hold();
    let p1 = press();
    await until(() => tokenRequests() === 1, 'the first press asks Google');
    console.log = () => {};
    await store.setSecret('google.client_secret', 'google-secret-fixed', { actor, reason: 'test' });
    console.log = quiet;
    let p2 = press();
    await until(() => tokenRequests() === 2, 'a press after the key was saved asks Google again with the stored key');
    tokenGate.open(); tokenGate = null;
    let [a1, a2] = (await Promise.all([p1, p2])).map((x) => JSON.parse(x.text));
    assert.equal(a1.apps[0].ok, false, 'the press before the save is not a pass');
    assert.equal(a1.apps[0].unknown, true, 'its answer is about a secret no longer stored: unknown, not a failure');
    assert.match(a1.apps[0].message, /^Unknown: Google's settings changed while this Test ran/);
    assert.equal(a2.apps[0].ok, true, 'the press after the save checks the secret stored now, not the earlier answer');
    assert.match(a2.apps[0].message, /Google accepted the client id and secret/);

    // Two presses on the same settings share one check: one token request, the same answer. (The route decides to
    // share or start right after it reads the store's revision, so counting the reads says the second press decided.)
    const realRevision = store.revision;
    let revisionReads = 0;
    store.revision = (...a) => { revisionReads += 1; return realRevision.apply(store, a); };
    calls.length = 0;
    tokenGate = hold();
    p1 = press();
    await until(() => tokenRequests() === 1, 'the first press asks Google');
    const readsBefore = revisionReads;
    p2 = press();
    await until(() => revisionReads === readsBefore + 1, 'the second press reads the settings revision');
    tokenGate.open(); tokenGate = null;
    [a1, a2] = (await Promise.all([p1, p2])).map((x) => JSON.parse(x.text));
    assert.equal(tokenRequests(), 1, 'two presses at once on the same settings: one check');
    assert.deepEqual(a2.apps, a1.apps);
    store.revision = realRevision;

    // ── Google's discovery answers 200 but not its document: the keys were not checked, so it is not working ──
    for (const answer of [() => new Response('<html>Service unavailable</html>', { status: 200 }), () => new Response(JSON.stringify({ issuer: 'https://accounts.google.com' }), { status: 200 })]) {
        discovery = answer;
        body = JSON.parse((await press()).text);
        assert.equal(body.apps[0].id, 'google');
        assert.equal(body.apps[0].ok, false, 'a discovery answer with no token endpoint is not "Works"');
        assert.match(body.apps[0].message, /Google's discovery document named no token endpoint, so the keys could not be checked/);
    }
    discovery = () => new Response(JSON.stringify({ issuer: 'https://accounts.google.com', token_endpoint: 'https://oauth2.googleapis.com/token' }), { status: 200 });

    // ── An unknown answer (testProvider `unknown`: a newer Test recorded, settings changed, not saved) is neither ──
    const unknownTest = async ({ providerId }) => (providerId === 'google'
        ? { ok: false, unknown: true, message: 'Unknown: a newer Test of these settings is already recorded, so this older answer was not.' }
        : { ok: true, message: 'Steam answered.' });
    const viaCheck = await checkAll({ db, baseUrl: BASE, test: unknownTest });
    assert.deepEqual(viaCheck.results.map((a) => [a.id, a.ok, a.unknown]), [['google', false, true], ['steam', true, undefined]], 'checkAll keeps unknown apart');
    const app2 = express();
    app2.use(express.json());
    app2.use((req, _res, next) => { req.user = who; next(); });
    app2.use('/api/admin/setup', createSetupRoutes({ db, baseUrl: BASE, signinTest: unknownTest, services: [] }));
    const srv2 = await new Promise((resolve) => { const s = app2.listen(0, '127.0.0.1', () => resolve(s)); });
    const res2 = await fetch(`http://127.0.0.1:${srv2.address().port}/api/admin/setup/sign-in-check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    body = await res2.json();
    srv2.close();
    assert.deepEqual(body.apps.map((a) => [a.id, a.ok, a.unknown]), [['google', false, true], ['steam', true, undefined]]);
    const lastAudit = await db.prepare("SELECT details FROM audit_log WHERE action = 'setup_signin_check' ORDER BY id DESC LIMIT 1").get();
    assert.deepEqual(JSON.parse(lastAudit.details), { checked: 2, failing: [], unknown: ['google'], closed: [] }, 'an unknown answer is not audited as failing');

    // ── Google switched off: not asked ──
    console.log = () => {};
    await store.apply({ 'google.enabled': false }, { merge: true, actor, reason: 'test' });
    console.log = quiet;
    calls.length = 0;
    body = JSON.parse((await press()).text);
    assert.deepEqual(body.apps.map((a) => a.id), ['steam']);
    assert.equal(calls.filter((u) => /google/.test(u)).length, 0, 'a switched-off app is not asked');

    // ── The switch for all of them off: nothing is asked ──
    console.log = () => {};
    await store.apply({ signin_switch: false }, { merge: true, actor, reason: 'test' });
    console.log = quiet;
    calls.length = 0;
    body = JSON.parse((await press()).text);
    assert.equal(body.master_on, false);
    assert.deepEqual(body.apps, []);
    assert.equal(calls.length, 0);

    // ── Owner only: an admin who is not the owner, or nobody, gets 403 and nothing is asked ──
    for (const u of [{ id: 2, username: 'mod', role: 'admin', subject_id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB' }, null]) {
        who = u;
        r = await press();
        assert.equal(r.status, 403);
    }
    assert.equal(calls.length, 0);
    srv.close();

    // ── The page: the button sits under Sign-in apps only, and each app's answer is a line ──
    const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
    const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
    const ctx = {
        esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
        timeAgo: () => '5m ago', currentUser: null, console, document: { addEventListener() {} }, location: { hash: '' },
    };
    vm.createContext(ctx);
    vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js')
        + '\n;globalThis.__s = { setupSigninCheckHtml, setupSigninResultsHtml, SETUP };', ctx);
    const S = ctx.__s;
    assert.match(S.setupSigninCheckHtml(), /data-act="signin-check"[^>]*>.*Check all now<\/button>/);
    const setup = read('setup.js');
    assert.match(setup, /g\.id === 'sign-in-apps' \? setupSigninCheckHtml\(\) : ''/, 'only under Sign-in apps');
    assert.match(setup, /if \(button\.dataset\.act === 'signin-check'\) return setupSigninCheck\(button\);/);
    const html = S.setupSigninResultsHtml({ master_on: true, apps: [
        { id: 'google', name: 'Google', ok: false, message: 'Google refused the client id or secret (disabled_client).' },
        { id: 'steam', name: '<Steam>', ok: true, message: 'Steam\'s OpenID endpoint answered HTTP 200.' },
    ] });
    assert.match(html, /Checked 2 apps: 1 not working\./);
    assert.match(html, /<strong>Google<\/strong> <span class="setup-state is-bad">Not working<\/span> <span>Google refused the client id or secret \(disabled_client\)\.<\/span>/);
    assert.match(html, /&lt;Steam&gt;<\/strong> <span class="setup-state is-ok">Works<\/span>/, 'names are escaped');
    assert.match(S.setupSigninResultsHtml({ master_on: true, apps: [{ id: 'steam', name: 'Steam', ok: true, message: 'ok' }] }), /Checked 1 app: all working\./);
    const withUnknown = S.setupSigninResultsHtml({ master_on: true, apps: [
        { id: 'google', name: 'Google', ok: false, unknown: true, message: 'Unknown: Google\'s settings changed while this Test ran.' },
        { id: 'discord', name: 'Discord', ok: false, message: 'Discord refused the client id or secret (invalid_client).' },
        { id: 'steam', name: 'Steam', ok: true, message: 'ok' },
    ] });
    assert.match(withUnknown, /Checked 3 apps: 1 not working, 1 not known\./, 'an unknown answer is counted apart');
    assert.match(withUnknown, /<strong>Google<\/strong> <span class="setup-state is-warn">Not known<\/span>/, 'unknown is neither Works nor Not working');
    assert.match(withUnknown, /<strong>Discord<\/strong> <span class="setup-state is-bad">Not working<\/span>/);
    assert.match(S.setupSigninResultsHtml({ master_on: true, apps: [{ id: 'google', name: 'Google', ok: false, unknown: true, message: 'x' }] }), /Checked 1 app: 1 not known\./);
    assert.match(S.setupSigninResultsHtml({ master_on: false, apps: [] }), /all switched off, so none was checked/);
    assert.match(S.setupSigninResultsHtml({ master_on: true, apps: [] }), /No sign-in app is switched on yet/);
    // The last answer stays when the rows are drawn again.
    S.SETUP.signinCheck = { master_on: true, apps: [{ id: 'google', name: 'Google', ok: false, message: 'x' }] };
    assert.match(S.setupSigninCheckHtml(), /data-signin-results role="status">.*Not working/);

    // Two presses, the rows drawn again between them (a key saved), the earlier answering last: only the later
    // press's answer is drawn and kept, in the box on screen now.
    S.SETUP.signinCheck = null;
    const pending = [];
    ctx.api = () => new Promise((resolve) => { pending.push(resolve); });
    const newBox = () => ({ className: '', textContent: '', innerHTML: '', hidden: true });
    let onScreen = newBox();
    ctx.document.querySelector = (sel) => (sel === '[data-signin-results]' ? onScreen : null);
    const btn = () => ({ disabled: false, innerHTML: '' });
    const first = ctx.setupSigninCheck(btn());
    onScreen = newBox();
    const second = ctx.setupSigninCheck(btn());
    const fixedAnswer = { master_on: true, apps: [{ id: 'google', name: 'Google', ok: true, message: 'Google accepted the client id and secret.' }] };
    const oldAnswer = { master_on: true, apps: [{ id: 'google', name: 'Google', ok: false, message: 'Google refused the client id or secret (disabled_client).' }] };
    pending[1](fixedAnswer);
    await second;
    pending[0](oldAnswer);
    await first;
    assert.equal(S.SETUP.signinCheck, fixedAnswer, 'a late answer to an earlier press does not replace the later one');
    assert.match(onScreen.innerHTML, /Works/);
    assert.doesNotMatch(onScreen.innerHTML, /Not working/);

    console.log('setup sign-in check: Check all now shows each app\'s answer, unknown apart, owner only: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
