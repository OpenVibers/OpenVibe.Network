'use strict';
// A provider whose own site switched off the owner's app (plan new 31: Google answered "disabled_client") is
// unavailable: the owner's Setup Test says so in plain words, the sign-in page and its list leave it out, a start from
// a stale button comes back to /login with a sentence (an app's sign-in keeps its query), a link start refuses, and a
// Test that passes again brings it back. Wrong keys are not "switched off". The review of 12-22: a linked provider that
// is unavailable stays on the person's list and never counts as the way back when removing a working one; a Test is
// recorded only for the settings in use and in the order Tests started, and a save that fails says "unknown"; a cached
// page drawn with no provider fills the one that is back; the refusal sentence reads at AA in every built-in theme.
// The review of b316e79e: Setup shows the latest confirmed answer for the settings in use, in both orders, and an
// unknown answer (late, unsaved, settings saved over) is never a pass or a failure; a save of other keys makes an old
// answer count for nothing; one reading per answer on the person's list, and a state that cannot be read stays unknown
// (never a way back, never "not linked"); a /login restored by Back reads the providers again.
// Recorded answers only, no network.
//   node --import ./test/helpers/pg-preload.mjs test/signin-provider-unavailable.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');
const themes = require('openvibe-shared/builtin-themes');

const { getDb } = require('../server/db/database');
const authRoutes = require('../server/auth/routes');
const { makeRequireAuth } = require('../server/auth/session');
const providers = require('../server/auth/providers/routes');
const configNs = require('../server/auth/providers/config');
const page = require('../server/auth/providers/page');
const { testProvider } = require('../server/auth/providers/internal');

const BASE = 'https://openvibe.network';
const ROOT = path.join(__dirname, '..');
const LOGIN_JS = fs.readFileSync(path.join(ROOT, 'public', 'js', 'login.js'), 'utf8');
const SECURITY_JS = fs.readFileSync(path.join(ROOT, 'public', 'js', 'my', 'security.js'), 'utf8');
const LOGIN_CSS = fs.readFileSync(path.join(ROOT, 'public', 'css', 'login.css'), 'utf8');

/** One top-level function of a browser script, as written (brace-matched), so the test runs the page's own code. */
function fnSource(src, name) {
    const start = src.search(new RegExp(`(async )?function ${name}\\(`));
    assert.ok(start >= 0, `${name} exists`);
    let depth = 0;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error(`${name} never closes`);
}

// ── The refusal sentence's colours, resolved per theme as a browser does (srgb color-mix, an rgba wash on the card) ──
const rgbOf = (hex) => themes.hexToRgb(hex);
function topArgs(inner) {
    const out = []; let depth = 0, from = 0;
    for (let i = 0; i < inner.length; i++) {
        if (inner[i] === '(') depth++;
        else if (inner[i] === ')') depth--;
        else if (inner[i] === ',' && depth === 0) { out.push(inner.slice(from, i).trim()); from = i + 1; }
    }
    out.push(inner.slice(from).trim());
    return out;
}
function cssColor(expr, vars, under) {
    expr = expr.trim();
    if (/^#[0-9a-f]{3,8}$/i.test(expr)) return rgbOf(expr);
    let m = /^rgba?\((.*)\)$/i.exec(expr);
    if (m) {
        const [r, g, b, a = '1'] = m[1].split(',').map((x) => x.trim());
        return [r, g, b].map((v, i) => Math.round(Number(v) * Number(a) + under[i] * (1 - Number(a))));
    }
    m = /^var\((--[\w-]+)(?:,(.*))?\)$/.exec(expr);
    if (m) return vars[m[1]] ? cssColor(vars[m[1]], vars, under) : cssColor(m[2], vars, under);
    m = /^color-mix\(in srgb,(.*)\)$/.exec(expr);
    if (m) {
        const [a, b] = topArgs(m[1]);
        const pa = /^(.*) (\d+)%$/.exec(a);
        const p = Number(pa[2]) / 100;
        const [x, y] = [cssColor(pa[1], vars, under), cssColor(b, vars, under)];
        return x.map((v, i) => Math.round(v * p + y[i] * (1 - p)));
    }
    throw new Error(`the test cannot read the colour ${expr}`);
}
const rule = (LOGIN_CSS.match(/\.message\.error\{([^}]*)\}/) || [])[1];
assert.ok(rule, 'the refusal style is there');
const decl = (prop) => topArgs(rule.replace(/;/g, ',')).map((d) => d.split(/:(.*)/s)).find(([k]) => k.trim() === prop)[1];
let worst = { ratio: Infinity, theme: '' };
for (const t of themes.BUILTIN_THEMES) {
    const vars = { ...themes.DEFAULT_VARS, ...t.variables };
    const card = rgbOf(vars['--bg-card']);
    if (!card) continue;
    const bg = cssColor(decl('background'), vars, card);
    const ratio = themes.contrast(cssColor(decl('color'), vars, bg), bg);
    if (ratio < worst.ratio) worst = { ratio, theme: t.slug };
}
assert.ok(worst.ratio >= 4.5, `"Sign in with Google is not working right now" reads at AA in every built-in theme (worst ${worst.ratio.toFixed(2)}:1 in ${worst.theme})`);

