'use strict';
// Sign in with your phone (owner, 2027-01-01; NETWORK_QR_SIGNIN_PAGE): the sign-in page shows the code, a signed-in
// phone picks the number and says yes. The whole flow once, and every refusal: no session, a Bearer (an API key or an
// app's token), an anon, an app token by cookie, a second factor without a recent sign-in, a foreign origin, a wrong
// number, a no, an unknown/used/answered/expired request (one and the same 404), another browser's cookie, the limits
// per account and per address. Nothing of the secret, the number or the cookie is stored or audited in the clear.
//   node test/qr-page-signin.test.js
const assert = require('assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { bootServer } = require('./helpers/boot-server');
const pageSignin = require('../server/auth/qr-page-signin');
const providersPage = require('../server/auth/providers/page');
const { signToken } = require('../server/auth/routes');
const subjects = require('../server/identity/subjects');
const WINDOWS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

for (let i = 0; i < 50; i++) {
    const code = 10 + (i % 90);
    const three = pageSignin.threeChoices(code).split(',').map(Number);
    assert.strictEqual(new Set(three).size, 3, 'three different numbers');
    assert.ok(three.includes(code), 'one of them is the right one');
    assert.deepStrictEqual(three, [...three].sort((a, b) => a - b), 'in rising order, so the place says nothing');
    assert.ok(three.every((n) => n >= 10 && n <= 99), 'two digits each');
}
assert.strictEqual(pageSignin.enabled({ qrSignin: { enabled: true } }), false, 'off by default');
assert.strictEqual(pageSignin.enabled({ qrSignin: { enabled: false, page: true } }), false, 'needs the QR routes mounted');
assert.strictEqual(pageSignin.enabled({ qrSignin: { enabled: true, page: true } }), true);

function setCookies(res) {
    if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
    const one = res.headers.get('set-cookie');
    return one ? [one] : [];
}
const cookieOf = (cookies, name) => {
    for (const raw of cookies) { const m = String(raw).match(new RegExp(`^${name}=([^;]*)`)); if (m) return decodeURIComponent(m[1]); }
    return null;
};

(async () => {
    // The sign-in page carries the panel only when the switch is on, and says anon, never guest.
    const off = (await providersPage.signInPage({ db: null, providers: false, path: '/login' })).html;
    const on = (await providersPage.signInPage({ db: null, providers: false, path: '/login', phone: true })).html;
    assert.ok(!off.includes('id="phone-signin"') && !off.includes('src="/js/login-phone.js"') && !off.includes('phone-signin-open'), 'switch off: no panel, no line, no script');
    assert.ok(on.includes('Or sign in with your phone') && on.includes('Scan it with the camera of a phone where you are signed in'));
    assert.ok(on.includes('Show a code for another phone') && on.includes('/js/login-phone.js'));
    assert.ok(!(await providersPage.signInPage({ db: null, providers: false, path: '/reset-password', phone: true })).html.includes('phone-signin'), 'not on the reset page');
    const words = on.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ');
    assert.ok(!/guest/i.test(words), 'no visible "guest" on the sign-in page');
    assert.ok(words.includes('Continue as an anon'));

    const srv = await bootServer({ env: { NETWORK_QR_SIGNIN: '1', NETWORK_QR_SIGNIN_PAGE: '1' } });
    const db = srv.app.locals.db;
    const config = srv.app.locals.config;
    const privateKey = srv.app.locals.privateKey;
    const alg = privateKey.includes('BEGIN') ? 'RS256' : 'HS256';
    const served = await (await fetch(`${srv.base}/login`)).text();
    assert.ok(served.includes('id="phone-signin"'), 'the served /login has the panel when the switch is on');

    let address = 10;
    const call = async (method, path, { session, bearer, qrp, body, headers = {} } = {}) => {
        const h = { origin: 'https://openvibe.network', 'x-forwarded-for': `198.51.100.${address}`, 'user-agent': WINDOWS_UA, ...headers };
        const cookies = [];
        if (session) cookies.push(`ov_token=${session}`);
        if (qrp) cookies.push(`ov_qrp=${qrp}`);
        if (cookies.length) h.cookie = cookies.join('; ');
        if (bearer) h.authorization = `Bearer ${bearer}`;
        if (body !== undefined) h['content-type'] = 'application/json';
        const res = await fetch(srv.base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: res.status, text, json, setCookies: setCookies(res) };
    };
    const suffix = Math.random().toString(36).slice(2, 8);
    const mkUser = async (name, extra = {}) => {
        const id = (await db.prepare('INSERT INTO users (username, email, password_hash, display_name, subject_id, is_anon) VALUES (?, ?, ?, ?, ?, ?) RETURNING id')
            .run(name, `${name}@example.com`, 'x', name, subjects.newUserSubjectId(), extra.anon ? 1 : 0)).lastInsertRowid;
        return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    };
    const sessionAt = (u, claims) => jwt.sign({ sub: u.id, id: u.id, subject_id: u.subject_id, username: u.username, display_name: u.display_name,
        role: u.role, jti: crypto.randomBytes(8).toString('hex'), ...claims }, privateKey, { algorithm: alg, issuer: config.jwt.issuer, expiresIn: '2h' });

    const owner = await mkUser(`qp${suffix}`);
    let phone = signToken(owner, privateKey, config);
    // Each part below asks from a phone of its own, so the per-account limit is met only where it is tested.
    let phones = 0;
    const freshPhone = async () => { const u = await mkUser(`qn${phones++}${suffix}`); phone = signToken(u, privateKey, config); return u; };
    const phoneAuthTime = jwt.decode(phone).auth_time;

    const start = async () => {
        const r = await call('POST', '/auth/qr/page/start', { body: {} });
        assert.strictEqual(r.status, 201, r.text);
        const [p, id, secret] = new URL(r.json.url).hash.slice(1).split('.');
        assert.strictEqual(p, 'p', 'the link says which direction it is');
        return { ...r, id, secret, code: r.json.code, qrp: cookieOf(r.setCookies, 'ov_qrp') };
    };
    const view = (req, opts = {}) => call('POST', '/auth/qr/page/view', { session: phone, body: { id: req.id, secret: req.secret }, ...opts });
    const answer = (req, approve, code, opts = {}) => call('POST', '/auth/qr/page/answer', { session: phone, body: { id: req.id, secret: req.secret, approve, code }, ...opts });
    const status = (qrp) => call('GET', '/auth/qr/page/status', { qrp });

    // ── The whole flow, once ──
    const a = await start();
    assert.match(a.json.qr_svg, /^<svg\b/);
    assert.match(a.code, /^[1-9][0-9]$/);
    assert.match(a.secret, /^[0-9a-f]{32}$/, 'a 128-bit secret, only in the fragment');
    assert.ok(Date.parse(a.json.expires_at) - Date.now() <= 120000 && Date.parse(a.json.expires_at) - Date.now() > 110000, 'two minutes');
    const set = a.setCookies.find((c) => c.startsWith('ov_qrp='));
    for (const part of [/HttpOnly/i, /Secure/i, /SameSite=Strict/i, /Path=\/auth\/qr\/page/i]) assert.match(set, part);
    const row = await db.prepare('SELECT * FROM qr_page_requests WHERE id = ?').get(a.id);
    const stored = JSON.stringify(row);
    assert.ok(!stored.includes(a.secret) && !stored.includes(a.qrp), 'secret and cookie stored only as hashes');
    assert.notStrictEqual(row.code_hash, a.code);
    assert.strictEqual(row.user_id, null, 'nobody owns a request until a phone says yes');

    assert.deepStrictEqual((await status(a.qrp)).json, { state: 'waiting' });
    const seen = await view(a);
    assert.strictEqual(seen.status, 200, seen.text);
    assert.strictEqual(seen.json.device, 'Windows · Chrome', 'browser and system, no address');
    assert.ok(seen.json.asked_at, 'and when');
    assert.strictEqual(seen.json.choices.length, 3);
    assert.ok(seen.json.choices.includes(a.code));
    assert.deepStrictEqual((await view(a)).json.choices, seen.json.choices, 'the same three every time');
    assert.ok(!('code' in seen.json), 'the phone is never told which one');

    const yes = await answer(a, true, a.code);
    assert.strictEqual(yes.status, 200, yes.text);
    assert.strictEqual(yes.json.state, 'approved');
    const done = await status(a.qrp);
    assert.strictEqual(done.status, 200, done.text);
    assert.strictEqual(done.json.signed_in, true);
    assert.strictEqual(done.json.user.id, owner.id);
    const made = jwt.decode(cookieOf(done.setCookies, 'ov_token'));
    assert.strictEqual(made.sub, owner.id, 'an ordinary session cookie');
    assert.strictEqual(made.auth_time, phoneAuthTime, 'the new session inherits the phone\'s sign-in time');
    assert.strictEqual(made.mfa_time, undefined, 'and never a second factor');
    assert.strictEqual(done.json.token, cookieOf(done.setCookies, 'ov_token'));
    assert.strictEqual((await status(a.qrp)).status, 404, 'once');
    const notice = (await db.prepare("SELECT title, message, url FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 1").get(owner.id));
    assert.strictEqual(notice.title, 'New sign-in');
    assert.match(notice.message, /Windows · Chrome signed in with your phone\. If this was not you, end it under Active Sessions\./);
    assert.match(notice.url, /\/my#security$/);
    const audits = JSON.stringify(await db.prepare("SELECT action, details FROM audit_log WHERE action LIKE 'qr_page_signin_%'").all());
    assert.ok(audits.includes('qr_page_signin_approved') && audits.includes('qr_page_signin_used'));
    assert.ok(!audits.includes(a.secret) && !audits.includes(a.qrp) && !audits.includes('198.51.100'), 'no secret, cookie or address in the audit');

    // ── Unknown, used, answered, expired, guessed: one 404 ──
    await freshPhone();
    const nf = (await view({ id: a.id, secret: a.secret })).text;
    assert.strictEqual(JSON.parse(nf).error, 'not_found', 'used');
    const b = await start();
    const shapes = [
        await view({ id: 'Z'.repeat(26), secret: b.secret }),
        await view({ id: b.id, secret: crypto.randomBytes(16).toString('hex') }),
        await view({ id: b.id, secret: 'nope' }),
    ];
    await db.prepare('UPDATE qr_page_requests SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), b.id);
    shapes.push(await view(b), await answer(b, true, b.code), await status(b.qrp));
    for (const r of shapes) { assert.strictEqual(r.status, 404); assert.strictEqual(r.text, nf); }

    // ── A wrong number ends it; a no ends it; neither signs anyone in ──
    await freshPhone();
    const c = await start();
    const wrong = (await view(c)).json.choices.find((n) => n !== c.code);
    const bad = await answer(c, true, wrong);
    assert.strictEqual(bad.status, 403);
    assert.strictEqual(bad.json.error, 'wrong_number');
    assert.strictEqual((await answer(c, true, c.code)).status, 404, 'one pick only');
    const cs = await status(c.qrp);
    assert.strictEqual(cs.json.state, 'denied');
    assert.ok(!cookieOf(cs.setCookies, 'ov_token'));
    assert.strictEqual((await answer({ id: c.id, secret: c.secret }, true, '')).status, 404);
    const d = await start();
    assert.strictEqual((await answer(d, true, 'ab')).status, 400, 'a yes needs a number');
    assert.strictEqual((await answer(d, false)).json.state, 'denied');
    assert.strictEqual((await status(d.qrp)).json.state, 'denied');

    // ── Only this browser can finish: no cookie, another cookie ──
    await freshPhone();
    const e = await start();
    assert.strictEqual((await status(null)).status, 404);
    assert.strictEqual((await status(crypto.randomBytes(16).toString('hex'))).status, 404);
    const renewed = await call('POST', '/auth/qr/page/start', { qrp: e.qrp, body: {} });
    assert.strictEqual(renewed.status, 201);
    assert.strictEqual((await view(e)).status, 404, 'a renewed code ends the one before it');

    // ── Only a full session on the phone may say yes ──
    await freshPhone();
    const f = await start();
    const refuse = async (why, opts, code, error) => {
        for (const r of [await view(f, opts), await answer(f, true, f.code, opts)]) {
            assert.strictEqual(r.status, code, `${why}: ${r.text}`);
            if (error) assert.strictEqual(r.json.error, error, why);
        }
    };
    await refuse('no session', { session: null }, 401);
    await refuse('a Bearer, as an API key or a script sends it', { session: null, bearer: phone }, 403, 'full_session_required');
    await refuse('a Bearer next to the cookie', { bearer: phone }, 403, 'full_session_required');
    const anon = await mkUser(`anon${suffix}`, { anon: true });
    await refuse('an anon', { session: signToken(anon, privateKey, config) }, 403, 'full_session_required');
    await refuse('an app token in the cookie', { session: sessionAt(await freshPhone(), { client_id: 'some-app', scope: 'openid profile', auth_time: phoneAuthTime }) }, 403, 'full_session_required');
    await refuse('a foreign origin', { headers: { origin: 'https://openvibe.network.evil.example' } }, 403);
    const guarded = await mkUser(`qf${suffix}`);
    await db.prepare('INSERT INTO user_mfa (user_id, secret_ciphertext, generation) VALUES (?, ?, ?)').run(guarded.id, 'sealed', 'g1');
    const now = Math.floor(Date.now() / 1000);
    const stale = await view(f, { session: sessionAt(guarded, { auth_time: now - 3600, mfa_time: now - 3600 }) });
    assert.strictEqual(stale.status, 401);
    assert.strictEqual(stale.json.error, 'reauth_required');
    assert.match(stale.json.reauth_url, /\/login\?reauth=1&return=%2Fq$/, 'sent to sign in again, back to /q, no secret in it');
    assert.strictEqual((await view(f, { session: sessionAt(guarded, { auth_time: now - 60 }) })).status, 401, 'fresh, but without the factor');
    assert.strictEqual((await view(f, { session: sessionAt(guarded, { auth_time: now - 60, mfa_time: now - 60 }) })).status, 200, 'a recent sign-in with the factor');
    assert.strictEqual((await status(f.qrp)).json.state, 'waiting', 'nothing refused above answered the request');

    // ── Two polls at once after a yes: exactly one session; a person banned after the yes gets none ──
    const racer = await freshPhone();
    const g = await start();
    assert.strictEqual((await answer(g, true, g.code)).json.state, 'approved');
    const sessionsOf = async (u) => Number((await db.prepare('SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = ?').get(u.id)).n);
    const before = await sessionsOf(racer);
    const both = await Promise.all([status(g.qrp), status(g.qrp)]);
    assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 404], 'one wins, the other sees the same 404');
    assert.strictEqual(await sessionsOf(racer), before + 1, 'exactly one device session');
    const banned = await freshPhone();
    const k = await start();
    assert.strictEqual((await answer(k, true, k.code)).json.state, 'approved');
    await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(banned.id);
    const kb = await status(k.qrp);
    assert.strictEqual(kb.json.state, 'denied');
    assert.ok(!cookieOf(kb.setCookies, 'ov_token'), 'no session for a banned account');

    // ── Limits: 20 looks and answers per account, 30 codes per address, in 15 minutes ──
    const heavy = await mkUser(`qx${suffix}`);
    const heavyPhone = signToken(heavy, privateKey, config);
    address = 40;
    let last;
    for (let i = 0; i < 21; i++) last = await view({ id: 'Z'.repeat(26), secret: f.secret }, { session: heavyPhone });
    assert.strictEqual(last.status, 429, 'per account');
    address = 41;
    await freshPhone();
    assert.strictEqual((await view(f, { session: phone })).status, 200, 'another account is not held back');
    address = 60;
    for (let i = 0; i < 31; i++) last = await call('POST', '/auth/qr/page/start', { body: {} });
    assert.strictEqual(last.status, 429, 'per address');
    address = 61;
    assert.strictEqual((await call('POST', '/auth/qr/page/start', { body: {} })).status, 201, 'another address is not held back');

    // ── The sweep deletes what ran out ──
    await db.prepare('UPDATE qr_page_requests SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), f.id);
    await srv.app.locals.qrSignin.sweep();
    assert.ok(!(await db.prepare('SELECT 1 AS ok FROM qr_page_requests WHERE id = ?').get(f.id)));

    console.log('qr-page-signin: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
