'use strict';
// Recovery codes you can count and replace (plan new 6: authenticator/passkey recovery).
//   1. Server: GET /api/auth/mfa says how many unused recovery codes are left, for an authenticator or a passkey-only
//      account; POST /api/auth/mfa/recovery-codes replaces them all, only with the password and a current factor proof,
//      never for an account without a factor (where the password alone would pass), once when sent twice at once.
//   2. Page: the account page says how many are left (and warns at two or fewer), and "Make new recovery codes" shows
//      the new set once, sends one request per press, and says why when it is refused.
//   node test/mfa-recovery-codes.test.js (or npm test -- mfa-recovery-codes)
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const bcrypt = require('bcryptjs');
const cookieParser = require('cookie-parser');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

async function serverPart() {
    process.env.NETWORK_MFA_KEY = crypto.randomBytes(32).toString('hex');
    if (!globalThis.__ovNetworkTestDb) await import(require('url').pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href);
    const { initDb } = require('../server/db/database');
    const auth = require('../server/auth/routes');
    const mfa = require('../server/auth/mfa');
    const db = await initDb();
    const pw = 'test-only-password';
    const realNow = Date.now; let now = realNow(); Date.now = () => now;
    await db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?), (?, ?, ?)')
        .run(81, 'rc_alice', bcrypt.hashSync(pw, 4), 82, 'rc_nofactor', bcrypt.hashSync(pw, 4), 83, 'rc_passkey', bcrypt.hashSync(pw, 4), 84, 'rc_old', bcrypt.hashSync(pw, 4));
    await db.prepare("UPDATE site_settings SET value = 'all' WHERE key = 'mfa_enrollment'").run();
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const app = express(); app.use(express.json()); app.use(cookieParser());
    Object.assign(app.locals, { db, config, ...keys }); app.use('/api/auth', auth);
    const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.on('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api/auth`;
    const user = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    const tokenOf = async (id) => auth.signToken(await user(id), keys.privateKey, config);
    const call = async (p, body, token, cookies) => {
        const res = await fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(cookies ? { cookie: cookies } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: res.status, body: await res.json(), cookies: res.headers.getSetCookie() };
    };
    const pendingOf = (r) => r.cookies.find((s) => s.startsWith('__Host-ov_mfa_pending='))?.split(';')[0];
    // A password sign-in finished with a recovery code: 200 when the code still works.
    const signInWith = async (username, code) => {
        const first = await call('/login', { username, password: pw });
        assert.strictEqual(first.status, 202, 'the password step asks for the second factor');
        return (await call('/mfa/verify', { code }, null, pendingOf(first))).status;
    };
    const left = async (token) => (await call('/mfa', undefined, token)).body;
    try {
        const at = await tokenOf(81);
        let r = await call('/mfa/enroll', { password: pw }, at); assert.strictEqual(r.status, 200);
        const secret = r.body.secret;
        const totp = () => mfa.totp(secret).generate({ timestamp: now });
        r = await call('/mfa/confirm', { code: totp() }, at); assert.strictEqual(r.status, 200);
        const firstSet = r.body.recovery_codes;
        let state = await left(at);
        assert.strictEqual(state.has_factor, true);
        assert.strictEqual(state.recovery_codes_left, 10, 'a new authenticator has ten codes left');

        now += 61000;
        assert.strictEqual(await signInWith('rc_alice', firstSet[0]), 200);
        assert.strictEqual((await left(at)).recovery_codes_left, 9, 'a used code is no longer counted');

        // Refused: no password, a wrong password, a password with no factor proof, someone else's request.
        const before = (await db.prepare('SELECT code_hash FROM mfa_recovery_codes WHERE user_id = 81 ORDER BY code_hash').all()).map((x) => x.code_hash);
        now += 61000;
        assert.strictEqual((await call('/mfa/recovery-codes', { code: totp() }, at)).status, 401, 'password required');
        assert.strictEqual((await call('/mfa/recovery-codes', { password: 'wrong', code: firstSet[1] }, at)).status, 401, 'right password required');
        assert.strictEqual((await call('/mfa/recovery-codes', { password: pw }, at)).status, 401, 'a factor proof is required');
        assert.strictEqual((await call('/mfa/recovery-codes', { password: pw, code: 'ABCDEF0123456789ABCD' }, at)).status, 401, 'an unknown code is refused');
        const after = (await db.prepare('SELECT code_hash FROM mfa_recovery_codes WHERE user_id = 81 ORDER BY code_hash').all()).map((x) => x.code_hash);
        assert.deepStrictEqual(after, before, 'a refused try keeps the old codes');
        await db.prepare('UPDATE user_mfa SET failures = 0, locked_until = 0 WHERE user_id = 81').run();

        // The password and a current authenticator code: ten new codes, the old ones stop working.
        r = await call('/mfa/recovery-codes', { password: pw, code: totp() }, at);
        assert.strictEqual(r.status, 200);
        const secondSet = r.body.recovery_codes;
        assert.strictEqual(secondSet.length, 10); assert.strictEqual(new Set(secondSet).size, 10);
        assert.ok(secondSet.every((c) => /^[A-F0-9]{20}$/.test(c) && !firstSet.includes(c)));
        assert.strictEqual((await left(at)).recovery_codes_left, 10);
        const stored = await db.prepare('SELECT code_hash FROM mfa_recovery_codes WHERE user_id = 81').all();
        assert.ok(stored.every((x) => x.code_hash.startsWith('$2a$10$')), 'only hashes are kept');
        assert.strictEqual(await signInWith('rc_alice', firstSet[2]), 401, 'an old unused code no longer works');
        await db.prepare('UPDATE user_mfa SET failures = 0, locked_until = 0 WHERE user_id = 81').run();
        assert.strictEqual(await signInWith('rc_alice', secondSet[0]), 200, 'a new code works');
        const audit = await db.prepare("SELECT details FROM audit_log WHERE user_id = 81 AND action = 'mfa_recovery_codes_replaced'").all();
        assert.strictEqual(audit.length, 1, 'one audit row');
        assert.ok(!secondSet.some((c) => audit[0].details.includes(c)), 'no code in the audit row');

        // Sent twice at once (a double press, a retry): one new set, and the codes on screen are the ones that work.
        const twice = await Promise.all([call('/mfa/recovery-codes', { password: pw, code: secondSet[1] }, at), call('/mfa/recovery-codes', { password: pw, code: secondSet[2] }, at)]);
        assert.deepStrictEqual(twice.map((x) => x.status).sort(), [200, 401], 'the second request finds the old codes gone');
        const kept = twice.find((x) => x.status === 200).body.recovery_codes;
        await db.prepare('UPDATE user_mfa SET failures = 0, locked_until = 0 WHERE user_id = 81').run();
        assert.strictEqual(await signInWith('rc_alice', kept[0]), 200, 'the set that was shown is the set that works');

        // No factor: nothing to recover, and the password alone must not make codes.
        const nt = await tokenOf(82);
        state = await left(nt);
        assert.strictEqual(state.has_factor, false); assert.strictEqual(state.recovery_codes_left, null);
        assert.strictEqual((await call('/mfa/recovery-codes', { password: pw }, nt)).status, 401, 'no factor, no codes');
        assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM mfa_recovery_codes WHERE user_id = 82').get()).n, 0);

        // A passkey-only account (no authenticator) counts and replaces its codes too, with a recovery code as proof.
        await db.prepare('INSERT INTO user_mfa (user_id, generation, passkey_handle) VALUES (?, ?, ?)').run(83, 'g83', 'h83');
        await db.prepare('INSERT INTO user_passkeys (id, user_id, public_key, counter, name, device_type, backed_up, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('pk83', 83, 'AA', 0, 'Phone', 'multiDevice', true, now);
        const pkCodes = await db.tx(() => mfa.issueRecoveryCodes(db, 83));
        const pt = await tokenOf(83);
        state = await left(pt);
        assert.strictEqual(state.enabled, false); assert.strictEqual(state.has_factor, true); assert.strictEqual(state.recovery_codes_left, 10);
        r = await call('/mfa/recovery-codes', { password: pw, code: pkCodes[0] }, pt);
        assert.strictEqual(r.status, 200, 'a passkey account replaces its codes');
        assert.strictEqual((await left(pt)).recovery_codes_left, 10);

        // An account from before (a factor, every code used up or none stored): says none left, and can make new ones.
        await db.prepare('INSERT INTO user_mfa (user_id, generation, passkey_handle) VALUES (?, ?, ?)').run(84, 'g84', 'h84');
        await db.prepare('INSERT INTO user_passkeys (id, user_id, public_key, counter, name, device_type, backed_up, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('pk84', 84, 'AA', 0, 'Key', 'singleDevice', false, now);
        const ot = await tokenOf(84);
        assert.strictEqual((await left(ot)).recovery_codes_left, 0, 'no codes is 0, not "none needed"');

        // Turned off between the read and the write: once the factor is gone, the password alone makes nothing.
        now += 61000;
        assert.strictEqual((await call('/mfa/disable', { code: totp() }, at)).status, 200);
        assert.strictEqual((await call('/mfa/recovery-codes', { password: pw }, at)).status, 401, 'factor removed, no codes');
        assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM mfa_recovery_codes WHERE user_id = 81').get()).n, 0);

        // A failed read is a failure, never "no codes left".
        const realPrepare = db.prepare.bind(db);
        db.prepare = (sql) => { if (/COUNT\(\*\) AS n FROM mfa_recovery_codes/.test(sql)) throw new Error('down'); return realPrepare(sql); };
        try { assert.strictEqual((await call('/mfa', undefined, pt)).status, 503, 'a failed count is an error'); }
        finally { db.prepare = realPrepare; }
    } finally {
        Date.now = realNow;
        server.close();
    }
}

async function pagePart() {
    const { parseHTML } = require('linkedom');
    const { document, window } = parseHTML(read('public/my.html'));
    Object.defineProperty(Object.getPrototypeOf(document.createElement('form')), 'elements', { configurable: true,
        get() { return Object.fromEntries([...this.querySelectorAll('[name]')].map((el) => [el.getAttribute('name'), el])); } });
    window.PublicKeyCredential = function PublicKeyCredential() {};
    window.networkPasskeys = { authenticate: async () => ({ proof: 'one-proof' }), explain: (e) => e.message };
    const CODES = Array.from({ length: 10 }, (_, i) => String(i).repeat(20));
    const sent = [];
    let state; let answer;
    const ctx = {
        document, window, navigator: { onLine: true }, console, Date, Number, Object, JSON, FormData: class { constructor() {} get() { return ''; } },
        isAnonSession: () => false, isRetryableLoadError: () => false, showLoadFailed: () => {},
        securityReadToken: () => 'tok',   // the header's account (security-section-on-open.test.js tests the check)
        apiFetch: async (p, opts) => {
            if (!opts || !opts.method) return state;
            sent.push({ p, body: JSON.parse(opts.body) });
            if (answer instanceof Error) throw answer;
            return answer;
        },
    };
    vm.createContext(ctx);
    vm.runInContext(read('public/js/my/mfa.js') + '\nthis.loadMfaSettings = loadMfaSettings;', ctx);
    const card = document.getElementById('mfa-settings');
    const tick = () => new Promise((r) => setImmediate(r));
    const button = (text) => [...card.querySelectorAll('button')].find((b) => b.textContent === text);

    // No factor and the pilot off: nothing to show.
    state = { available: false, enabled: false, has_factor: false, recovery_codes_left: null, devices: [] };
    await ctx.loadMfaSettings();
    assert.strictEqual(card.hidden, true);
    // A passkey-only account with the pilot off: the count shows, the enrollment form does not.
    state = { available: false, enabled: false, has_factor: true, recovery_codes_left: 2, devices: [] };
    await ctx.loadMfaSettings();
    assert.strictEqual(card.hidden, false);
    assert.match(card.textContent, /Only 2 recovery codes left\. Make new ones before you run out\./);
    assert.ok(!/Current password/.test(card.querySelector('[data-controls]').textContent), 'no enrollment form while it is off');
    state = { available: true, enabled: true, has_factor: true, recovery_codes_left: 0, devices: [] };
    await ctx.loadMfaSettings();
    assert.match(card.textContent, /No recovery codes left\./);
    state = { available: true, enabled: true, has_factor: true, recovery_codes_left: 7, devices: [] };
    await ctx.loadMfaSettings();
    assert.match(card.textContent, /Recovery codes left: 7 of 10\./);

    // Make new codes: refused first (says why, keeps the form), then one press while busy sends one request.
    button('Make new recovery codes').click();
    const form = card.querySelector('[data-recovery] form');
    assert.ok(form, 'the form opens');
    assert.match(form.textContent, /Your old recovery codes will stop working\./);
    assert.ok(button('Verify with a passkey'), 'a passkey can be the proof');
    assert.strictEqual(button('Verify with a passkey').getAttribute('type'), 'button', 'verifying does not submit');
    form.elements.password.value = 'pw'; form.elements.code.value = '123456';
    answer = Object.assign(new Error('Enter your password and a current code, or verify with a passkey.'), { status: 401 });
    form.dispatchEvent(new window.Event('submit')); await tick();
    assert.match(form.textContent, /Enter your password and a current code/);
    assert.strictEqual(card.querySelector('pre'), null, 'no codes on a refusal');
    assert.strictEqual(form.querySelector('[type="submit"]').disabled, false, 'it can be tried again');
    button('Verify with a passkey').click(); await tick();
    assert.match(form.textContent, /Passkey verified for one change\./);
    answer = { recovery_codes: CODES };
    sent.length = 0;
    form.dispatchEvent(new window.Event('submit')); form.dispatchEvent(new window.Event('submit')); await tick();
    assert.strictEqual(sent.length, 1, 'one request per press');
    assert.deepStrictEqual(sent[0], { p: '/api/auth/mfa/recovery-codes', body: { password: 'pw', code: '123456', proof: 'one-proof' } });
    const pre = card.querySelector('pre');
    assert.ok(pre && CODES.every((c) => pre.textContent.includes(c)), 'the new codes are shown');
    assert.match(card.textContent, /Save these new recovery codes now\..*Your old codes no longer work\./);
    state = { available: true, enabled: true, has_factor: true, recovery_codes_left: 10, devices: [] };
    button('I saved my codes').click(); await tick();
    assert.strictEqual(card.querySelector('pre'), null, 'gone once saved');
    assert.match(card.textContent, /Recovery codes left: 10 of 10\./);
}

(async () => {
    await serverPart();
    await pagePart();
    console.log('mfa-recovery-codes: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
