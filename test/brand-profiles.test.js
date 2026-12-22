'use strict';
// Brand profiles, read back (server/profile/brand-check.js, plan new 373): staff see, field by field, what each listed
// brand account shows the public now (name, picture at its real sizes, band colour, description, links, public, search)
// and whether it is complete. It is off until NETWORK_BRAND_PROFILES lists handles, it only reads, a dotted brand name
// the Network form cannot hold is never marked done, and a renamed handle points at its new address.
//   node --import ./test/helpers/pg-preload.mjs test/brand-profiles.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');
const brand = require('../server/profile/brand-check');

const S1 = 'usr_01JZ0000000000000000000BR1';
const S2 = 'usr_01JZ0000000000000000000BR2';
const S3 = 'usr_01JZ0000000000000000000BR3';
const BIO = 'OpenVibe is the open network for live streams, chat, games and tools. Help lives at OpenVibe.Help.';

async function get(app, url) {
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`);
        return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
    } finally { server.close(); }
}
const appOf = (db, list) => { const a = express(); a.use('/b', brand.router({ db, list: () => list, now: () => new Date('2026-12-22T10:00:00Z') })); return a; };

(async () => {
    // The list: canonical handles, one each, junk left out; empty means off.
    assert.deepStrictEqual(brand.parseList(''), []);
    assert.deepStrictEqual(brand.parseList(undefined), []);
    assert.deepStrictEqual(brand.parseList(' OpenVibe = OpenVibe , openvibe=Again, bad name=X, x.y=Z, noequals, help=OpenVibe Help'),
        [{ handle: 'openvibe', name: 'OpenVibe' }, { handle: 'help', name: 'OpenVibe Help' }]);

    // Off: nothing is read.
    let reads = 0;
    const counting = { prepare: () => { reads++; throw new Error('no read while off'); } };
    let r = await get(appOf(counting, ''), '/b');
    assert.deepStrictEqual([r.status, r.body], [200, { enabled: false, profiles: [] }]);
    assert.strictEqual(reads, 0);

    const db = getDb();
    await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
    await require('../server/identity/username-policy').initializeActivation(db);
    await db.prepare(`INSERT INTO users (username, password_hash, display_name, bio, profile_color, subject_id, profile_public, avatar_url, public_page_bio, public_page_links) VALUES
        ('OpenVibe', 'x', 'OpenVibe', '', '#7c3aed', '${S1}', 1, 'https://openvibe.media/o/med_brand1', ?, ?),
        ('openviber', 'x', 'openviber', 'Coming soon', NULL, '${S2}', 1, NULL, '', '[]'),
        ('OpenVibers', 'x', 'OpenVibers', ?, '#7c3aed', '${S3}', 0, 'https://example.com/a.png', '', '[]')`)
        .run(BIO, JSON.stringify([{ label: 'Help', url: 'https://openvibe.help/' }, { label: 'Bad', url: 'javascript:alert(1)' }]), BIO);
    const viber = await db.prepare("SELECT id FROM users WHERE username = 'openviber'").get();
    await db.prepare("INSERT INTO username_registry (canonical, user_id, state, reserved_at, expires_at) VALUES ('oldbrand', ?, 'reserved', ?, ?)").run(viber.id, Date.now() - 10000, Date.now() + 86400000);
    const before = JSON.stringify(await db.prepare('SELECT * FROM users ORDER BY id').all());

    // Read only: anything but a SELECT fails the test.
    const readOnly = { prepare: (sql) => { assert.match(String(sql).trim(), /^SELECT\b/i, 'only reads'); return db.prepare(sql); } };
    r = await get(appOf(readOnly, 'openvibe=OpenVibe,openviber=OpenViber,openvibers=OpenVibers,oldbrand=OpenVibe,nobody=Nobody'), '/b');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.cache, 'no-store');
    assert.deepStrictEqual([r.body.enabled, r.body.checked_at], [true, '2026-12-22T10:00:00.000Z']);
    const [full, viberP, hidden, moved, nobody] = r.body.profiles;
    const states = (p) => Object.fromEntries(p.fields.map((f) => [f.field, f.state]));

    // Everything stored and shown: complete, with the picture at both real sizes and only the https link.
    assert.strictEqual(full.state, 'complete');
    assert.strictEqual(full.profile_url, 'https://openvibe.network/@openvibe');
    const pic = full.fields.find((f) => f.field === 'picture');
    assert.deepStrictEqual(pic.shown.map((s) => [s.slot, s.px, s.url]), [
        ['profile', 160, `https://openvibe.network/avatar/u/${S1}?s=160`], ['chat', 32, `https://openvibe.network/avatar/u/${S1}?s=32`]]);
    assert.deepStrictEqual(full.fields.find((f) => f.field === 'links').shown, ['https://openvibe.help/']);

    // Wrong capitals, the plain letter, a placeholder description: partial, never complete.
    assert.strictEqual(viberP.state, 'partial');
    assert.deepStrictEqual(states(viberP), { name: 'partial', picture: 'missing', colour: 'missing', description: 'partial', links: 'missing', public: 'ok', search: 'missing' });

    // Hidden: only name and picture show, so the description, links and search are missing; a picture off Media is partial.
    assert.deepStrictEqual(states(hidden), { name: 'ok', picture: 'partial', colour: 'ok', description: 'missing', links: 'missing', public: 'missing', search: 'missing' });
    assert.strictEqual(hidden.fields.find((f) => f.field === 'description').shown, null, 'a hidden bio is not shown here either');

    // A renamed handle points at the new one; an unknown one is missing.
    assert.deepStrictEqual([moved.state, moved.moved_to], ['partial', 'https://openvibe.network/@openviber']);
    assert.deepStrictEqual([nobody.state, nobody.fields], ['missing', []]);

    // A dotted brand name the Network form cannot hold is not marked done, and says what to do.
    r = await get(appOf(readOnly, 'openvibe=OpenVibe.Network'), '/b');
    const name = r.body.profiles[0].fields.find((f) => f.field === 'name');
    assert.deepStrictEqual([r.body.profiles[0].state, name.state, name.shown], ['partial', 'missing', 'OpenVibe']);
    assert.match(name.say, /cannot hold OpenVibe\.Network/);

    // Nothing changed.
    assert.strictEqual(JSON.stringify(await db.prepare('SELECT * FROM users ORDER BY id').all()), before);

    // Staff only, off by default, on the admin page's Checklist tab, drawn as text.
    const root = path.join(__dirname, '..');
    const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
    assert.match(read('server/index.js'), /app\.use\('\/api\/admin\/brand-profiles', requireAuth, requireAdmin, require\('\.\/profile\/brand-check'\)\.router\(\{ db, list: \(\) => config\.brandProfiles \}\)\)/);
    assert.match(read('server/config.js'), /brandProfiles: process\.env\.NETWORK_BRAND_PROFILES \|\| ''/);
    assert.match(read('public/js/admin/boot.js'), /checklist: \(\) => \{ loadOperatorChecklist\(\); loadBrandProfiles\(\); \}/);
    assert.match(read('public/admin.html'), /id="sec-checklist"[\s\S]*id="brand-profiles-content"/);
    const ui = read('public/js/admin/moderation.js');
    const fn = ui.slice(ui.indexOf('async function loadBrandProfiles'), ui.indexOf('async function loadThemeReview'));
    assert.ok(fn.length > 100 && !/innerHTML/.test(fn), 'profile values are drawn as text');
    const css = read('public/css/admin.css').split('\n').filter((l) => /^\.brand-/.test(l)).join('\n');
    assert.ok(css && !/#[0-9a-f]{3,6}\b/i.test(css), 'theme tokens only');
    console.log('brand-profiles: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
