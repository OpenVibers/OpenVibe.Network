'use strict';
// Brand profiles, read back (server/profile/brand-check.js, plan new 373): staff see, field by field, what each listed
// brand account shows the public now (name, picture at its real sizes, band colour, description, links, public, search)
// and whether it is complete. It is off until NETWORK_BRAND_PROFILES lists handles, it only reads, a dotted brand name
// the Network form cannot hold is never marked done, and a renamed handle points at its new address.
// SSR parity and response order (review of #1622): for every listed profile the picture, links, description and search
// verdicts equal what renderPage and /avatar actually serve for the same row (an off-Media picture is the letter, a
// non-https or ninth link is not shown, any stored link lets the page be indexed), and an older Checklist reply that
// lands after a newer one never replaces it. Display size (review of #1622): the picture is drawn at the sizes the
// page's CSS draws it (112 px, 92 px on a phone), apart from the 160 px resolution the page asks /avatar for.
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
const S4 = 'usr_01JZ0000000000000000000BR4';
const S5 = 'usr_01JZ0000000000000000000BR5';
const S6 = 'usr_01JZ0000000000000000000BR6';
const S7 = 'usr_01JZ0000000000000000000BR7';
const MEDIA_PIC = 'https://openvibe.media/o/med_01JZ00000000000000000BRND1';
const BIO = 'OpenVibe is the open network for live streams, chat, games and tools. Help lives at OpenVibe.Help.';

