'use strict';

// The real Network entry point: auth stack, bearer/cookie guards, routes, profile
// resolver and admin middleware, against the same migrated database as normal boot.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bootServer } = require('./helpers/boot-server');
(async () => {
    // The normal local-dev fallback is HS256. Use ephemeral RS256 so the real
    // service-token guard can authenticate the same request as a deployed reader.
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-username-test-'));
    const env = { NETWORK_USERNAME_ENABLED: '1', NETWORK_USERNAME_AVAILABILITY_PER_MINUTE: '3',
        JWT_PRIVATE_KEY: path.join(dir, 'key.pem'), JWT_PUBLIC_KEY: path.join(dir, 'public.pem') };
    fs.writeFileSync(env.JWT_PRIVATE_KEY, keys.privateKey, { mode: 0o600 });
    fs.writeFileSync(env.JWT_PUBLIC_KEY, keys.publicKey);
    Object.assign(process.env, env);
    if (process.env.OV_TEST_UNATTESTED !== '1') {
        await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
    }
    const srv = await bootServer({ env }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = srv.app.locals.db;
    const auth = '/api/auth/username';
    const password = 'fixture-password';
    const post = (username) => ({ method: 'POST', body: { username, password } });
    const call = async (path, { token, body, method = 'GET', headers = {} } = {}) => {
        const r = await fetch(srv.base + path, {
            method, redirect: 'manual',
            headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
                ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await r.text();
        let data = null;
        try { data = JSON.parse(text); } catch { /* HTML or a redirect */ }
        return { status: r.status, headers: r.headers, data };
    };
    try {
        await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('registration_open', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
        const publicPolicy = await call(auth + '/policy');
        assert.equal(publicPolicy.status, 200);
        assert.equal(publicPolicy.data.reservation_days, 90);
        assert.equal((await call(auth)).status, 401);
        const create = await call('/api/auth/register', post('IdentityTrial'));
        assert.equal(create.status, 201);
        const { token, user } = create.data;
        assert.equal(user.username, 'identitytrial');
        assert.equal(user.display_name, 'IdentityTrial');
        const api = (path, opts) => call(path, { token, ...opts });
        const one = await api(auth);
        assert.equal(one.status, 200);
        assert.equal(one.data.subject_id, user.subject_id);
        assert.equal(one.data.enabled, process.env.OV_TEST_UNATTESTED !== '1');
        assert.match(one.headers.get('cache-control'), /no-store/);
        const iat = Math.floor(Date.now() / 1000);
        const service = require('openvibe-contracts').serviceAuth.signServiceToken({
            iss: srv.app.locals.config.jwt.issuer, sub: 'svc:live', actor_type: 'service', aud: ['openvibe.network'],
            cap: ['identity.subject.resolve'], iat, exp: iat + 300, jti: 'tok_username_http',
        }, srv.app.locals.privateKey);
        const savedLink = () => call('/internal/identity/resolve?legacy_username=IdentityTrial', { token: service });
        const link = await savedLink();
        assert.equal(link.status, 200);
        assert.equal(link.headers.get('cache-control'), 'no-store');
        assert.deepEqual(link.data, { network_id: user.id, subject_id: user.subject_id,
            current: 'identitytrial', renamed: false, legacy_link: true });
        if (process.env.OV_TEST_UNATTESTED === '1') {
            assert.match(srv.logs(), /Activation refused: legacy coverage is not attested/);
            const attempt = await api(auth, { method: 'POST', body: {
                username: 'TrialRename', subject_id: user.subject_id, identity_version: 1,
                confirm: true, idempotency_key: crypto.randomUUID(),
            } });
            assert.equal(attempt.status, 403);
            assert.equal(attempt.data.code, 'username.disabled');
            const staff = await db.prepare("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").get();
            const { signToken } = require('../server/auth/routes');
            const staffToken = signToken(staff, srv.app.locals.privateKey, srv.app.locals.config);
            const staffAttempt = await call('/api/admin/users/' + user.id + '/username', { method: 'PUT', token: staffToken, body: {
                username: 'TrialRename', identity_version: 1, reason: 'Disposable hold fixture', idempotency_key: crypto.randomUUID(),
            } });
            assert.equal(staffAttempt.status, 403);
            assert.equal(staffAttempt.data.code, 'username.disabled');
            await db.prepare(`INSERT INTO username_registry (canonical, state, user_id, protection, reserved_at, expires_at)
                VALUES ('elapsedtest', 'reserved', ?, 'STANDARD', 0, 1)`).run(user.id);
            assert.equal((await call('/api/auth/register', post('ElapsedTest'))).status, 409);
            assert.equal((await savedLink()).data.subject_id, user.subject_id);
            assert.equal(await db.prepare('SELECT count(*) FROM username_legacy_coverage').pluck().get(), 0);
            await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
            assert.equal((await api(auth)).data.enabled, false, 'no activation without a restart');
            console.log('username activation: unattested boot serves the legacy identity and refuses rename and expired signup');
            return;
        }
        assert.ok(!one.data.account_notice, 'new accounts have no migration notice');
        const secretLabel = 'Previous Label <private>';
        await db.prepare('INSERT INTO username_legacy_display (user_id, legacy_value) VALUES (?, ?)').run(user.id, secretLabel);
        assert.deepEqual((await api(auth)).data.account_notice, { previous_display_name: secretLabel });
        const other = (await call('/api/auth/register', post('SecondTrial'))).data;
        assert.ok(!((await call(auth, { token: other.token })).data.account_notice));
        assert.ok(!JSON.stringify((await call('/api/v1/users/names/identitytrial')).data).includes(secretLabel));
        const dismiss = (subject = user.subject_id) => ({ method: 'POST', body: { subject_id: subject } });
        assert.equal((await call(auth + '/notice/dismiss', dismiss())).status, 401);
        assert.equal((await call(auth + '/notice/dismiss', { ...dismiss(), token: other.token })).status, 409);
        assert.equal((await api(auth + '/notice/dismiss', { ...dismiss(), headers: { origin: 'https://untrusted.example' } })).status, 403);
        assert.deepEqual((await api(auth)).data.account_notice, { previous_display_name: secretLabel });
        assert.equal((await call('/api/auth/register', post('IDENTITYTRIAL'))).status, 409);
        assert.equal((await call('/api/auth/register', post('invalid name'))).status, 400);
        assert.equal((await call('/api/auth/register', post('aDminISTRATOR'))).status, 400);
        const body = { username: 'TrialRename', subject_id: user.subject_id, identity_version: 1,
            confirm: true, idempotency_key: crypto.randomUUID() };
        const write = (patch, opts) => api(auth, { method: 'POST', body: { ...body, ...patch }, ...opts });
        const availability = (handle) => api(auth + '/availability?username=' + encodeURIComponent(handle));
        assert.deepEqual((await availability('TrialRename')).data, { available: true, kind: 'rename' });
        assert.deepEqual((await availability('IDENTITYTRIAL')).data, { available: true, kind: 'capitalization' });
        assert.equal((await availability('admin')).data.available, false);
        assert.equal((await availability('TrialRename')).status, 429, 'account-level availability limit');

        assert.equal((await write({}, { headers: { origin: 'https://not-network.example' } })).status, 403);
        assert.equal((await call(auth, { method: 'POST', body, headers: { cookie: 'ov_token=' + token } })).status, 403);
        const { signToken } = require('../server/auth/routes');
        const mint = options => signToken(user, srv.app.locals.privateKey, srv.app.locals.config, options);
        assert.equal((await write({}, { token: mint({ renew: { client_id: 'other', auth_time: Date.now() / 1000 } }) })).status, 403);
        const stale = await write({}, { token: mint({ authTime: 1 }) });
        assert.equal(stale.status, 401);
        assert.equal(stale.data.code, 'username.reauth_required');
        assert.match(stale.data.reauth_url, /reauth=1/);
        assert.equal((await write({ confirm: false })).status, 400);
        assert.equal((await write({ subject_id: 'usr_00000000000000000000000000' })).status, 409);
        const changed = await write();
        assert.equal(changed.status, 200);
        assert.equal(changed.data.username, 'trialrename');
        assert.equal(changed.data.identity_version, 2);
        assert.equal((await write()).data.replayed, true);
        assert.equal((await write({ username: 'OtherName' })).data.code, 'username.key_conflict');
        const old = await call('/api/v1/users/names/IDENTITYTRIAL');
        assert.equal(old.status, 200);
        assert.deepEqual((await savedLink()).data, { network_id: user.id, subject_id: user.subject_id,
            current: 'trialrename', renamed: true, legacy_link: true });
        assert.deepEqual(old.data, { current: 'trialrename', display_name: 'TrialRename', network_id: user.id,
            subject_id: user.subject_id, renamed: true, identity_version: 2 });
        assert.match(old.headers.get('cache-control'), /no-store/);
        for (const path of ['/@IdentityTrial', '/u/' + user.subject_id]) {
            const profile = await call(path);
            assert.equal(profile.status, 302);
            assert.match(profile.headers.get('cache-control'), /no-store/);
            assert.equal(new URL(profile.headers.get('location'), srv.base).pathname, '/@trialrename');
        }
        assert.equal((await call('/api/auth/register', post('IdentityTrial'))).status, 409);
        assert.equal((await call('/api/auth/login', post('IdentityTrial'))).status, 401, 'hold is not a login');
        assert.equal((await call('/api/auth/login', post('TRIALRENAME'))).status, 200);
        assert.equal((await api('/api/auth/me')).data.user.username, 'trialrename', 'original login remains valid by ID');
        const legacy = (profile) => api('/api/auth/profile', { method: 'PUT', body: profile });
        assert.equal((await legacy({ display_name: 'Different' })).status, 400);
        assert.equal((await legacy({ bio: 'Hello' })).data.user.display_name, 'TrialRename');
        assert.equal((await legacy({ display_name: 'TRIALrename' })).data.user.display_name, 'TRIALrename');
        const latest = (await api(auth)).data;
        assert.equal(latest.next_change_at, changed.data.next_change_at);
        assert.equal(latest.identity_version, 3);
        const recovered = await api(auth + '/recover', { method: 'POST', body: {
            subject_id: user.subject_id, identity_version: 3, confirm: true, idempotency_key: crypto.randomUUID(),
        } });
        assert.equal(recovered.status, 200);
        assert.equal(recovered.data.display_name, 'IdentityTrial');
        assert.equal(recovered.data.next_change_at, changed.data.next_change_at);
        assert.equal(recovered.data.recovery, null);

        const adminBase = '/api/admin/users/' + user.id + '/username';
        const reason = 'Review staff support case';
        const inspect = { method: 'POST', body: { reason } };
        assert.equal((await api(adminBase + '/inspect', inspect)).status, 403);
        const staff = await db.prepare("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").get();
        const staffToken = signToken(staff, srv.app.locals.privateKey, srv.app.locals.config);
        const staffCall = (path, opts) => call(path, { token: staffToken, ...opts });
        const inspected = await staffCall(adminBase + '/inspect', inspect);
        assert.equal(inspected.status, 200);
        assert.equal(inspected.data.history.length, 2);
        assert.ok(!JSON.stringify(inspected.data).includes(secretLabel), 'staff inspect does not reveal the private label');
        assert.equal((await api(auth + '/notice/dismiss', dismiss())).data.ok, true);
        assert.equal((await api(auth + '/notice/dismiss', dismiss())).data.ok, true);
        assert.ok(!((await api(auth)).data.account_notice), 'dismiss persists across fresh status reads');
        assert.equal(await db.prepare('SELECT legacy_value FROM username_legacy_display WHERE user_id = ?').pluck().get(user.id), secretLabel);
        const adminChanged = await staffCall(adminBase, { method: 'PUT', body: {
            reason, username: 'ReviewedName', identity_version: inspected.data.identity_version, idempotency_key: crypto.randomUUID(),
        } });
        assert.equal(adminChanged.status, 200);
        assert.equal(adminChanged.data.history[0].change_type, 'admin');
        const held = await staffCall(adminBase + '/protection', { method: 'POST', body: {
            reason, username: 'identitytrial', protection: 'EXTENDED_RESERVATION', suppress_redirect: true,
            identity_version: adminChanged.data.identity_version, idempotency_key: crypto.randomUUID(),
        } });
        assert.equal(held.status, 200);
        assert.equal((await call('/api/v1/users/names/IdentityTrial')).status, 404);
        assert.equal((await call('/@identitytrial')).status, 404);
        assert.equal((await savedLink()).status, 404);
        // Simulate expiration in this disposable fixture only. The sign-up
        // trigger must not restore a saved link when a new account wins.
        await db.exec("UPDATE username_registry SET expires_at = 1 WHERE canonical = 'identitytrial'");
        const previousFlag = process.env.NETWORK_USERNAME_ENABLED;
        try {
            process.env.NETWORK_USERNAME_ENABLED = '0';
            assert.equal((await call('/api/auth/register', post('IdentityTrial'))).status, 409, 'signup cannot claim an elapsed hold with reuse off');
        } finally { process.env.NETWORK_USERNAME_ENABLED = previousFlag; }
        const signup = await call('/api/auth/register', post('IdentityTrial'));
        assert.equal(signup.status, 201, 'signup applies the configured ON policy transaction-locally');
        const replacement = signup.data.user.subject_id;
        assert.equal((await call('/api/v1/users/names/identitytrial')).data.subject_id, replacement);
        const reused = await savedLink();
        assert.equal(reused.status, 404);
        assert.equal(reused.data.code, 'identity.subject_not_found');
        assert.ok(!JSON.stringify(reused.data).includes(replacement));
        const final = await api(auth);
        assert.equal(final.data.username, 'reviewedname');
        assert.ok(!('history' in final.data));
        assert.ok(!JSON.stringify(final.data).includes(reason));
        console.log('username HTTP: actual registration, sign-in, reauth, CSRF, profile, current/alias lookup, admin and recovery passed');
    } finally {
        await srv.stop();
    }
})().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
