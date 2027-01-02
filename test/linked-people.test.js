'use strict';
// One person, known everywhere (server/identity/linked-people.js): which OpenVibe person a linked Twitch, Kick or
// YouTube account is. Covers:
//   · every null is the same null: no link, switch off, a name, another place's id, private, banned, deleted, anon;
//   · the switch (in_chats_at) turns the answer on and off, and the card's hidden name and picture stay hidden;
//   · a renamed account answers with its new name, a merged one as the account it was merged into;
//   · network.identity.linked_person.changed only for an answer that was or is shown, never for a hidden link;
//   · the route: network.identity.linked.read, granted to svc:chat only, 100 accounts, a limit per service.
//   node --import ./test/helpers/pg-preload.mjs test/linked-people.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { getDb } = require('../server/db/database');
const inChats = require('../server/identity/in-chats');
const people = require('../server/identity/linked-people');
const principals = require('../server/identity/principals');

(async () => {
    const db = getDb();
    const quiet = console.log; console.log = () => {};
    const mk = async (name) => {
        const u = await db.prepare('INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?) RETURNING id, subject_id').get(name, `${name}@example.test`, 'fixture');
        await require('../server/identity/subjects').ensureUserSubject(db, u);
        assert.match(u.subject_id, /^usr_/);
        return u;
    };
    const ana = await mk('lp_ana'), ben = await mk('lp_ben'), cy = await mk('lp_cy'), old = await mk('lp_old');
    const linkAs = (u, service, id, name, proof = null) => db.prepare('INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, proof) VALUES (?, ?, ?, ?, ?)').run(u.id, service, id, name, proof);
    await linkAs(ana, 'twitch', '5001', 'anatv');
    await linkAs(ben, 'twitch', '5002', 'bentv');
    await linkAs(cy, 'kick', '6001', 'cykick');
    await linkAs(old, 'youtube', 'UColdone_1', 'Old');
    const rename = (u, name) => db.tx(async () => {
        await db.exec("SELECT set_config('openvibe.username_reuse', pg_current_xact_id()::text, true)"); // synthetic rename only
        await db.prepare("UPDATE username_registry SET canonical = ? WHERE user_id = ? AND state = 'active'").run(name, u.id);
        await db.prepare('UPDATE users SET username = ? WHERE id = ?').run(name, u.id);
    });
    const ask = (platform, accounts) => people.answers(db, platform, accounts);
    const card = (u, name) => ({ subject: u.subject_id, username: name, display_name: name, avatar_url: `https://openvibe.network/avatar/u/${u.subject_id}?s=160`, proof: 'account' });
    const events = async () => (await db.prepare("SELECT envelope FROM network_event_outbox WHERE envelope->>'event_type' = ? ORDER BY id").all(people.EVENT))
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope).payload);
    const hashOf = (p, id) => ({ platform: p, account_hash: crypto.createHash('sha256').update(`${p}:${id}`).digest('hex') });

    // ── Off until the person turns it on; off is the same null as no link ──
    assert.deepEqual(await ask('twitch', [{ id: '5001' }, { id: '9999' }]), [null, null], 'a new link is off');
    await inChats.setShown(db, ana.id, 'twitch', true);
    assert.deepEqual(await ask('twitch', [{ id: '9999' }, { id: '5001' }, {}, 'x', { id: 5001 }]), [null, card(ana, 'lp_ana'), null, null, null], 'one answer per account, in order');
    assert.deepEqual(await ask('twitch', [{ name: 'anatv' }, { name: 'lp_ana' }]), [null, null], 'a name is never a match for a sign-in link');
    assert.deepEqual(await ask('kick', [{ id: '5001' }]), [null], 'another place\'s id is not this one');
    assert.deepEqual(await ask('discord', [{ id: '5001' }]), [null], 'only Twitch, Kick and YouTube');
    await inChats.setShown(db, ana.id, 'twitch', false);
    assert.deepEqual(await ask('twitch', [{ id: '5001' }]), [null], 'turned off again');
    await inChats.setShown(db, ana.id, 'twitch', true);

    // A code-proved row on the same service name is never matched by its id either (only sign-in links answer here).
    await linkAs(cy, 'twitch', '5003', 'cytv', 'code');
    await db.prepare("UPDATE linked_accounts SET in_chats_at = ov_now() WHERE service = 'twitch' AND service_user_id = '5003'").run();
    assert.deepEqual(await ask('twitch', [{ id: '5003' }, { name: 'cytv' }]), [null, null]);

    // ── Every hidden case is the same null ──
    await inChats.setShown(db, ben.id, 'twitch', true);
    assert.deepEqual(await ask('twitch', [{ id: '5002' }]), [card(ben, 'lp_ben')]);
    for (const [set, undo, why] of [
        ['profile_public = 0', 'profile_public = 1', 'a private profile'],
        ['is_banned = 1', 'is_banned = 0', 'a banned account'],
        ['is_anon = 1', 'is_anon = 0', 'an anon'],
    ]) {
        await db.prepare(`UPDATE users SET ${set} WHERE id = ?`).run(ben.id);
        assert.deepEqual(await ask('twitch', [{ id: '5002' }]), [null], why);
        await db.prepare(`UPDATE users SET ${undo} WHERE id = ?`).run(ben.id);
    }
    const gone = await mk('lp_gone');
    await linkAs(gone, 'twitch', '5009', 'gonetv');
    await inChats.setShown(db, gone.id, 'twitch', true);
    await require('../server/identity/usernames').retire(db, gone, Date.now());
    await db.prepare('UPDATE users SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), gone.id);
    assert.deepEqual(await ask('twitch', [{ id: '5009' }]), [null], 'a deleted account');
    // The card's choices: a hidden name or picture is null here too.
    await db.prepare(`UPDATE users SET card_visibility = '{"display_name": false, "avatar_url": false}'::jsonb WHERE id = ?`).run(ben.id);
    assert.deepEqual(await ask('twitch', [{ id: '5002' }]), [{ ...card(ben, 'lp_ben'), display_name: null, avatar_url: null }]);
    await db.prepare(`UPDATE users SET card_visibility = '{}'::jsonb WHERE id = ?`).run(ben.id);

    // ── Renamed, and merged ──
    await rename(ana, 'lp_ana2');
    assert.deepEqual(await ask('twitch', [{ id: '5001' }]), [card(ana, 'lp_ana2')], 'the name it has now');
    await inChats.setShown(db, old.id, 'youtube', true);
    await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(ana.id, old.id);
    assert.deepEqual(await ask('youtube', [{ id: 'UColdone_1' }]), [card(ana, 'lp_ana2')], 'a merged account answers as the one it was merged into');
    await db.prepare('UPDATE users SET profile_public = 0 WHERE id = ?').run(ana.id);
    assert.deepEqual(await ask('youtube', [{ id: 'UColdone_1' }]), [null], 'and that person\'s choices count');
    await db.prepare('UPDATE users SET profile_public = 1 WHERE id = ?').run(ana.id);

    // ── The event: only for an answer that was or is shown ──
    await db.prepare('DELETE FROM network_event_outbox').run();
    await people.drain(db);
    assert.deepEqual(new Set((await events()).map((e) => e.account_hash)), new Set([hashOf('twitch', '5001'), hashOf('twitch', '5002'), hashOf('youtube', 'UColdone_1')].map((e) => e.account_hash)), 'the shown ones, once');
    assert.equal(await people.drain(db), 0, 'nothing changed: no event');
    await db.prepare('DELETE FROM network_event_outbox').run();
    await db.prepare('UPDATE users SET profile_public = 0 WHERE id = ?').run(ben.id);
    await rename(ana, 'lp_ana3');
    await people.drain(db);
    assert.deepEqual(new Set((await events()).map(JSON.stringify)), new Set([hashOf('twitch', '5002'), hashOf('twitch', '5001'), hashOf('youtube', 'UColdone_1')].map(JSON.stringify)), 'hidden, renamed, and the merged link with it');
    await db.prepare('DELETE FROM network_event_outbox').run();
    await db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run('LP_Ben', ben.id);
    await db.prepare("UPDATE linked_accounts SET in_chats_at = NULL WHERE service = 'twitch' AND service_user_id = '5003'").run();
    await inChats.setShown(db, cy.id, 'kick', true);
    await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(cy.id);
    await people.drain(db);
    assert.deepEqual(await events(), [], 'a hidden person\'s changes, a code row and a banned link shown never: no event');
    await db.prepare('UPDATE users SET is_banned = 0 WHERE id = ?').run(cy.id);
    await people.drain(db);
    assert.deepEqual(await events(), [hashOf('kick', '6001')], 'shown now: one event');

    // ── The route ──
    const ISSUER = 'https://openvibe.network';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const { serviceAuth } = require('openvibe-contracts');
    const token = (sub, cap) => serviceAuth.signServiceToken({ iss: ISSUER, sub, actor_type: 'service', aud: ['openvibe.network'], cap, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, jti: crypto.randomUUID() }, keys.privateKey);
    assert.deepEqual(principals.DEFAULT_GRANTS.filter((g) => g[1] === 'network.identity.linked.read').map((g) => g[0]), ['chat'], 'granted by name to Chat only');
    const app = express(); app.locals.db = db;
    app.locals.config = { baseUrl: ISSUER, jwt: { issuer: ISSUER } };
    app.locals.privateKey = keys.privateKey; app.locals.publicKey = keys.publicKey;
    app.use('/internal', require('../server/internal/routes'));
    // The same router with a small limit, behind the same guard: the limit is per service.
    app.use('/limited', principals.guard(people.CAPABILITY.id), people.internalRouter({ limits: { minute: 2 } }));
    const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, bearer, body) => {
        const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    try {
        const body = { platform: 'kick', accounts: [{ id: '6001' }, { name: 'cykick' }] };
        const chat = token('svc:chat', ['network.identity.linked.read']);
        assert.equal((await call('/internal/identity/linked-people', null, body)).status, 401, 'no token');
        assert.equal((await call('/internal/identity/linked-people', token('svc:chat', ['identity.subject.resolve']), body)).status, 403, 'no capability');
        assert.equal((await call('/internal/identity/linked-people', token('svc:live', ['network.identity.linked.read']), body)).status, 403, 'another service');
        assert.deepEqual(await call('/internal/identity/linked-people', chat, body), { status: 200, body: { people: [card(cy, 'lp_cy'), null] } });
        assert.equal((await call('/internal/identity/linked-people', chat, { platform: 'telegram', accounts: [] })).status, 400);
        assert.equal((await call('/internal/identity/linked-people', chat, { platform: 'kick', accounts: Array.from({ length: 101 }, (_, i) => ({ id: String(i) })) })).status, 413);
        assert.equal((await call('/limited', chat, body)).status, 200);
        assert.equal((await call('/limited', chat, body)).status, 200);
        assert.equal((await call('/limited', chat, body)).status, 429, 'over the limit for this service');
    } finally { await new Promise((r) => server.close(r)); }
    console.log = quiet;
    console.log('linked people: one null for every hidden case, the switch, renamed and merged, events only for shown answers, Chat only, limited: passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