async function get(app, url) {
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`);
        return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
    } finally { server.close(); }
}
// openvibe.media, faked: a served picture is measured from its first bytes (server/profile/brand-picture.js). The
// approved network mark for every Media object, a stretched one for WIDE_PIC; every ask is kept.
const MARK = fs.readFileSync(require('openvibe-shared/app-icons').path('icons/network-512.png'));
const WIDE_PIC = 'https://openvibe.media/o/med_01JZ00000000000000000BRWD1';
const wide = Buffer.alloc(24); wide.writeUInt32BE(0x89504e47, 0); wide.writeUInt32BE(0x0d0a1a0a, 4); wide.write('IHDR', 12, 'latin1'); wide.writeUInt32BE(1024, 16); wide.writeUInt32BE(512, 20);
const mediaAsks = [];
const media = async (url) => { mediaAsks.push(url); assert.strictEqual(new URL(url).hostname, 'openvibe.media', 'only Media is asked'); return new Response(url === WIDE_PIC ? wide : MARK, { status: 206 }); };
const appOf = (db, list) => { const a = express(); a.use('/b', brand.router({ db, list: () => list, now: () => new Date('2026-12-22T10:00:00Z'), fetchImpl: media })); return a; };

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
    assert.strictEqual(mediaAsks.length, 0, 'off: no picture is fetched');

    const db = getDb();
    await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
    await require('../server/identity/username-policy').initializeActivation(db);
    await db.prepare(`INSERT INTO users (username, password_hash, display_name, bio, profile_color, subject_id, profile_public, avatar_url, public_page_bio, public_page_links) VALUES
        ('OpenVibe', 'x', 'OpenVibe', '', '#7c3aed', '${S1}', 1, '${MEDIA_PIC}', ?, ?),
        ('openviber', 'x', 'openviber', 'Coming soon', NULL, '${S2}', 1, NULL, '', '[]'),
        ('OpenVibers', 'x', 'OpenVibers', ?, '#7c3aed', '${S3}', 0, 'https://example.com/a.png', '', '[]')`)
        .run(BIO, JSON.stringify([{ label: 'Help', url: 'https://openvibe.help/' }, { label: 'Bad', url: 'javascript:alert(1)' }]), BIO);
    // Rows where a looser reading than the page's own would disagree with what the public is served.
    const junk = Array.from({ length: 6 }, () => ({ label: 'No', url: 'javascript:void(0)' }));
    await db.prepare(`INSERT INTO users (username, password_hash, display_name, bio, profile_color, subject_id, profile_public, is_test, avatar_url, public_page_bio, public_page_links) VALUES
        ('brandhttp', 'x', 'brandhttp', ?, '#7c3aed', '${S4}', 1, 0, 'https://example.com/brand.png', '', ?),
        ('brandmany', 'x', 'brandmany', '', '#7c3aed', '${S5}', 1, 0, 'https://openvibe.media/o/med_brand1', ?, ?),
        ('brandpaste', 'x', 'brandpaste', '', '#7c3aed', '${S6}', 1, 0, 'https://openvibe.media/p/brandpaste/screenshot', ?, '[]'),
        ('brandtest', 'x', 'brandtest', '', '#7c3aed', '${S7}', 1, 1, '${MEDIA_PIC}', ?, ?)`)
        .run(BIO, JSON.stringify([{ label: 'Plain', url: 'http://openvibe.help/' }]),
            BIO, JSON.stringify([{ label: 'Up', url: 'HTTPS://OpenVibe.Help/Start' }, { label: 'Creds', url: 'https://me:pw@openvibe.help/' }, ...junk, { label: 'Ninth', url: 'https://openvibe.network/ninth' }]),
            BIO, BIO, JSON.stringify([{ label: 'Help', url: 'https://openvibe.help/' }]));
    const viber = await db.prepare("SELECT id FROM users WHERE username = 'openviber'").get();
    await db.prepare("INSERT INTO username_registry (canonical, user_id, state, reserved_at, expires_at) VALUES ('oldbrand', ?, 'reserved', ?, ?)").run(viber.id, Date.now() - 10000, Date.now() + 86400000);
    // A stretched picture on an otherwise complete brand account (read back below, apart from the parity list).
    await db.prepare(`INSERT INTO users (username, password_hash, display_name, bio, profile_color, subject_id, profile_public, avatar_url, public_page_bio, public_page_links)
        SELECT 'brandwide', 'x', 'brandwide', '', '#7c3aed', 'usr_01JZ0000000000000000000BR8', 1, ?, public_page_bio, public_page_links FROM users WHERE username = 'OpenVibe'`).run(WIDE_PIC);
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
    assert.deepStrictEqual(pic.shown.map((s) => [s.slot, s.request_px, s.url]), [
        ['profile', 160, `https://openvibe.network/avatar/u/${S1}?s=160`], ['chat', 32, `https://openvibe.network/avatar/u/${S1}?s=32`]]);
    assert.deepStrictEqual(full.fields.find((f) => f.field === 'links').shown, ['https://openvibe.help/']);

    // Wrong capitals, the plain letter, a placeholder description: partial, never complete.
    assert.strictEqual(viberP.state, 'partial');
    assert.deepStrictEqual(states(viberP), { name: 'partial', picture: 'missing', colour: 'missing', description: 'partial', links: 'missing', public: 'ok', search: 'missing' });

    // Hidden: only name and picture show, so the description, links and search are missing; a picture off Media is
    // never served (/avatar draws the letter), so it is missing too.
    assert.deepStrictEqual(states(hidden), { name: 'ok', picture: 'missing', colour: 'ok', description: 'missing', links: 'missing', public: 'missing', search: 'missing' });
    assert.strictEqual(hidden.fields.find((f) => f.field === 'description').shown, null, 'a hidden bio is not shown here either');

    // A renamed handle points at the new one; an unknown one is missing.
    assert.deepStrictEqual([moved.state, moved.moved_to], ['partial', 'https://openvibe.network/@openviber']);
    assert.deepStrictEqual([nobody.state, nobody.fields], ['missing', []]);

    // A dotted brand name the Network form cannot hold is not marked done, and says what to do.
    r = await get(appOf(readOnly, 'openvibe=OpenVibe.Network'), '/b');
    const name = r.body.profiles[0].fields.find((f) => f.field === 'name');
    assert.deepStrictEqual([r.body.profiles[0].state, name.state, name.shown], ['partial', 'missing', 'OpenVibe']);
    assert.match(name.say, /cannot hold OpenVibe\.Network/);

    // SSR parity: each verdict equals what renderPage and /avatar serve for the same row, at every size.
    const { renderPage } = require('../server/profile/public');
    const usernames = require('../server/identity/usernames');
    const avatars = require('../server/profile/avatar').createAvatarService({ db, config: {}, requireAuth: (q, s, n) => n() });
    const avatarApp = express(); avatarApp.use('/avatar', avatars.pub);
    const server = http.createServer(avatarApp);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const unesc = (v) => String(v).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const INV = { items: [], showcase: [], total: 0, more: false, badges: [], achievements: null };
    const handles = ['openvibe', 'openviber', 'openvibers', 'brandhttp', 'brandmany', 'brandpaste', 'brandtest'];
    r = await get(appOf(readOnly, handles.map((h) => `${h}=${h}`).join(',')), '/b');
    const seen = {};
    try {
        for (const p of r.body.profiles) {
            const rec = await usernames.lookup(db, p.handle, { profile: true });
            const page = renderPage(rec, Number(rec.profile_public) ? INV : null);
            const f = Object.fromEntries(p.fields.map((x) => [x.field, x]));
            seen[p.handle] = Object.fromEntries(p.fields.map((x) => [x.field, x.state]));
            assert.strictEqual(f.search.state === 'ok', !page.includes('<meta name="robots" content="noindex">'), `${p.handle}: search as the page says`);
            assert.deepStrictEqual(f.links.shown || [], [...page.matchAll(/<a rel="me noopener noreferrer" href="([^"]*)"/g)].map((m) => unesc(m[1])), `${p.handle}: the links the page draws`);
            assert.strictEqual(f.description.shown || '', unesc((/<p class="pf-bio">([^<]*)<\/p>/.exec(page) || [])[1] || ''), `${p.handle}: the description the page shows`);
            const img = unesc(/<img class="pf-avatar" src="([^"]*)"/.exec(page)[1]);
            assert.strictEqual(f.picture.shown.find((x) => x.slot === 'profile').url, img, `${p.handle}: the page's own picture address`);
            for (const size of f.picture.shown) {
                const u = new URL(size.url);
                const res = await fetch(`http://127.0.0.1:${server.address().port}${u.pathname}${u.search}`, { redirect: 'manual' });
                const where = res.headers.get('location');
                await res.arrayBuffer();
                assert.strictEqual(f.picture.state !== 'missing', res.status === 302, `${p.handle} at ${size.request_px} px: a picture only where /avatar serves one`);
                if (f.picture.state === 'ok') assert.match(where, new RegExp(`\\?w=${size.request_px * 2}&fmt=webp$`), `${p.handle} at ${size.request_px} px: resized`);
                if (f.picture.state === 'partial') assert.ok(!/[?&]w=/.test(where), `${p.handle} at ${size.request_px} px: served as stored`);
            }
        }
    } finally { server.close(); }
    assert.deepStrictEqual(seen.brandhttp, { name: 'ok', picture: 'missing', colour: 'ok', description: 'ok', links: 'missing', public: 'ok', search: 'ok' },
        'an http link is not drawn, yet it lets the page be indexed; an off-Media picture shows the letter');
    assert.deepStrictEqual(r.body.profiles.find((p) => p.handle === 'brandmany').fields.find((x) => x.field === 'links').shown, ['https://openvibe.help/Start'],
        'only the first 8 stored links, https without a user or password, as the page writes them');
    assert.deepStrictEqual([seen.brandmany.picture, seen.brandpaste.picture, seen.openvibe.picture], ['partial', 'partial', 'ok'], 'served but never resized is not done');
    assert.deepStrictEqual([seen.brandtest.search, seen.brandtest.links], ['missing', 'ok'], 'a test account is never indexed');

    // SSR-checklist-display-size (review of #1622): the resolution a place asks /avatar for is not the size it is drawn
    // at. The profile slot asks for what the page's <img> asks for, and its display sizes are the widths the page's own
    // CSS draws (112 px, 92 px on a phone), never the 160 px it asks for.
    {
        const rec = await usernames.lookup(db, 'openvibe', { profile: true });
        const page = renderPage(rec, INV);
        const prof = full.fields.find((x) => x.field === 'picture').shown.find((x) => x.slot === 'profile');
        const img = /<img class="pf-avatar" src="([^"]*)" alt="" width="(\d+)" height="(\d+)"/.exec(page);
        const wide = /\n\.pf-avatar\{width:(\d+)px;height:(\d+)px/.exec(page);
        const phone = /@media \(max-width:(\d+)px\)\{[^\n]*?\.pf-avatar\{width:(\d+)px;height:(\d+)px\}/.exec(page);
        assert.ok(img && wide && phone, 'the page draws its picture with a set width, and a smaller one on a phone');
        assert.strictEqual(prof.request_px, Number(new URL(unesc(img[1])).searchParams.get('s')), 'asks /avatar for what the page asks for');
        assert.deepStrictEqual(prof.display.map((d) => d.px), [Number(wide[1]), Number(phone[2])], 'drawn at the page CSS widths');
        assert.deepStrictEqual([prof.request_px, ...prof.display.map((d) => d.px)], [160, 112, 92]);
        assert.deepStrictEqual([img[2], img[3], wide[2], phone[3]], [wide[1], wide[1], wide[1], phone[2]], 'square, and the <img> says the wide size');
        assert.ok(prof.display[1].on.includes(`${phone[1]} px`), 'the phone size names the page breakpoint');
        const chat = full.fields.find((x) => x.field === 'picture').shown.find((x) => x.slot === 'chat');
        assert.deepStrictEqual([chat.request_px, chat.display.map((d) => d.px)], [32, [32]]);
    }

    // A stretched picture (another shape than the approved mark), on an otherwise complete brand account: served and
    // resized, yet not complete, and the card says its real size beside the mark's.
    mediaAsks.length = 0;
    r = await get(appOf(readOnly, 'brandwide=brandwide,openvibe=OpenVibe,openvibers=OpenVibers'), '/b');
    const [wideP, markP] = r.body.profiles;
    const wideF = wideP.fields.find((x) => x.field === 'picture');
    assert.deepStrictEqual([wideP.state, wideF.state, wideF.stored, wideF.approved], ['partial', 'partial', { width: 1024, height: 512, type: 'png' }, { name: 'network-512.png', width: 512, height: 512 }]);
    assert.match(wideF.say, /1024 × 512 px, not the shape of the approved mark/);
    assert.ok(wideP.fields.filter((x) => x.field !== 'picture').every((x) => x.state === 'ok'), 'only the picture holds it back');
    assert.deepStrictEqual([markP.state, markP.fields.find((x) => x.field === 'picture').stored], ['complete', { width: 512, height: 512, type: 'png' }]);
    assert.deepStrictEqual(mediaAsks.sort(), [MEDIA_PIC, WIDE_PIC], 'the stored originals only, once each; a picture off Media is never fetched');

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
    // Response order: two opens of the Checklist tab whose replies land oldest last; the newest stays on screen, in
    // both panels, and an older failure does not replace it either.
    const { parseHTML } = require('linkedom');
    const vm = require('vm');
    const { document } = parseHTML('<!doctype html><html><body><div id="checklist-content"></div><div id="brand-profiles-content"></div></body></html>');
    const pending = [];
    const api = (url) => new Promise((resolve, reject) => pending.push({ url, resolve, reject }));
    const ctx = { document, api, console, esc: (v) => String(v), showTab: () => {} };
    vm.createContext(ctx);
    vm.runInContext(ui + '\nthis.loadOperatorChecklist = loadOperatorChecklist; this.loadBrandProfiles = loadBrandProfiles;', ctx);
    const area = (word) => ({ areas: [{ area: word, items: [] }] });
    const brandOf = (handle) => ({ enabled: true, checked_at: '2026-12-22T10:00:00Z', profiles: [{ handle, state: 'complete', expected_name: handle, profile_url: `https://openvibe.network/@${handle}`, fields: [] }] });
    const flush = () => new Promise((ok) => setImmediate(ok));
    for (const oldFails of [false, true]) {
        pending.length = 0;
        const runs = [ctx.loadOperatorChecklist(), ctx.loadBrandProfiles(), ctx.loadOperatorChecklist(), ctx.loadBrandProfiles()];
        const [oldList, oldBrand, newList, newBrand] = pending;
        newList.resolve(area('Newer'));
        newBrand.resolve(brandOf('newer'));
        await flush();
        if (oldFails) { oldList.reject(new Error('old')); oldBrand.reject(new Error('old')); }
        else { oldList.resolve(area('Older')); oldBrand.resolve(brandOf('older')); }
        await Promise.all(runs);
        const list = document.getElementById('checklist-content').textContent;
        const brandText = document.getElementById('brand-profiles-content').textContent;
        assert.ok(list.includes('Newer') && !list.includes('Older') && !list.includes('Could not load'), `the newest checklist reply stays (older ${oldFails ? 'failed' : 'answered'} late): ${list}`);
        assert.ok(brandText.includes('@newer') && !brandText.includes('@older') && !brandText.includes('Could not load'), `the newest brand reply stays (older ${oldFails ? 'failed' : 'answered'} late): ${brandText}`);
    }
    // The admin card draws the picture at each display size, from the address that asks for the larger resolution,
    // and its caption tells the two apart: no picture is drawn or labelled at 160 px.
    pending.length = 0;
    const drawn = ctx.loadBrandProfiles();
    pending[0].resolve({ enabled: true, checked_at: '2026-12-22T10:00:00Z', profiles: [full] });
    await drawn;
    const box = document.getElementById('brand-profiles-content');
    const imgs = [...box.querySelectorAll('.brand-pics img')];
    assert.deepStrictEqual(imgs.map((i) => [i.getAttribute('width'), i.getAttribute('height'), i.getAttribute('src')]), [
        ['112', '112', `https://openvibe.network/avatar/u/${S1}?s=160`], ['92', '92', `https://openvibe.network/avatar/u/${S1}?s=160`],
        ['32', '32', `https://openvibe.network/avatar/u/${S1}?s=32`]]);
    const caps = [...box.querySelectorAll('.brand-pics figcaption')].map((x) => x.textContent);
    assert.deepStrictEqual(caps, ['profile · shown at 112 px, wider than 560 px · asks for 160 px',
        'profile · shown at 92 px, 560 px wide or less · asks for 160 px', 'chat · shown at 32 px, every screen · asks for 32 px']);
    assert.ok(imgs.every((i) => !/160/.test(i.getAttribute('alt'))), 'no picture is labelled with the requested resolution as its size');
    assert.ok(box.textContent.includes('Stored 512 × 512 px · approved mark 512 × 512 px'), 'the card says the file size beside the mark');
    pending.length = 0;
    const drawnWide = ctx.loadBrandProfiles();
    pending[0].resolve({ enabled: true, checked_at: '2026-12-22T10:00:00Z', profiles: [wideP] });
    await drawnWide;
    assert.ok(box.textContent.includes('Stored 1024 × 512 px · approved mark 512 × 512 px') && box.textContent.includes('Not complete'));
    console.log('brand-profiles: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
