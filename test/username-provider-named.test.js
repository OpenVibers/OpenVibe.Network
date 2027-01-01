'use strict';
// The owner's yes on 12-31 (item 124): an account whose username was taken from its sign-in provider's profile when it
// was made, and never changed, gets the one change a made-up name has, at its next visit, with one notice in the bell.
// Decided from what is stored: no password, the first provider link made within minutes of the account, the username
// equal to or built from the link's name or the e-mail's first part, no change since. Covers each way a name was
// built, each reason for no, once only, the same rename rules (the old name leads on, a second change refused), and the
// dry count, which prints numbers only.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { getDb } = require('../server/db/database');
const providers = require('../server/auth/providers/routes');
const usernames = require('../server/identity/usernames');
const madeUp = require('../server/identity/made-up');
const providerNamed = require('../server/identity/provider-named');
const subjects = require('../server/identity/subjects');
const { dryCount, lines } = require('../scripts/provider-named-count');

(async () => {
    delete process.env.NETWORK_USERNAME_ENABLED;
    const db = await getDb();
    assert.equal(usernames.policy().enabled, false, 'renames are off for everybody in this test');
    const fresh = () => ({ auth_time: Math.floor(Date.now() / 1000), iat: Math.floor(Date.now() / 1000) });
    const status = (user) => usernames.status(db, user.id);
    const rename = async (user, name) => usernames.change(db, user.id, {
        actorId: user.id, mode: 'self', claims: fresh(), body: { username: name, subject_id: user.subject_id,
            identity_version: (await status(user)).identity_version, confirm: true, idempotency_key: crypto.randomUUID() },
    });
    const bells = (user) => db.prepare("SELECT message FROM notifications WHERE user_id = ? AND type = 'USERNAME_OFFER'").all(user.id);
    let n = 0;
    // An account as an older sign-in made it: its name, its provider's name on the link, its address.
    const account = async (username, { handle = null, email = null, service = 'google', password = providers.NO_PASSWORD, display = username } = {}) => {
        const user = await db.prepare(`INSERT INTO users (username, display_name, email, subject_id, password_hash)
            VALUES (?, ?, ?, ?, ?) RETURNING *`).get(username, display, email, subjects.newUserSubjectId(), password);
        if (handle !== undefined && service) {
            await db.prepare(`INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, linked_at)
                VALUES (?, ?, ?, ?, ov_now())`).run(user.id, service, 'p-' + (++n), handle);
        }
        return user;
    };
    const before = await dryCount(db);

    // ── Taken from the provider: offered once, one bell notice without the address, nobody renamed ──
    const alex = await account('Alex_Frison', { handle: 'Alex Frison', email: 'alex.f@example.test' });
    assert.equal((await status(alex)).made_up, null, 'nothing before the visit');
    assert.equal(await madeUp.offerProviderNamed(db, alex), true);
    assert.equal(await madeUp.offerProviderNamed(db, alex), false, 'once');
    const notice = await bells(alex);
    assert.equal(notice.length, 1, 'one notice in the bell');
    assert.ok(!notice[0].message.includes('example.test') && !notice[0].message.includes('@'), 'the notice never carries the address');
    assert.equal((await db.prepare('SELECT username FROM users WHERE id = ?').get(alex.id)).username, 'Alex_Frison', 'nobody is renamed');
    assert.ok((await status(alex)).made_up, 'the line on /my until it is used');
    assert.equal((await status(alex)).enabled, true, 'its one change is allowed while renames are off');

    // ── The same rules as the made-up name: one change, the old name leads on, a second one refused ──
    const after = await rename(alex, 'VelvetComet');
    assert.equal(after.username, 'velvetcomet');
    assert.equal(after.made_up, null, 'used');
    assert.equal((await usernames.lookup(db, 'alex_frison')).subject_id, alex.subject_id, 'the old address leads on');
    await assert.rejects(rename(alex, 'SleepyLantern'), { code: 'username.disabled' });
    assert.equal(await madeUp.offerProviderNamed(db, { ...alex, username: 'velvetcomet' }), false, 'a changed name is never offered again');

    // ── Each way a sign-in builds a name from the profile ──
    const yes = [
        ['login, as it is', 'nightowl', { handle: 'nightowl' }],
        ['a number added', 'alexfrison2', { handle: 'Alex Frison' }],
        ['read in Latin letters', 'Ivan_Petrov', { handle: 'Иван Петров' }],
        ['marks dropped', 'Elise_Moreau', { handle: 'Élise Moreau' }],
        ['a short name with _vibe', 'Al_vibe', { handle: 'Al' }],
        ['cut at the length limit', 'Maximiliana_Konstantinop', { handle: 'Maximiliana Konstantinopoulou' }],
        ['the e-mail first part', 'sam_lee', { handle: 'Someone Else', email: 'sam.lee+news@example.test' }],
        ['another provider', 'pixelfox', { handle: 'pixelfox', service: 'github' }],
    ];
    for (const [why, name, opts] of yes) {
        const user = await account(name, opts);
        assert.equal(await providerNamed.named(db, user), true, why);
        assert.equal(await madeUp.offerProviderNamed(db, user), true, why);
        assert.equal((await bells(user)).length, 1, why);
    }

    // ── And each reason for no: nothing is offered, nothing in the bell ──
    const late = await account('late_link', { handle: 'late link' });
    await db.prepare("UPDATE linked_accounts SET linked_at = to_char((statement_timestamp() AT TIME ZONE 'UTC') + interval '2 hours', 'YYYY-MM-DD HH24:MI:SS') WHERE user_id = ?").run(late.id);
    const changed = await account('kept_name', { handle: 'kept name' });
    await db.prepare('INSERT INTO username_history (user_id, old_username, new_username, changed_by) VALUES (?, ?, ?, ?)').run(changed.id, 'first_one', 'kept_name', changed.id);
    const no = [
        ['a name of their own', await account('moonbeam', { handle: 'Alex Frison', email: 'alex.m@example.test' })],
        ['a password account', await account('jo_doe', { handle: 'Jo Doe', password: '$2b$10$passwordset' })],
        ['no provider link', await account('no_link', { service: null })],
        ['only a site link', await account('site_link', { handle: 'site_link', service: 'live' })],
        ['a link without a name', await account('blank_link', { handle: null })],
        ['the link made later', late],
        ['changed since', changed],
        ['a name only begins the same', await account('alex', { handle: 'Alexandra' })],
        ['a made-up name', await account('vibe_k3x9', { handle: 'Dana Smith' })],
    ];
    for (const [why, user] of no) {
        assert.equal(await providerNamed.named(db, user), false, why);
        assert.equal(await madeUp.offerProviderNamed(db, user), false, why);
        assert.equal((await bells(user)).length, 0, why);
        assert.equal((await status(user)).made_up, null, why);
    }

    // ── Pressed away ("Keep it"): it does not come back ──
    const keep = await account('river_song', { handle: 'River Song' });
    assert.equal(await madeUp.offerProviderNamed(db, keep), true);
    assert.equal(await madeUp.dismiss(db, keep.id), true);
    assert.equal(await madeUp.offerProviderNamed(db, keep), false);
    assert.equal((await bells(keep)).length, 1);
    await assert.rejects(rename(keep, 'River_S'), { code: 'username.disabled' });

    // ── A new account a sign-in names from the person's own name is the same: offered at its next visit ──
    const identity = providers.cleanIdentity({ provider_user_id: 'g-new', display_name: 'Nora Lind' });
    const made = await db.tx(async () => {
        const created = await providers.createAccount(db, 'google', identity);
        await providers.link(db, created.id, 'google', identity);
        return created;
    });
    assert.equal(made.username, 'nora_lind');
    assert.equal(await madeUp.offerProviderNamed(db, made), true);

    // ── The dry count: numbers only, and it writes nothing ──
    const counted = await dryCount(db);
    assert.equal(counted.named_by_provider - before.named_by_provider, yes.length + 1 + 1, 'each way, river and nora (alex changed it)');
    assert.equal(counted.would_be_offered, before.would_be_offered, 'every one counted here was offered already');
    const lone = await account('quiet_one', { handle: 'Quiet One', email: 'quiet.one@example.test' });
    const again = await dryCount(db);
    assert.equal(again.would_be_offered, counted.would_be_offered + 1, 'not yet visited: counted as to be offered');
    assert.equal((await status(lone)).made_up, null, 'counting offers nothing');
    for (const line of lines(again)) {
        assert.match(line, /^[ a-z,()-]+: \d+$/i, 'a label and a number');
        assert.ok(!/quiet|example|@/i.test(line), 'no name, no address');
    }

    // ── builtFrom alone ──
    assert.equal(providerNamed.builtFrom('ab', ['ab']), false, 'too short to say');
    assert.equal(providerNamed.builtFrom('alex7', ['al']), false);
    assert.equal(providerNamed.builtFrom(null, ['x']), false);

    console.log('username-provider-named: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
