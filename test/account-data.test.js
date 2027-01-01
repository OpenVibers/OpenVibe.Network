'use strict';
// Account export and deletion (roadmap WS-B task 7, ADR-033; Contracts 0.71.0). The ADR's acceptance tests:
//   - export: a job gathers every expected service's part (the holders of network.account.export.contribute), the zip
//     holds only the person's data and no secrets, a missing service makes it partial and says which, another person
//     cannot download it, one a day, and it expires after 7 days;
//   - deletion: refused without a fresh sign-in or the typed username, cancellable, nothing before the date;
//   - at the date Network's rows are erased, the username is released, the subject resolves as deleted, old tokens
//     are refused, and network.account.deleted (with legacy sign-in aliases) is queued once;
//   - services confirm with counts; staff (staff.users.manage) see what is outstanding and cancel with a reason.
//   node test/account-data.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { ids, validate, serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const subjects = require('../server/identity/subjects');
const wallet = require('../server/coins/wallet');
const accountData = require('../server/identity/account-data');
const zip = require('../server/utils/zip');

/**
 * Runs `fn` over `items` with at most `limit` in flight, settling every started item before
 * rethrowing the first failure. Used only for independent seed writes below.
 */
async function runBounded(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            try { await fn(items[i], i); results[i] = { ok: true }; }
            catch (e) { results[i] = { ok: false, error: e }; }
        }
    }));
    const bad = results.find((r) => r && !r.ok);
    if (bad) throw bad.error;
}

