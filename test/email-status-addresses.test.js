'use strict';
// Email alerts know the Email addresses card (server/auth/email-verify.js /email/status, public/js/my/security.js;
// 12-09, UI note #284: "No email address on your account" while the card listed one, not verified). With no main
// address the status names the account's addresses, and the page points at the card instead of saying there are none.
//   node test/email-status-addresses.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    await db.prepare("INSERT INTO users (id, username, password_hash) VALUES (81, 'noemail', 'x'), (82, 'hasmain', 'x')").run();
    await db.prepare("UPDATE users SET email = 'main@example.test', email_verified = 1 WHERE id = 82").run();
    await db.prepare("INSERT INTO account_emails (id, user_id, email, verified, is_primary) VALUES ('ea-81', 81, 'alias@example.test', 0, 0)").run();

    const app = express();
    app.locals.db = db;
    app.use((req, res, next) => { req.user = { id: Number(req.get('x-user')) }; next(); });
    app.use('/api/auth', require('../server/auth/email-verify').routes((req, res, next) => next()));
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const status = async (id) => (await fetch(`${base}/api/auth/email/status`, { headers: { 'x-user': String(id) } })).json();
    try {
        const none = await status(81);
        assert.strictEqual(none.email, null);
        assert.deepStrictEqual(none.addresses, [{ email: 'alias@example.test', verified: false }], 'the card\'s address is named');
        const main = await status(82);
        assert.strictEqual(main.email, 'main@example.test');
        assert.deepStrictEqual(main.addresses, [], 'a main address: nothing else needed');

        const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'security.js'), 'utf8');
        assert.match(page, /is on your account but not verified yet, so go-live emails can't go to it/);
        assert.match(page, /href="#account-emails-card"/, 'it points at the Email addresses card');
        console.log('email-status-addresses: no main address names the card\'s addresses');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
