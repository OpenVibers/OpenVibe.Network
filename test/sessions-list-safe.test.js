'use strict';
// Active Sessions on /my shows each device name as text (1605 recheck, 12-22). The list was built with innerHTML from
// device_name, which POST /api/auth/sessions takes as free text from any holder of the person's token; the page allows
// inline script, so a device name like <img onerror=…> ran on the account page, beside the sign-in token.
//   1. Page: a device name full of markup is shown as text, nothing in it becomes an element; Revoke sends one DELETE
//      however often it is pressed while that DELETE runs.
//   2. Server: POST /api/auth/sessions keeps device_name to plain text of at most 100 characters: a control character
//      (a NUL was a 500) becomes a space and the cut never splits an emoji. DELETE /api/auth/sessions/<not an id>
//      revokes nothing and answers so, not a 500; another account's id revokes nothing either.
//   node test/sessions-list-safe.test.js (or npm test -- sessions-list-safe)
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const EVIL = '<img src=x onerror="globalThis.pwned=1"><b>Phone</b>';

// The source of one top-level function, up to the first closing brace at column 0.
function fnSource(src, name) {
    const start = src.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `${name} exists`);
    const end = src.indexOf('\n}\n', start);
    return src.slice(start, end + 3);
}

async function pagePart() {
    const { parseHTML } = require('linkedom');
    const { document, window } = parseHTML(read('public/my.html'));
    const calls = [];
    let release;
    const ctx = {
        document, window, navigator: { onLine: true }, console, Date, Number, Promise,
        isAnonSession: () => false, alert: () => {}, securityReadToken: () => 'tok',
        apiFetch: async (p, opts = {}) => {
            calls.push([opts.method || 'GET', p]);
            if (opts.method === 'DELETE') { await new Promise((r) => { release = r; }); return { ok: true, revoked: true }; }
            return { sessions: [{ id: 7, device_name: EVIL, ip: '203.0.113.9', last_used: '2026-12-22T10:00:00Z' }] };
        },
    };
    vm.createContext(ctx);
    const core = read('public/js/my/core.js');
    const security = read('public/js/my/security.js');
    vm.runInContext([fnSource(core, 'isRetryableLoadError'), fnSource(core, 'showLoadFailed'),
        fnSource(security, 'loadSessions'), fnSource(security, 'revokeSession')].join('\n') + '\nthis.loadSessions = loadSessions;', ctx);

    await ctx.loadSessions();
    const list = document.getElementById('sessions-list');
    assert.strictEqual(list.querySelectorAll('img, b').length, 0, 'markup in a device name never becomes an element');
    assert.ok(list.textContent.includes(EVIL), 'the device name is shown as the text it is');
    assert.ok(list.textContent.includes('IP: 203.0.113.9'));
    assert.strictEqual(ctx.pwned, undefined);

    const revoke = [...list.querySelectorAll('button')].find((b) => b.textContent === 'Revoke');
    assert.ok(revoke, 'each session has Revoke');
    assert.strictEqual(revoke.getAttribute('type'), 'button');
    // A browser sends no click to a disabled button (linkedom does): press like a browser.
    const press = (b) => { if (!b.disabled) b.click(); };
    press(revoke); press(revoke); press(revoke);
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(calls.filter(([m]) => m === 'DELETE'), [['DELETE', '/api/auth/sessions/7']], 'one press, one revoke');
    release();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(calls.filter(([m]) => m === 'GET').length, 2, 'the list is read again after the revoke');

    // A long name wraps inside its row instead of pushing Revoke off a 390 px phone.
    assert.match(read('public/css/my.css'), /\.session-row > div \{ flex: 1; min-width: 0; overflow-wrap: anywhere; \}/);
}

async function serverPart() {
    const express = require('express');
    const bcrypt = require('bcryptjs');
    const cookieParser = require('cookie-parser');
    // test/run.js preloads a migrated database; run alone, this file loads the same preload itself.
    if (!globalThis.__ovNetworkTestDb) await import(require('url').pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href);
    require('../server/async-routes');   // as server/index.js: a rejected handler answers 500 instead of hanging
    const { initDb } = require('../server/db/database');
    const auth = require('../server/auth/routes');
    const db = await initDb();
    await db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(93, 'sess_names', bcrypt.hashSync('test-only-password', 4));
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const app = express(); app.use(express.json()); app.use(cookieParser());
    Object.assign(app.locals, { db, config, ...keys }); app.use('/api/auth', auth);
    app.use((err, req, res, next) => res.status(500).json({ error: 'internal' }));   // eslint-disable-line no-unused-vars
    const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.on('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api/auth`;
    const token = auth.signToken(await db.prepare('SELECT * FROM users WHERE id = 93').get(), keys.privateKey, config);
    const create = (body) => fetch(base + '/sessions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'user-agent': 'TestAgent/1.0' }, body: JSON.stringify(body) }).then((r) => r.status);
    const revoke = (id, as = token) => fetch(base + '/sessions/' + id, { method: 'DELETE', headers: { authorization: `Bearer ${as}` } }).then(async (r) => [r.status, await r.json()]);
    const last = async () => (await db.prepare('SELECT device_name FROM user_sessions WHERE user_id = 93 ORDER BY id DESC LIMIT 1').get()).device_name;
    try {
        assert.strictEqual(await create({ device_name: EVIL.repeat(200) }), 200);
        assert.strictEqual((await last()).length, 100, 'a device name is cut to 100 characters');
        assert.strictEqual(await create({ device_name: { html: EVIL } }), 200, 'a device name that is not text is not stored');
        assert.strictEqual(await last(), 'TestAgent/1.0', 'it falls back to the browser name');
        assert.strictEqual(await create({ device_name: '  Laptop  ' }), 200);
        assert.strictEqual(await last(), 'Laptop');
        assert.strictEqual(await create({ device_name: 'Lap\u0000top\nPhone' }), 200, 'a NUL in a device name is not a 500');
        assert.strictEqual(await last(), 'Lap top Phone', 'control characters become a space');
        assert.strictEqual(await create({ device_name: 'a' + '\u{1F600}'.repeat(60) }), 200);
        const cut = await last();
        assert.ok(!cut.includes('\uFFFD') && /\u{1F600}$/u.test(cut), 'the cut at 100 keeps whole characters');

        const own = (await db.prepare('SELECT id FROM user_sessions WHERE user_id = 93 AND is_active = 1 ORDER BY id LIMIT 1').get()).id;
        await db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(94, 'sess_other', bcrypt.hashSync('test-only-password', 4));
        const other = auth.signToken(await db.prepare('SELECT * FROM users WHERE id = 94').get(), keys.privateKey, config);
        assert.deepStrictEqual(await revoke(own, other), [200, { ok: true, revoked: false }], "another account cannot revoke this one's session");
        for (const bad of ['abc', '99999999999999999999', '0', '-1', '1.5']) {
            assert.deepStrictEqual(await revoke(encodeURIComponent(bad)), [200, { ok: true, revoked: false }], `DELETE /sessions/${bad} revokes nothing, not a 500`);
        }
        assert.deepStrictEqual(await revoke(own), [200, { ok: true, revoked: true }]);
        assert.strictEqual((await revoke(own))[0], 200, 'a retry after a timeout is answered too');
        assert.strictEqual((await db.prepare('SELECT is_active FROM user_sessions WHERE id = ?').get(own)).is_active, 0);
    } finally {
        server.close();
    }
}

(async () => {
    await pagePart();
    await serverPart();
    console.log('sessions-list-safe: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
