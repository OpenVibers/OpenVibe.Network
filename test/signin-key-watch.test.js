'use strict';
// The sign-in key watch (plan new 31): Setup's Test on a schedule, off by default. A sign-in app the provider switched
// off (Google's disabled_client) reaches the owner as one operator alert after two failed runs, without anyone pressing
// Test; a pass, or the owner switching the app off, closes it. Recorded provider answers only: no network.
//   node --import ./test/helpers/pg-preload.mjs test/signin-key-watch.test.js
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getDb } = require('../server/db/database');
const configNs = require('../server/auth/providers/config');
const watchLib = require('../server/auth/providers/watch');

(async () => {
    // ── Off by default: no number of minutes, no watch ──
    assert.equal(watchLib.minutesFrom({}), 0, 'unset is off');
    for (const v of ['', '0', 'off', 'no', '-5']) assert.equal(watchLib.minutesFrom({ NETWORK_SIGNIN_WATCH_MINUTES: v }), 0, `"${v}" is off`);
    assert.equal(watchLib.minutesFrom({ NETWORK_SIGNIN_WATCH_MINUTES: '5' }), 15, 'never more often than every 15 minutes');
    assert.equal(watchLib.minutesFrom({ NETWORK_SIGNIN_WATCH_MINUTES: '60' }), 60);
    assert.equal(watchLib.minutesFrom({ NETWORK_SIGNIN_WATCH_MINUTES: '99999' }), 24 * 60, 'at least once a day');
    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(index, /const signinWatchMinutes = require\('\.\/auth\/providers\/watch'\)\.minutesFrom\(process\.env\);\s*if \(signinWatchMinutes\) \{/,
        'the server starts the watch only when the minutes are set');
    const example = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
    assert.match(example, /^# NETWORK_SIGNIN_WATCH_MINUTES=60$/m, '.env.example names the switch, commented out');

    const quiet = console.log; console.log = () => {};
    const db = getDb();
    process.env.OV_CONFIG_KEKS = `k1:${crypto.randomBytes(32).toString('base64')}`;
    process.env.OV_CONFIG_KEK_CURRENT = 'k1';
    const env = { OWNER_SUBJECT: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA', OPERATOR_ALERT_SUBJECTS: '' };
    process.env.OWNER_SUBJECT = env.OWNER_SUBJECT;
    await db.prepare("INSERT INTO users (id, username, password_hash, role, subject_id) VALUES (1, 'boss', 'x', 'admin', ?)").run(env.OWNER_SUBJECT);

    const BASE = 'https://openvibe.network';
    const store = await configNs.forDb(db, BASE);
    const actor = { type: 'service', id: 'network' };
    await store.apply({ 'google.client_id': 'google-client-idsentinel' }, { merge: true, actor, reason: 'test' });
    await store.setSecret('google.client_secret', 'google-secret-sentinel', { actor, reason: 'test' });
    console.log = quiet;

    // Google, recorded: discovery, then the token service. A disabled app answers 401 disabled_client.
    let tokenAnswer = () => new Response(JSON.stringify({ error: 'disabled_client', error_description: 'The OAuth client was disabled.' }), { status: 401 });
    const calls = [];
    const fakeFetch = async (url) => {
        const href = String(url);
        calls.push(href);
        if (href === 'https://accounts.google.com/.well-known/openid-configuration') {
            return new Response(JSON.stringify({ issuer: 'https://accounts.google.com', token_endpoint: 'https://oauth2.googleapis.com/token' }), { status: 200 });
        }
        if (href === 'https://oauth2.googleapis.com/token') return tokenAnswer();
        // Steam needs no keys and is on unless switched off: its check is that its OpenID endpoint answers.
        if (href === 'https://steamcommunity.com/openid/login') return new Response('ok', { status: 200 });
        throw new Error(`no recorded answer for ${href}`);
    };

    const sent = [];
    const revised = [];
    const notify = async (uid, n) => { sent.push({ uid, ...n }); return { id: `n${sent.length}` }; };
    const revise = async (uid, id, fields) => { revised.push({ uid, id, ...fields }); return true; };
    let clock = Date.parse('2026-12-22T10:00:00Z');
    const make = () => watchLib.createWatch({ db, baseUrl: BASE, fetch: fakeFetch, notify, revise, env, now: () => clock });

    // ── Run 1: Google fails once. One failure is not enough: no alert, nothing sent ──
    let watch = make();
    let r = await watch.run();
    assert.deepEqual(r.checked, [{ id: 'google', ok: false }, { id: 'steam', ok: true }], 'only the apps that are set up are checked');
    assert.ok(calls.includes('https://oauth2.googleapis.com/token'), 'the same key check as Setup\'s Test: a token request');
    assert.deepEqual(r.firing, []);
    assert.equal(sent.length, 0, 'one failed run sends nothing');

    // ── Run 2: fails again. One alert opens, pushed to the owner ──
    clock += 60 * 60 * 1000;
    r = await watch.run();
    assert.deepEqual(r.firing, ['signin:google']);
    assert.equal(r.opened, 1);
    assert.equal(sent.length, 1, 'one notification');
    const n = sent[0];
    assert.equal(n.uid, 1, 'to the owner');
    assert.equal(n.type, 'OPERATOR_ALERT');
    assert.equal(n.priority, 'critical', 'pushed, not only in the bell');
    assert.match(n.message, /Sign in with Google is failing/);
    assert.match(n.message, /Google refused the client id or secret|switched|disabled/i, 'it says what Google answered');
    const text = JSON.stringify(n);
    assert.ok(!text.includes('sentinel'), 'no client id or secret in the alert');
    const row = await db.prepare("SELECT state, started_at FROM operator_alerts WHERE source = 'signin-watch' AND fingerprint = 'signin:google'").get();
    assert.equal(row.state, 'firing');
    assert.equal(row.started_at, '2026-12-22T10:00:00.000Z', 'failing since the first failed run');

    // ── Run 3: still failing. Nothing new ──
    clock += 60 * 60 * 1000;
    r = await watch.run();
    assert.deepEqual(r.firing, ['signin:google']);
    assert.equal(sent.length, 1, 'no second notification while it stays open');

    // ── A restart: the first run of a new watch keeps the open alert open (it is not resolved and reopened) ──
    watch = make();
    clock += 60 * 60 * 1000;
    r = await watch.run();
    assert.deepEqual(r.firing, ['signin:google']);
    assert.equal(r.resolved, 0);
    assert.equal(revised.length, 0);

    // ── The operator fixes the app in Google's console: the next run passes and the alert closes itself ──
    tokenAnswer = () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Malformed auth code.' }), { status: 400 });
    clock += 60 * 60 * 1000;
    r = await watch.run();
    assert.deepEqual(r.checked, [{ id: 'google', ok: true }, { id: 'steam', ok: true }]);
    assert.equal(r.resolved, 1);
    assert.equal(revised.length, 1);
    assert.match(revised[0].title, /^Resolved: /);
    assert.equal(revised[0].id, 'n1', 'the same notification is revised');
    assert.equal(sent.length, 1);

    // ── Failing again, then the owner switches Google off: not tested any more, and the alert closes ──
    tokenAnswer = () => new Response(JSON.stringify({ error: 'invalid_client', error_description: 'The OAuth client was not found.' }), { status: 401 });
    watch = make();
    clock += 24 * 60 * 60 * 1000;
    await watch.run();
    clock += 60 * 60 * 1000;
    r = await watch.run();
    assert.deepEqual(r.firing, ['signin:google'], 'wrong keys open it too');
    console.log = () => {};
    await store.apply({ 'google.enabled': false }, { merge: true, actor, reason: 'test' });
    console.log = quiet;
    calls.length = 0;
    clock += 60 * 60 * 1000;
    r = await watch.run();
    assert.deepEqual(r.checked, [{ id: 'steam', ok: true }], 'a switched-off app is not tested');
    assert.equal(calls.filter((u) => /google/.test(u)).length, 0, 'and Google is not asked');
    assert.deepEqual(r.firing, []);
    assert.equal(r.resolved, 1);

    // ── The switch for all apps off: nothing is tested either ──
    console.log = () => {};
    await store.apply({ 'google.enabled': true, signin_switch: false }, { merge: true, actor, reason: 'test' });
    console.log = quiet;
    calls.length = 0;
    r = await watch.run();
    assert.deepEqual(r.checked, [], 'no app is tested');
    assert.equal(calls.length, 0, 'and no provider is asked');

    // ── Two runs at once are one run ──
    console.log = () => {};
    await store.apply({ signin_switch: true }, { merge: true, actor, reason: 'test' });
    console.log = quiet;
    const [a, b] = [watch.run(), watch.run()];
    assert.equal(a, b, 'a run still going is not doubled');
    await a;
    assert.equal(calls.filter((u) => u === 'https://oauth2.googleapis.com/token').length, 1);

    // ── An answer that confirms nothing is neither a pass nor a failure ──
    // The owner presses Test while a run's own Test is with Google: the owner's Test started later, so it is the
    // recorded answer, and the run's answer comes back `unknown` (internal.js). Google accepts the keys all along, so
    // two such runs must not open "Sign in with Google is failing", and an open alert must not close on one.
    const internal = require('../server/auth/providers/internal');
    const accept = () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Malformed auth code.' }), { status: 400 });
    let race = false;
    const ownerAnswers = [];
    tokenAnswer = async () => {
        if (race) {
            race = false;
            ownerAnswers.push(await internal.testProvider({ db, baseUrl: BASE, providerId: 'google', fetch: fakeFetch }));
        }
        return accept();
    };
    watch = make();
    const sentBefore = sent.length;
    for (let i = 0; i < 2; i += 1) {
        race = true;
        clock += 60 * 60 * 1000;
        r = await watch.run();
        assert.equal(ownerAnswers.at(-1).ok, true, 'the owner\'s own Test passes and is recorded');
        assert.deepEqual(r.checked[0], { id: 'google', ok: false, unknown: true }, 'the run\'s answer is unknown, not failed');
        assert.deepEqual(r.firing, [], `run ${i + 1} with an unknown answer opens no alert`);
    }
    assert.equal(watch.strikes.has('google'), false, 'an unknown answer is no strike');
    assert.equal(sent.length, sentBefore, 'nothing is sent');

    // An open alert stays open, words unchanged, through an unknown answer, and closes on the next real pass.
    tokenAnswer = () => new Response(JSON.stringify({ error: 'disabled_client', error_description: 'The OAuth client was disabled.' }), { status: 401 });
    clock += 60 * 60 * 1000;
    await watch.run();
    clock += 60 * 60 * 1000;
    r = await watch.run();
    assert.deepEqual(r.firing, ['signin:google']);
    const openRow = await db.prepare("SELECT summary, started_at FROM operator_alerts WHERE source = 'signin-watch' AND fingerprint = 'signin:google'").get();
    tokenAnswer = async () => {
        if (race) { race = false; ownerAnswers.push(await internal.testProvider({ db, baseUrl: BASE, providerId: 'google', fetch: fakeFetch })); }
        return accept();
    };
    race = true;
    clock += 60 * 60 * 1000;
    r = await watch.run();
    assert.deepEqual(r.checked[0], { id: 'google', ok: false, unknown: true });
    assert.deepEqual(r.firing, ['signin:google'], 'an unknown answer does not close an open alert');
    assert.equal(r.resolved, 0);
    const keptRow = await db.prepare("SELECT state, summary, started_at FROM operator_alerts WHERE source = 'signin-watch' AND fingerprint = 'signin:google'").get();
    assert.deepEqual(keptRow, { state: 'firing', summary: openRow.summary, started_at: openRow.started_at }, 'its words and start are kept');
    clock += 60 * 60 * 1000;
    r = await watch.run();
    assert.deepEqual(r.checked[0], { id: 'google', ok: true });
    assert.equal(r.resolved, 1, 'the next real pass closes it');

    console.log('sign-in key watch: off by default, a disabled app alerts the owner after two runs, a pass closes it: passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
