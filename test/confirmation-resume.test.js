'use strict';
// A confirmation asked again resumes (plan 378, server/developer/confirmations.js createOrResume): with
// NETWORK_CONFIRMATION_RESUME on, POST /internal/confirmations for the same agent, capability, audience,
// request_digest and session returns the live row it has (pending, approved and unused, or denied) before its
// expires_at and within this request's ttl, instead of a second ask. Off by default; two asks at once make one row;
// another digest or session is its own ask; a spent, expired or too old one is not resumed; authority is re-checked
// first, so a lapsed grant is refused, never answered with the old approval.
//   node test/run.js confirmation-resume
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const subjects = require('../server/identity/subjects');
const confirmations = require('../server/developer/confirmations');

(async () => {
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
await db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (10, 'owner', 'x', 'user'), (14, 'staff', 'x', 'admin')`).run();
const owner = await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = 10').get());
await db.prepare("UPDATE oauth_clients SET client_secret = 'media-secret' WHERE client_id = 'media'").run();
await db.prepare("INSERT INTO principal_grants (client_id, capability, audience, namespaces, granted_by) VALUES ('media', 'network.confirmation.manage', 'openvibe.network', '[]', 'test')").run();

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const ISSUER = 'https://openvibe.network';
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.locals.db = db;
app.locals.config = { baseUrl: ISSUER, loginUrl: ISSUER, jwt: { issuer: ISSUER, accessTokenExpiry: '1h' }, developer: { sandboxAllowance: '' } };
app.locals.privateKey = keys.privateKey;
app.locals.publicKey = keys.publicKey;
app.use('/oauth', require('../server/auth/oauth-routes'));
app.use('/internal', require('../server/internal/routes'));
app.use('/api/v1/projects', require('../server/developer/routes').router());
const server = http.createServer(app);
const U = { owner: jwt.sign({ sub: 10, id: 10 }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' }), staff: jwt.sign({ sub: 14, id: 14 }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' }) };

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const api = async (who, method, p, body) => {
        const r = await fetch(`${base}/api/v1/projects${p}`, { method, headers: { authorization: `Bearer ${U[who]}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        return { status: r.status, body: text ? JSON.parse(text) : null };
    };
    const ok = (r, status = 200) => { assert.strictEqual(r.status, status, JSON.stringify(r.body)); return r.body; };
    try {
        const P = ok(await api('owner', 'POST', '', { name: 'Confirmation resume' }), 201).id;
        ok(await api('staff', 'PUT', `/${P}/environment-policy`, { environment_policy: 'sandbox+production' }));
        ok(await api('staff', 'PUT', `/${P}/allowance`, { capabilities: ['media.object.delete'] }));
        const PR = ok(await api('owner', 'POST', `/${P}/apps`, { name: 'Bot', environment: 'production' }), 201).id;
        ok(await api('owner', 'POST', `/${P}/apps/${PR}/grants`, { capability: 'media.object.delete' }), 201);
        const A = ok(await api('owner', 'POST', `/${P}/agents`, { name: 'Helper', host: { type: 'app', id: PR } }), 201).id;
        ok(await api('owner', 'PUT', `/${P}/agents/${A}/grants/media.object.delete`, {}));

        const token = (await (await fetch(`${base}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'media', client_secret: 'media-secret', audience: 'openvibe.network' }) })).json()).access_token;
        assert.ok(token, 'media has a service token');
        const internal = async (method, p, body) => {
            const r = await fetch(`${base}/internal/confirmations${p}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
            const text = await r.text();
            return { status: r.status, body: text ? JSON.parse(text) : null };
        };
        const digest = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
        const D = digest('DELETE /v1/objects/obj_1');
        const ask = (extra = {}) => internal('POST', '', { requested_by: { type: 'agent', id: A }, capability: 'media.object.delete', summary: 'Delete one photo',
            request_digest: D, session_id: 'session-0001', ...extra });
        const asked = async (extra, status, resumed) => {
            const r = await ask(extra);
            assert.strictEqual(r.status, status, JSON.stringify(r.body));
            assert.strictEqual(r.body.resumed, resumed ? true : undefined, JSON.stringify(r.body));
            return r.body.confirmation;
        };
        const rows = async (d = D) => Number((await db.prepare('SELECT count(*) AS n FROM dev_confirmations WHERE agent_id = ? AND request_digest = ?').get(A, d)).n);
        const actor = { subject: owner, label: `user:${owner}` };
        const decide = (c, action) => confirmations.decide(db, actor, c.id, action, {});
        const consume = (c, d = D) => internal('POST', `/${c.id}/consume`, { request_digest: d });
        const resume = (on) => { app.locals.config.developer.confirmationResume = on; };
        let notified = 0;
        confirmations.setNotifier({ create: async () => { notified++; } });

        // Off by default: the same request asked twice is two asks (today's behaviour), and the owner is told twice.
        const off1 = await asked({}, 201, false);
        const off2 = await asked({}, 201, false);
        assert.notStrictEqual(off1.id, off2.id);
        assert.strictEqual(notified, 2);
        await confirmations.cancel(db, { id: off1.id, audience: 'openvibe.media' });
        await confirmations.cancel(db, { id: off2.id, audience: 'openvibe.media' });

        resume(true);
        // A pending one comes back as itself: one row, the owner told once, and still 201 (wait for the owner).
        const p1 = await asked({}, 201, false);
        const p2 = await asked({}, 201, true);
        assert.deepStrictEqual([p2.id, p2.state, p2.expires_at], [p1.id, 'pending', p1.expires_at], 'the same row, its window not moved');
        assert.strictEqual(await rows(), 3);
        assert.strictEqual(notified, 3);
        const audit = await db.prepare("SELECT actor, detail FROM dev_audit WHERE action = 'confirmation.resumed' AND target = ?").all(`confirmation:${p1.id}`);
        assert.deepStrictEqual(audit.map((a) => [a.actor, JSON.parse(a.detail).state]), [['service:openvibe.media', 'pending']]);
        // Another action or another session is its own ask; the 20-pending cap never refuses a resume.
        const other = await asked({ request_digest: digest('DELETE /v1/objects/obj_2') }, 201, false);
        assert.notStrictEqual(other.id, p1.id);
        assert.notStrictEqual((await asked({ session_id: 'session-0002' }, 201, false)).id, p1.id);
        for (let i = 0; i < confirmations.MAX_PENDING; i++) await confirmations.create(db, { agentId: A, capability: 'media.object.delete', audience: 'openvibe.media', summary: 'Filler', requestDigest: digest(`fill ${i}`) }).catch(() => {});
        assert.strictEqual((await ask({ request_digest: digest('a new one') })).status, 429);
        assert.strictEqual((await asked({}, 201, true)).id, p1.id);
        await db.prepare("UPDATE dev_confirmations SET state = 'cancelled', cancel_reason = 'service' WHERE agent_id = ? AND id <> ? AND state = 'pending'").run(A, p1.id);

        // Approved and unused: the retry gets the approval (200) and spends it once; then the next ask is a new one.
        await decide(p1, 'approve');
        const a2 = await asked({}, 200, true);
        assert.deepStrictEqual([a2.id, a2.state], [p1.id, 'approved']);
        const [s1, s2] = await Promise.all([consume(p1), consume(p1)]);
        assert.deepStrictEqual([s1.status, s2.status].sort(), [200, 409]);
        const fresh = await asked({}, 201, false);
        assert.notStrictEqual(fresh.id, p1.id);

        // Two asks at once make one row.
        const E = digest('DELETE /v1/objects/obj_3');
        const [t1, t2] = await Promise.all([ask({ request_digest: E }), ask({ request_digest: E })]);
        assert.strictEqual(t1.body.confirmation.id, t2.body.confirmation.id);
        assert.strictEqual(await rows(E), 1);
        assert.deepStrictEqual([t1.body.resumed, t2.body.resumed].sort(), [true, undefined]);

        // Denied stays denied: the retry gets the no (200, state denied) and cannot consume it.
        await decide(fresh, 'deny');
        const d2 = await asked({}, 200, true);
        assert.deepStrictEqual([d2.id, d2.state], [fresh.id, 'denied']);
        assert.strictEqual((await consume(fresh)).body.code, 'confirmation.not_pending');

        // Past its own expires_at: a new ask.
        await db.prepare("UPDATE dev_confirmations SET expires_at = '2001-01-01T00:00:00.000Z' WHERE id = ?").run(fresh.id);
        const late = await asked({}, 201, false);
        assert.notStrictEqual(late.id, fresh.id);
        // A shorter current TTL wins: a row made 2 minutes ago resumes for ttl 900 but not for ttl 60.
        await db.prepare('UPDATE dev_confirmations SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 120_000).toISOString(), late.id);
        assert.strictEqual((await asked({}, 201, true)).id, late.id);
        const short = await asked({ ttl_s: 60 }, 201, false);
        assert.notStrictEqual(short.id, late.id);

        // Authority is checked before the lookup: an approval whose grant ran out (no write, no cascade) is refused, not resumed.
        await decide(short, 'approve');
        await db.prepare("UPDATE dev_agent_grants SET expires_at = '2001-01-01T00:00:00.000Z' WHERE agent_id = ? AND capability = 'media.object.delete'").run(A);
        const lapsed = await ask();
        assert.deepStrictEqual([lapsed.status, lapsed.body.code], [403, 'grant.not_delegated']);
        await db.prepare("UPDATE dev_agent_grants SET expires_at = NULL WHERE agent_id = ? AND capability = 'media.object.delete'").run(A);
        assert.strictEqual((await asked({}, 200, true)).id, short.id);

        // Off again: no resume.
        resume(false);
        assert.notStrictEqual((await asked({}, 201, false)).id, short.id);
        console.log('confirmation-resume: all tests passed');
    } finally {
        confirmations.setNotifier(null);
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
