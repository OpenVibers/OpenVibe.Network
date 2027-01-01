'use strict';
// What signing up and Edit Profile take as an email address, against the real server (review of 7ec51e0b; the rule
// itself is server/auth/address-check.js since #1939):
//   - a username typed as an address is refused in words, a real one is taken;
//   - an address longer than 254 characters is refused (it used to be stored and then refused by the mail provider
//     on every try);
//   - the length is checked before the pattern: the pattern takes minutes on a long string, and POST /register is
//     open to anyone signed out, so one request must not hold the server.
//   node --import ./test/helpers/pg-preload.mjs test/register-email-shape.test.js
const assert = require('assert');
const { bootServer } = require('./helpers/boot-server');

(async () => {
    const srv = await bootServer();
    const db = srv.app.locals.db;
    const call = async (path, { token, body, method = 'GET' } = {}) => {
        const r = await fetch(srv.base + path, { method, headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130',
            ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        let data = null;
        try { data = JSON.parse(text); } catch { /* not JSON */ }
        return { status: r.status, data };
    };
    const NO = 'That email address does not look valid.';
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('registration_open', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
    const join = (username, email) => call('/api/auth/register', { method: 'POST', body: { username, password: 'fixture-password', email } });
    // Shaped like an address the pattern has to walk back over again and again: run before the length, this one
    // request holds the server for many seconds (about an hour at the 1 MB body limit). Read length first, it is
    // answered at once.
    const slow = `a@${'.'.repeat(100000)} x`;
    const quickly = async (what, run) => {
        const started = Date.now();
        const r = await run();
        assert.ok(Date.now() - started < 5000, `${what} answers at once, not after walking the pattern (${Date.now() - started} ms)`);
        return r;
    };

    let r = await join('riotonly', 'RiotOnly');
    assert.deepStrictEqual([r.status, r.data.error, r.data.code], [400, NO, 'email.form'], 'a username is no address');
    r = await join('longmail', `a@${'b'.repeat(300)}.network`);
    assert.deepStrictEqual([r.status, r.data.code], [400, 'email.form'], 'more than 254 characters is refused');
    r = await quickly('sign-up', () => join('slowmail', slow));
    assert.deepStrictEqual([r.status, r.data.code], [400, 'email.form'], 'the long address is refused');
    assert.strictEqual(Number((await db.prepare("SELECT COUNT(*) AS c FROM users WHERE username IN ('riotonly', 'longmail', 'slowmail')").get()).c), 0, 'none of them made an account');

    r = await join('goodmail', 'good@mail.openvibe.network');
    assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    const token = r.data.token;

    // Edit Profile makes the same decision: the length first there too.
    r = await quickly('Edit Profile', () => call('/api/auth/profile', { method: 'PUT', token, body: { email: slow } }));
    assert.deepStrictEqual([r.status, r.data.code], [400, 'email.form'], 'Edit Profile refuses the long address');
    r = await call('/api/auth/profile', { method: 'PUT', token, body: { email: 'RiotOnly' } });
    assert.deepStrictEqual([r.status, r.data.error], [400, NO]);
    assert.strictEqual((await db.prepare("SELECT email FROM users WHERE username = 'goodmail'").get()).email, 'good@mail.openvibe.network', 'the address is unchanged');

    console.log('✓ sign-up and Edit Profile refuse what is no address, and a long one at once');
    await srv.close?.();
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