(async () => {
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-account-data-'));
const exportDir = path.join(dir, 'account-exports');
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
// The services that keep data about people are registered clients (production has them all).
await runBounded(['live', 'chat', 'community', 'space', 'media', 'games', 'tools'], 7, (c) => db.prepare("INSERT INTO oauth_clients (client_id, client_secret, name, redirect_uris, is_first_party) VALUES (?, 'x', ?, '[]', 1) ON CONFLICT DO NOTHING").run(c, c));
const principals = require('../server/identity/principals');
await principals.ensureSchema(db);
require('../server/identity/follows').ensureSchema(db);
await accountData.ensureSchema(db);
const ISSUER = 'https://openvibe.network';
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' } };

const hash = bcrypt.hashSync('secret12', 4);
const mk = async (name, role = 'user') => {
    const id = (await db.prepare('INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, ?) RETURNING id').run(name, `${name}@example.com`, hash, role)).lastInsertRowid;
    await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    return await db.prepare('SELECT * FROM users WHERE id = ?').get(id);
};
const tok = (u, { authAgo = 10 } = {}) => jwt.sign({ sub: u.id, id: u.id, subject_id: u.subject_id, username: u.username, role: u.role || 'user',
    ...(authAgo == null ? {} : { auth_time: Math.floor(Date.now() / 1000) - authAgo }), iat: Math.floor(Date.now() / 1000) - 10 }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' });
// A service token as Network issues it: `cap` holds only what principal_grants gives that service.
const svc = (name, cap = ['network.account.export.contribute', 'network.account.deletion.confirm']) => serviceAuth.signServiceToken({ iss: ISSUER, sub: `svc:${name}`, actor_type: 'service', aud: ['openvibe.network'],
    cap, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, jti: `tok_${crypto.randomBytes(6).toString('hex')}` }, keys.privateKey);
const events = async (type) => (await db.prepare('SELECT envelope FROM network_event_outbox ORDER BY id').all()).map((r) => r.envelope).filter((e) => e.event_type === type);

const authRoutes = require('../server/auth/routes');
const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), authRoutes.signToken);
const notified = [];
const app = express();
Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
app.use(cookieParser());
const routers = accountData.routers({
    requireAuth, staffClaims: require('../server/auth/staff-claims').staffClaims, dir: exportDir, notify: (u, n) => notified.push([u, n.title]),
    contributeGuard: principals.guard('network.account.export.contribute', { legacy: false }), confirmGuard: principals.guard('network.account.deletion.confirm', { legacy: false }),
});
app.use('/api/v1/account', routers.me);
app.use('/internal', routers.internal);
app.use('/api/admin/account-deletions', routers.admin);
const server = http.createServer(app);

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    // Database checks can outlast the HTTP keepalive timeout on a busy test host.
    const call = (method, p, token, body) => fetch(base + p, { method, headers: { connection: 'close', 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) }))
        .then((r) => { try { r.body = JSON.parse(r.buf.toString('utf8')); } catch { r.body = {}; } return r; });
    const settle = () => new Promise((r) => setImmediate(r));
    try {
        const dana = await mk('dana'); const eve = await mk('eve'); const x = await mk('xavier'); const boss = await mk('boss', 'admin');
        process.env.OWNER_SUBJECT = boss.subject_id;
        await db.prepare('INSERT INTO username_legacy_display (user_id, legacy_value, acknowledged_at) VALUES (?, ?, ov_now()), (?, ?, NULL)')
            .run(dana.id, 'Danas former label', eve.id, 'Eves private label');
        await db.prepare("INSERT INTO linked_accounts (user_id, service, service_user_id) VALUES (?, 'google', 'g-dana')").run(dana.id);
        await db.prepare("INSERT INTO user_sessions (user_id, session_token, device_name, is_active, expires_at) VALUES (?, 'sess-secret-dana', 'phone', 1, datetime('now', '+1 day'))").run(dana.id);
        await db.prepare("INSERT INTO oauth_tokens (token, client_id, user_id, scope, expires_at) VALUES ('rt-secret-dana', 'tools', ?, 'openid', datetime('now', '+1 day'))").run(dana.id);
        await wallet.credit(db, { user_id: dana.id, app_id: 'live', amount: 40, reason: 'chat', idempotency_key: 'd-1' });
        await require('../server/identity/modules').write(db, dana.subject_id, 'live.profile', { is_streamer: true, followers: 2 }, { writer: { type: 'service', id: 'live' } });
        const follows = require('../server/identity/follows');
        await follows.setFollow(db, dana.subject_id, 'channel', x.subject_id, true, { emit: false });
        await follows.setFollow(db, x.subject_id, 'channel', dana.subject_id, true, { emit: false });
        await db.prepare("INSERT INTO user_preferences (user_id, language) VALUES (?, 'en')").run(dana.id);
        // Presence (plan X9) is part of the person's export and is erased with the account.
        await db.prepare(`INSERT INTO person_presence (subject_id, state, status_text, emoji, last_active_at, last_heartbeat_at, updated_at)
            VALUES (?, 'dnd', 'Writing', '✍️', ov_now_iso(), ov_now_iso(), ov_now_iso())`).run(dana.subject_id);
        // The latest version Network kept of a Today stream of theirs (events consumer): exported, erased with them.
        await db.prepare(`INSERT INTO today_event_states (today_event_id, owner_subject, seq, status, title, starts_at, visibility)
            VALUES ('tev_01JDANASTREAM0001', ?, 2, 'scheduled', 'Dana builds', '2026-12-30T20:00:00.000Z', 'followers')`).run(dana.subject_id);
        // Linked accounts (plan-restream B1): metadata exported, credential never, and erased with the person.
        await db.prepare(`INSERT INTO connections (subject_id, platform, account_id, label, avatar, secret_enc, scopes, state)
            VALUES (?, 'kick', 'kick-dana', 'Dana Kick', NULL, 'k1.iv.tag.ciphertext-secret', '["chat"]', 'linked')`).run(dana.subject_id);
        await db.prepare("INSERT INTO connection_grants (subject_id, site, platform, capability) VALUES (?, 'live', 'kick', 'connections.use')").run(dana.subject_id);
        // Live go-live notification bookkeeping (stream_live_announcements / stream_live_ends / stream_live_locks):
        // account-linked keys, display name and end time are part of the person's export and erasure.
        await db.prepare("INSERT INTO stream_live_announcements (streamer_key, stream_id, broadcast_id) VALUES (?, '501', '501')").run(String(dana.id));
        await db.prepare("INSERT INTO stream_live_ends (stream_id, streamer_key, name, ended_at, duration_seconds) VALUES ('5900', ?, 'Dana Display', '2026-12-20T10:00:00.000Z', 42)").run(String(dana.id));
        await db.prepare("INSERT INTO stream_live_locks (streamer_key) VALUES (?)").run(String(dana.id));

        // ── Export ──
        const seeded = await accountData.expectedServices(db, 'network.account.export.contribute');
        assert.deepStrictEqual(seeded, ['actor', 'ai', 'bench', 'billing', 'blog', 'bot', 'cam', 'casino', 'chat', 'codes', 'community', 'connect', 'coupons', 'deals', 'domains', 'exchange', 'food', 'fun', 'games', 'help', 'host', 'inventory', 'live', 'locker', 'media', 'media-hub', 'meme', 'news', 'openre', 'play', 'quest', 'rent', 'report', 'reviews', 'services', 'shoes', 'sources', 'space', 'tips', 'tools', 'tours', 'trade', 'vip', 'vision', 'watch', 'wiki', 'work', 'zone'],
            'the holders of the contribute grant: the skeleton services answer too since 2026-10-08 and the older ones since 2026-10-09 (openvibe-sdk/account-data); Codes and Play since 2026-10-14 (run tasks; scores and unlocks); Space again since 2026-10-16 (its spaces); Billing since 2026-10-17 (money records); Reviews since 2026-10-17 (members\' reviews); Host since 2026-10-19 (the console and benchmarks); Meme since 2026-10-28 (votes, captions and reports), Vision and Exchange since 2026-10-28 (answers and checks; listings, installs and offers), Fun since 2026-10-28 (quests, plans, votes, checks, badges, rewards and reports), Cam since 2026-10-28 (cameras, grants, photos and stills), Bench since 2026-10-28 (tasks, rounds, entries, judgements and evals); AI, Coupons, News and Sources since 2026-10-30 (the ADR-033 sweep: their conversations and runs, their claims and coupons, their readers\' lists and their items and feeds), Zone and Tools since 2026-10-30 (the telemetry they keep and the tool jobs a person owns); OpenRestream since 2027-01-01 (its streams, destinations, chat places, machines and the rest)');
        // The scenarios below follow five services; the newer ones are set aside here, exactly as an operator would
        // revoke a service's grant (the same rows, the same revoked_at).
        // Independent revokes (86 rows = 43 services x 2 capabilities): bounded pool, settled before the expected-services check.
        await runBounded(['actor', 'ai', 'bench', 'billing', 'blog', 'bot', 'cam', 'casino', 'codes', 'connect', 'coupons', 'deals', 'domains', 'exchange', 'food', 'fun', 'help', 'host', 'inventory', 'locker', 'media-hub', 'meme', 'news', 'openre', 'play', 'quest', 'rent', 'report', 'reviews', 'services', 'shoes', 'sources', 'space', 'tips', 'tools', 'tours', 'trade', 'vip', 'vision', 'watch', 'wiki', 'work', 'zone']
            .flatMap((svc) => ['network.account.export.contribute', 'network.account.deletion.confirm'].map((cap) => [svc, cap])),
            8, ([svc, cap]) => db.prepare('UPDATE principal_grants SET revoked_at = ov_now() WHERE client_id = ? AND capability = ? AND revoked_at IS NULL').run(svc, cap));
        const expected = await accountData.expectedServices(db, 'network.account.export.contribute');
        assert.deepStrictEqual(expected, ['chat', 'community', 'games', 'live', 'media'], 'the five this scenario follows');
        let r = await call('POST', '/api/v1/account/export', tok(dana));
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.ok(validate('network.account-export@1', r.body).valid, JSON.stringify(validate('network.account-export@1', r.body).errors));
        const exp = r.body.export_id;
        assert.deepStrictEqual(r.body.services.map((s) => `${s.service}:${s.status}`), expected.map((s) => `${s}:waiting`));
        const req = await events('network.account.export_requested');
        assert.strictEqual(req.length, 1);
        assert.deepStrictEqual([req[0].payload.export_id, req[0].payload.subject, req[0].visibility], [exp, dana.subject_id, 'internal']);
        r = await call('POST', '/api/v1/account/export', tok(dana));
        assert.deepStrictEqual([r.status, r.body.export_id], [200, exp], 'one open export at a time');

        const part = (files, subject = dana.subject_id) => ({ subject, files });
        r = await call('POST', `/internal/account-exports/${exp}/parts`, svc('live'), part([{ name: 'follows.json', content: [{ channel: 'xavier' }] }, { name: 'profile.json', content: { bio: 'hi' } }]));
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.ok(validate('network.account-data-receipt@1', r.body).valid);
        assert.deepStrictEqual([r.body.service, r.body.replaced], ['live', false]);
        r = await call('POST', `/internal/account-exports/${exp}/parts`, svc('live'), part([{ name: 'follows.json', content: [{ channel: 'xavier' }, { channel: 'yolanda' }] }]));
        assert.strictEqual(r.body.replaced, true, 'a second part replaces the first');
        r = await call('POST', `/internal/account-exports/${exp}/parts`, svc('chat'), part([{ name: 'messages.json', content: [] }], eve.subject_id));
        assert.deepStrictEqual([r.status, r.body.error], [400, 'export.wrong_subject']);
        r = await call('POST', `/internal/account-exports/${exp}/parts`, svc('chat'), part([{ name: '../network/account.json', content: {} }]));
        assert.deepStrictEqual([r.status, r.body.error], [400, 'export.invalid_part']);
        r = await call('POST', `/internal/account-exports/${exp}/parts`, svc('tools', ['network.modules.read']), part([{ name: 'usage.json', content: [] }]));
        assert.strictEqual(r.status, 403, 'a service without the grant is refused');
        r = await call('POST', `/internal/account-exports/${exp}/parts`, tok(dana), part([{ name: 'x.json', content: [] }]));
        assert.strictEqual(r.status, 401, 'a person token is not a service token');
        r = await call('POST', `/internal/account-exports/${exp}/parts`, svc('chat'), part([{ name: 'messages.json', content: [{ message: 'hello' }] }]));
        assert.strictEqual(r.status, 200);
        await settle();
        assert.strictEqual((await db.prepare('SELECT status FROM account_exports WHERE id = ?').get(exp)).status, 'pending', 'still waiting for three services');
        r = await call('GET', `/api/v1/account/export/${exp}/download`, tok(dana));
        assert.deepStrictEqual([r.status, r.body.error], [409, 'export.pending']);

        // The deadline passes: the archive is built without the silent services, and says so.
        const deadline = Date.parse((await db.prepare('SELECT deadline FROM account_exports WHERE id = ?').get(exp)).deadline);
        assert.deepStrictEqual(await accountData.sweep(db, { dir: exportDir, now: deadline + 1000, notify: (u, n) => notified.push([u, n.title]) }), { built: 1, expired: 0, deleted: 0 });
        r = await call('GET', `/api/v1/account/export/${exp}`, tok(dana));
        assert.strictEqual(r.body.status, 'partial');
        assert.ok(validate('network.account-export@1', r.body).valid);
        assert.deepStrictEqual(r.body.services.map((s) => `${s.service}:${s.status}`), ['network:received', 'chat:received', 'live:received', 'community:missing', 'games:missing', 'media:missing']);
        assert.deepStrictEqual(notified.map((n) => n[0]), [dana.id], 'the person is told');
        r = await call('GET', `/api/v1/account/export/${exp}/download`, tok(dana));
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('content-type'), 'application/zip');
        assert.match(r.headers.get('content-disposition'), /attachment; filename="openvibe-dana-\d{4}-\d\d-\d\d\.zip"/);
        const files = zip.read(r.buf);
        assert.ok(files['README.txt'].toString().includes('community: MISSING'));
        assert.ok(files['README.txt'].toString().includes('media: MISSING'));
        assert.deepStrictEqual(JSON.parse(files['live/follows.json']).map((f) => f.channel), ['xavier', 'yolanda'], 'the replacing part');
        const account = JSON.parse(files['network/account.json']);
        assert.strictEqual(account.profile_pics_share, true, 'the saved Pics sharing preference is in the account export');
        // The opt-in history AI analysis (plan 372): the switch and when/how many it looked at, beside main's columns.
        assert.deepStrictEqual([Number(account.history_ai_allowed), account.history_ai_read_at, Number(account.history_ai_read_items)], [0, null, 0], 'the history AI choice is in the account export');
        assert.deepStrictEqual([account.username, account.email, account.subject_id], ['dana', 'dana@example.com', dana.subject_id]);
        const all = Object.values(files).map((b) => b.toString()).join('\n');
        for (const secret of ['password_hash', 'sess-secret-dana', 'rt-secret-dana', hash]) assert.ok(!all.includes(secret), `no ${secret} in the archive`);
        assert.strictEqual(JSON.parse(files['network/opencoins.json']).balance, 40);
        assert.deepStrictEqual(JSON.parse(files['network/follows.json']).followers_count, 1, 'followers as a count, never their names');
        assert.deepStrictEqual(JSON.parse(files['network/presence.json'])[0].state, 'dnd', 'presence is in the export');
        assert.strictEqual(JSON.parse(files['network/presence.json'])[0].status_text, 'Writing');
        assert.deepStrictEqual(JSON.parse(files['network/today_streams.json']).map((t) => [t.today_event_id, t.title]), [['tev_01JDANASTREAM0001', 'Dana builds']], 'kept Today versions are in the export');
        const exportedConns = JSON.parse(files['network/connections.json']);
        assert.ok(Array.isArray(exportedConns) && exportedConns.some((c) => c.platform === 'kick' && c.account_id === 'kick-dana' && c.label === 'Dana Kick'), 'connection metadata is exported');
        assert.ok(Array.isArray(JSON.parse(files['network/connection_grants.json'])) && JSON.parse(files['network/connection_grants.json']).some((g) => g.site === 'live' && g.platform === 'kick'), 'connection grants are exported');
        const liveBookkeeping = JSON.parse(files['network/stream-live.json']);
        assert.ok(liveBookkeeping.announcements.some((a) => a.stream_id === '501' && a.broadcast_id === '501'), 'live announcement window is exported');
        assert.ok(liveBookkeeping.ends.some((e) => e.stream_id === '5900' && e.name === 'Dana Display' && e.duration_seconds === 42), 'live end proof is exported');
        assert.ok(liveBookkeeping.locks.some((l) => String(l.streamer_key) === String(dana.id)), 'live streamer lock key is exported');
        assert.ok(!all.includes('ciphertext-secret') && !all.includes('secret_enc'), 'no connection credential is exported');
        assert.equal(JSON.parse(files['network/username_legacy_display.json'])[0].legacy_value, 'Danas former label');
        assert.ok(!all.includes('Eves private label'), 'the account export cannot contain another account’s previous label');
        assert.ok(!all.includes('eve@example.com'), "nobody else's data");
        r = await call('GET', `/api/v1/account/export/${exp}/download`, tok(eve));
        assert.strictEqual(r.status, 404, 'another person cannot download it');
        r = await call('POST', `/internal/account-exports/${exp}/parts`, svc('media'), part([{ name: 'objects.json', content: [] }]));
        assert.deepStrictEqual([r.status, r.body.error], [409, 'export.closed'], 'too late');
        r = await call('POST', '/api/v1/account/export', tok(dana));
        assert.deepStrictEqual([r.status, r.body.error], [429, 'export.too_soon'], 'one a day');
        assert.ok(Number(r.headers.get('retry-after')) > 0);

        // Direct and nested folded accounts are all in the person's export, metadata only (never credential columns).
        const foldRoot = await mk('foldroot'); const fold1 = await mk('fold1'); const fold2 = await mk('fold2');
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(foldRoot.id, fold1.id);
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(fold1.id, fold2.id);
        for (const [u, label] of [[foldRoot, 'root'], [fold1, 'one'], [fold2, 'two']]) {
            await db.prepare(`INSERT INTO connections (subject_id, platform, account_id, label, secret_enc, scopes, state)
                VALUES (?, 'twitch', ?, ?, 'k1.secret.ciphertext', '[]', 'linked')`).run(u.subject_id, `acct-${label}`, label);
            await db.prepare("INSERT INTO connection_grants (subject_id, site, platform, capability) VALUES (?, 'live', 'twitch', 'connections.use')").run(u.subject_id);
        }
        const foldPart = await accountData.networkPart(db, foldRoot.id);
        const foldConnections = foldPart.files.find((f) => f.name === 'connections.json').content;
        assert.deepStrictEqual(foldConnections.map((c) => c.account_id).sort(), ['acct-one', 'acct-root', 'acct-two'], 'nested folded accounts are in the export');
        assert.ok(!JSON.stringify(foldPart).includes('secret_enc') && !JSON.stringify(foldPart).includes('k1.secret'), 'folded connection credentials are never exported');

        // Every expected service answers: ready at once.
        await runBounded(['community', 'games', 'media'], 3, (s) => db.prepare("UPDATE principal_grants SET revoked_at = ov_now() WHERE client_id = ? AND capability = 'network.account.export.contribute'").run(s));
        r = await call('POST', '/api/v1/account/export', tok(eve));
        const exp2 = r.body.export_id;
        await call('POST', `/internal/account-exports/${exp2}/parts`, svc('live'), part([{ name: 'profile.json', content: {} }], eve.subject_id));
        await call('POST', `/internal/account-exports/${exp2}/parts`, svc('chat'), part([{ name: 'messages.json', content: [] }], eve.subject_id));
        await settle(); await settle();
        assert.strictEqual((await db.prepare('SELECT status FROM account_exports WHERE id = ?').get(exp2)).status, 'ready');

        // After 7 days the archive is gone.
        const expires = Date.parse((await db.prepare('SELECT expires_at FROM account_exports WHERE id = ?').get(exp)).expires_at);
        assert.strictEqual((await accountData.sweep(db, { dir: exportDir, now: expires + 1000 })).expired, 2);
        assert.ok(!fs.existsSync(path.join(exportDir, `${exp}.zip`)));
        r = await call('GET', `/api/v1/account/export/${exp}/download`, tok(dana));
        assert.deepStrictEqual([r.status, r.body.error], [410, 'export.expired']);

        // ── Deletion ──
        r = await call('POST', '/api/v1/account/deletion', tok(dana, { authAgo: 11 * 60 }), { confirm_username: 'dana' });
        assert.deepStrictEqual([r.status, r.body.error], [401, 'deletion.sign_in_again']);
        r = await call('POST', '/api/v1/account/deletion', tok(dana, { authAgo: null }), { confirm_username: 'dana' });
        assert.deepStrictEqual([r.status, r.body.error], [401, 'deletion.sign_in_again'], 'a renewal is not a sign-in');
        r = await call('POST', '/api/v1/account/deletion', tok(dana), { confirm_username: 'dan' });
        assert.deepStrictEqual([r.status, r.body.error], [400, 'deletion.confirm_username']);
        r = await call('POST', '/api/v1/account/deletion', tok(boss), { confirm_username: 'boss' });
        assert.deepStrictEqual([r.status, r.body.error], [403, 'deletion.owner']);
        r = await call('POST', '/api/v1/account/deletion', tok(dana), { confirm_username: 'DANA' });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        assert.ok(validate('network.account-deletion@1', r.body).valid);
        assert.strictEqual(Date.parse(r.body.delete_after) - Date.parse(r.body.requested_at), 30 * 86400000);
        r = await call('DELETE', '/api/v1/account/deletion', tok(dana));
        assert.strictEqual(r.body.status, 'cancelled', 'cancelled');
        r = await call('GET', '/api/v1/account/deletion', tok(dana));
        assert.strictEqual(r.body.deletion, null);
        r = await call('POST', '/api/v1/account/deletion', tok(dana), { confirm_username: 'dana' });
        const del = r.body.deletion_id;
        const due = Date.parse(r.body.delete_after);
        const old = await mk('dana_old');
        const older = await mk('dana_older');
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(dana.id, old.id);
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(old.id, older.id);
        await db.prepare(`INSERT INTO connections (subject_id, platform, account_id, label, secret_enc, scopes, state)
            VALUES (?, 'twitch', 'tw-old', 'Old alias Twitch', 'k1.old.alias.secret', '[]', 'linked')`).run(old.subject_id);
        await db.prepare("INSERT INTO connection_grants (subject_id, site, platform, capability) VALUES (?, 'live', 'twitch', 'connections.use')").run(old.subject_id);
        await db.prepare(`INSERT INTO connections (subject_id, platform, account_id, label, secret_enc, scopes, state)
            VALUES (?, 'kick', 'kick-older', 'Nested alias Kick', 'k1.older.alias.secret', '[]', 'linked')`).run(older.subject_id);
        await db.prepare("INSERT INTO connection_grants (subject_id, site, platform, capability) VALUES (?, 'live', 'kick', 'connections.use')").run(older.subject_id);
        await db.prepare("INSERT INTO stream_live_ends (stream_id, streamer_key, name, ended_at, duration_seconds) VALUES ('5901', ?, 'Alias Display', '2026-12-20T11:00:00.000Z', 7)").run(String(old.id));
        await db.prepare("INSERT INTO stream_live_locks (streamer_key) VALUES (?)").run(String(old.id));
        assert.strictEqual((await require('../server/identity/account-aliases').effectiveUser(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(old.id))).id, dana.id, 'legacy alias sign-in resolves to the surviving account');
        assert.strictEqual((await accountData.sweep(db, { dir: exportDir, now: due - 60000 })).deleted, 0, 'nothing before the date');
        assert.strictEqual((await db.prepare('SELECT username FROM users WHERE id = ?').get(dana.id)).username, 'dana');

        // Two paired machines, one per subject: an account deletion revokes both and announces each (network.link.revoked@1).
        const pairedNodes = [];
        for (const subjectId of [dana.subject_id]) {
            const ulid = ids.ulid();
            const principal = `lnk_${ulid}`; const nodeId = `n-${ulid.toLowerCase()}`;
            await db.prepare(`INSERT INTO platform_node_principals (id, node_id, home_cell, owner_kind, owner_subject, trust, status,
                credential_hash, created_at, created_by, updated_at)
                VALUES (?, ?, 'wnam-1', 'user', ?, 'community', 'active', ?, ov_now_iso(), 'test', ov_now_iso())`)
                .run(principal, nodeId, subjectId, crypto.randomBytes(32).toString('hex'));
            pairedNodes.push([principal, nodeId, subjectId]);
        }
        await require('../server/levels/store').award(db, 'quest', { subject: dana.subject_id, reason: 'quest.completed', amount: 25, idempotency_key: 'deletion-level' });
        // What a person cleared, retried and spent is theirs too.
        await db.prepare('INSERT INTO action_retry_results (subject, service, item_id, result, created_at) VALUES (?, ?, ?, ?, ?)').run(dana.subject_id, 'ai', 'run_export', '{"run":{"id":"run_new"}}', Date.now());
        await db.prepare('INSERT INTO action_failure_dismissals (subject, cleared_through) VALUES (?, ?) ON CONFLICT (subject) DO NOTHING').run(dana.subject_id, 5);
        const agentFiles = (await accountData.networkPart(db, dana.id)).files;
        assert.strictEqual(agentFiles.find((f) => f.name === 'action-retries.json').content[0].item_id, 'run_export');
        assert.strictEqual(agentFiles.find((f) => f.name === 'action-failure-dismissals.json').content.length, 1);
        assert.deepStrictEqual(agentFiles.find((f) => f.name === 'speech-allowance.json').content, []);
        const experiencePart = (await accountData.networkPart(db, dana.id)).files.find(f => f.name === 'experience.json');
        assert.equal(experiencePart.content.events.length, 1, 'experience exported');
        await db.prepare('INSERT INTO user_mfa (user_id, secret_ciphertext, generation) VALUES (?, ?, ?)').run(dana.id, 'encrypted-test-fixture', 'test-generation');
        await db.prepare('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES (?, ?)').run(dana.id, 'fixture-hash');
        await db.prepare('INSERT INTO mfa_challenges (user_id, token_hash, credential_hash, generation, expires_at) VALUES (?, ?, ?, ?, ?)').run(dana.id, 'fixture-token-hash', 'fixture-password-hash', 'test-generation', due + 100000);
        await db.prepare('INSERT INTO mfa_devices (id, user_id, token_hash, generation, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run('fixture-device', dana.id, 'fixture-device-hash', 'test-generation', due, due + 100000);
        // History's AI analysis (plan 372): turned on, read once, and a send that timed out (its replay key and input hash).
        await db.prepare("UPDATE users SET history_ai_allowed = 1, history_ai_read_at = '2026-12-01 10:00:00', history_ai_read_items = 4, history_ai_pending_key = 'history-ai-dana', history_ai_pending_hash = 'hash-dana', history_ai_pending_at = 1 WHERE id = ?").run(dana.id);
        const oldToken = tok(dana);
        assert.strictEqual((await accountData.sweep(db, { dir: exportDir, now: due + 1000 })).deleted, 1);
        const nodeEvents = await events('network.link.revoked');
        assert.strictEqual(nodeEvents.length, 1, 'the paired machine is revoked exactly once');
        for (const [principal, nodeId, subjectId] of pairedNodes) {
            const p = await db.prepare('SELECT status, revoked_by FROM platform_node_principals WHERE id = ?').get(principal);
            assert.deepStrictEqual([p.status, p.revoked_by], ['revoked', 'account_deleted']);
            const rev = nodeEvents.find((e) => e.subject.id === principal);
            assert.ok(rev, `an event for ${principal}`);
            assert.ok(validate('events.event-envelope@1', rev).valid, JSON.stringify(validate('events.event-envelope@1', rev).errors));
            assert.ok(validate('network.link.revoked@1', rev.payload).valid, JSON.stringify(validate('network.link.revoked@1', rev.payload).errors));
            assert.deepStrictEqual([rev.payload.node_id, rev.payload.principal_id, rev.payload.owner, rev.payload.reason, rev.actor],
                [nodeId, principal, { kind: 'user', subject: subjectId }, 'account_deleted', { type: 'user', id: dana.subject_id }]);
            assert.ok(!/hash|credential|secret/i.test(JSON.stringify(rev.payload)), 'the payload carries no secret field');
        }
        const gone = await db.prepare('SELECT * FROM users WHERE id = ?').get(dana.id);
        assert.match(gone.username, /^deleted-/);
        assert.deepStrictEqual([gone.email, gone.display_name, gone.password_hash, !!gone.deleted_at], [null, null, '!deleted', true]);
        assert.deepStrictEqual([Number(gone.history_ai_allowed), gone.history_ai_read_at, Number(gone.history_ai_read_items), gone.history_ai_pending_key, gone.history_ai_pending_hash, gone.history_ai_pending_at],
            [0, null, 0, null, null, null], 'the AI choice, its last read and a pending run go with the account');
        assert.match((await db.prepare('SELECT username FROM users WHERE id = ?').get(old.id)).username, /^deleted-/, 'the legacy alias too');
        for (const [t, col] of [['user_mfa', 'user_id'], ['mfa_recovery_codes', 'user_id'], ['mfa_challenges', 'user_id'], ['mfa_devices', 'user_id'], ['linked_accounts', 'user_id'], ['user_sessions', 'user_id'], ['oauth_tokens', 'user_id'], ['user_preferences', 'user_id'], ['experience_events', 'user_id'], ['person_levels', 'user_id'], ['username_legacy_display', 'user_id']]) {
            assert.strictEqual((await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} = ?`).get(dana.id)).n, 0, `${t} erased`);
        }
        assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM user_modules WHERE subject_id = ?').get(dana.subject_id)).n, 0);
        assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM person_presence WHERE subject_id = ?').get(dana.subject_id)).n, 0, 'presence erased');
        assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM today_event_states WHERE owner_subject = ?').get(dana.subject_id)).n, 0, 'kept Today versions erased');
        assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM connections WHERE subject_id IN (?, ?, ?)').get(dana.subject_id, old.subject_id, older.subject_id)).n, 0, 'connections erased for the person, direct and nested folded aliases');
        assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM connection_grants WHERE subject_id IN (?, ?, ?)').get(dana.subject_id, old.subject_id, older.subject_id)).n, 0, 'connection grants erased for the person, direct and nested folded aliases');
        for (const t of ['stream_live_announcements', 'stream_live_ends', 'stream_live_locks']) {
            assert.strictEqual((await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE streamer_key IN (?, ?, ?)`).get(String(dana.id), String(old.id), String(older.id))).n, 0, `${t} erased for the person and folded aliases`);
        }
        assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM user_follows WHERE follower_subject = ? OR target_id = ?').get(dana.subject_id, dana.subject_id)).n, 0, 'follows both ways');
        assert.strictEqual(wallet.getBalance ? await wallet.getBalance(db, dana.id) : (await db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(dana.id)).balance, 0);
        assert.strictEqual((await db.prepare("SELECT COUNT(*) AS n FROM coin_transactions WHERE user_id = ? AND reason = 'account_deleted'").get(dana.id)).n, 1, 'one closing entry; the ledger stays');
        await assert.rejects(() => mk('dana'), /username unavailable/, 'deletion does not release a handle to a new account immediately');
        const retired = await db.prepare("SELECT user_id, suppress_redirect FROM username_registry WHERE canonical = 'dana'").get();
        assert.deepStrictEqual(retired, { user_id: null, suppress_redirect: true }, 'deleted names have no public association');
        const p = await subjects.resolve(db, { subject_id: dana.subject_id });
        assert.deepStrictEqual([p.deleted, p.display_name], [true, 'Deleted account']);
        assert.strictEqual((await subjects.resolve(db, { subject_id: old.subject_id })).deleted, true, 'the alias is a tombstone after its survivor is deleted');
        assert.strictEqual((await subjects.resolve(db, { subject_id: older.subject_id })).deleted, true, 'the nested alias is a tombstone too');
        r = await call('GET', '/api/v1/account/deletion', oldToken);
        assert.strictEqual(r.status, 401, 'old tokens are refused');
        const ev = await events('network.account.deleted');
        assert.strictEqual(ev.length, 1);
        assert.ok(validate('network.account.deleted@1', ev[0].payload).valid);
        assert.deepStrictEqual([ev[0].payload.deletion_id, ev[0].payload.subject, ev[0].payload.aliases], [del, dana.subject_id, [old.subject_id, older.subject_id]]);
        assert.ok((await events('network.user.token_valid_after')).some((e) => e.payload.reason === 'account_deleted'));
        assert.strictEqual((await accountData.sweep(db, { dir: exportDir, now: due + 5000 })).deleted, 0, 'once');
        assert.strictEqual((await events('network.link.revoked')).length, 1, 'a second sweep emits nothing new');
        // A delayed End for a stream of the erased account must not recreate its lock/proof/announcement rows.
        {
            const { createEventsConsumer } = require('../server/notifications/events-consumer');
            const { NotificationService } = require('../server/notifications/notification-service');
            const consumer = await createEventsConsumer({ db, notifications: new NotificationService(db), secrets: 's'.repeat(40) });
            const afterEraseEnd = {
                event_id: ids.newId('event'), event_type: 'live.stream.ended', version: 1, source: 'live',
                actor: { type: 'user', id: dana.subject_id }, subject: { type: 'stream', id: '5902', revision: 2 },
                visibility: 'public', priority: 'important', occurred_at: new Date().toISOString(),
                payload: {
                    stream_id: 5902, channel: { username: 'dana', display_name: 'Dana', subject: { type: 'user', id: dana.subject_id } },
                    title: 'Late End', started_at: new Date(Date.now() - 5000).toISOString(), ended_at: new Date().toISOString(), duration_seconds: 5,
                },
            };
            const applied = await consumer.apply(afterEraseEnd);
            assert.strictEqual(applied.duplicate, false);
            assert.strictEqual(String(applied.detail && applied.detail.notices), 'ignored:channel', 'a deleted account is ignored on End');
            for (const t of ['stream_live_announcements', 'stream_live_ends', 'stream_live_locks']) {
                assert.strictEqual((await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE streamer_key = ?`).get(String(dana.id))).n, 0, `${t} not recreated by a delayed End after erasure`);
            }
        }

        // Services confirm; staff see what is outstanding.
        const confirm = { subject: dana.subject_id, completed_at: new Date().toISOString(), erased: { messages: 3 }, retained: { moderation_actions: 1 } };
        r = await call('POST', `/internal/account-deletions/${del}/confirmations`, svc('chat'), confirm);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual([r.body.id, r.body.service, r.body.replaced], [del, 'chat', false]);
        r = await call('POST', `/internal/account-deletions/${del}/confirmations`, svc('chat'), confirm);
        assert.strictEqual(r.body.replaced, true);
        r = await call('POST', `/internal/account-deletions/${del}/confirmations`, svc('live'), { ...confirm, subject: eve.subject_id });
        assert.deepStrictEqual([r.status, r.body.error], [400, 'deletion.wrong_subject']);
        r = await call('GET', '/api/admin/account-deletions', tok(eve));
        assert.strictEqual(r.status, 403);
        r = await call('GET', '/api/admin/account-deletions', tok(boss));
        const row = r.body.deletions.find((d) => d.deletion_id === del);
        assert.deepStrictEqual([row.confirmed, row.outstanding], [['chat'], ['community', 'games', 'live', 'media']]);

        // Staff cancel a scheduled deletion only with a reason.
        await call('POST', '/api/v1/account/deletion', tok(eve), { confirm_username: 'eve' });
        const eveDel = (await db.prepare("SELECT id FROM account_deletions WHERE user_id = ? AND status = 'scheduled'").get(eve.id)).id;
        r = await call('POST', `/api/admin/account-deletions/${eveDel}/cancel`, tok(boss), { reason: 'no' });
        assert.deepStrictEqual([r.status, r.body.error], [400, 'deletion.reason_required']);
        r = await call('POST', `/api/admin/account-deletions/${eveDel}/cancel`, tok(boss), { reason: 'the person wrote to support and changed their mind' });
        assert.strictEqual(r.body.status, 'cancelled');
        assert.ok(await db.prepare("SELECT 1 FROM audit_log WHERE action = 'account_deletion_cancelled'").get());

        // ── Concurrent double-spend of one wallet: exactly one debit wins (decision 1, plan T2) ──
        // On PostgreSQL under READ COMMITTED the balance check moves into the conditional UPDATE, so two
        // spends of one wallet race safely; on SQLite the single writer hid this.
        const spender = await mk('spender');
        await wallet.credit(db, { user_id: spender.id, app_id: 'live', amount: 50, reason: 'chat', idempotency_key: 'sp-1' });
        const spends = await Promise.allSettled([
            wallet.debit(db, { user_id: spender.id, app_id: 'live', amount: 50, reason: 'chat', idempotency_key: 'sp-2' }),
            wallet.debit(db, { user_id: spender.id, app_id: 'live', amount: 50, reason: 'chat', idempotency_key: 'sp-3' }),
        ]);
        assert.strictEqual(spends.filter((s) => s.status === 'fulfilled').length, 1, 'one of two concurrent spends of one wallet wins');
        assert.strictEqual(await wallet.getBalance(db, spender.id), 0, 'the wallet was spent once, never twice');
        const losers = spends.filter((s) => s.status === 'rejected');
        assert.strictEqual(losers.length, 1);
        assert.strictEqual(losers[0].reason.status, 409, 'the loser is insufficient_funds, not a crash');
    } finally {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
        await globalThis.__ovNetworkTestDbClose?.();
    }
    console.log('account export and deletion: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
})().catch(err => { console.error(err); process.exit(1); });
