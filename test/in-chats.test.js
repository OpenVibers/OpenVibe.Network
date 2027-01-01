'use strict';
// Known in stream chats: a linked Twitch, Kick, YouTube or Discord account tells OpenVibe.Chat "this chatter is me" only
// when its person turned that on, and only through Chat's own service token. Covers:
//   · a link is off until its person turns it on; off answers exactly like no link;
//   · only a place's own linked id is matched: an equal name is never a match, and chat-app links are not asked;
//   · another account linked in its stead starts off; unlinking, a ban or a merge ends the answer;
//   · the internal route takes svc:chat with identity.subject.resolve only, at most 100 ids a call;
//   · the person's switch: their own linked account only, a boolean, and the status says where it is.
//   node --import ./test/helpers/pg-preload.mjs test/in-chats.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { getDb } = require('../server/db/database');
const inChats = require('../server/identity/in-chats');
const providers = require('../server/auth/providers/routes');

(async () => {
    const db = getDb();
    const quiet = console.log; console.log = () => {};
    process.env.OV_CONFIG_KEKS = `k1:${crypto.randomBytes(32).toString('base64')}`;
    process.env.OV_CONFIG_KEK_CURRENT = 'k1';
    const mk = async (name) => {
        const u = await db.prepare('INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?) RETURNING id, subject_id').get(name, `${name}@example.test`, 'fixture');
        await require('../server/identity/subjects').ensureUserSubject(db, u);
        assert.match(u.subject_id, /^usr_/);
        return u;
    };
    const alice = await mk('inchats_alice'), bob = await mk('inchats_bob');
    const linkAs = (u, service, id, name) => db.prepare('INSERT INTO linked_accounts (user_id, service, service_user_id, service_username) VALUES (?, ?, ?, ?)').run(u.id, service, id, name);
    await linkAs(alice, 'twitch', '1001', 'alicetv');
    await linkAs(alice, 'youtube', 'UCalice_01', 'Alice');
    await linkAs(bob, 'kick', '2002', 'bobkick');
    await linkAs(bob, 'chat:discord', '3003', 'bob');
    const who = async (platform, ids) => Object.fromEntries(await inChats.chatters(db, platform, ids));

    // ── Off until turned on; off is the same answer as no link ──
    assert.deepEqual(await who('twitch', ['1001', '9999']), {}, 'a new link is off');
    assert.deepEqual(await inChats.setShown(db, alice.id, 'twitch', true), { in_chats: true });
    assert.deepEqual(await who('twitch', ['1001', '9999', '1001']), { 1001: alice.subject_id });
    assert.deepEqual(await who('youtube', ['UCalice_01']), {}, 'one place turned on is not every place');
    assert.deepEqual(await who('twitch', ['alicetv']), {}, 'a name is never matched, only the place\'s own id');
    assert.deepEqual(await who('kick', ['1001']), {}, 'the id of another place is not this one');
    assert.equal(await inChats.setShown(db, alice.id, 'kick', true), null, 'nothing linked there: nothing to turn on');
    assert.equal(await inChats.setShown(db, bob.id, 'chat:discord', true), null, 'a chat-app link is not a place Chat relays');
    assert.deepEqual(await who('discord', ['3003']), {});
    assert.deepEqual(await inChats.setShown(db, alice.id, 'twitch', false), { in_chats: false });
    assert.deepEqual(await who('twitch', ['1001']), {}, 'turned off again');

    // ── Another account in its stead starts off; a ban, a deletion or an unlink ends it ──
    await inChats.setShown(db, alice.id, 'twitch', true);
    assert.deepEqual(await providers.link(db, alice.id, 'twitch', { provider_user_id: '1002', username: 'alice2' }), { ok: true, replaced: '1001' });
    assert.deepEqual(await who('twitch', ['1001', '1002']), {}, 'the switch was said of the old account only');
    await inChats.setShown(db, alice.id, 'twitch', true);
    await inChats.setShown(db, bob.id, 'kick', true);
    assert.deepEqual(await who('kick', ['2002']), { 2002: bob.subject_id });
    await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(bob.id);
    assert.deepEqual(await who('kick', ['2002']), {}, 'a banned account answers nothing');
    await db.prepare('UPDATE users SET is_banned = 0 WHERE id = ?').run(bob.id);
    assert.deepEqual(await who('kick', ['2002']), { 2002: bob.subject_id }, 'unbanned, known again');
    await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(alice.id, bob.id);
    assert.deepEqual(await who('kick', ['2002']), {}, 'an account merged into another answers nothing');

    // ── The real internal gate and the person's switch ──
    const ISSUER = 'https://openvibe.network';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const { serviceAuth } = require('openvibe-contracts');
    const token = (sub, cap) => serviceAuth.signServiceToken({ iss: ISSUER, sub, actor_type: 'service', aud: ['openvibe.network'], cap, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, jti: crypto.randomUUID() }, keys.privateKey);
    const app = express(); app.locals.db = db;
    app.locals.config = { baseUrl: ISSUER, jwt: { issuer: ISSUER } };
    app.locals.privateKey = keys.privateKey; app.locals.publicKey = keys.publicKey;
    app.use(express.json());
    app.use('/internal', require('../server/internal/routes'));
    const people = { alice, bob };
    const requireAuth = (req, res, next) => { const u = people[req.get('x-test-user')]; if (!u) return res.sendStatus(401); req.user = { id: u.id }; next(); };
    const signIn = providers.createRouter({ requireAuth, config: { baseUrl: ISSUER, loginUrl: ISSUER, jwt: { issuer: ISSUER } }, fetch: async () => { throw new Error('no network in this test'); } });
    app.use('/api/auth/connect', signIn.router);
    const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, { method = 'GET', bearer, user, body } = {}) => {
        const r = await fetch(base + path, { method, headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(user ? { 'x-test-user': user } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
        const text = await r.text();
        let out = null;
        try { out = text ? JSON.parse(text) : null; } catch { out = text; }
        return { status: r.status, body: out };
    };
    try {
        const ask = { platform: 'twitch', ids: ['1002', '1001'] };
        assert.equal((await call('/internal/identity/chatters', { method: 'POST', body: ask })).status, 401, 'no token');
        assert.equal((await call('/internal/identity/chatters', { method: 'POST', bearer: token('svc:chat', ['actor.task.read']), body: ask })).status, 403, 'no capability');
        assert.equal((await call('/internal/identity/chatters', { method: 'POST', bearer: token('svc:watch', ['identity.subject.resolve']), body: ask })).status, 403, 'another service');
        const chat = token('svc:chat', ['identity.subject.resolve']);
        const ok = await call('/internal/identity/chatters', { method: 'POST', bearer: chat, body: ask });
        assert.deepEqual(ok, { status: 200, body: { people: { 1002: alice.subject_id } } });
        assert.equal((await call('/internal/identity/chatters', { method: 'POST', bearer: chat, body: { platform: 'telegram', ids: ['1'] } })).status, 400);
        assert.equal((await call('/internal/identity/chatters', { method: 'POST', bearer: chat, body: { platform: 'twitch', ids: Array.from({ length: 101 }, (_, i) => String(i)) } })).status, 413);

        // A service reporting its own link (/internal/link-account) keeps the switch for the same id only.
        const twitchSvc = token('svc:twitch', ['identity.subject.resolve']);
        const report = (id) => call('/internal/link-account', { method: 'POST', bearer: twitchSvc, body: { user_id: alice.id, service: 'twitch', service_user_id: id, service_username: 'alice' } });
        assert.equal((await report('1002')).status, 200);
        assert.deepEqual(await who('twitch', ['1002']), { 1002: alice.subject_id }, 'the same account: still on');
        assert.equal((await report('1003')).status, 200);
        assert.deepEqual(await who('twitch', ['1002', '1003']), {}, 'another account reported in its stead: off');
        await inChats.setShown(db, alice.id, 'twitch', true);

        // The person's switch, on their own linked account only.
        assert.equal((await call('/api/auth/connect/youtube/in-chats', { method: 'PUT', body: { on: true } })).status, 401);
        assert.equal((await call('/api/auth/connect/youtube/in-chats', { method: 'PUT', user: 'alice', body: { on: 'yes' } })).status, 400);
        assert.equal((await call('/api/auth/connect/google/in-chats', { method: 'PUT', user: 'alice', body: { on: true } })).body.code, 'not_a_chat');
        assert.equal((await call('/api/auth/connect/kick/in-chats', { method: 'PUT', user: 'alice', body: { on: true } })).body.code, 'not_linked');
        assert.deepEqual((await call('/api/auth/connect/youtube/in-chats', { method: 'PUT', user: 'alice', body: { on: true } })).body, { ok: true, in_chats: true });
        assert.deepEqual(await who('youtube', ['UCalice_01']), { UCalice_01: alice.subject_id });
        const audit = await db.prepare("SELECT details FROM audit_log WHERE user_id = ? AND action = 'signin_in_chats' ORDER BY id DESC LIMIT 1").get(alice.id);
        assert.deepEqual(JSON.parse(audit.details), { provider: 'youtube', outcome: 'on' });
        const status = await call('/api/auth/connect/apps/status', { user: 'alice' });
        assert.equal(status.status, 200);
        assert.equal(status.body.apps.twitch.in_chats, true, 'the status says where the switch is');
        assert.equal(status.body.apps.youtube.in_chats, true);
        assert.equal('in_chats_at' in status.body.apps.twitch.linked, false, 'the column itself is not sent');
        for (const [id, st] of Object.entries(status.body.apps)) if (!['twitch', 'youtube'].includes(id)) assert.equal('in_chats' in st, false, `${id}: no switch where nothing Chat relays is linked`);

        // Unlinking removes it with the row.
        assert.deepEqual((await call('/api/auth/connect/youtube/link', { method: 'DELETE', user: 'alice' })).body, { ok: true, unlinked: true });
        assert.deepEqual(await who('youtube', ['UCalice_01']), {});
    } finally { await new Promise((r) => server.close(r)); }
    console.log = quiet;
    console.log('known in stream chats: off by default, ids only, replaced/banned/merged/unlinked answer nothing, svc:chat only, the person\'s own switch passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
