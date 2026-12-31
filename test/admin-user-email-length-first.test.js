'use strict';
// The owner's "change this person's email" (PUT /api/admin/users/:id/email) makes the same decision as sign-up and Edit
// Profile (server/auth/address-check.js) and the mail queue (mailable): is this an address? It read the pattern before
// the length, and the pattern walks back over and over on a long dotted string (100,000 dots: about 12 s; the 1 MB body
// limit: about 20 minutes), all of it on the one thread that answers every sign-in of the network. Read length first:
//   - an address longer than 254 characters is refused at once, in words, and nothing is saved;
//   - a real address is still taken, and clearing one still works;
//   - only the owner reaches it: a person who is not gets 403 before any of it.
//   node --import ./test/helpers/pg-preload.mjs test/admin-user-email-length-first.test.js
const assert = require('assert');
const { bootServer } = require('./helpers/boot-server');

(async () => {
    const srv = await bootServer();
    const db = srv.app.locals.db;
    const subjects = require('../server/identity/subjects');
    const call = async (path, { token, body, method = 'GET' } = {}) => {
        const r = await fetch(srv.base + path, { method, headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130',
            ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        let data = null;
        try { data = JSON.parse(text); } catch { /* not JSON */ }
        return { status: r.status, data };
    };
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('registration_open', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
    const join = async (username) => {
        const r = await call('/api/auth/register', { method: 'POST', body: { username, password: 'fixture-password', email: `${username}@mail.openvibe.network` } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.data));
        return { token: r.data.token, row: await db.prepare('SELECT * FROM users WHERE username = ?').get(username) };
    };
    const boss = await join('bossmail');
    const target = await join('targetmail');
    const plain = await join('plainmail');
    await db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(boss.row.id);
    process.env.OWNER_SUBJECT = await subjects.ensureUserSubject(db, boss.row);
    const put = (who, email) => call(`/api/admin/users/${target.row.id}/email`, { method: 'PUT', token: who.token, body: { email } });
    const stored = async () => (await db.prepare('SELECT email FROM users WHERE id = ?').get(target.row.id)).email;

    let r = await put(plain, 'other@mail.openvibe.network');
    assert.strictEqual(r.status, 403, 'only the owner changes another person\'s address');

    // Shaped like an address the pattern has to walk back over again and again.
    const slow = `a@${'.'.repeat(100000)} x`;
    const started = Date.now();
    r = await put(boss, slow);
    const took = Date.now() - started;
    assert.deepStrictEqual([r.status, r.data && r.data.error], [400, 'Email address is too long'], JSON.stringify(r.data));
    assert.ok(took < 3000, `a long address is refused at once, not after walking the pattern (${took} ms)`);
    assert.strictEqual(await stored(), 'targetmail@mail.openvibe.network', 'nothing was saved');

    r = await put(boss, `a@${'b'.repeat(300)}.network`);
    assert.deepStrictEqual([r.status, r.data.error], [400, 'Email address is too long']);
    r = await put(boss, 'RiotOnly');
    assert.deepStrictEqual([r.status, r.data.error], [400, 'That does not look like a valid email address']);
    r = await put(boss, 'fixed@mail.openvibe.network');
    assert.deepStrictEqual([r.status, await stored()], [200, 'fixed@mail.openvibe.network'], 'a real address is taken');
    r = await put(boss, '');
    assert.deepStrictEqual([r.status, await stored()], [200, null], 'clearing an address still works');

    console.log('✓ the owner\'s email change reads the length before the pattern');
    await srv.close?.();
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
