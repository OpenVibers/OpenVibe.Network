'use strict';
// Linked Services by a one-time code (server/identity/code-links.js), against a fake of every place: nothing here
// reaches the network. Covers:
//   · the code: its shape, one person, one place, one profile, 30 minutes, compared in full, works once;
//   · each place reads its own documented answer and keeps the permanent id (Mastodon's per server, Bluesky's DID);
//   · one profile, one account: a second account is refused until the first unlinks;
//   · the public card lists it as proof 'code' with its link, and hides one no longer there;
//   · the monthly recheck: gone, a name that now is another profile's, a place that does not answer;
//   · the per-person limit, an anon refused, and the egress guard refusing an internal server before any request.
//   node --import ./test/helpers/pg-preload.mjs test/code-links.test.js
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { getDb } = require('../server/db/database');
const codeLinks = require('../server/identity/code-links');
const authRoutes = require('../server/auth/routes');

(async () => {
    const db = getDb();
    const mk = async (name, anon = 0) => (await db.prepare('INSERT INTO users (username, email, password_hash, is_anon) VALUES (?, ?, ?, ?) RETURNING id')
        .get(name, `${name}@example.test`, 'fixture', anon)).id;
    const alice = await mk('code_alice'), bob = await mk('code_bob'), anon = await mk('code_anon', 1);

    // ── The fake places: host + path → the answer, as the documented interface gives it ──
    let now = Date.parse('2027-01-01T12:00:00Z');
    const profiles = new Map();
    const calls = [];
    const fakeGet = async (host, path, query = {}, opts = {}) => {
        calls.push({ host, path, query });
        const key = `${host}${path}${query.username ? `?username=${query.username}` : ''}${query.acct ? `?acct=${query.acct}` : ''}${query.actor ? `?actor=${query.actor}` : ''}`;
        const a = profiles.get(key);
        if (a instanceof Error) throw a;
        if (a === undefined) return null;
        return typeof a === 'function' ? a() : (opts.text ? String(a) : JSON.parse(JSON.stringify(a)));
    };
    const app = express();
    app.locals.db = db;
    app.locals.config = { baseUrl: 'https://openvibe.network', jwt: { issuer: 'https://openvibe.network' } };
    const requireAuth = async (req, res, next) => {
        const id = Number(req.headers['x-user']);
        if (!id) return res.status(401).json({ error: 'sign in' });
        req.user = await db.prepare('SELECT id, is_anon FROM users WHERE id = ?').get(id);
        return next();
    };
    app.use('/api/v1/me/code-links', codeLinks.router({ requireAuth, get: fakeGet, now: () => now }));
    app.use('/guarded/code-links', codeLinks.router({ requireAuth, now: () => now }));
    app.use('/api/auth', authRoutes);
    const server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (user, method, path, body) => {
        const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-user': String(user) }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const me = (user, method, path, body) => call(user, method, `/api/v1/me/code-links${path}`, body);
    const codeFor = async (user, place, profile) => {
        const r = await me(user, 'POST', `/${place}/code`, { profile });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        return r.body.code;
    };

    try {
        // ── The list of places, nothing linked yet ──
        {
            const r = await me(alice, 'GET', '');
            assert.equal(r.status, 200);
            assert.deepEqual(r.body.places.map((p) => p.id), ['gitlab', 'forgejo', 'mastodon', 'bluesky', 'lichess', 'website', 'lemmy', 'peertube', 'huggingface', 'nostr']);
            assert.deepEqual(r.body.links, []);
            assert.equal((await me(anon, 'GET', '')).status, 403, 'an anon links nothing');
            assert.equal((await me(alice, 'POST', '/myspace/code', { profile: 'x' })).status, 404);
        }

        // ── Profiles that are not profiles are refused before anything is asked ──
        for (const [place, profile] of [['gitlab', 'a b'], ['gitlab', 'https://github.com/alice'], ['mastodon', 'alice'], ['website', 'localhost'], ['bluesky', '<b>']]) {
            const r = await me(alice, 'POST', `/${place}/code`, { profile });
            assert.equal(r.status, 400, `${place} ${profile}`);
            assert.equal(r.body.reason, 'bad_profile');
        }

        // ── GitLab: the code, compared in full, works once ──
        profiles.set('gitlab.com/api/v4/users?username=alice', [{ id: 42, username: 'Alice' }]);
        const gitlabUser = { id: 42, username: 'Alice', bio: 'hello', website_url: '' };
        profiles.set('gitlab.com/api/v4/users/42', () => ({ ...gitlabUser }));
        assert.equal((await me(alice, 'POST', '/gitlab/check', { profile: 'alice' })).body.reason, 'no_code', 'no code yet');
        const code = await codeFor(alice, 'gitlab', 'https://gitlab.com/alice');
        assert.match(code, /^openvibe-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
        const stored = await db.prepare('SELECT * FROM link_codes WHERE user_id = ?').get(alice);
        assert.ok(!JSON.stringify(stored).includes(code.slice(9)), 'the code is kept only as a hash');
        let r = await me(alice, 'POST', '/gitlab/check', { profile: 'alice' });
        assert.equal(r.status, 409);
        assert.equal(r.body.reason, 'code_missing', 'not on the profile yet');
        gitlabUser.bio = `me: ${code.slice(0, -1)}${code.endsWith('2') ? '3' : '2'}`;
        assert.equal((await me(alice, 'POST', '/gitlab/check', { profile: 'alice' })).body.reason, 'code_missing', 'one character off is not the code');
        assert.equal((await me(alice, 'POST', '/gitlab/check', { profile: 'bob' })).body.reason, 'no_code', 'the code is for one profile');
        gitlabUser.bio = `me: ${code} (OpenVibe)`;
        r = await me(alice, 'POST', '/gitlab/check', { profile: '@alice' });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual({ ...r.body.linked, linked_at: null, checked_at: null }, { place: 'gitlab', name: 'Alice', url: 'https://gitlab.com/alice', linked_at: null, checked_at: null, lapsed: null, proof: 'code' });
        const row = await db.prepare("SELECT * FROM linked_accounts WHERE user_id = ? AND service = 'code:gitlab'").get(alice);
        assert.equal(row.service_user_id, '42', 'the permanent id is kept, not only the name');
        assert.equal(row.proof, 'code');
        assert.equal((await me(alice, 'POST', '/gitlab/check', { profile: 'alice' })).body.reason, 'no_code', 'a code works once');
        assert.equal(await db.prepare('SELECT * FROM link_codes WHERE user_id = ?').get(alice), undefined);

        // ── One profile, one account: Bob cannot take it, not with Alice's code nor his own, until Alice unlinks ──
        assert.equal((await me(bob, 'POST', '/gitlab/check', { profile: 'alice' })).body.reason, 'no_code', "Alice's code is not Bob's");
        const bobCode = await codeFor(bob, 'gitlab', 'alice');
        assert.equal((await me(bob, 'POST', '/gitlab/check', { profile: 'alice' })).body.reason, 'code_missing', "Alice's code on the profile does not count for Bob");
        gitlabUser.bio = bobCode;
        r = await me(bob, 'POST', '/gitlab/check', { profile: 'alice' });
        assert.equal(r.status, 409);
        assert.equal(r.body.reason, 'linked_elsewhere');
        assert.equal((await me(alice, 'DELETE', '/gitlab')).body.unlinked, true);
        assert.equal((await me(bob, 'POST', '/gitlab/check', { profile: 'alice' })).status, 200, 'unlinked, it can be linked again');
        await me(bob, 'DELETE', '/gitlab');

        // ── A code lives 30 minutes ──
        {
            const c = await codeFor(alice, 'gitlab', 'alice');
            gitlabUser.bio = c;
            now += codeLinks.CODE_MS + 1000;
            assert.equal((await me(alice, 'POST', '/gitlab/check', { profile: 'alice' })).body.reason, 'no_code', 'an old code does nothing');
        }

        // ── Every other place through its own answer, with its permanent id ──
        const link = async (user, place, profile, put) => {
            const c = await codeFor(user, place, profile);
            put(c);
            const out = await me(user, 'POST', `/${place}/check`, { profile });
            assert.equal(out.status, 200, `${place}: ${JSON.stringify(out.body)}`);
            return (await db.prepare('SELECT service_user_id, service_username, profile_url FROM linked_accounts WHERE user_id = ? AND service = ?').get(user, `code:${place}`));
        };
        assert.deepEqual(await link(alice, 'forgejo', 'alice', (c) => profiles.set('codeberg.org/api/v1/users/alice', { id: 7, login: 'alice', description: '', website: `https://x.example/${c}` })),
            { service_user_id: 'codeberg.org:7', service_username: 'alice', profile_url: 'https://codeberg.org/alice' }, 'Codeberg by default, the code may be in the website field');
        assert.deepEqual(await link(bob, 'forgejo', 'git.example.org/bob', (c) => profiles.set('git.example.org/api/v1/users/bob', { id: 7, login: 'bob', description: c })),
            { service_user_id: 'git.example.org:7', service_username: 'bob', profile_url: 'https://git.example.org/bob' }, 'any Forgejo or Gitea: the same id on another server is another profile');
        assert.deepEqual(await link(alice, 'mastodon', '@alice@social.example', (c) => profiles.set('social.example/api/v1/accounts/lookup?acct=alice', { id: '109', username: 'alice', note: '<p>hi</p>', fields: [{ name: 'OpenVibe', value: c }] })),
            { service_user_id: 'social.example:109', service_username: 'alice', profile_url: 'https://social.example/@alice' }, 'Mastodon: any server, the code may be in a field');
        assert.deepEqual(await link(alice, 'bluesky', 'https://bsky.app/profile/alice.example.com', (c) => profiles.set('public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=alice.example.com', { did: 'did:plc:abc123', handle: 'alice.example.com', description: c })),
            { service_user_id: 'did:plc:abc123', service_username: 'alice.example.com', profile_url: 'https://bsky.app/profile/alice.example.com' }, 'Bluesky keeps the DID');
        assert.deepEqual(await link(alice, 'lichess', 'Alice', (c) => profiles.set('lichess.org/api/user/Alice', { id: 'alice', username: 'Alice', profile: { bio: c } })),
            { service_user_id: 'alice', service_username: 'Alice', profile_url: 'https://lichess.org/@/Alice' });
        assert.deepEqual(await link(alice, 'website', 'https://Alice.Example.net/about', (c) => profiles.set('alice.example.net/.well-known/openvibe.txt', `${c}\n`)),
            { service_user_id: 'alice.example.net', service_username: 'alice.example.net', profile_url: 'https://alice.example.net/' }, 'own website: /.well-known/openvibe.txt');
        assert.ok(calls.every((c) => !/[<>\s]/.test(c.host)), 'only checked host names are asked');
        // A name the place writes with markup is never what is shown: the typed, checked name is.
        assert.deepEqual(await link(bob, 'lichess', 'bob', (c) => profiles.set('lichess.org/api/user/bob', { id: 'bob', username: '<img src=x>', profile: { bio: c } })),
            { service_user_id: 'bob', service_username: 'bob', profile_url: 'https://lichess.org/@/bob' });
        // A place that does not know the profile, refuses, or does not answer says so.
        await codeFor(bob, 'mastodon', '@nobody@social.example');
        assert.equal((await me(bob, 'POST', '/mastodon/check', { profile: '@nobody@social.example' })).body.reason, 'not_found');
        profiles.set('social.example/api/v1/accounts/lookup?acct=nobody', new Error('ECONNRESET'));
        assert.equal((await me(bob, 'POST', '/mastodon/check', { profile: '@nobody@social.example' })).body.reason, 'unreachable');

        // ── The card (the SDK-facing list): proof 'code' with its link; a profile no longer there is hidden ──
        const card = async () => (await call(alice, 'GET', `/api/auth/users/${alice}/card`)).body.user.linked_services;
        const before = await card();
        assert.deepEqual(before.find((l) => l.service === 'code:bluesky'), { service: 'code:bluesky', service_username: 'alice.example.com', proof: 'code', url: 'https://bsky.app/profile/alice.example.com' });
        assert.equal(before.filter((l) => l.proof === 'code').length, 5);

        // ── About once a month: still there, gone, someone else's now, not answering ──
        assert.deepEqual(await codeLinks.recheck(db, { get: fakeGet, now }), { ok: 0, lapsed: 0, unknown: 0 }, 'nothing is due yet');
        now += codeLinks.RECHECK_MS + 1000;
        profiles.delete('lichess.org/api/user/Alice');                                                        // gone
        profiles.set('public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=alice.example.com', { did: 'did:plc:other', handle: 'alice.example.com', description: '' }); // the handle moved to another
        profiles.set('social.example/api/v1/accounts/lookup?acct=alice', { id: '109', username: 'alice', note: '', fields: [] });  // the code removed: still fine
        profiles.delete('alice.example.net/.well-known/openvibe.txt');
        profiles.set('alice.example.net/', '<html>home</html>');                                           // the site is there
        profiles.set('codeberg.org/api/v1/users/alice', new Error('ETIMEDOUT'));                           // not answering
        const out = await codeLinks.recheck(db, { get: fakeGet, now });
        assert.deepEqual(out, { ok: 4, lapsed: 2, unknown: 1 });
        const mine = (await me(alice, 'GET', '')).body.links;
        const by = Object.fromEntries(mine.map((l) => [l.place, l.lapsed]));
        assert.deepEqual(by, { bluesky: 'changed', forgejo: null, lichess: 'gone', mastodon: null, website: null }, 'the person still sees every link, and what happened');
        const after = (await card()).filter((l) => l.proof === 'code').map((l) => l.service).sort();
        assert.deepEqual(after, ['code:forgejo', 'code:mastodon', 'code:website'], 'others no longer see the lapsed ones');
        assert.equal((await codeLinks.recheck(db, { get: fakeGet, now })).ok, 0, 'checked ones wait a month again');
        now += 25 * 3600 * 1000;
        assert.deepEqual(await codeLinks.recheck(db, { get: fakeGet, now }), { ok: 0, lapsed: 0, unknown: 1 }, 'the one not answering is asked again a day later');

        // ── Never a way in: no sign-in provider has the id, and nothing counts it as a linked sign-in ──
        const services = (await db.prepare("SELECT service FROM linked_accounts WHERE proof = 'code'").all()).map((x) => x.service);
        const presets = require('../server/auth/providers/presets');
        assert.ok(services.every((s) => s.startsWith('code:') && !presets.BY_ID.has(s)));

        // ── The account export carries them marked proof 'code'; a code link does not make an account "verified" ──
        {
            const part = await require('../server/identity/account-data').networkPart(db, alice);
            const exported = part.files.find((f) => f.name === 'sign_in_providers.json').content;
            assert.ok(exported.some((l) => l.service === 'code:mastodon' && l.proof === 'code' && l.service_user_id === 'social.example:109'));
            assert.ok(part.files.some((f) => f.name === 'link_codes.json'));
            const subject = await require('../server/identity/subjects').ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(alice));
            const trust = await require('../server/identity/trust').trustSignals(db, subject, { now });
            assert.equal(trust.linked_accounts, 0);
            assert.ok(!trust.verified_by.includes('linked_account'));
        }

        // ── Limits per person: six checks a minute ──
        {
            await codeFor(bob, 'gitlab', 'bob');
            const statuses = [];
            for (let i = 0; i < 7; i++) statuses.push((await me(bob, 'POST', '/gitlab/check', { profile: 'bob' })).status);
            assert.equal(statuses.filter((s) => s === 429).length, 1, statuses.join());
        }

        // ── The real guard: an internal server is refused before any request ──
        {
            const c = await call(alice, 'POST', '/guarded/code-links/mastodon/code', { profile: '@alice@mastodon.internal' });
            assert.equal(c.status, 200);
            const g = await call(alice, 'POST', '/guarded/code-links/mastodon/check', { profile: '@alice@mastodon.internal' });
            assert.equal(g.body.reason, 'not_allowed');
            await assert.rejects(codeLinks.guardedGet('127.0.0.1', '/'), /not a public address/);
        }
        console.log('code-links: ok');
    } finally {
        server.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
