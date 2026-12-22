'use strict';
// The account hub's Security section loads reliably (plan new 32). Opening it reads sessions, the authenticator,
// passkeys, signed-in apps and blocks at once; a phone and a desktop behind one address doing that a few times had
// failures that the page's one retry did not cure.
//   1. Server: reading your own authenticator or passkey state (GET) no longer spends the 30-a-minute attempt budget,
//      and attempts do not spend the reads'. Both stay bounded.
//   2. Page: a card whose read failed says so and offers Try again; it is never a silent hide or a fake "nothing here".
//   node test/security-section-loads.test.js (or npm test -- security-section-loads)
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

// The source of one top-level function, up to the first closing brace at column 0.
function fnSource(src, name) {
    const start = src.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `${name} exists`);
    const end = src.indexOf('\n}\n', start);
    return src.slice(start, end + 3);
}

async function serverPart() {
    process.env.NETWORK_MFA_KEY = crypto.randomBytes(32).toString('hex');
    // test/run.js preloads a migrated database; run alone, this file loads the same preload itself.
    if (!globalThis.__ovNetworkTestDb) await import(require('url').pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href);
    const { initDb } = require('../server/db/database');
    const auth = require('../server/auth/routes');
    const db = await initDb();
    await db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(91, 'sec_reads', bcrypt.hashSync('test-only-password', 4));
    await db.prepare("UPDATE site_settings SET value = 'all' WHERE key = 'mfa_enrollment'").run();
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const app = express(); app.use(express.json()); app.use(cookieParser());
    Object.assign(app.locals, { db, config, ...keys }); app.use('/api/auth', auth);
    const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.on('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api/auth`;
    const user = await db.prepare('SELECT * FROM users WHERE id = 91').get();
    const token = auth.signToken(user, keys.privateKey, config);
    const call = (p, body) => fetch(base + p, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).then((r) => r.status);
    try {
        // Forty Security loads at once, from one address: every read answers (30 a minute refused the 31st).
        const reads = await Promise.all(Array.from({ length: 40 }, () => [call('/mfa'), call('/passkeys')]).flat());
        assert.deepStrictEqual([...new Set(reads)], [200], 'concurrent state reads are all answered');
        // Those reads spent nothing of the attempt budget: a wrong password is a 401, not a 429.
        assert.strictEqual(await call('/mfa/enroll', { password: 'wrong' }), 401, 'reads do not use up attempts');
        assert.strictEqual(await call('/passkeys/remove', { password: 'wrong', id: 'x' }), 401, 'nor passkey attempts');
        // Attempts keep their limit: 30 a minute per address.
        const attempts = [];
        for (let i = 0; i < 30; i++) attempts.push(await call('/mfa/enroll', { password: 'wrong' }));
        assert.strictEqual(attempts.filter((s) => s === 429).length, 1, 'the 31st attempt in the minute is refused');
        assert.strictEqual(await call('/mfa/enroll', { password: 'wrong' }), 429);
        // ...and spending them does not lock the person out of reading their own settings.
        assert.strictEqual(await call('/mfa'), 200, 'attempts do not use up reads');
        // Reads stay bounded: 120 a minute per address (40 + 1 spent above).
        const more = [];
        for (let i = 0; i < 79; i++) more.push(await call('/mfa'));
        assert.deepStrictEqual([...new Set(more)], [200]);
        assert.strictEqual(await call('/mfa'), 429, 'the 121st read in the minute is refused');
    } finally {
        server.close();
    }
}

class Node {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.className = ''; this.hidden = false; this.listeners = {}; this._text = ''; this.style = {}; this.disabled = false; this.innerHTML = ''; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    append(...kids) { for (const k of kids) this.children.push(typeof k === 'string' ? Object.assign(new Node('#text'), { _text: k }) : k); }
    appendChild(k) { this.append(k); return k; }
    replaceChildren(...kids) { this.children = []; this.innerHTML = ''; this.append(...kids); }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    click() { (this.listeners.click || []).forEach((fn) => fn({})); }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    find(pred) { for (const c of this.children) { if (pred(c)) return c; const f = c.find(pred); if (f) return f; } return null; }
}

async function pagePart() {
    const core = read('public/js/my/core.js');
    const security = read('public/js/my/security.js');
    const src = [fnSource(core, 'isRetryableLoadError'), fnSource(core, 'showLoadFailed'),
        fnSource(security, 'loadSessions'), fnSource(security, 'loadApps'), fnSource(security, 'loadBlocks'),
        read('public/js/my/mfa.js'), read('public/js/my/passkeys.js')].join('\n');
    const els = Object.fromEntries(['sessions-list', 'apps-list', 'blocks-list', 'mfa-settings', 'passkey-settings'].map((id) => [id, new Node('div')]));
    els['mfa-settings'].hidden = els['passkey-settings'].hidden = true;
    const answers = {};   // path → a queue of answers: an Error to throw, or a body
    const ctx = {
        document: { getElementById: (id) => els[id] || null, createElement: (t) => new Node(t) },
        navigator: { onLine: true },
        window: { PublicKeyCredential: function PublicKeyCredential() {} },
        isAnonSession: () => false,
        apiFetch: async (p) => { const a = answers[p].shift(); if (a instanceof Error) throw a; return a; },
        Date, Number, console,
    };
    vm.createContext(ctx);
    vm.runInContext(src + '\nthis.loaders = { loadSessions, loadApps, loadBlocks, loadMfaSettings, loadPasskeySettings };', ctx);
    const fail = (status) => Object.assign(new Error('Too many requests'), { status });
    const tick = () => new Promise((r) => setImmediate(r));
    const again = (el) => el.find((n) => n.className.includes('load-again'));

    // Every card's read comes back 429 (after apiFetch's own retry): each says so, with Try again.
    Object.assign(answers, { '/api/auth/sessions': [fail(429)], '/api/auth/apps': [fail(429)], '/api/v1/me/blocks': [fail(503)],
        '/api/auth/mfa': [fail(429)], '/api/auth/passkeys': [fail(429)] });
    const L = ctx.loaders;
    await Promise.all([L.loadSessions(), L.loadApps(), L.loadBlocks(), L.loadMfaSettings(), L.loadPasskeySettings()]);
    assert.match(els['sessions-list'].textContent, /^Could not load your sessions: too many requests just now/);
    assert.match(els['apps-list'].textContent, /^Could not load your signed-in apps/);
    assert.match(els['blocks-list'].textContent, /^Could not load the people you blocked\./, 'a 5xx is not called "too many"');
    assert.doesNotMatch(els['blocks-list'].textContent, /You have not blocked anyone/, 'never the empty state');
    assert.strictEqual(els['mfa-settings'].hidden, false, 'a failed authenticator read is shown, not hidden');
    assert.match(els['mfa-settings'].textContent, /^AuthenticatorCould not load your authenticator settings/);
    assert.strictEqual(els['passkey-settings'].hidden, false);
    assert.match(els['passkey-settings'].textContent, /Could not load your passkeys/);
    for (const id of Object.keys(els)) {
        const button = again(els[id]);
        assert.ok(button, `${id} offers Try again`);
        assert.strictEqual(button.type, 'button');
        assert.strictEqual(els[id].find((n) => n.attrs.role === 'status') !== null, true, `${id} announces the failure`);
    }

    // Try again reads once more and shows the real answer.
    answers['/api/auth/sessions'].push({ sessions: [] });
    answers['/api/v1/me/blocks'].push({ blocks: [] });
    answers['/api/auth/mfa'].push({ available: false, enabled: false });
    const sessionsAgain = again(els['sessions-list']);
    sessionsAgain.click(); again(els['blocks-list']).click(); again(els['mfa-settings']).click();
    assert.strictEqual(sessionsAgain.disabled, true, 'one press, one read');
    await tick(); await tick();
    assert.match(els['sessions-list'].innerHTML, /No active sessions\./);
    assert.match(els['blocks-list'].textContent, /You have not blocked anyone\./);
    assert.strictEqual(els['mfa-settings'].hidden, true, 'an authenticator that is off is hidden again');

    // An answer (403 on another origin, 404 off) is not a failure: the pilot card stays hidden, no Try again.
    els['passkey-settings'].hidden = true; els['passkey-settings'].replaceChildren();
    answers['/api/auth/passkeys'].push(fail(403));
    await L.loadPasskeySettings();
    assert.strictEqual(els['passkey-settings'].hidden, true);
    assert.strictEqual(again(els['passkey-settings']), null);
}

(async () => {
    await serverPart();
    await pagePart();
    // 44 px target, theme tokens only.
    const css = read('public/css/my.css');
    const rule = css.slice(css.indexOf('.load-failed {'));
    assert.match(rule, /\.load-failed \.load-again \{ min-height: 44px; \}/);
    assert.doesNotMatch(rule.slice(0, rule.indexOf('\n', rule.indexOf('.load-again'))), /#[0-9a-f]{3,6}\b/i, 'no raw colours');
    console.log('security-section-loads: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
