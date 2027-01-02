'use strict';
// The person card carries the profiles a person proved with a code (server/identity/code-links.js shown):
//   · GET /api/v1/people/:name/card has code_links, the same badges /@name draws, a merged account's too; lapsed ones
//     hidden; none on a private profile, also on a card built (and cached) while the profile was public; none when
//     they cannot be read, and the card stays whole;
//   · GET /api/users/:id/card leaves every proof 'code' entry out of linked_services on a private profile (sign-in
//     links keep their own rules), as /@name does;
//   · every code-link place wears a mark openvibe-shared can draw (Lemmy `group`, Hugging Face `robot`).
//   node --import ./test/helpers/pg-preload.mjs test/card-code-links.test.js
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const glyphs = require('openvibe-shared/glyphs');
const { getDb } = require('../server/db/database');
const codeLinks = require('../server/identity/code-links');
const { createPublicProfiles } = require('../server/profile/public');
const { createUserCards, TTL_MS } = require('../server/profile/card');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
    await require('../server/identity/username-policy').initializeActivation(db);
    await db.prepare(`INSERT INTO users (id, username, display_name, email, password_hash, subject_id, role, profile_public) VALUES
        (1, 'rhea', 'Rhea', 'rhea@example.test', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0RRRR', 'user', 1),
        (2, 'rhea_old', 'Rhea', 'old@example.test', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0SSSS', 'user', 1),
        (3, 'tom', 'Tom', 'tom@example.test', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0TTTT', 'user', 0)`).run();
    await db.prepare('UPDATE users SET merged_into = 1 WHERE id = 2').run();
    await db.prepare("UPDATE site_settings SET value = 'true' WHERE key = 'user_card_enabled'").run();
    const link = (user, service, id, name, url, { proof = 'code', lapsed = null } = {}) => db.prepare(`INSERT INTO linked_accounts
        (user_id, service, service_user_id, service_username, profile_url, proof, lapsed, linked_at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`)
        .run(user, service, id, name, url, proof, lapsed);
    await link(1, 'code:lemmy', 'lemmy.example:7', 'rhea', 'https://lemmy.example/u/rhea');
    await link(2, 'code:huggingface', 'hf-rhea', 'rhea', 'https://huggingface.co/rhea');                    // the merged account's
    await link(1, 'code:bluesky', 'did:plc:gone', 'rhea.example', 'https://bsky.app/profile/rhea.example', { lapsed: 'gone' });
    await link(3, 'code:gitlab', '303', 'tom', 'https://gitlab.com/tom');
    await link(3, 'github', 'gh-303', 'tom', null, { proof: 'account' });

    let clock = Date.now();
    const fetchImpl = async () => ({ ok: false, status: 503, json: async () => ({}) });
    const cardsOf = (store) => createUserCards({ db: store, profiles: createPublicProfiles({ db: store, fetchImpl, log: { warn() {} } }), fetchImpl, now: () => clock });
    const failing = new Proxy(db, { get: (t, k) => (k === 'prepare'
        ? (sql) => { if (/proof = 'code' ORDER BY service, CASE/.test(sql)) throw new Error('connection lost'); return t.prepare(sql); }
        : (typeof t[k] === 'function' ? t[k].bind(t) : t[k])) });
    const app = express();
    app.locals.db = db;
    app.locals.config = { baseUrl: 'https://openvibe.network', jwt: { issuer: 'https://openvibe.network' } };
    app.get('/api/v1/people/:username/card', cardsOf(db).api);
    app.get('/failing/:username/card', cardsOf(failing).api);
    app.use('/api/auth', require('../server/auth/routes'));
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (path) => { const res = await fetch(base + path); return { status: res.status, body: await res.json() }; };

    try {
        // ── Every place's mark is one openvibe-shared draws ──
        for (const p of codeLinks.PLACES) if (p.mark.icon) assert.ok(glyphs.NAMES.includes(p.mark.icon), `${p.id}: no glyph named ${p.mark.icon}`);
        assert.deepEqual(codeLinks.BY_ID.get('lemmy').mark, { icon: 'group' });
        assert.deepEqual(codeLinks.BY_ID.get('huggingface').mark, { icon: 'robot' });

        // ── The person card carries the badges /@name draws, a merged account's too, lapsed ones hidden ──
        const want = [
            { place: 'huggingface', label: 'Hugging Face', handle: '@rhea', url: 'https://huggingface.co/rhea', mark: { icon: 'robot' }, proof: 'code' },
            { place: 'lemmy', label: 'Lemmy', handle: '@rhea@lemmy.example', url: 'https://lemmy.example/u/rhea', mark: { icon: 'group' }, proof: 'code' },
        ];
        let r = await get('/api/v1/people/rhea/card');
        assert.equal(r.status, 200);
        assert.deepEqual(r.body.code_links, want);
        assert.deepEqual(r.body.code_links, await codeLinks.shown(db, 1), 'as code-links.js shown() gives them');

        // ── Private: none, at once, though the card was just built and cached while public ──
        await db.prepare('UPDATE users SET profile_public = 0 WHERE id = 1').run();
        r = await get('/api/v1/people/rhea/card');
        assert.equal(r.status, 200);
        assert.deepEqual(r.body.code_links, [], 'a private profile: none');
        assert.ok(!JSON.stringify(r.body).includes('huggingface.co'), 'nor anywhere else on the card');
        assert.deepEqual((await get('/api/v1/people/tom/card')).body.code_links, []);
        await db.prepare('UPDATE users SET profile_public = 1 WHERE id = 1').run();
        clock += TTL_MS + 1;
        assert.deepEqual((await get('/api/v1/people/rhea/card')).body.code_links, want, 'public again: back');

        // ── A read that fails leaves the card whole, with none ──
        r = await get('/failing/rhea/card');
        assert.equal(r.status, 200);
        assert.equal(r.body.username, 'rhea');
        assert.deepEqual(r.body.code_links, []);

        // ── /api/users/:id/card: proof 'code' entries only on a public profile ──
        const services = async (key) => (await get(`/api/auth/users/${key}/card`)).body.user.linked_services;
        assert.deepEqual((await services(1)).filter((l) => l.proof === 'code').map((l) => l.service), ['code:huggingface', 'code:lemmy']);
        assert.deepEqual(await services(3), [{ service: 'github', service_username: 'tom' }], 'private: the sign-in link stays, the code link does not');
        assert.deepEqual(await services('@tom'), await services(3), 'by name the same');
        r = await get('/api/auth/users/3/card');
        assert.ok(!('profile_public' in r.body.user), 'the card\'s shape is unchanged');
        assert.ok(!JSON.stringify(r.body).includes('gitlab.com/tom'));
        console.log('card-code-links: the person card carries code links, none when private; /api/users/:id/card hides them when private; marks drawable');
    } finally { server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
