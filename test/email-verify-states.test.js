'use strict';
// What became of an email-verification link, as one stable word (plan new 25): a client reads `state`
// (verified, used, expired, invalidated, invalid) instead of matching the English sentence, a consumed link answers
// "used" however late or often it comes back, and a throttled resend says when to try again (retry_after and the
// Retry-After header) instead of leaving the client to guess.
//   npm test -- email-verify-states
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const { getDb } = require('../server/db/database');
const emailVerify = require('../server/auth/email-verify');

const sha = (raw) => crypto.createHash('sha256').update(raw).digest('hex');

(async () => {
    const db = getDb();
    const mk = async (name, verified = 0) => (await db.prepare('INSERT INTO users (username, email, password_hash, email_verified) VALUES (?, ?, ?, ?) RETURNING id')
        .run(name, `${name}@example.test`, 'x', verified)).lastInsertRowid;
    const link = async (userId, email, { expires = '+60 minutes', accountEmailId = null } = {}) => {
        const raw = crypto.randomBytes(32).toString('base64url');
        await db.prepare(`INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at, account_email_id) VALUES (?, ?, ?, datetime('now', '${expires}'), ?)`)
            .run(sha(raw), userId, email, accountEmailId);
        return raw;
    };

    const sent = [];
    let signedIn = null;
    const app = express();
    app.use(express.json());
    app.locals.db = db;
    app.locals.emailService = { isEnabled: true, async sendVerificationEmail(m) { sent.push(m); return true; } };
    app.use('/api/auth', emailVerify.routes((req, _res, next) => { req.user = { id: signedIn }; next(); }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/auth`;
    const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
        .then(async (r) => ({ status: r.status, retryAfter: r.headers.get('retry-after'), body: await r.json().catch(() => ({})) }));

    try {
        // ── Unknown link ──
        let r = await post('/email/verify', { token: 'not-a-real-link' });
        assert.equal(r.status, 400);
        assert.equal(r.body.state, 'invalid');
        assert.equal((await post('/email/verify', {})).body.state, 'invalid', 'a missing token is invalid too');

        // ── Good link, then the same link again (a lost reply retried, a second tab): verified once, then used ──
        const ann = await mk('ann');
        const annLink = await link(ann, 'ann@example.test');
        r = await post('/email/verify', { token: annLink });
        assert.equal(r.status, 200);
        assert.equal(r.body.state, 'verified');
        r = await post('/email/verify', { token: annLink });
        assert.equal(r.status, 400);
        assert.equal(r.body.state, 'used', 'a consumed link is reported as used, not as invalid or expired');

        // ── Two uses at once: exactly one verified, the other used ──
        const bo = await mk('bo');
        const boLink = await link(bo, 'bo@example.test');
        const both = await Promise.all([1, 2].map(() => post('/email/verify', { token: boLink })));
        assert.deepEqual(both.map((x) => x.body.state).sort(), ['used', 'verified']);

        // ── The clock moves past the expiry ──
        const cy = await mk('cy');
        r = await post('/email/verify', { token: await link(cy, 'cy@example.test', { expires: '-1 minutes' }) });
        assert.equal(r.status, 400);
        assert.equal(r.body.state, 'expired');
        assert.equal((await db.prepare('SELECT email_verified FROM users WHERE id = ?').get(cy)).email_verified, 0, 'an expired link verifies nothing');
        // A used link that has since expired still says used: the client must not ask for a fresh link to redo it.
        await db.prepare("UPDATE email_verification_tokens SET expires_at = datetime('now', '-1 minutes') WHERE token_hash = ?").run(sha(annLink));
        assert.equal((await post('/email/verify', { token: annLink })).body.state, 'used');
        // An expiry that cannot be read counts as expired, never as still valid.
        const garbled = await link(cy, 'cy@example.test');
        await db.prepare("UPDATE email_verification_tokens SET expires_at = 'soon' WHERE token_hash = ?").run(sha(garbled));
        assert.equal((await post('/email/verify', { token: garbled })).body.state, 'expired');

        // ── The address changed while the link waited (legacy primary-address link) ──
        const di = await mk('di');
        const diLink = await link(di, 'di@example.test');
        await db.prepare('UPDATE users SET email = ? WHERE id = ?').run('di-new@example.test', di);
        r = await post('/email/verify', { token: diLink });
        assert.equal(r.status, 400);
        assert.equal(r.body.state, 'invalidated');
        assert.equal((await db.prepare('SELECT email_verified FROM users WHERE id = ?').get(di)).email_verified, 0);

        // The address changes after the check but before the write (the transaction starts): nothing is verified.
        const late = (sql, ...args) => Object.assign(Object.create(db), { tx: async (fn) => { await db.prepare(sql).run(...args); return db.tx(fn); } });
        const ivy = await mk('ivy');
        const ivyLink = await link(ivy, 'ivy@example.test');
        r = await emailVerify.consumeToken(late('UPDATE users SET email = ? WHERE id = ?', 'ivy-new@example.test', ivy), ivyLink);
        assert.equal(r.state, 'invalidated', 'an address changed while the link waited is not verified');
        assert.equal((await db.prepare('SELECT email_verified FROM users WHERE id = ?').get(ivy)).email_verified, 0);

        // ── The twin path: an address from the Email addresses card (identity/emails.consume) ──
        const ed = await mk('ed');
        await db.prepare('INSERT INTO account_emails (id, user_id, email) VALUES (?, ?, ?)').run(`ae-${ed}`, ed, 'ed-extra@example.test');
        const edLink = await link(ed, 'ed-extra@example.test', { accountEmailId: `ae-${ed}` });
        const edMoved = await link(ed, 'ed-extra@example.test', { accountEmailId: `ae-${ed}` });
        r = await post('/email/verify', { token: edLink });
        assert.equal(r.body.state, 'verified');
        assert.equal((await post('/email/verify', { token: edLink })).body.state, 'used');
        await db.prepare('UPDATE account_emails SET email = ? WHERE id = ?').run('ed-other@example.test', `ae-${ed}`);
        assert.equal((await post('/email/verify', { token: edMoved })).body.state, 'invalidated');
        await db.prepare('INSERT INTO account_emails (id, user_id, email) VALUES (?, ?, ?)').run(`ae2-${ed}`, ed, 'ed-late@example.test');
        const edLate = await link(ed, 'ed-late@example.test', { accountEmailId: `ae2-${ed}` });
        r = await emailVerify.consumeToken(late('UPDATE account_emails SET email = ? WHERE id = ?', 'ed-late2@example.test', `ae2-${ed}`), edLate);
        assert.equal(r.state, 'invalidated');
        assert.equal((await db.prepare('SELECT verified FROM account_emails WHERE id = ?').get(`ae2-${ed}`)).verified, 0, 'the edited address stays unverified');

        // ── A used link whose address is no longer verified does not say "already confirmed" ──
        // (verified, then changed away and back: the address waits for a new proof; the old link cannot give it)
        const hal = await mk('hal');
        const halLink = await link(hal, 'hal@example.test');
        assert.equal((await post('/email/verify', { token: halLink })).body.state, 'verified');
        await db.prepare('UPDATE users SET email_verified = 0, email_verified_at = NULL WHERE id = ?').run(hal);
        r = await post('/email/verify', { token: halLink });
        assert.equal(r.status, 400);
        assert.equal(r.body.state, 'invalidated', 'a used link of an address unverified since is not "used" (already confirmed)');
        await db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(hal);
        assert.equal((await post('/email/verify', { token: halLink })).body.state, 'used', 'still verified: used');
        // The card twin: a card address verified by its link, then made to prove itself again (verified = 0).
        await db.prepare('UPDATE account_emails SET verified = 0, verified_at = NULL WHERE id = ?').run(`ae-${ed}`);
        assert.equal((await post('/email/verify', { token: edLink })).body.state, 'invalidated', 'card link: an address unverified since is not "used"');

        // ── Throttled resend says when to try again ──
        const fay = await mk('fay');
        signedIn = fay;
        r = await post('/email/send-verification');
        assert.equal(r.status, 200);
        assert.equal(sent.length, 1);
        r = await post('/email/send-verification');
        assert.equal(r.status, 429);
        assert.equal(r.body.reason, 'rate-limited');
        assert.ok(r.body.retry_after > 170 && r.body.retry_after <= 180, `retry_after counts down from 3 minutes (${r.body.retry_after})`);
        assert.equal(r.retryAfter, String(r.body.retry_after), 'the Retry-After header carries the same seconds');
        // The clock moves on two minutes: about one minute is left.
        await db.prepare("UPDATE email_verification_tokens SET created_at = datetime('now', '-2 minutes') WHERE user_id = ?").run(fay);
        r = await post('/email/send-verification');
        assert.equal(r.status, 429);
        assert.ok(r.body.retry_after > 50 && r.body.retry_after <= 60, `one minute left (${r.body.retry_after})`);
        assert.equal(sent.length, 1, 'a throttled request sends nothing');
        // The day's cap: the wait runs until the oldest of today's links leaves the 24-hour window.
        for (let i = 0; i < 5; i++) {
            await db.prepare("INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at, created_at) VALUES (?, ?, ?, datetime('now', '-23 hours'), datetime('now', ?))")
                .run(sha(`fay-${i}`), fay, 'fay@example.test', `-${19 + i} hours`);
        }
        await db.prepare("UPDATE email_verification_tokens SET created_at = datetime('now', '-10 minutes') WHERE user_id = ? AND created_at > datetime('now', '-3 minutes')").run(fay);
        r = await post('/email/send-verification');
        assert.equal(r.status, 429);
        assert.equal(r.body.reason, 'cap');
        // The oldest (23 h ago) frees the account's slot in an hour, but the address's own cap (5 a day) counts the same
        // six links and still holds until the second oldest (22 h ago) leaves: the answer is the later of the two.
        assert.ok(r.body.retry_after > 7190 && r.body.retry_after <= 7200, `the address's window holds for two hours (${r.body.retry_after})`);
        assert.equal(r.retryAfter, String(r.body.retry_after));
        assert.equal(sent.length, 1);

        // The 3-minute window and the day's cap hold at once (the day's last link went out a minute ago): the answer
        // names the longer wait, so a client that waits retry_after is not turned away again.
        const setCap = (v) => db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_verify_user_daily_cap', ?, 'number') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(v);
        const ida = await mk('ida');
        signedIn = ida;
        for (let i = 0; i < 5; i++) {
            await db.prepare("INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at, created_at) VALUES (?, ?, ?, datetime('now', '-23 hours'), datetime('now', ?))")
                .run(sha(`ida-${i}`), ida, `ida-old${i}@example.test`, `-${2 + i} hours`); // earlier addresses: only the account's cap holds
        }
        await db.prepare("INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at, created_at) VALUES (?, ?, ?, datetime('now', '+59 minutes'), datetime('now', '-1 minutes'))")
            .run(sha('ida-last'), ida, 'ida@example.test');
        r = await post('/email/send-verification');
        assert.equal(r.status, 429);
        assert.equal(r.body.reason, 'cap', 'the cap, not "a few minutes", is what holds the request');
        assert.ok(r.body.retry_after > 18 * 3600 - 10 && r.body.retry_after <= 18 * 3600, `the oldest of today's six (6 h ago) leaves in 18 h (${r.body.retry_after})`);
        // The cap was lowered below today's count: one leaving is not enough, the wait runs to the one that makes room.
        await setCap('4');
        r = await post('/email/send-verification');
        assert.ok(r.body.retry_after > 20 * 3600 - 10 && r.body.retry_after <= 20 * 3600, `three must leave: the third oldest (4 h ago) in 20 h (${r.body.retry_after})`);
        await setCap('6');
        assert.equal(sent.length, 1);

        // The per-address cap counts other accounts' links: their times are not the caller's to learn.
        const jo = await mk('jo');
        await db.prepare('INSERT INTO account_emails (id, user_id, email) VALUES (?, ?, ?)').run(`ae-${jo}`, jo, 'shared@example.test');
        await db.prepare("INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at, created_at, account_email_id) VALUES (?, ?, ?, datetime('now', '-4 hours'), datetime('now', '-5 hours'), ?)")
            .run(sha('jo-0'), jo, 'shared@example.test', `ae-${jo}`);
        const kim = (await db.prepare('INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?) RETURNING id').run('kim', 'shared@example.test', 'x')).lastInsertRowid;
        signedIn = kim;
        for (let i = 0; i < 4; i++) {
            await db.prepare("INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at, created_at) VALUES (?, ?, ?, datetime('now', '-1 hours'), datetime('now', ?))")
                .run(sha(`kim-${i}`), kim, 'shared@example.test', `-${10 + i * 4} minutes`);
        }
        r = await post('/email/send-verification');
        assert.equal(r.status, 429);
        assert.equal(r.body.reason, 'cap');
        assert.equal(r.body.retry_after, 86400, 'another account\'s link 5 h ago is not given away as "19 h left"');
        // When the link that has to leave is the caller's own, its real time is fine to say.
        await db.prepare('DELETE FROM email_verification_tokens WHERE token_hash = ?').run(sha('jo-0'));
        await db.prepare("INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at, created_at) VALUES (?, ?, ?, datetime('now', '-1 hours'), datetime('now', '-2 hours'))")
            .run(sha('kim-4'), kim, 'shared@example.test');
        r = await post('/email/send-verification');
        assert.ok(r.body.retry_after > 22 * 3600 - 10 && r.body.retry_after <= 22 * 3600, `own oldest (2 h ago): 22 h (${r.body.retry_after})`);
        assert.equal(sent.length, 1);

        // A refusal that is not a throttle has no retry_after: waiting would not help.
        signedIn = await mk('gus', 1);
        r = await post('/email/send-verification');
        assert.equal(r.status, 400);
        assert.equal(r.body.reason, 'already-verified');
        assert.equal(r.body.retry_after, undefined);
        assert.equal(r.retryAfter, null);

        // ── The page reads the state, not the sentence, and a non-answer (500) offers the retry ──
        const page = async (status, data) => {
            const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'verify-email.html'), 'utf8');
            const code = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((c) => c.includes('/api/auth/email/verify'));
            const els = {};
            const el = (id) => els[id] || (els[id] = { id, innerHTML: '', textContent: '', attrs: {}, style: { setProperty() {} },
                classList: { add() {}, remove() {} }, setAttribute(k, v) { this.attrs[k] = v; }, appendChild() {} });
            const doc = { title: '', cookie: '', readyState: 'complete', getElementById: el, createElement: () => el(`x${Math.random()}`) };
            const sandbox = { window: {}, document: doc, localStorage: { getItem: () => null }, history: { replaceState() {} },
                location: { search: '?token=abc', pathname: '/verify-email' }, URLSearchParams, AbortController, setTimeout, clearTimeout, Math, JSON, String,
                encodeURIComponent, fetch: async () => ({ ok: status === 200, status, json: async () => data }) };
            require('node:vm').runInNewContext(code, sandbox);
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { state: el('card').attrs['data-state'], title: el('title').textContent, actions: el('actions').innerHTML };
        };
        let shown = await page(400, { ok: false, state: 'invalidated', error: 'This address has already been verified for another account. Remove it from this account and use a different address.' });
        assert.equal(shown.title, 'Link no longer works', 'an invalidated link gets its own title');
        shown = await page(400, { ok: false, state: 'used', error: 'Something in other words.' });
        assert.equal(shown.title, 'Already confirmed', 'the state decides, whatever the sentence says');
        assert.doesNotMatch(shown.actions, /Try again/, 'a used link offers no retry');
        shown = await page(400, { ok: false, state: 'expired', error: 'x' });
        assert.equal(shown.title, 'This link has expired');
        shown = await page(500, { error: 'Internal Server Error' });
        assert.equal(shown.title, 'Could not reach OpenVibe', 'a server error is not read as a bad link');
        assert.match(shown.actions, /Try again/);
        shown = await page(200, { ok: true, state: 'verified', email: 'ann@example.test' });
        assert.equal(shown.title, 'Email confirmed');
    } finally {
        server.close();
    }
    console.log('email verification states and retry_after: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
