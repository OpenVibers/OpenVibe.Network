'use strict';
// A first sign-in whose name has no Latin letters gets a reading of it, or a neutral made-up name: never the
// provider's. Provider, company and site names (with any number behind them) are refused for everybody, and an
// account that already has one keeps working. A made-up name is recorded so it can be offered for a change once.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { getDb } = require('../server/db/database');
const providers = require('../server/auth/providers/routes');
const presets = require('../server/auth/providers/presets');
const usernames = require('../server/identity/usernames');
const subjects = require('../server/identity/subjects');

const NEUTRAL = /^vibe_[a-hj-km-np-z2-9]{4}$/;
const name = (display_name, username = null) => providers.suggestName({ username, display_name }, 'google');

(async () => {
    // ── Each script is read into Latin letters, and the name is marked as made up ──
    for (const [written, read] of [
        ['Иван Петров', 'Ivan_Petrov'], ['Олена', 'Olena'], ['Γιώργος', 'Giorgos'], ['さくら', 'sakura'], ['サクラ', 'sakura'],
        ['しょうた', 'shouta'], ['김민준', 'gimminjun'], ['مُحَمَّد', 'muhamad'], ['محمد', 'mhmd'], ['דוד', 'dvd'],
        ['สมชาย', 'smchay'], ['प्रिया', 'priya'], ['संजय', 'sanjay'], ['田中 さくら', 'sakura'], ['Łukasz', 'Lukasz'],
    ]) assert.deepEqual(name(written), { username: read, madeUp: true }, written);
    // A name already in Latin letters is the person's own spelling, accents set aside: not made up.
    assert.deepEqual(name('José Müller'), { username: 'Jose_Muller', madeUp: false });
    assert.deepEqual(providers.suggestName({ username: 'dperson', display_name: 'Дима' }, 'discord'), { username: 'dperson', madeUp: false },
        'a handle the person chose comes first');
    assert.deepEqual(name('Al'), { username: 'Al_vibe', madeUp: true }, 'a short name is kept and filled out');
    // Google gives no handle: the name is read whole, not its ASCII leftovers.
    const google = presets.BY_ID.get('google').map({ sub: 'g-1', name: 'Иван Smith', email: 'i@x.test', email_verified: true });
    assert.equal(providers.suggestUsername(google, 'google'), 'Ivan_Smith');

    // ── No reading, nothing, or a provider's name: a neutral name, never the provider's ──
    for (const [why, identity] of [
        ['emoji only', { display_name: '😀🎉✨' }], ['empty', { username: '', display_name: '' }], ['nothing at all', {}],
        ['Han, which has no reading here', { display_name: '李小龙' }], ['the provider placeholder', { display_name: 'Google account' }],
        ['only underscores', { username: '____', display_name: '   ' }], ['a provider name', { username: 'Google', display_name: 'google' }],
        ['a provider name and a number', { display_name: 'Google8' }], ['a company name', { display_name: 'YouTube' }],
        ['a site name', { display_name: 'RobotStreamer 2' }], ['our own name', { display_name: 'OpenVibe' }],
    ]) {
        for (const provider of ['google', 'discord', 'twitch', 'kick']) {
            const made = providers.suggestName(identity, provider);
            assert.match(made.username, NEUTRAL, `${why} (${provider}): ${made.username}`);
            assert.equal(made.madeUp, true, why);
            assert.equal(usernames.validation(made.username), null);
        }
    }
    assert.notEqual(providers.neutralName(), providers.neutralName(), 'made-up names are not all the same');

    // ── usernames.policy refuses these names for everybody ──
    for (const refused of ['google', 'Google7', 'google31', 'GOOGLE9', 'google_12', 'g00gle', 'twitch', 'kick7', 'discord', 'github',
        'apple', 'youtube', 'microsoft', 'steam_3', 'robotstreamer', 'openvibe', 'roblox1', 'facebook', 'x99']) {
        assert.equal(usernames.validation(refused), 'That username is unavailable.', refused);
    }
    for (const fine of ['Applesauce', 'kicker', 'googly_eyes', 'steamboat', 'vibe_k3x9', 'Ivan']) assert.equal(usernames.validation(fine), null, fine);

    // ── Accounts: two people with the same name, the made-up mark, and a chosen name never marked ──
    const db = await getDb();
    const madeUp = (user) => db.prepare('SELECT made_at, offer_until FROM username_made_up WHERE user_id = ?').get(user.id);
    const first = await providers.createAccount(db, 'google', providers.cleanIdentity({ provider_user_id: 'g-ivan-1', display_name: 'Иван' }));
    const second = await providers.createAccount(db, 'google', providers.cleanIdentity({ provider_user_id: 'g-ivan-2', display_name: 'Иван' }));
    assert.deepEqual([first.username, second.username], ['ivan', 'ivan2'], 'two people with one name get two usernames');
    for (const user of [first, second]) {
        const row = await madeUp(user);
        assert.ok(row, 'a name read from another script is marked as made up');
        assert.equal(Number(row.offer_until) - Number(row.made_at), 30 * 86400000, 'the one change is open for 30 days');
    }
    const emoji = await providers.createAccount(db, 'twitch', providers.cleanIdentity({ provider_user_id: 't-emoji', display_name: '🎮🔥' }));
    assert.match(emoji.username, NEUTRAL);
    assert.ok(await madeUp(emoji));
    const chosen = await providers.createAccount(db, 'discord', providers.cleanIdentity({ provider_user_id: 'd-chosen', username: 'dperson', display_name: 'D Person' }));
    assert.equal(chosen.username, 'dperson');
    assert.equal(await madeUp(chosen), undefined, 'a name the person chose is never marked');
    // Google with no name sends the address as the name: a username is public, so it is never read from an address.
    for (const mail of [{ sub: 'g-mail', email: 'alice.smith@gmail.com', email_verified: true }, { sub: 'g-mail-2', name: 'alice.smith@gmail.com' }]) {
        const made = providers.suggestName(providers.cleanIdentity(presets.BY_ID.get('google').map(mail)), 'google');
        assert.match(made.username, NEUTRAL, `no part of an address: ${made.username}`);
        assert.equal(made.madeUp, true);
    }
    const mailed = await providers.createAccount(db, 'google', providers.cleanIdentity(presets.BY_ID.get('google')
        .map({ sub: 'g-mail-3', email: 'carol.jones@gmail.com', email_verified: true })));
    assert.doesNotMatch(mailed.username + ' ' + mailed.display_name, /carol|jones|gmail/i, 'the public name shows nothing of the address');
    assert.ok(await madeUp(mailed));
    const named = await providers.createAccount(db, 'google', providers.cleanIdentity({ provider_user_id: 'g-nobody', display_name: 'Google account' }));
    assert.doesNotMatch(named.username, /google/i, 'no provider name, even for a person with no name');

    // ── An account that already carries a refused name keeps working ──
    const old = await db.prepare(`INSERT INTO users (username, display_name, subject_id, password_hash) VALUES ('google17', 'google17', ?, '!provider') RETURNING *`)
        .get(subjects.newUserSubjectId());
    const found = await usernames.lookup(db, 'google17');
    assert.equal(found && found.network_id, old.id, 'its public name still resolves');
    assert.equal(await madeUp(old), undefined, 'and nothing is changed for it here');
    assert.equal(await usernames.problemWith(db, 'google18'), 'That username is unavailable.', 'a new one is refused');

    // ── Its owner may still undo a rename away from it; nobody else may take it ──
    const p = usernames.policy({ NETWORK_USERNAME_ENABLED: '1' });
    await db.exec('INSERT INTO username_legacy_coverage VALUES (true)'); // synthetic history only
    const steam = await db.prepare(`INSERT INTO users (username, display_name, subject_id, password_hash) VALUES ('steam_2', 'steam_2', ?, 'x') RETURNING *`)
        .get(subjects.newUserSubjectId());
    const now = () => ({ auth_time: Math.floor(Date.now() / 1000), iat: Math.floor(Date.now() / 1000) });
    const change = (user, version, username, mode = 'self') => usernames.change(db, user.id, { actorId: user.id, mode, p, claims: now(),
        body: { username, subject_id: user.subject_id, identity_version: version, confirm: true, idempotency_key: crypto.randomUUID() } });
    const renamed = await change(steam, (await usernames.status(db, steam.id, { p })).identity_version, 'steamy_person');
    assert.equal(renamed.recovery?.username, 'steam_2', 'the undo is offered');
    const someone = await db.prepare(`INSERT INTO users (username, display_name, subject_id, password_hash) VALUES ('someone_else', 'someone_else', ?, 'x') RETURNING *`)
        .get(subjects.newUserSubjectId());
    assert.equal(await usernames.problemWith(db, 'steam_2', someone.id, p), 'That username is unavailable.', 'the held name is not anyone else\'s');
    await assert.rejects(change(someone, (await usernames.status(db, someone.id, { p })).identity_version, 'steam_5'), { code: 'username.invalid' },
        'nor is a new one with another number');
    assert.deepEqual(await usernames.availability(db, { ...steam, username: 'steamy_person', display_name: 'steamy_person' }, 'steam_2'),
        { available: true, kind: 'recovery' }, 'the owner is told it can go back');
    const back = await change(steam, renamed.identity_version, undefined, 'recover');
    assert.equal(back.username, 'steam_2', 'and the undo it was offered works');

    console.log('username-first-name: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
