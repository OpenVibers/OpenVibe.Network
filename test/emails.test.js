'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const { getDb } = require('../server/db/database');

(async () => {
    const db = getDb();
    const id = Date.now() % 1000000000;
    await db.prepare('INSERT INTO users (id, username, email, password_hash, email_verified) VALUES (?, ?, ?, ?, 1)')
        .run(id, `email-test-${id}`, `primary-${id}@mail.openvibe.network`, 'x');
    await db.prepare('INSERT INTO users (id, username, email, password_hash) VALUES (?, ?, ?, ?)')
        .run(id + 1, `email-other-${id}`, `owned-${id}@mail.openvibe.network`, 'x');
    const subject = `usr_01JAB2C3D4E5F6G7H8J9K0MNPQ`;
    const otherSubject = `usr_01JAB2C3D4E5F6G7H8J9K0MNPR`;
    await db.prepare('UPDATE users SET subject_id = ? WHERE id = ?').run(subject, id);
    await db.prepare('UPDATE users SET subject_id = ? WHERE id = ?').run(otherSubject, id + 1);
    const sent = [];
    const app = express();
    app.use(express.json());
    app.locals.db = db;
    app.locals.emailService = { isEnabled: true, async sendVerificationEmail(message) { sent.push(message); return true; } };
    app.use('/api/v1/me/emails', require('../server/identity/emails').meRouter({ requireAuth(req, res, next) {
        req.user = { id: req.headers.authorization === 'Bearer other-user' ? id + 1 : id };
        req.tokenClaims = req.headers.authorization === 'Bearer email-reader' ? { client_id: 'sample-app', scope: 'identity.emails.read' }
            : req.headers.authorization === 'Bearer ungranted-app' ? { client_id: 'sample-app', scope: 'profile' }
                : req.headers.authorization === 'Bearer stale-user' ? { auth_time: Math.floor(Date.now() / 1000) - 11 * 60 }
                    : { auth_time: Math.floor(Date.now() / 1000) };
        next();
    } }));
    app.use('/api/v1/identity/emails/verified-check', require('../server/identity/emails').verifiedCheckRouter({ guard() { return (_req, _res, next) => next(); } }, { capabilityAvailable: true }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const port = server.address().port;
    const request = (path = '', method = 'GET', body, authorization = '') => new Promise((resolve, reject) => {
        const headers = { ...(body ? { 'content-type': 'application/json' } : {}), ...(authorization ? { authorization } : {}) };
        const urlPath = path.startsWith('/api/') ? path : `/api/v1/me/emails${path}`;
        const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}') }));
        });
        req.on('error', reject);
        if (body) req.write(JSON.stringify(body));
        req.end();
    });
    try {
        let response = await request();
        let body = response.body;
        assert.equal(body.emails.length, 1);
        assert.equal(body.emails[0].primary, true);
        response = await request('', 'POST', { email: `extra-${id}@mail.openvibe.network` });
        assert.equal(response.status, 202);
        assert.equal(sent.length, 1);
        const rows = (await request()).body.emails;
        const added = rows.find((row) => row.email === `extra-${id}@mail.openvibe.network`);
        assert.ok(added && !added.verified);
        response = await request(`/${added.id}/verify`, 'POST');
        assert.equal(response.status, 202);
        assert.equal(sent.length, 1, 'the per-account cooldown suppresses another verification email');
        response = await request('', 'POST', { email: `owned-${id}@mail.openvibe.network` });
        assert.equal(response.status, 202, 'an address owned by another account gets the same generic response');
        assert.equal(sent.length, 1, 'a duplicate address is never sent a verification email');
        const shared = `shared-${id}@mail.openvibe.network`;
        await db.prepare("UPDATE email_verification_tokens SET created_at = datetime('now', '-4 minutes') WHERE user_id = ?").run(id);
        const otherAdd = await request('', 'POST', { email: shared }, 'Bearer other-user');
        const firstAdd = await request('', 'POST', { email: shared });
        assert.equal(otherAdd.status, 202);
        assert.equal(firstAdd.status, 202);
        assert.deepEqual(firstAdd.body, otherAdd.body, "neither account can learn about the other's pending or verified claim at add");
        assert.equal(sent.length, 3, 'each eligible pending request gets its verification message');
        const firstSharedToken = new URL(sent[2].verifyUrl).searchParams.get('token');
        const secondSharedToken = new URL(sent[1].verifyUrl).searchParams.get('token');
        assert.equal((await require('../server/auth/email-verify').consumeToken(db, firstSharedToken)).ok, true, 'the first account to verify claims the address');
        const refused = await require('../server/auth/email-verify').consumeToken(db, secondSharedToken);
        assert.equal(refused.ok, false);
        assert.match(refused.error, /already been verified for another account/);
        const token = new URL(sent[0].verifyUrl).searchParams.get('token');
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        await db.prepare("UPDATE email_verification_tokens SET expires_at = datetime('now', '-1 minute') WHERE token_hash = ?").run(tokenHash);
        const verify = require('../server/auth/email-verify').consumeToken;
        const expired = await verify(db, token);
        assert.equal(expired.ok, false);
        assert.match(expired.error, /expired/);
        await db.prepare("UPDATE email_verification_tokens SET created_at = datetime('now', '-4 minutes'), expires_at = datetime('now', '+60 minutes') WHERE token_hash = ?").run(tokenHash);
        await db.prepare("UPDATE email_verification_tokens SET created_at = datetime('now', '-4 minutes') WHERE user_id = ?").run(id);
        response = await request('', 'POST', { email: `second-${id}@mail.openvibe.network` });
        assert.equal(response.status, 202);
        assert.equal(sent.length, 4);
        const token2 = new URL(sent[3].verifyUrl).searchParams.get('token');
        const added2 = (await request()).body.emails.find((row) => row.email === `second-${id}@mail.openvibe.network`);
        assert.ok(added2);
        const first = await verify(db, token2);
        assert.equal(first.ok, true);
        assert.equal(first.email, added2.email);
        assert.equal((await verify(db, token2)).ok, false, 'verification link is single use');
        response = await request(`/${added2.id}/primary`, 'POST');
        assert.equal(response.status, 200);
        body = response.body;
        assert.equal(body.emails.find((row) => row.id === added2.id).primary, true);
        assert.equal((await db.prepare('SELECT email FROM users WHERE id = ?').get(id)).email, added2.email);
        await db.prepare('INSERT INTO account_email_grants (user_id, client_id, account_email_id) VALUES (?, ?, ?)').run(id, 'sample-app', added2.id);
        response = await request('', 'GET', undefined, 'Bearer email-reader');
        assert.deepEqual(response.body.emails.map((row) => row.email), [added2.email], 'an app with the email-read scope receives only the chosen primary address');
        response = await request('', 'GET', undefined, 'Bearer ungranted-app');
        assert.equal(response.status, 403);
        response = await request(`/${added2.id}/primary`, 'POST', undefined, 'Bearer stale-user');
        assert.equal(response.status, 401, 'making a primary requires a recent sign-in');
        assert.match(response.body.reauth_url, /reauth=1/);
        response = await request(`/${added2.id}`, 'DELETE');
        assert.equal(response.status, 409, 'primary must be changed before removal');
        response = await request(`/legacy-${id}`, 'DELETE', undefined, 'Bearer stale-user');
        assert.equal(response.status, 401, 'removing an address requires a recent sign-in');
        response = await request(`/legacy-${id}`, 'DELETE');
        assert.equal(response.status, 200, 'a recent sign-in can remove the non-primary address');
        const checkBody = { subject, email: added2.email };
        const checked = await request('/api/v1/identity/emails/verified-check', 'POST', checkBody, 'Bearer svc');
        const unknownSubject = await request('/api/v1/identity/emails/verified-check', 'POST', { subject: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPS', email: added2.email }, 'Bearer svc');
        const unknownAddress = await request('/api/v1/identity/emails/verified-check', 'POST', { subject, email: `unknown-${id}@mail.openvibe.network` }, 'Bearer svc');
        assert.deepEqual(checked.body, { verified: true });
        assert.deepEqual(unknownSubject.body, { verified: false });
        assert.deepEqual(unknownAddress.body, { verified: false });
        assert.equal(unknownSubject.status, unknownAddress.status, 'unknown person/address have the same status and response shape');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await db.prepare('DELETE FROM users WHERE id = ?').run(id);
        await db.prepare('DELETE FROM users WHERE id = ?').run(id + 1);
    }
    console.log('account email management: verified address, single-use link, primary change and protected removal passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
