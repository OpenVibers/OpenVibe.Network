'use strict';
// Setup's "Check all now" under Sign-in apps (plan new 31): the owner runs the sign-in key watch's check right away
// (POST /api/admin/setup/sign-in-check) and sees each switched-on app's answer. A disabled Google app shows as Not
// working with what Google said; a switched-off app is not asked; nobody but the owner may run it; no key comes back.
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
    const calls = [];
    const fakeFetch = async (url) => {
        const href = String(url);
        calls.push(href);
        if (href === 'https://accounts.google.com/.well-known/openid-configuration') {
            return new Response(JSON.stringify({ issuer: 'https://accounts.google.com', token_endpoint: 'https://oauth2.googleapis.com/token' }), { status: 200 });
        }
        if (href === 'https://oauth2.googleapis.com/token') {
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
    assert.match(body.apps[0].message, /Google refused the client id or secret \(disabled_client\)/, 'it says what Google answered');
    assert.ok(calls.includes('https://oauth2.googleapis.com/token'), 'the same key check as Test: a token request');
    assert.ok(!r.text.includes('sentinel'), 'no client id or secret in the answer');
    const audit = await db.prepare("SELECT details FROM audit_log WHERE action = 'setup_signin_check'").all();
    assert.equal(audit.length, 1, 'the press is in the audit log');
    assert.deepEqual(JSON.parse(audit[0].details), { checked: 2, failing: ['google'] });
    const alerts = await db.prepare("SELECT COUNT(*) AS n FROM operator_alerts WHERE source = 'signin-watch'").get();
    assert.equal(Number(alerts.n), 0, 'it only reads: no alert is opened');
    assert.equal(store.get()['google.enabled'] === false, false, 'and no switch changes');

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
    assert.match(S.setupSigninResultsHtml({ master_on: false, apps: [] }), /all switched off, so none was checked/);
    assert.match(S.setupSigninResultsHtml({ master_on: true, apps: [] }), /No sign-in app is switched on yet/);
    // The last answer stays when the rows are drawn again.
    S.SETUP.signinCheck = { master_on: true, apps: [{ id: 'google', name: 'Google', ok: false, message: 'x' }] };
    assert.match(S.setupSigninCheckHtml(), /data-signin-results role="status">.*Not working/);

    console.log('setup sign-in check: Check all now shows each app\'s answer, owner only, reads only: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
