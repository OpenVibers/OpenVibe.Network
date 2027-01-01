'use strict';
// A username Network made up at sign-in may be changed once within 30 days, while renames stay off for everybody
// else: shown until changed or pressed away, a second change refused, the old name still leading to its person.
// Accounts still named after their provider get the same offer at their next visit, and one notice in the bell.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { getDb } = require('../server/db/database');
const providers = require('../server/auth/providers/routes');
const usernames = require('../server/identity/usernames');
const madeUp = require('../server/identity/made-up');
const subjects = require('../server/identity/subjects');

(async () => {
    delete process.env.NETWORK_USERNAME_ENABLED;
    const db = await getDb();
    const p = usernames.policy();
    assert.equal(p.enabled, false, 'renames are off for everybody in this test');
    const fresh = () => ({ auth_time: Math.floor(Date.now() / 1000), iat: Math.floor(Date.now() / 1000) });
    const status = (user) => usernames.status(db, user.id);
    const rename = async (user, name, { mode = 'self', claims = fresh() } = {}) => usernames.change(db, user.id, {
        actorId: user.id, mode, claims, body: { username: name, subject_id: user.subject_id,
            identity_version: (await status(user)).identity_version, confirm: true, idempotency_key: crypto.randomUUID() },
    });
    const refused = (operation, code) => assert.rejects(operation, { code: 'username.' + code });
    const person = async (id, display_name, extra = {}) => providers.createAccount(db, 'google',
        providers.cleanIdentity({ provider_user_id: id, display_name, ...extra }));

    // ── Shown once, then changed; the old name keeps leading to its person ──
    const han = await person('g-han', '李小龙');
    const made = han.username;
    assert.match(made, /^vibe_/);
    const offer = (await status(han)).made_up;
    assert.ok(offer, 'a made-up name is offered for a change');
    const days = (Date.parse(offer.until) - Date.now()) / 86400000;
    assert.ok(days > 29.9 && days <= 30, 'for 30 days');
    assert.equal((await status(han)).enabled, true, 'and its change is allowed while renames are off');
    await refused(rename(han, 'Xiaolong', { claims: { auth_time: 0, iat: Math.floor(Date.now() / 1000) } }), 'reauth_required');
    const after = await rename(han, 'Xiaolong');
    assert.equal(after.username, 'xiaolong');
    assert.equal(after.made_up, null, 'the line is gone once the name is changed');
    assert.equal((await usernames.lookup(db, made)).subject_id, han.subject_id, 'the old name still leads to them');
    assert.equal((await usernames.lookup(db, 'xiaolong')).subject_id, han.subject_id);
    // ── A second change is refused, and so is undoing it (renames are off) ──
    await refused(rename(han, 'Xiaolong_Lee'), 'disabled');
    await refused(usernames.change(db, han.id, { actorId: han.id, mode: 'recover', claims: fresh(), body: {
        subject_id: han.subject_id, identity_version: after.identity_version, confirm: true, idempotency_key: crypto.randomUUID() } }), 'disabled');
    assert.equal((await rename(han, 'XiaoLong')).display_name, 'XiaoLong', 'capital letters stay free');

    // ── Pressed away: not shown again, and no change ──
    const ivan = await person('g-ivan-away', 'Иван');
    assert.ok((await status(ivan)).made_up);
    assert.equal(await madeUp.dismiss(db, ivan.id), true);
    assert.equal(await madeUp.dismiss(db, ivan.id), false, 'a second press changes nothing');
    assert.equal((await status(ivan)).made_up, null);
    assert.equal((await status(ivan)).enabled, false);
    await refused(rename(ivan, 'Ivan_Petrov'), 'disabled');

    // ── After 30 days the offer is gone ──
    const late = await person('g-late', 'さくら');
    await db.prepare('UPDATE username_made_up SET offer_until = made_at - 1 WHERE user_id = ?').run(late.id);
    assert.equal((await status(late)).made_up, null);
    await refused(rename(late, 'Sakura_T'), 'disabled');

    // ── A name the person chose is never offered; nor is a taken one; the reasons are plain words ──
    const chosen = await person('d-chosen', 'D Person', { username: 'dperson' });
    assert.equal((await status(chosen)).made_up, null);
    await refused(rename(chosen, 'dperson_two'), 'disabled');
    const ask = async (user, name) => usernames.availability(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(user.id), name);
    const olena = await person('g-olena', 'Олена');
    assert.deepEqual(await ask(olena, 'dperson'), { available: false, kind: 'rename', error: 'That username is unavailable.' });
    assert.deepEqual(await ask(olena, made), { available: false, kind: 'rename', error: 'That username is unavailable.' },
        'a name somebody left stays theirs');
    assert.deepEqual(await ask(olena, 'Olena_K'), { available: true, kind: 'rename' });
    for (const other of ['محمد', 'e\u0301lise', 'a\u202Eb\u202Cc', 'google2']) {
        const answer = await ask(olena, other);
        assert.equal(answer.available, false, other);
        assert.match(answer.error, /^(Use 3–24 letters, numbers or underscores\.|That username is unavailable\.)$/, other);
    }
    await refused(rename(olena, 'Google2'), 'invalid');
    assert.ok((await status(olena)).made_up, 'a refused name does not use the offer');

    // ── Accounts named after their provider: the same row at the next visit, one bell notice, nobody renamed ──
    const add = (name, hash) => db.prepare(`INSERT INTO users (username, display_name, subject_id, password_hash)
        VALUES (?, ?, ?, ?) RETURNING *`).get(name, name, subjects.newUserSubjectId(), hash);
    const g3 = await add('google3', '!provider');
    const bells = (user) => db.prepare("SELECT title, message, url FROM notifications WHERE user_id = ? AND type = 'USERNAME_OFFER'").all(user.id);
    assert.equal((await status(g3)).made_up, null, 'nothing before the visit');
    assert.equal(await madeUp.offerProviderNamed(db, g3), true);
    assert.equal(await madeUp.offerProviderNamed(db, g3), false, 'once');
    assert.equal((await bells(g3)).length, 1, 'one notice in the bell');
    assert.equal((await bells(g3))[0].url, 'https://openvibe.network/my#made-up', 'it opens the line (and its cards)');
    assert.equal((await db.prepare('SELECT username FROM users WHERE id = ?').get(g3.id)).username, 'google3', 'nobody is renamed');
    assert.ok((await status(g3)).made_up);
    await madeUp.dismiss(db, g3.id);
    assert.equal(await madeUp.offerProviderNamed(db, g3), false, 'pressed away stays away');
    assert.equal((await bells(g3)).length, 1);
    for (const [name, hash] of [['google4', '$2b$10$passwordset'], ['googly_eyes', '!provider'], ['vibe_abcd', '!provider']]) {
        const other = await add(name, hash);
        assert.equal(await madeUp.offerProviderNamed(db, other), false, name);
        assert.equal((await bells(other)).length, 0, name);
    }
    assert.equal(await madeUp.offerProviderNamed(db, null), false);

    // ── The route /my presses: only for the signed-in account, and it renames nothing ──
    const express = require('express');
    const sakura = await person('g-route', 'さくら');
    const app = express();
    app.locals.db = db;
    app.use(express.json());
    app.use('/api/auth/username', (req, _res, next) => { req.user = sakura; req.tokenClaims = fresh(); next(); },
        require('../server/identity/username-routes').personal((_req, _res, next) => next()));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;
    app.locals.config = { jwt: { issuer: base } };
    const press = (subject_id) => fetch(base + '/api/auth/username/made-up/dismiss', { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer t', origin: base }, body: JSON.stringify({ subject_id }) });
    assert.equal((await press(han.subject_id)).status, 409, 'another account is refused');
    assert.ok((await status(sakura)).made_up);
    const pressed = await press(sakura.subject_id);
    assert.deepEqual([pressed.status, (await pressed.json()).dismissed], [200, true]);
    assert.equal((await status(sakura)).made_up, null);
    assert.equal((await status(sakura)).username, sakura.username);
    server.close();

    console.log('username-made-up: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
