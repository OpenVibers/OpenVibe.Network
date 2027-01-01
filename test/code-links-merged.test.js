'use strict';
// Profiles linked by a code follow the person through an account merge (users.merged_into, directly or through another
// merged account), and the public page JSON carries them (server/identity/code-links.js held, server/profile/public.js
// pageOf). Covers:
//   · /my's list, the card's linked_services (the list other sites read), /@name and GET /api/v1/people/@name/page
//     all show a merged account's code links as the person's, the surviving account's own row first, lapsed ones
//     hidden from others, marked proof 'code';
//   · Check: a profile a merged account holds is this person's, not "linked elsewhere", and the fresh link replaces it;
//     another person is still refused;
//   · Unlink removes the place's link wherever in the merge it is held; the export carries the merged accounts' links;
//   · a private profile's page JSON has none; a failed read leaves the JSON whole.
//   node --import ./test/helpers/pg-preload.mjs test/code-links-merged.test.js
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { getDb } = require('../server/db/database');
const codeLinks = require('../server/identity/code-links');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
    await require('../server/identity/username-policy').initializeActivation(db);
    await db.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, subject_id, role, profile_public) VALUES
        (1, 'dana', 'Dana', 'dana@example.test', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0DDDD', 'user', 1),
        (2, 'dana_old', 'Dana', 'old@example.test', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0EEEE', 'user', 1),
        (3, 'dana_older', 'Dana', 'older@example.test', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0FFFF', 'user', 1),
        (4, 'eve', 'Eve', 'eve@example.test', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0GGGG', 'user', 1),
        (5, 'cat', 'Cat', 'cat@example.test', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0HHHH', 'user', 0)`).run();
    await db.prepare('UPDATE users SET merged_into = 1 WHERE id = 2').run();
    await db.prepare('UPDATE users SET merged_into = 2 WHERE id = 3').run();
    const link = (user, service, id, name, url, lapsed = null, at = '2026-12-01T00:00:00Z') => db.prepare(`INSERT INTO linked_accounts
        (user_id, service, service_user_id, service_username, profile_url, proof, lapsed, linked_at, checked_at) VALUES (?, ?, ?, ?, ?, 'code', ?, ?, ?)`)
        .run(user, service, id, name, url, lapsed, at, at);
    await link(2, 'code:gitlab', '101', 'dana', 'https://gitlab.com/dana');                              // the merged account's
    await link(3, 'code:mastodon', 'social.example:9', 'dana', 'https://social.example/@dana');          // merged twice over
    await link(1, 'code:lichess', 'dana', 'dana', 'https://lichess.org/@/dana');                         // the surviving account's own
    await link(3, 'code:lichess', 'dana_old', 'dana_old', 'https://lichess.org/@/dana_old', null, '2026-12-20T00:00:00Z'); // newer, but not its own
    await link(2, 'code:bluesky', 'did:plc:gone', 'dana.example', 'https://bsky.app/profile/dana.example', 'gone');
    await link(5, 'code:gitlab', '505', 'cat', 'https://gitlab.com/cat');

    const profiles = new Map();
    const fakeGet = async (host, path, query = {}) => {
        const a = profiles.get(`${host}${path}${query.username ? `?username=${query.username}` : ''}`);
        return a === undefined ? null : typeof a === 'function' ? a() : JSON.parse(JSON.stringify(a));
    };
    const app = express();
    app.locals.db = db;
    app.locals.config = { baseUrl: 'https://openvibe.network', jwt: { issuer: 'https://openvibe.network' } };
    const requireAuth = async (req, res, next) => {
        req.user = await db.prepare('SELECT id, is_anon FROM users WHERE id = ?').get(Number(req.headers['x-user']));
        return req.user ? next() : res.status(401).json({ error: 'sign in' });
    };
    app.use('/api/v1/me/code-links', codeLinks.router({ requireAuth, get: fakeGet }));
    app.use('/api/auth', require('../server/auth/routes'));
    const profilesOf = (store) => require('../server/profile/public').createPublicProfiles({ db: store, fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }), log: { warn() {} } });
    const pp = profilesOf(db);
    app.get('/api/v1/people/@:handle/page', pp.pageApi);
    app.get('/@:username', pp.pageHandler);
    const failing = new Proxy(db, { get: (t, k) => (k === 'prepare'
        ? (sql) => { if (/proof = 'code' ORDER BY service, CASE/.test(sql)) throw new Error('connection lost'); return t.prepare(sql); }
        : (typeof t[k] === 'function' ? t[k].bind(t) : t[k])) });
    app.get('/failing/@:handle/page', profilesOf(failing).pageApi);
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (user, method, path, body) => {
        const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-user': String(user) }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const me = (user, method, path, body) => call(user, method, `/api/v1/me/code-links${path}`, body);

    try {
        // ── The person's own list: every place once, the surviving account's row first, lapsed ones too ──
        const mine = (await me(1, 'GET', '')).body.links.map((l) => [l.place, l.url, l.lapsed]);
        assert.deepEqual(mine, [
            ['bluesky', 'https://bsky.app/profile/dana.example', 'gone'],
            ['gitlab', 'https://gitlab.com/dana', null],
            ['lichess', 'https://lichess.org/@/dana', null],
            ['mastodon', 'https://social.example/@dana', null],
        ], 'a merged account\'s links are the person\'s own');

        // ── The card (the list other sites read): the same links, proof 'code', lapsed ones hidden ──
        const card = async (id) => (await call(4, 'GET', `/api/auth/users/${id}/card`)).body.user.linked_services;
        assert.deepEqual((await card(1)).filter((l) => l.proof === 'code'), [
            { service: 'code:gitlab', service_username: 'dana', proof: 'code', url: 'https://gitlab.com/dana' },
            { service: 'code:lichess', service_username: 'dana', proof: 'code', url: 'https://lichess.org/@/dana' },
            { service: 'code:mastodon', service_username: 'dana', proof: 'code', url: 'https://social.example/@dana' },
        ]);
        assert.deepEqual(await card(4), [], 'nobody else\'s links');

        // ── The page JSON other sites read carries the badges /@name draws ──
        const want = [
            { place: 'gitlab', label: 'GitLab', handle: '@dana', url: 'https://gitlab.com/dana', mark: { brand: 'gitlab' }, proof: 'code' },
            { place: 'lichess', label: 'Lichess', handle: '@dana', url: 'https://lichess.org/@/dana', mark: { icon: 'game' }, proof: 'code' },
            { place: 'mastodon', label: 'Mastodon', handle: '@dana@social.example', url: 'https://social.example/@dana', mark: { brand: 'mastodon' }, proof: 'code' },
        ];
        let r = await call(4, 'GET', '/api/v1/people/@dana/page');
        assert.equal(r.status, 200);
        assert.deepEqual(r.body.person.code_links, want);
        const html = await (await fetch(`${base}/@dana`)).text();
        const hrefs = [...((html.match(/<ul class="pf-proofs">([\s\S]*?)<\/ul>/) || [])[1] || '').matchAll(/<a rel="me noopener noreferrer" href="([^"]+)"/g)].map((m) => m[1]);
        assert.deepEqual(hrefs, want.map((l) => l.url), '/@name draws the same list');
        assert.deepEqual((await call(4, 'GET', '/api/v1/people/@cat/page')).body.person.code_links, [], 'a private profile: none');
        r = await call(4, 'GET', '/failing/@dana/page');
        assert.equal(r.status, 200, 'a failed read leaves the JSON whole');
        assert.deepEqual(r.body.person.code_links, []);

        // ── Check: the merged account's GitLab profile is this person's; the new link replaces the old row ──
        let gitlabBio = '';
        profiles.set('gitlab.com/api/v4/users?username=dana', [{ id: 101, username: 'dana' }]);
        profiles.set('gitlab.com/api/v4/users/101', () => ({ id: 101, username: 'dana', bio: gitlabBio }));
        const codeOf = async (user) => (await me(user, 'POST', '/gitlab/code', { profile: 'dana' })).body.code;
        gitlabBio = await codeOf(4);
        assert.equal((await me(4, 'POST', '/gitlab/check', { profile: 'dana' })).body.reason, 'linked_elsewhere', 'another person is still refused');
        gitlabBio = await codeOf(1);
        r = await me(1, 'POST', '/gitlab/check', { profile: 'dana' });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual((await db.prepare("SELECT user_id, service_user_id FROM linked_accounts WHERE service = 'code:gitlab' ORDER BY user_id").all())
            .map((x) => [Number(x.user_id), x.service_user_id]), [[1, '101'], [5, '505']], 'held by the surviving account now, once');

        // ── Unlink wherever in the merge it is held ──
        assert.equal((await me(1, 'DELETE', '/mastodon')).body.unlinked, true);
        assert.equal(await db.prepare("SELECT 1 AS x FROM linked_accounts WHERE service = 'code:mastodon'").get(), undefined);
        assert.equal((await me(4, 'DELETE', '/lichess')).body.unlinked, false, 'nobody unlinks another person\'s');

        // ── The export carries what the merged accounts still hold ──
        const part = await require('../server/identity/account-data').networkPart(db, 1);
        const merged = part.files.find((f) => f.name === 'code_links_merged.json');
        assert.ok(merged, 'the merged accounts\' code links are in the export');
        assert.deepEqual(merged.content.map((x) => x.service).sort(), ['code:bluesky', 'code:lichess']);
        assert.ok(merged.content.every((x) => x.proof === 'code'));
        assert.equal((await require('../server/identity/account-data').networkPart(db, 4)).files.some((f) => f.name === 'code_links_merged.json'), false, 'no merge, no file');
        console.log('code-links-merged: links follow the merge into /my, the card, /@name and the page JSON; Check, Unlink and export too');
    } finally { server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
