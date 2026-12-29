'use strict';
// Setup's "Check all now" closes the sign-in key watch's open alert for an app it finds working (plan new 31), at once
// instead of at the watch's next run, and the notification turns to Resolved. It does not close one when a key was
// saved while the check waited, or when a watch run reported the app failing after the check began; a failed close is
// said, never shown as closed; and after such a close the watch needs two failed runs again. Recorded provider answers
// only: no network.
//   node --import ./test/helpers/pg-preload.mjs test/setup-signin-check-closes-alert.test.js
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const { getDb } = require('../server/db/database');
const configNs = require('../server/auth/providers/config');
const watchLib = require('../server/auth/providers/watch');
const alertsLib = require('../server/operator/alerts');
const { createSetupRoutes } = require('../server/admin/setup');

(async () => {
    const quiet = console.log; console.log = () => {};
    const db = getDb();
    process.env.OV_CONFIG_KEKS = `k1:${crypto.randomBytes(32).toString('base64')}`;
    process.env.OV_CONFIG_KEK_CURRENT = 'k1';
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    const env = { OWNER_SUBJECT: OWNER, OPERATOR_ALERT_SUBJECTS: '' };
    process.env.OWNER_SUBJECT = OWNER;
    await db.prepare("INSERT INTO users (id, username, password_hash, role, subject_id) VALUES (1, 'boss', 'x', 'admin', ?)").run(OWNER);

    const BASE = 'https://openvibe.network';
    const store = await configNs.forDb(db, BASE);
    const actor = { type: 'service', id: 'network' };
    const setSecret = async (v) => { console.log = () => {}; await store.setSecret('google.client_secret', v, { actor, reason: 'test' }); console.log = quiet; };
    await store.apply({ 'google.client_id': 'google-client-idsentinel' }, { merge: true, actor, reason: 'test' });
    await store.setSecret('google.client_secret', 'google-secret-broken', { actor, reason: 'test' });
    console.log = quiet;

    // Google, recorded. 'google-secret-fixed' is taken (the made-up code is refused, as it should be); any other secret
    // answers disabled_client. `gate` holds Google's token answer back (a slow provider).
    const calls = [];
    let gate = null;
    const google = async (url, init = {}) => {
        const href = String(url);
        calls.push(href);
        if (href === 'https://accounts.google.com/.well-known/openid-configuration') {
            return new Response(JSON.stringify({ issuer: 'https://accounts.google.com', token_endpoint: 'https://oauth2.googleapis.com/token' }), { status: 200 });
        }
        if (href === 'https://oauth2.googleapis.com/token') {
            if (gate) await gate.wait;
            if (new URLSearchParams(String(init.body || '')).get('client_secret') === 'google-secret-fixed') {
                return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Malformed auth code.' }), { status: 400 });
            }
            return new Response(JSON.stringify({ error: 'disabled_client', error_description: 'The OAuth client was disabled.' }), { status: 401 });
        }
        if (href === 'https://steamcommunity.com/openid/login') return new Response('ok', { status: 200 });
        throw new Error(`no recorded answer for ${href}`);
    };
    // The watch's own view of Google while a press waits: disabled, at once.
    const googleDown = async (url, init) => (String(url) === 'https://oauth2.googleapis.com/token'
        ? new Response(JSON.stringify({ error: 'disabled_client' }), { status: 401 }) : google(url, init));

    let clock = Date.parse('2026-12-24T10:00:00Z');
    const sent = [];
    const revised = [];
    const notify = async (uid, n) => { sent.push({ uid, ...n }); return { id: `n${sent.length}` }; };
    let reviseFails = false;
    const revise = async (uid, id, fields) => {
        if (reviseFails) throw new Error('notifications went away');
        revised.push({ uid, id, ...fields }); return true;
    };
    const watch = watchLib.createWatch({ db, baseUrl: BASE, fetch: google, notify, revise, env, now: () => clock });
    const otherWatch = watchLib.createWatch({ db, baseUrl: BASE, fetch: googleDown, notify, revise, env, now: () => clock });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: 1, username: 'boss', role: 'admin', subject_id: OWNER }; next(); });
    app.use('/api/admin/setup', createSetupRoutes({ db, baseUrl: BASE, signinFetch: google, signinRevise: revise, services: [], now: () => clock }));
    const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const url = `http://127.0.0.1:${srv.address().port}/api/admin/setup/sign-in-check`;
    const press = async () => JSON.parse(await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).text());
    const alertRow = () => db.prepare("SELECT state, resolved_at FROM operator_alerts WHERE source = 'signin-watch' AND fingerprint = 'signin:google'").get();
    const hold = () => { let open; const wait = new Promise((resolve) => { open = resolve; }); return { wait, open }; };
    const tokenRequests = () => calls.filter((u) => u === 'https://oauth2.googleapis.com/token').length;
    const until = async (fn, what) => {
        for (let i = 0; !fn(); i += 1) {
            if (i > 500000) throw new assert.AssertionError({ message: `never happened: ${what}` });
            await new Promise((resolve) => setImmediate(resolve));
        }
    };
    const openAlert = async (w = watch) => {
        for (let i = 0; i < 2; i += 1) { clock += 60 * 60 * 1000; await w.run(); }
        assert.equal((await alertRow()).state, 'firing', 'the watch opened the alert');
    };

    // ── The watch opened Google's alert (two failed runs) ──
    await openAlert();
    assert.equal(sent.length, 1);
    assert.match(sent[0].message, /Sign in with Google is failing/);
    const desc = await db.prepare("SELECT description FROM operator_alerts WHERE fingerprint = 'signin:google'").get();
    assert.match(desc.description, /press Check all now in Setup, Sign-in apps/, 'the alert names the button that closes it');

    // ── A press while Google is still broken: Not working, and the alert stays open ──
    clock += 60 * 1000;
    let body = await press();
    assert.deepEqual(body.apps.map((a) => [a.id, a.ok, a.alert_closed]), [['google', false, false], ['steam', true, false]]);
    assert.equal((await alertRow()).state, 'firing', 'a failing check never closes it');
    assert.equal(revised.length, 0);

    // ── The owner fixes the app and presses Check all now: Works, the alert closes now, the notification is Resolved ──
    await setSecret('google-secret-fixed');
    clock += 60 * 1000;
    body = await press();
    assert.deepEqual(body.apps.map((a) => [a.id, a.ok, a.alert_closed]), [['google', true, true], ['steam', true, false]]);
    let row = await alertRow();
    assert.equal(row.state, 'resolved', 'closed at once, not at the watch\'s next run');
    assert.equal(Number(row.resolved_at), clock);
    assert.equal(revised.length, 1, 'the notification is revised in place');
    assert.equal(revised[0].id, 'n1');
    assert.match(revised[0].title, /^Resolved: /);
    assert.equal(revised[0].is_read, 1);
    assert.equal(sent.length, 1, 'nothing new is sent');
    const audit = await db.prepare("SELECT details FROM audit_log WHERE action = 'setup_signin_check' ORDER BY id DESC LIMIT 1").get();
    assert.deepEqual(JSON.parse(audit.details).closed, ['google'], 'the audit row names the closed alert');

    // Pressed again: nothing left to close, nothing revised twice.
    clock += 60 * 1000;
    body = await press();
    assert.equal(body.apps[0].alert_closed, false);
    assert.equal(revised.length, 1);

    // ── After that close the watch starts counting again: one failed run is not enough to open it again ──
    await setSecret('google-secret-broken');
    clock += 60 * 60 * 1000;
    let w = await watch.run();
    assert.deepEqual(w.firing, [], 'one failed run after the close opens nothing');
    assert.equal((await alertRow()).state, 'resolved');
    clock += 60 * 60 * 1000;
    w = await watch.run();
    assert.deepEqual(w.firing, ['signin:google'], 'the second failed run opens it');

    // ── A key saved while the check waited: the pass is about the old key, so the alert stays open ──
    await setSecret('google-secret-fixed');
    clock += 60 * 1000;
    calls.length = 0;
    gate = hold();
    let p = press();
    await until(() => tokenRequests() === 1, 'the press asks Google');
    await setSecret('google-secret-broken');
    gate.open(); gate = null;
    body = await p;
    // Main's rule (#1604): a Test the settings changed under confirms nothing, so it is unknown, not a pass.
    assert.equal(body.apps[0].ok, false, 'the key changed while it ran, so it is no pass');
    assert.equal(body.apps[0].unknown, true, 'and no failure either: unknown');
    assert.equal(body.apps[0].alert_closed, false, 'so the alert is not closed');
    assert.equal((await alertRow()).state, 'firing');

    // ── A watch run reported Google failing after the check began: newer than the pass, so it stays open ──
    await setSecret('google-secret-fixed');
    clock += 60 * 1000;
    calls.length = 0;
    gate = hold();
    p = press();
    await until(() => tokenRequests() === 1, 'the press asks Google');
    clock += 1000;
    assert.deepEqual((await otherWatch.run()).firing, ['signin:google'], 'the other run saw it failing');
    gate.open(); gate = null;
    body = await p;
    // Main's order of Tests (#1604): the watch's Test began later and is recorded, so the press's older pass is unknown.
    assert.equal(body.apps[0].ok, false);
    assert.equal(body.apps[0].unknown, true);
    assert.match(body.apps[0].message, /^Unknown: a newer Test/);
    assert.equal(body.apps[0].alert_closed, false, 'a failure reported after the check began is not closed by it');
    assert.equal((await alertRow()).state, 'firing');

    // ── The close itself fails: the answer says so and never shows the alert as closed ──
    const realResolve = alertsLib.resolveNow;
    alertsLib.resolveNow = async () => { throw new Error('database went away'); };
    const warn = console.warn; console.warn = () => {};
    clock += 60 * 1000;
    body = await press();
    console.warn = warn;
    alertsLib.resolveNow = realResolve;
    assert.equal(body.apps[0].ok, true);
    assert.equal(body.apps[0].alert_closed, false);
    assert.equal(body.alerts_not_closed, true);
    assert.equal((await alertRow()).state, 'firing');
    // And the next press tries again.
    clock += 60 * 1000;
    body = await press();
    assert.equal(body.apps[0].alert_closed, true);
    assert.equal(body.alerts_not_closed, undefined);
    assert.equal((await alertRow()).state, 'resolved');

    // ── The close commits but what follows it fails (reading the row back, or revising its notification): the close is
    // undone with it, so the alert and its notification still say firing, the audit says nothing closed, and the next
    // press finishes both. Before, the row stayed resolved with its notification still firing, and no press fixed it. ──
    const lastAudit = async () => JSON.parse((await db.prepare("SELECT details FROM audit_log WHERE action = 'setup_signin_check' ORDER BY id DESC LIMIT 1").get()).details);
    const noticeIds = async () => JSON.parse((await db.prepare("SELECT notices FROM operator_alerts WHERE fingerprint = 'signin:google'").get()).notices || '[]').map(([, id]) => id);
    const realPrepare = db.prepare;
    for (const breaks of ['the read after the close', 'the notification revision']) {
        await openAlert(otherWatch);
        const ids = await noticeIds();
        assert.ok(ids.length, 'the open alert has its notification');
        const revisedAt = revised.length;
        if (breaks === 'the read after the close') {
            db.prepare = function (sql) {
                if (/^SELECT \* FROM operator_alerts WHERE source = \? AND fingerprint = \?$/.test(String(sql).trim())) return { get: async () => { throw new Error('connection reset'); } };
                return realPrepare.apply(this, arguments);
            };
        } else reviseFails = true;
        const warned = console.warn; console.warn = () => {};
        clock += 60 * 1000;
        body = await press();
        console.warn = warned;
        db.prepare = realPrepare; reviseFails = false;
        assert.equal(body.apps[0].ok, true, `${breaks}: the check passed`);
        assert.equal(body.apps[0].alert_closed, false, `${breaks}: not shown as closed`);
        assert.equal(body.alerts_not_closed, true, `${breaks}: the answer says the close failed`);
        assert.equal((await alertRow()).state, 'firing', `${breaks}: the close is undone, so a retry can finish it`);
        assert.equal(revised.length, revisedAt, `${breaks}: the notification is untouched`);
        assert.deepEqual((await lastAudit()).closed, [], `${breaks}: the audit names no close, and none was written`);
        clock += 60 * 1000;
        body = await press();
        assert.equal(body.apps[0].alert_closed, true, `${breaks}: the next press closes it`);
        assert.equal(body.alerts_not_closed, undefined);
        assert.equal((await alertRow()).state, 'resolved');
        assert.deepEqual(revised.slice(revisedAt).map((x) => x.id), ids, `${breaks}: and turns its own notification to Resolved`);
        assert.match(revised[revised.length - 1].title, /^Resolved: /);
        assert.deepEqual((await lastAudit()).closed, ['google'], `${breaks}: the audit names the committed close`);
    }

    // ── Two presses at once share one check and one close ──
    await openAlert(otherWatch);
    clock += 60 * 1000;
    calls.length = 0;
    gate = hold();
    const both = [press(), press()];
    await until(() => tokenRequests() === 1, 'the first press asks Google');
    await new Promise((resolve) => setTimeout(resolve, 50));
    gate.open(); gate = null;
    const answers = await Promise.all(both);
    assert.equal(tokenRequests(), 1, 'one check');
    assert.deepEqual(answers.map((a) => a.apps[0].alert_closed), [true, true], 'both presses say it closed');

    // ── A watch run already under way when the press closes the alert: its late failure, about the key it read before
    // the owner saved the fixed one, does not open the alert again (after a close the watch needs two failed runs) ──
    await setSecret('google-secret-broken');
    await openAlert(otherWatch);
    let slowGate = hold();
    let slowAsked = 0;
    const slowGoogle = async (u, init) => {
        if (String(u) === 'https://oauth2.googleapis.com/token' && slowGate) { slowAsked += 1; await slowGate.wait; }
        return google(u, init);
    };
    const slowWatch = watchLib.createWatch({ db, baseUrl: BASE, fetch: slowGoogle, notify, revise, env, now: () => clock });
    clock += 60 * 1000;
    const late = slowWatch.run();
    await until(() => slowAsked === 1, 'the watch asks Google with the broken key');
    await setSecret('google-secret-fixed');
    clock += 60 * 1000;
    body = await press();
    assert.equal(body.apps[0].alert_closed, true, 'the press closed it');
    const revisedBefore = revised.length;
    const sentBefore = sent.length;
    slowGate.open(); slowGate = null;
    clock += 1000;
    w = await late;
    assert.deepEqual(w.firing, [], 'the late failure reports nothing');
    assert.equal((await alertRow()).state, 'resolved', 'the alert stays closed');
    assert.equal(revised.length, revisedBefore, 'the notification is not turned back to an alert');
    assert.equal(sent.length, sentBefore, 'nothing is sent');
    // Two failed runs after the close still open it, as the watch's rule says.
    await setSecret('google-secret-broken');
    clock += 60 * 60 * 1000;
    assert.deepEqual((await slowWatch.run()).firing, [], 'one failed run after the close opens nothing');
    clock += 60 * 60 * 1000;
    assert.deepEqual((await slowWatch.run()).firing, ['signin:google'], 'the second one opens it');

    // ── A watch run whose answer is unknown (main's #1604 rule) while the press closes the alert: an unknown keeps an
    // open alert as it is, but one closed meanwhile stays closed; it is never sent back to firing ──
    const unknownGate = hold();
    let unknownAsked = 0;
    const unknownWatch = watchLib.createWatch({ db, baseUrl: BASE, notify, revise, env, now: () => clock, test: async ({ providerId }) => {
        if (providerId !== 'google') return { ok: true, message: 'ok' };
        unknownAsked += 1; await unknownGate.wait;
        return { ok: false, unknown: true, message: 'Unknown: a newer Test of these settings is already recorded, so this older answer was not.' };
    } });
    clock += 60 * 1000;
    const pending = unknownWatch.run();
    await until(() => unknownAsked === 1, 'the watch asks about Google');
    clock += 1000;
    assert.deepEqual(await alertsLib.resolveNow(db, watchLib.SOURCE, ['signin:google'], { revise, now: clock, seenBefore: clock }), { closed: ['signin:google'], failed: [] });
    const revisedAtClose = revised.length;
    unknownGate.open();
    w = await pending;
    assert.deepEqual(w.checked.find((c) => c.id === 'google'), { id: 'google', ok: false, unknown: true });
    assert.deepEqual(w.firing, [], 'an unknown answer does not send a closed alert back to firing');
    assert.equal((await alertRow()).state, 'resolved');
    assert.equal(revised.length, revisedAtClose, 'its notification stays Resolved');

    // ── resolveNow's guard, directly: an alert reported after the pass began (last_seen_at) is not closed by it ──
    await setSecret('google-secret-broken');
    await openAlert(otherWatch);
    assert.deepEqual(await alertsLib.resolveNow(db, watchLib.SOURCE, ['signin:google'], { now: clock + 1, seenBefore: clock - 1 }), { closed: [], failed: [] },
        'reported after the pass began: stays open');
    assert.equal((await alertRow()).state, 'firing');
    assert.deepEqual(await alertsLib.resolveNow(db, watchLib.SOURCE, ['signin:google'], { now: clock + 1, seenBefore: clock, still: () => false }), { closed: [], failed: [] },
        'a pass that no longer holds closes nothing');
    assert.equal((await alertRow()).state, 'firing');
    srv.close();

    // ── The page: a closed alert is said on the app's line; a close that failed is said under the list ──
    const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
    const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
    const ctx = {
        esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
        timeAgo: () => '5m ago', currentUser: null, console, document: { addEventListener() {} }, location: { hash: '' },
    };
    vm.createContext(ctx);
    vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js') + '\n;globalThis.__r = setupSigninResultsHtml;', ctx);
    let html = ctx.__r({ master_on: true, apps: [
        { id: 'google', name: 'Google', ok: true, alert_closed: true, message: 'Google accepted the client id and secret.' },
        { id: 'steam', name: 'Steam', ok: true, alert_closed: false, message: 'ok' },
    ] });
    assert.match(html, /<strong>Google<\/strong>.*Works.*accepted the client id and secret\.<\/span> <span class="setup-signin-closed">Its alert is closed\.<\/span><\/li>/);
    assert.equal((html.match(/Its alert is closed/g) || []).length, 1, 'only on the app whose alert closed');
    assert.doesNotMatch(html, /could not be closed/);
    html = ctx.__r({ master_on: true, alerts_not_closed: true, apps: [{ id: 'google', name: 'Google', ok: true, alert_closed: false, message: 'ok' }] });
    assert.match(html, /An open alert could not be closed now\. The next scheduled check closes it\./);
    assert.doesNotMatch(html, /Its alert is closed/);
    // An unknown answer is neither Works nor Not working (main's tone for it, is-warn), and is counted apart.
    html = ctx.__r({ master_on: true, apps: [
        { id: 'google', name: 'Google', ok: false, unknown: true, alert_closed: false, message: 'Unknown: a newer Test of these settings is already recorded.' },
        { id: 'steam', name: 'Steam', ok: false, message: 'Steam refused.' },
    ] });
    assert.match(html, /Checked 2 apps: 1 not working, 1 not known\./);
    assert.match(html, /<li class="is-warn"><strong>Google<\/strong> <span class="setup-state is-warn">Not known<\/span>/);
    assert.match(html, /<li class="is-bad"><strong>Steam<\/strong> <span class="setup-state is-bad">Not working<\/span>/);
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'admin.css'), 'utf8');
    assert.match(css, /\.setup-signin-closed\{color:var\(--success-text,var\(--success\)\)\}/, 'theme tokens only');

    console.log('setup sign-in check: a working app closes its open watch alert, guarded against stale passes: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
