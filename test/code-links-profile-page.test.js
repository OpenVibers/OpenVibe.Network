'use strict';
// A profile linked by a code on the public /@name page (server/profile/public.js proofsHtml, code-links.shown): a badge
// with the place's mark, a rel="me" link to the profile and "Checked", only where the profile card shows it. A private
// profile shows none; a link no longer there (lapsed) and a sign-in app's row are not badges; an address that is not
// https is never drawn; a failed read leaves the page whole. Checked through the real page handler.
//   node --import ./test/helpers/pg-preload.mjs test/code-links-profile-page.test.js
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
    await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role, profile_public) VALUES
        (1, 'ann', 'Ann', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0AAAA', 'user', 1),
        (2, 'cat', 'Cat', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0CCCC', 'user', 0)`).run();
    const link = (user, service, id, name, url, proof = 'code', lapsed = null) => db.prepare(`INSERT INTO linked_accounts
        (user_id, service, service_user_id, service_username, profile_url, proof, lapsed) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(user, service, id, name, url, proof, lapsed);
    await link(1, 'code:gitlab', '101', 'ann', 'https://gitlab.com/ann');
    await link(1, 'code:mastodon', 'mastodon.social:7', 'ann', 'https://mastodon.social/@ann');
    await link(1, 'code:forgejo', 'codeberg.org:9', 'ann', 'https://codeberg.org/ann');
    await link(1, 'code:website', 'ann.example', 'ann.example', 'https://ann.example/');
    await link(1, 'code:lichess', 'ann', 'ann', 'https://lichess.org/@/ann', 'code', 'gone');
    await link(1, 'code:bluesky', 'did:plc:x', 'ann.bsky.social', 'http://bsky.app/profile/ann.bsky.social');
    await link(1, 'github', '555', 'ann-gh', null, null);
    await link(2, 'code:gitlab', '202', 'cat', 'https://gitlab.com/cat');

    // The list others may see, in order, with its marks and labels.
    assert.deepEqual(await codeLinks.shown(db, 1), [
        { place: 'forgejo', label: 'codeberg.org', handle: '@ann', url: 'https://codeberg.org/ann', mark: { icon: 'branch' }, proof: 'code' },
        { place: 'gitlab', label: 'GitLab', handle: '@ann', url: 'https://gitlab.com/ann', mark: { brand: 'gitlab' }, proof: 'code' },
        { place: 'mastodon', label: 'Mastodon', handle: '@ann@mastodon.social', url: 'https://mastodon.social/@ann', mark: { brand: 'mastodon' }, proof: 'code' },
        { place: 'website', label: 'ann.example', handle: '', url: 'https://ann.example/', mark: { icon: 'globe' }, proof: 'code' },
    ], 'lapsed, not https and sign-in rows are left out');

    const site = (store) => {
        const profiles = require('../server/profile/public').createPublicProfiles({ db: store, fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }), log: { warn() {} } });
        const app = express();
        app.get('/@:username', profiles.pageHandler);
        return app;
    };
    const failing = new Proxy(db, { get: (t, k) => (k === 'prepare'
        ? (sql) => { if (/proof = 'code' ORDER BY service, CASE/.test(sql)) throw new Error('connection lost'); return t.prepare(sql); }
        : (typeof t[k] === 'function' ? t[k].bind(t) : t[k])) });
    const servers = [site(db), site(failing)].map((a) => http.createServer(a));
    for (const s of servers) await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const [base, failBase] = servers.map((s) => `http://127.0.0.1:${s.address().port}`);
    const page = async (at, name) => { const r = await fetch(`${at}/@${name}`); return { status: r.status, text: await r.text() }; };
    try {
        let r = await page(base, 'ann');
        assert.equal(r.status, 200);
        const nav = (r.text.match(/<ul class="pf-proofs">([\s\S]*?)<\/ul>/) || [])[1];
        assert.ok(nav, 'the badges are on the page');
        const hrefs = [...nav.matchAll(/<a rel="me noopener noreferrer" href="([^"]+)"/g)].map((m) => m[1]);
        assert.deepEqual(hrefs, ['https://codeberg.org/ann', 'https://gitlab.com/ann', 'https://mastodon.social/@ann', 'https://ann.example/']);
        assert.equal((nav.match(/class="pf-proof-ok">Checked</g) || []).length, 4, 'each says Checked');
        assert.match(nav, /GitLab <small>@ann<\/small>/);
        assert.match(nav, /Mastodon <small>@ann@mastodon\.social<\/small>/);
        assert.equal((nav.match(/<svg/g) || []).length, 4, 'each wears its mark');
        assert.doesNotMatch(r.text, /lichess\.org\/@\/ann/, 'one no longer there is hidden');
        assert.doesNotMatch(nav, /bsky|ann-gh/, 'no http address, no sign-in app');
        assert.match(r.text, /aria-label="Ann elsewhere"/);

        r = await page(base, 'cat');
        assert.equal(r.status, 200);
        assert.doesNotMatch(r.text, /<ul class="pf-proofs">|gitlab\.com\/cat/, 'a private profile shows no badges');

        r = await page(failBase, 'ann');
        assert.equal(r.status, 200, 'a failed read leaves the page whole');
        assert.doesNotMatch(r.text, /<ul class="pf-proofs">/);
        console.log('code-links-profile-page: badges with marks and links on a public page; private, lapsed and failed reads show none');
    } finally { for (const s of servers) s.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