(async () => {
    const db = getDb();
    const quiet = console.log; console.log = () => {};
    process.env.OV_CONFIG_KEKS = `k1:${crypto.randomBytes(32).toString('base64')}`;
    process.env.OV_CONFIG_KEK_CURRENT = 'k1';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { baseUrl: BASE, loginUrl: BASE, jwt: { issuer: BASE, accessTokenExpiry: '1h', refreshExpiry: '30d' } };

    // Google's token endpoint answers what the test says it does today.
    let googleToken = { status: 401, body: { error: 'disabled_client', error_description: 'The OAuth client was disabled.' } };
    // Runs while a Test waits for Google's token answer: the owner saving keys, or a second Test, in the meantime.
    let duringToken = null;
    // Token calls held until the test lets them answer, in the order they arrive: two Setup Tests at once.
    const holds = [];
    const hold = () => { let arrive; let release; const reached = new Promise((r) => { arrive = r; }); const wait = new Promise((r) => { release = r; }); holds.push({ arrive, wait }); return { reached, release }; };
    const fakeFetch = async (url) => {
        const href = String(url);
        const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        if (href === 'https://accounts.google.com/.well-known/openid-configuration') {
            return json({ issuer: 'https://accounts.google.com', authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth', token_endpoint: 'https://oauth2.googleapis.com/token', jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs', id_token_signing_alg_values_supported: ['RS256'] });
        }
        if (href === 'https://oauth2.googleapis.com/token') {
            const answer = googleToken;
            if (duringToken) { const d = duringToken; duringToken = null; await d(); }
            if (holds.length) { const h = holds.shift(); h.arrive(); await h.wait; }
            return json(answer.body, answer.status);
        }
        throw new Error(`the test has no recorded answer for ${href}`);
    };

    const store = await configNs.forDb(db, BASE);
    const actor = { actor: { type: 'service', id: 'network' }, reason: 'test' };
    await store.apply({ 'google.client_id': 'google-client-sentinel', 'github.client_id': 'github-client' }, { merge: true, ...actor });
    await store.setSecret('google.client_secret', 'google-secret-sentinel', actor);
    await store.setSecret('github.client_secret', 'github-secret', actor);

    const requireAuth = makeRequireAuth(async () => ({ db, publicKey: keys.publicKey, config }), authRoutes.signToken);
    const app = express();
    app.use(require('cookie-parser')());
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    const signIn = providers.createRouter({ requireAuth, signToken: authRoutes.signToken, config, fetch: fakeFetch, log: { info() {}, warn() {}, error() {} } });
    app.use('/api/auth/connect', signIn.router);
    // The owner's Setup as the admin panel mounts it: the settings proxy (Test) and the checklist, Network's own rows only.
    process.env.OWNER_SUBJECT = 'usr_01JQ0000000000000000000000';
    await db.prepare("INSERT INTO users (id, username, email, password_hash, email_verified, role, subject_id) VALUES (9312, 'unavailowner', 'owner@example.test', 'x', 1, 'admin', ?)").run(process.env.OWNER_SUBJECT);
    const owner = await db.prepare('SELECT * FROM users WHERE id = 9312').get();
    app.locals.signIn = { fetch: fakeFetch };
    app.use('/admin', express.json(), (req, _res, next) => { req.user = owner; next(); });
    app.use('/admin/ai/config', require('../server/admin/ai-config-proxy').createAiConfigProxy({ db }));
    app.use('/admin/setup', require('../server/admin/setup').createSetupRoutes({ db, services: ['network'], log: { warn() {}, error() {}, info() {} } }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (path) => fetch(base + path, { redirect: 'manual' }).then(async (r) => ({ status: r.status, location: r.headers.get('location'), text: await r.text() }));
    const listed = async () => JSON.parse((await get('/api/auth/connect')).text).providers.map((p) => p.id);
    const test = (extra = {}) => testProvider({ db, baseUrl: BASE, providerId: 'google', fetch: fakeFetch, ...extra });
    const reasonOf = async () => ((await db.prepare("SELECT reason FROM signin_provider_health WHERE provider = 'google'").get()) || {}).reason ?? null;
    const PASS = { status: 400, body: { error: 'invalid_grant', error_description: 'Malformed auth code.' } };
    const OFF = { status: 401, body: { error: 'disabled_client', error_description: 'The OAuth client was disabled.' } };

    // A person with no password whose ways in are Google and GitHub.
    const NO_PASSWORD = providers.NO_PASSWORD;
    await db.prepare("INSERT INTO users (id, username, email, password_hash, email_verified) VALUES (9311, 'unavaildana', 'dana@example.test', ?, 1)").run(NO_PASSWORD);
    await db.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id, service_username) VALUES (9311, 'google', 'g-dana', 'dana'), (9311, 'github', 'gh-dana', 'danagh')").run();
    const dana = await db.prepare('SELECT * FROM users WHERE id = 9311').get();
    const danaAuth = { authorization: `Bearer ${authRoutes.signToken(dana, keys.privateKey, config)}` };
    const mine = async () => { const x = await fetch(`${base}/api/auth/connect/apps/status`, { headers: danaAuth }); assert.strictEqual(x.status, 200); return x.json(); };
    const unlink = (id) => fetch(`${base}/api/auth/connect/${id}/link`, { method: 'DELETE', headers: danaAuth }).then(async (x) => ({ status: x.status, body: await x.json() }));

    try {
        assert.ok((await listed()).includes('google'), 'set up and switched on: Google is offered');

        // ── The owner's Test meets a switched-off client ──
        let t = await test();
        assert.strictEqual(t.ok, false);
        assert.match(t.message, /Google says this app is switched off \(disabled_client\)/, 'not "wrong keys": the app is off');
        assert.match(t.message, /hidden from the sign-in page/, 'and the owner is told what the page does about it');
        assert.ok(!/sentinel/.test(t.message), 'no key in the message');
        assert.deepStrictEqual(Object.keys(t).sort(), ['message', 'ok'], 'Setup gets the same two fields as before');

        // ── Unavailable everywhere a person would meet it ──
        assert.deepStrictEqual(await listed(), ['steam', 'github'], 'the list leaves Google out and keeps the rest');
        const html = (await page.signInPage({ db, baseUrl: BASE })).html;
        assert.ok(!html.includes('/api/auth/connect/google'), 'the server-drawn page has no Google button');
        assert.ok(html.includes('/api/auth/connect/github'), 'and still has the others');
        const s = await signIn.registry.settings(db, 'google');
        assert.deepStrictEqual([s.enabled, s.unavailable], [false, 'disabled_client']);

        let r = await get('/api/auth/connect/google?return=%2Fwallet');
        assert.strictEqual(r.status, 302, 'a stale button never reaches Google');
        let to = new URL(r.location);
        assert.strictEqual(`${to.origin}${to.pathname}`, `${BASE}/login`);
        assert.deepStrictEqual([to.searchParams.get('error'), to.searchParams.get('provider'), to.searchParams.get('return')], ['provider_unavailable', 'google', '/wallet']);
        r = await get('/api/auth/connect/google?return=https%3A%2F%2Fevil.example%2F');
        assert.strictEqual(new URL(r.location).searchParams.get('return'), '/my', 'the way back is still only ours');
        const appQuery = 'client_id=live&redirect_uri=https%3A%2F%2Fopenvibe.live%2Fauth%2Fcallback&state=s1';
        r = await get(`/api/auth/connect/google?app=${encodeURIComponent(appQuery)}`);
        to = new URL(r.location);
        assert.deepStrictEqual([to.searchParams.get('client_id'), to.searchParams.get('redirect_uri'), to.searchParams.get('error')], ['live', 'https://openvibe.live/auth/callback', 'provider_unavailable'], 'an app sign-in keeps its query, so the password form still answers the app');
        assert.strictEqual(to.pathname, '/login');
        r = await get('/api/auth/connect/google?mode=link');
        assert.strictEqual(r.status, 503);
        assert.strictEqual(JSON.parse(r.text).code, 'provider_unavailable', 'a link start refuses too');
        // ── The person's own list: a linked Google that cannot sign anyone in stays visible, and is not a way back ──
        let st = await mine();
        assert.ok(st.apps.google, 'her linked Google stays on her list while it is unavailable');
        assert.deepStrictEqual([st.apps.google.usable, st.apps.google.linked.service_username, st.apps.google.name], [false, 'dana', 'Google'], 'shown as not working, still hers');
        assert.strictEqual(st.apps.github.usable, true);
        assert.strictEqual(st.apps.github.can_unlink, false, 'GitHub is her only working way in: Google cannot stand in for it');
        assert.strictEqual(st.apps.google.can_unlink, true, 'the broken one may go, GitHub stays');
        assert.deepStrictEqual(st.ways_in.usable_linked, ['github']);
        let out = await unlink('github');
        assert.deepStrictEqual([out.status, out.body.code], [409, 'last_way_in'], 'removing the working one is refused');
        assert.ok(await db.prepare("SELECT 1 FROM linked_accounts WHERE user_id = 9311 AND service = 'github'").get(), 'and GitHub is still linked');
        // The account page draws it: its own code, run on the two answers it reads.
        const rows = { innerHTML: '' };
        await vm.runInNewContext(`${fnSource(SECURITY_JS, 'signInGlyph')}; ${fnSource(SECURITY_JS, 'loadSignInMethods')}; loadSignInMethods();`, {
            SIGNIN_ICONS: {}, esc: (v) => String(v), isAnonSession: () => false,
            document: { getElementById: (id) => (id === 'sign-in-methods' ? rows : null) },
            apiFetch: async (u) => (u === '/api/auth/connect' ? JSON.parse((await get('/api/auth/connect')).text) : st),
        });
        const rowOf = (id) => rows.innerHTML.split('<div class="linked-item').find((x) => x.includes(`data-provider="${id}"`)) || '';
        const googleRow = rowOf('google');
        assert.match(googleRow, /@dana · not working right now/, 'the account page shows her Google, not working right now');
        assert.match(googleRow, /unlinkSignInApp\('google'\)/, 'with Remove, since GitHub works');
        const githubRow = rowOf('github');
        assert.ok(!/unlinkSignInApp\('github'\)/.test(githubRow) && /Your only working way in/.test(githubRow), 'and GitHub without Remove');

        // ── A cached page drawn with no provider fills the one that comes back ──
        await store.apply({ 'steam.enabled': false, 'github.enabled': false }, { merge: true, ...actor });
        const shell = (await page.signInPage({ db, baseUrl: BASE })).html;
        assert.ok(shell.includes(page.MOUNT), 'with none offered, the page keeps an empty, hidden place for providers');
        assert.ok(!shell.includes('providers-or') && !shell.includes('/api/auth/connect/google'), 'and reads as before: no "or", no button');
        const forgot = (await page.signInPage({ db, baseUrl: BASE, providers: false })).html;
        assert.ok(!forgot.includes('id="signin-providers"'), 'the reset page still has no provider place');
        const mount = { innerHTML: '', hidden: true, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
        const loginCtx = {
            escapeHtml: (v) => String(v), providerStartUrl: (id) => `/api/auth/connect/${id}`, providerGlyph: () => '',
            document: { getElementById: (id) => (id === 'signin-providers' ? mount : null), querySelector: (q) => (q === '.form-panel.active' ? { id: 'panel-login' } : null) },
        };
        vm.runInNewContext(`${fnSource(LOGIN_JS, 'providersBelongHere')}; ${fnSource(LOGIN_JS, 'renderProviderButtons')}; this.render = renderProviderButtons;`, loginCtx);
        loginCtx.render([]);
        assert.deepStrictEqual([mount.hidden, mount.innerHTML], [true, ''], 'none offered: the place stays, empty and hidden');
        loginCtx.render([{ id: 'google', name: 'Google' }]);
        assert.ok(mount.innerHTML.includes('href="/api/auth/connect/google"') && mount.innerHTML.includes('Sign in with Google'), 'Google, back since the page was drawn, is filled in');
        assert.deepStrictEqual([mount.hidden, mount.attrs['aria-labelledby']], [false, 'providers-head'], 'and shown beside the sign-in form');
        assert.ok(/providers\.hidden = [^;]*\|\| !providers\.firstElementChild;/.test(LOGIN_JS), 'switching forms never shows an empty block');
        await store.apply({ 'steam.enabled': true, 'github.enabled': true }, { merge: true, ...actor });

        const audited = await db.prepare("SELECT details FROM audit_log WHERE action = 'signin_refused' AND details LIKE '%provider_unavailable%'").all();
        assert.ok(audited.length >= 3 && audited.every((a) => !/sentinel/.test(a.details)), 'each refusal is an audit row, with no key in it');
        const login = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'login.js'), 'utf8');
        assert.ok(/code === 'provider_unavailable' \? providerUnavailable/.test(login), '/login says why in its own words');

        // ── Deleted is told apart; wrong keys are not "unavailable" ──
        googleToken = { status: 401, body: { error: 'deleted_client', error_description: 'The OAuth client was deleted.' } };
        t = await test();
        assert.match(t.message, /deleted \(deleted_client\).*make a new app/);
        assert.deepStrictEqual(await listed(), ['steam', 'github']);
        await db.prepare("DELETE FROM signin_provider_health WHERE provider = 'google'").run();
        googleToken = { status: 401, body: { error: 'invalid_client', error_description: 'The OAuth client was not found.' } };
        t = await test();
        assert.match(t.message, /refused the client id or secret/);
        assert.ok((await listed()).includes('google'), 'wrong keys do not hide the button (that is the owner\'s switch)');

        // ── The owner turns the client back on at Google; the next Test passes and Google is back ──
        googleToken = { status: 401, body: { error: 'disabled_client', error_description: 'The OAuth client was disabled.' } };
        await test();
        assert.ok(!(await listed()).includes('google'));
        googleToken = { status: 400, body: { error: 'invalid_grant', error_description: 'Malformed auth code.' } };
        t = await test();
        assert.strictEqual(t.ok, true, t.message);
        assert.ok((await listed()).includes('google'), 'a passing Test brings Google back');
        r = await get('/api/auth/connect/google?return=%2Fmy');
        assert.strictEqual(r.status, 302);
        assert.ok(r.location.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'), 'and the start goes to Google again');

        // ── The owner's switch off is not touched: Test on a switched-off provider changes nothing ──
        await store.apply({ 'google.enabled': false }, { merge: true, ...actor });
        googleToken = { status: 401, body: { error: 'disabled_client' } };
        t = await test();
        assert.match(t.message, /switched off\.$/, 'the owner\'s own switch answers first');
        assert.strictEqual(await reasonOf(), null, 'and nothing is recorded');
        await store.apply({ 'google.enabled': true }, { merge: true, ...actor });

        // ── A Test answers for the settings it read, and is recorded in the order Tests started ──
        googleToken = OFF; await test();
        assert.strictEqual(await reasonOf(), 'disabled_client');
        // The owner saves a new client id while a passing Test is still waiting on Google: its answer is about the old keys.
        googleToken = PASS;
        duringToken = () => store.apply({ 'google.client_id': 'google-client-2' }, { merge: true, ...actor });
        t = await test();
        assert.strictEqual(t.ok, false, 'not reported as passed');
        assert.match(t.message, /^Unknown: Google's settings changed while this Test ran/, 'it says the answer is unknown for the keys in use');
        assert.strictEqual(await reasonOf(), 'disabled_client', 'and the recorded answer is not overwritten');
        assert.ok((await listed()).includes('google'), 'that recorded "off" is about the old client id: nothing confirms the new one off');
        // A Test started first but answered last never overwrites the newer one.
        const t0 = Date.now() + 60000;
        googleToken = PASS;
        let release = null;
        const held = new Promise((reached) => { duringToken = () => { reached(); return new Promise((r) => { release = r; }); }; });
        const olderAnswer = test({ now: () => t0 });
        await held;
        googleToken = OFF;
        const newer = await test({ now: () => t0 + 1 });
        assert.match(newer.message, /switched off \(disabled_client\)/);
        release();
        const older = await olderAnswer;
        assert.ok(older.ok === false && /^Unknown: a newer Test of these settings is already recorded/.test(older.message), `the older answer says it was not recorded: ${older.message}`);
        assert.strictEqual(await reasonOf(), 'disabled_client', 'the newer answer stands');

        // A save that fails is "unknown", never "accepted" or "hidden".
        const prepare = db.prepare;
        db.prepare = function (sql, ...rest) {
            if (/INSERT INTO signin_provider_health/.test(sql)) throw new Error('the database is gone');
            return prepare.call(this, sql, ...rest);
        };
        try {
            googleToken = PASS;
            t = await test({ now: () => t0 + 2 });
            assert.deepStrictEqual([t.ok, /^Unknown: Google answered, but the answer could not be saved/.test(t.message)], [false, true], `a passing Test that cannot be saved is unknown: ${t.message}`);
            assert.ok(!/accepted/.test(t.message));
            googleToken = OFF;
            t = await test({ now: () => t0 + 3 });
            assert.ok(t.ok === false && /^Unknown:/.test(t.message) && !/is hidden from the sign-in page/.test(t.message), 'an off answer that cannot be saved does not claim the button is hidden');
        } finally { db.prepare = prepare; }
        assert.strictEqual(await reasonOf(), 'disabled_client', 'nothing changed');

        // ── revision-and-both-orders: Setup shows the latest confirmed answer for the settings in use; unknown is never
        // confirmed (review of b316e79e) ──
        {
            const health = require('../server/auth/providers/health');
            const ROW = 'network/network.signin/google.client_secret';
            const setupTest = () => fetch(`${base}/admin/ai/config/network/network.signin/test/google.client_secret`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
                .then(async (x) => { assert.strictEqual(x.status, 200, `Setup's Test answers: ${x.status}`); return x.json(); });
            const setupRow = async () => {
                const x = await fetch(`${base}/admin/setup`);
                assert.strictEqual(x.status, 200, 'Setup answers');
                const row = (await x.json()).rows.find((rw) => rw.id === ROW);
                assert.ok(row, 'Setup has the Google client secret row');
                return row;
            };
            await db.prepare("DELETE FROM signin_provider_health WHERE provider = 'google'").run();

            // Order 1: the older Test (a pass) is held at Google while a newer one (off) finishes; then the older one answers.
            googleToken = PASS;
            let first = hold();
            const older1 = setupTest();
            await first.reached;
            googleToken = OFF;
            const newer1 = await setupTest();
            assert.deepStrictEqual([newer1.passed, !!newer1.unknown], [false, false], 'the newer Test is a confirmed answer');
            assert.match(newer1.message, /switched off \(disabled_client\)/);
            first.release();
            const late = await older1;
            assert.deepStrictEqual([late.passed, late.unknown], [false, true], `the older answer, finishing last, is unknown: ${late.message}`);
            assert.strictEqual(await reasonOf(), 'disabled_client', 'the newer answer stands for the page');
            assert.ok(!(await listed()).includes('google'));
            let row = await setupRow();
            assert.strictEqual(row.state, 'not_working', 'and for Setup');
            assert.match(row.last_test.message, /switched off \(disabled_client\)/, `Setup shows the newer, confirmed answer, not the late unknown one: ${row.last_test.message}`);

            // Order 2: both held; the older (off) answers first, then the newer (a pass): the newer one is the last word.
            googleToken = OFF;
            first = hold();
            const older2 = setupTest();
            await first.reached;
            googleToken = PASS;
            const second = hold();
            const newer2 = setupTest();
            await second.reached;
            first.release();
            const o2 = await older2;
            assert.deepStrictEqual([o2.passed, !!o2.unknown], [false, false], 'answered before the newer one, the older answer is recorded');
            second.release();
            const n2 = await newer2;
            assert.deepStrictEqual([n2.passed, !!n2.unknown], [true, false], n2.message);
            assert.strictEqual(await reasonOf(), null, 'the newer pass is the last word for the page');
            assert.ok((await listed()).includes('google'));
            row = await setupRow();
            assert.deepStrictEqual([row.state, row.last_test.passed], ['connected', true], 'and for Setup');

            // Two Tests in the same millisecond still have an order: the one that started later wins.
            const same = Date.now() + 120000;
            const [a1, a2] = [health.ticket(same), health.ticket(same)];
            assert.ok(a2 > a1, 'tickets never tie');

            // A save that cannot be written is unknown: Setup keeps its last confirmed answer (the pass), no "not working".
            const prepare = db.prepare;
            db.prepare = function (sql, ...rest) {
                if (/INSERT INTO signin_provider_health/.test(sql)) throw new Error('the database is gone');
                return prepare.call(this, sql, ...rest);
            };
            let unsaved;
            try {
                googleToken = OFF;
                unsaved = await setupTest();
            } finally { db.prepare = prepare; }
            assert.deepStrictEqual([unsaved.passed, unsaved.unknown], [false, true], unsaved.message);
            row = await setupRow();
            assert.deepStrictEqual([row.state, row.last_test.passed], ['connected', true], `an unsaved answer is not a confirmed failure: ${row.state} ${row.last_test && row.last_test.message}`);
            assert.ok((await listed()).includes('google'), 'nor does it hide Google');

            // Setup open twice: the owner saves a new client id while a Test is out. Unknown, and the row keeps its pass.
            googleToken = OFF;
            duringToken = () => store.apply({ 'google.client_id': 'google-client-3' }, { merge: true, ...actor });
            const overlap = await setupTest();
            assert.deepStrictEqual([overlap.passed, overlap.unknown], [false, true], overlap.message);
            assert.ok((await listed()).includes('google'), 'an answer about the old client id hides nothing');

            // A revision: Google is confirmed off for these settings; the owner then saves another client id. That answer
            // is about keys no longer in use, for the page and for Setup alike; the old settings back, it applies again.
            googleToken = OFF;
            assert.strictEqual((await setupTest()).passed, false);
            assert.ok(!(await listed()).includes('google'));
            assert.strictEqual((await setupRow()).state, 'not_working');
            await store.apply({ 'google.client_id': 'google-client-4' }, { merge: true, ...actor });
            assert.ok((await listed()).includes('google'), 'new keys: nothing confirms them off, so Google is offered as set up');
            assert.strictEqual((await signIn.registry.settings(db, 'google')).unavailable, null);
            row = await setupRow();
            assert.ok(row.state !== 'not_working' && !row.last_test, `and Setup no longer shows the answer about the old keys: ${row.state}`);
            await store.apply({ 'google.client_id': 'google-client-3' }, { merge: true, ...actor });
            assert.ok(!(await listed()).includes('google'), 'the settings that answer was about: hidden again');
            googleToken = PASS;
            assert.strictEqual((await setupTest()).passed, true);
            assert.ok((await listed()).includes('google'));
        }

        // ── One reading per answer, and an unknown state stays unknown (review of b316e79e) ──
        {
            const health = require('../server/auth/providers/health');
            const prepare = db.prepare;
            // A Test that lands while the person's list is being put together: every read after the first sees Google off.
            let reads = 0;
            db.prepare = function (sql, ...rest) {
                const stmt = prepare.call(this, sql, ...rest);
                if (!/FROM signin_provider_health WHERE reason IS NOT NULL/.test(sql)) return stmt;
                reads += 1;
                if (reads !== 2) return stmt;
                return { all: async (...args) => {
                    await health.record(db, 'google', 'disabled_client', health.ticket(), health.settingsOf(await configNs.forDb(db, BASE), 'google'));
                    return stmt.all(...args);
                } };
            };
            let snap;
            try { snap = await mine(); } finally { db.prepare = prepare; }
            assert.strictEqual(reads, 1, 'the list, whether each app works and whether it may go are one reading');
            assert.strictEqual(snap.ways_in.usable_linked.includes('google'), snap.apps.google.usable === true, 'ways_in and usable agree');
            assert.strictEqual(snap.apps.github.can_unlink, snap.apps.google.usable === true, 'GitHub may go exactly when Google is confirmed usable');

            // The record of Tests cannot be read: whether a linked app works is unknown, never "works".
            await health.record(db, 'google', null, health.ticket(), health.settingsOf(await configNs.forDb(db, BASE), 'google'));
            db.prepare = function (sql, ...rest) {
                if (/FROM signin_provider_health/.test(sql)) throw new Error('the database is gone');
                return prepare.call(this, sql, ...rest);
            };
            let unknownState;
            let refused;
            let offeredUnknown;
            try {
                unknownState = await mine();
                refused = await unlink('github');
                offeredUnknown = await listed();
            } finally { db.prepare = prepare; }
            assert.deepStrictEqual([unknownState.apps.google.usable, unknownState.apps.github.usable], [null, null], 'unknown, not true or false');
            assert.deepStrictEqual([unknownState.apps.google.can_unlink, unknownState.apps.github.can_unlink], [false, false], 'neither counts as the way back');
            assert.deepStrictEqual(unknownState.ways_in.usable_linked, []);
            assert.deepStrictEqual(unknownState.ways_in.unknown_linked.sort(), ['github', 'google']);
            assert.deepStrictEqual([refused.status, refused.body.code], [503, 'ways_in_unknown'], 'removing on a guess is refused');
            assert.ok(await db.prepare("SELECT 1 FROM linked_accounts WHERE user_id = 9311 AND service = 'github'").get(), 'and GitHub is still linked');
            assert.ok(offeredUnknown.includes('google'), 'the page still offers what it cannot confirm off');

            // The account page: an unknown app says so; a list it could not read never says "not linked".
            const draw = async (statuses) => {
                const rows = { innerHTML: '' };
                await vm.runInNewContext(`${fnSource(SECURITY_JS, 'signInGlyph')}; ${fnSource(SECURITY_JS, 'loadSignInMethods')}; loadSignInMethods();`, {
                    SIGNIN_ICONS: {}, esc: (v) => String(v), isAnonSession: () => false,
                    document: { getElementById: (id) => (id === 'sign-in-methods' ? rows : null) },
                    apiFetch: async (u) => {
                        if (u === '/api/auth/connect') return JSON.parse((await get('/api/auth/connect')).text);
                        if (statuses instanceof Error) throw statuses;
                        return statuses;
                    },
                });
                return rows.innerHTML;
            };
            let html = await draw(unknownState);
            const gRow = html.split('<div class="linked-item').find((x) => x.includes('data-provider="google"')) || '';
            assert.match(gRow, /@dana · cannot be checked right now/, 'an unknown app is shown as unknown');
            assert.ok(!/not working right now|Your only working way in|unlinkSignInApp/.test(gRow), 'neither "not working", "only way in", nor Remove');
            html = await draw(new Error('offline'));
            assert.ok(!/not linked|linkSignInApp/.test(html), `a list that could not be read never says "not linked": ${html}`);
            assert.match(html, /could not be read just now/);
        }

        // ── BFCache: Back restores a /login drawn empty; the providers are read again and drawn as they are now ──
        {
            assert.ok(/window\.addEventListener\('pageshow', refreshProvidersOnShow\)/.test(LOGIN_JS), 'the page listens for a restore from the back-forward cache');
            const mount = { innerHTML: '', hidden: true, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
            const asked = [];
            const ctx = {
                API_BASE: '', escapeHtml: (v) => String(v), providerStartUrl: (id) => `/api/auth/connect/${id}`, providerGlyph: () => '',
                document: { getElementById: (id) => (id === 'signin-providers' ? mount : null), querySelector: (q) => (q === '.form-panel.active' ? { id: 'panel-login' } : null) },
                fetch: async (u) => { asked.push(u); return { ok: true, json: async () => ({ providers: [{ id: 'google', name: 'Google' }] }) }; },
                setImmediate,
            };
            vm.runInNewContext(`var signInProviders = null; ${fnSource(LOGIN_JS, 'providersBelongHere')}; ${fnSource(LOGIN_JS, 'renderProviderButtons')}; ${fnSource(LOGIN_JS, 'loadSignInProviders')}; ${fnSource(LOGIN_JS, 'refreshProvidersOnShow')}; this.show = (e) => { refreshProvidersOnShow(e); return new Promise((r) => setImmediate(r)); };`, ctx);
            await ctx.show({ persisted: false });
            assert.deepStrictEqual(asked, [], 'a first load already reads them once (init)');
            await ctx.show({ persisted: true });
            await new Promise((r) => setImmediate(r));
            assert.deepStrictEqual(asked, ['/api/auth/connect'], 'a page restored by Back reads the providers again');
            assert.ok(mount.innerHTML.includes('Sign in to OpenVibe with Google') && mount.innerHTML.includes('href="/api/auth/connect/google"'), 'and draws the one that is back, with its label');
            assert.strictEqual(mount.hidden, false);
        }

        // ── A clock that ran ahead: a place in line no Test can have started by now orders nothing ──
        // Google was recorded off while the server's clock ran an hour ahead; the clock was set right and Network
        // restarted, so its Tests take their place from the real clock again. The owner turns Google's app back on and
        // presses Test: that pass is the latest answer, and Google is back, not "a newer Test is already recorded".
        {
            const health = require('../server/auth/providers/health');
            const { latestTests } = require('../server/admin/setup');
            googleToken = OFF;
            t = await test({ ticket: health.ticket() });
            assert.strictEqual(await reasonOf(), 'disabled_client');
            await db.prepare("UPDATE signin_provider_health SET checked_at = ? WHERE provider = 'google'").run(Date.now() + 60 * 60 * 1000);
            googleToken = PASS;
            t = await test({ ticket: Date.now() });
            assert.strictEqual(t.ok, true, `a pass after a clock that ran ahead is recorded: ${t.message}`);
            assert.strictEqual(await reasonOf(), null, 'Google is usable again');
            assert.ok((await listed()).includes('google'), 'and offered on the sign-in page');
            // Inside the margin the order still holds: a Test that started a little later than this one stands.
            googleToken = OFF;
            const later = Date.now() + 2 * 60 * 1000;
            t = await test({ ticket: later });
            assert.strictEqual(await reasonOf(), 'disabled_client');
            googleToken = PASS;
            t = await test({ ticket: later - 1 });
            assert.match(t.message, /^Unknown: a newer Test of these settings is already recorded/, 'an older answer still does not stand over a newer one');
            assert.strictEqual(await reasonOf(), 'disabled_client');
            t = await test({ ticket: health.ticket(later + 1) });
            assert.strictEqual(await reasonOf(), null);

            // Setup's twin (setup.js latestTests): its last answer is ordered by the same tickets.
            const owner = (await db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get()).id;
            const row = (key, passed, ticket) => db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)')
                .run(owner, 'ai_config_test', JSON.stringify({ service: 'probe', namespace: 'probe.clock', key, passed, message: passed ? 'It works.' : 'It did not work.', ticket, tested_at: new Date().toISOString() }));
            await row('ahead', false, Date.now() + 60 * 60 * 1000);   // written while the clock ran an hour ahead
            await row('near', false, health.ticket() + 1000);         // started a second after the next one: it stands
            await row('ahead', true, health.ticket());
            await row('near', true, health.ticket());
            const shown = await latestTests(db);
            assert.strictEqual(shown.get('probe|probe.clock|ahead').passed, true, 'Setup shows the pass, not an answer from an hour ahead');
            assert.strictEqual(shown.get('probe|probe.clock|near').passed, false, 'inside the margin the Test that started later still stands');
        }

        // ── Setup's row knows a passing Test is of the settings saved now (main's registrar rule, #1787) ──
        // A key's `digest` is its own saved value; `tested` compares a pass with what that Test tried: one key, or all of
        // a sign-in provider's fields (testScope). A pass of Google's settings is tested until any of them changes.
        {
            const { keyRow } = require('../server/admin/setup');
            const { triedDigest, testedDigest } = require('../server/admin/ai-config-proxy');
            const prop = { type: 'string', 'x-owner-input': { test: true } };
            const rowOf = (service, ns, key, tried) => keyRow(service, ns, key, prop,
                new Map([[`${service}|${ns.namespace}|${key}`, { passed: true, message: 'It works.', at: '2026-12-25T00:00:00Z', tried }]]));
            const signin = { namespace: 'network.signin', values: { 'google.client_id': 'cid-1', 'google.client_secret_hint': 'h-1' } };
            const triedNow = testedDigest('network', 'network.signin', 'google.client_id', signin.values);
            let r = rowOf('network', signin, 'google.client_id', triedNow);
            assert.ok(r.last_test && r.last_test.passed, 'the pass is shown');
            assert.strictEqual(r.tested, true, 'a sign-in provider\'s pass of the settings saved now is tested');
            assert.strictEqual(r.digest, triedDigest('network', 'network.signin', 'google.client_id', 'cid-1', null), 'the row binds to its own value');
            r = rowOf('network', { ...signin, values: { ...signin.values, 'google.client_secret_hint': 'h-2' } }, 'google.client_id', triedNow);
            assert.ok(!r.tested && !r.last_test, 'another field of the provider saved since: the pass no longer counts');
            const one = { namespace: 'domains.registrar', values: { namecheap_api_user: 'u-1' } };
            r = rowOf('domains', one, 'namecheap_api_user', triedDigest('domains', 'domains.registrar', 'namecheap_api_user', 'u-1', null));
            assert.strictEqual(r.tested, true, 'a one-key Test is tested by its own digest, as before');
        }

        console.log = quiet;
        console.log('sign-in provider unavailable: switched-off app hidden, refused in plain words, back after a passing Test: passed');
    } finally {
        await new Promise((res) => server.close(res));
    }
})().catch((err) => { console.log = console.error.bind(console); console.error(err); process.exit(1); });
