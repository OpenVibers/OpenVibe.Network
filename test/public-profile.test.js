'use strict';
process.env.NETWORK_USERNAME_ENABLED = '1'; // disposable expiry behavior fixture
// Public profiles (server/profile/public.js, plan T21 step 3): openvibe.network/@<username> and
// GET /api/v1/profiles/:username, with the items from a stand-in OpenVibe.Inventory read with the Network's own
// service token. A public profile shows the picture, name, escaped bio, member since, what the person wears and their
// items by kind; a hidden one only the name and picture (noindex); an anonymous or deleted account is a 404; an old
// reserved username answers 302 + no-store; Inventory down still answers the profile; a second view within a minute reads nothing again.
//   node test/public-profile.test.js
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createPublicProfiles, monthOf, PUBLIC_PLACE_TIMEOUT_MS, PUBLIC_PLACE_TTL_MS } = require('../server/profile/public');
const publicCors = require('../server/public-cors');

const A = 'usr_01JZ0000000000000000000AAA';
const KINDS = [
    { id: 'live.name_effect', name: 'Name effect' }, { id: 'live.hat', name: 'Hat' }, { id: 'live.particle', name: 'Particle' }, { id: 'network.badge', name: 'Badge' },
];
const DEFS = {
    itd_01JZ00000000000000000001R1: { id: 'itd_01JZ00000000000000000001R1', kind: 'live.hat', name: 'Royal Crown', rarity: 'legendary', art: { emoji: '👑' } },
    itd_01JZ00000000000000000001R2: { id: 'itd_01JZ00000000000000000001R2', kind: 'live.name_effect', name: 'Rainbow', rarity: 'epic', art: { emoji: '🌈', token: 'name-fx-rainbow' } },
    itd_01JZ00000000000000000001B1: { id: 'itd_01JZ00000000000000000001B1', kind: 'network.badge', name: 'OG Viewer', rarity: 'uncommon', art: { media_id: 'med_01JZ00000000000000000000B1' } },
    itd_01JZ00000000000000000001R3: { id: 'itd_01JZ00000000000000000001R3', kind: 'live.particle', name: 'Sparkles <b>', rarity: 'common', art: { emoji: '✨' } },
};
const INSTANCES = [
    { id: 'inv_01JZ0000000000000000000001', definition_id: 'itd_01JZ00000000000000000001R1', state: 'owned', acquired_at: '2026-10-02T00:00:00Z' },
    { id: 'inv_01JZ0000000000000000000002', definition_id: 'itd_01JZ00000000000000000001R2', state: 'owned', acquired_at: '2026-10-03T00:00:00Z' },
    { id: 'inv_01JZ0000000000000000000003', definition_id: 'itd_01JZ00000000000000000001R3', state: 'owned', acquired_at: '2026-10-04T00:00:00Z' },
    { id: 'inv_01JZ0000000000000000000004', definition_id: 'itd_01JZ00000000000000000001B1', state: 'owned', acquired_at: '2026-10-05T00:00:00Z' },
];

(async () => {
    assert.strictEqual(monthOf('2026-10-01 10:00:00'), 'October 2026');
    assert.strictEqual(monthOf('bad'), null);
    for (const p of ['/api/v1/profiles/Ana', '/api/v1/profiles/some_one_42']) assert.ok(publicCors.isPublicDiscoveryPath(p), `${p} is readable from any origin`);
    for (const p of ['/api/v1/profiles', '/api/v1/profiles/', '/api/v1/profiles/a/b', '/api/v1/profiles/a.b', '/api/v1/profiles/%2e%2e']) assert.ok(!publicCors.isPublicDiscoveryPath(p), `${p} is not`);

    // The route is mounted before the 404 page, and the column comes from a migration.
    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.ok(index.indexOf("app.get('/@:username'") > 0 && index.indexOf("app.get('/@:username'") < index.indexOf("require('./not-found').notFound"), '/@:username answers before the 404 page');
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0022_public_profiles.sql'), 'utf8'), /^-- phase: expand$/m);

    const db = getDb();
    await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
    await require('../server/identity/username-policy').initializeActivation(db);
    await db.prepare(`INSERT INTO users (username, password_hash, display_name, bio, profile_color, created_at, subject_id, profile_public, is_anon, deleted_at) VALUES
        ('Ana', 'x', 'Ana', 'I stream <script>alert(1)</script> & paint', '#ff0066', '2026-10-01 10:00:00', '${A}', 1, 0, NULL),
        ('hidden', 'x', 'Hidden', 'secret bio', '#00ff00', '2026-09-01 10:00:00', 'usr_01JZ0000000000000000000BBB', 0, 0, NULL),
        ('ghost', 'x', 'Ghost', '', NULL, '2026-09-01 10:00:00', NULL, 1, 1, NULL),
        ('gone', 'x', 'Gone', '', NULL, '2026-09-01 10:00:00', NULL, 1, 0, '2026-10-05 00:00:00')`).run();
    const ana = await db.prepare("SELECT id FROM users WHERE username = 'Ana'").get();
    await db.prepare("UPDATE users SET public_page_bio = ?, public_page_links = ? WHERE id = ?").run('Hello there', JSON.stringify([{ label: 'My site', url: 'https://example.com/' }]), ana.id);
    await db.prepare("INSERT INTO username_registry (canonical, user_id, state, reserved_at, expires_at) VALUES ('oldana', ?, 'reserved', ?, ?)").run(ana.id, Date.now() - 10000, Date.now() + 86400000);
    assert.strictEqual(Number((await db.prepare("SELECT profile_public FROM users WHERE username = 'Ana'").get()).profile_public), 1);

    // A stand-in OpenVibe.Inventory.
    const calls = [];
    let down = false;
    // More owners for the collection checks (12-21 review): subject → { pages: [[instance…]…], definitions, slots }.
    const owners = new Map();
    const inv = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        calls.push({ path: u.pathname, auth: req.headers.authorization || '' });
        const json = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (down) return json(503, { code: 'down' });
        if (u.pathname === `/api/streams/channel/by-subject/${A}`) return json(200, {
            channel: { subject_id: A, username: 'ana', display_name: 'Ana' }, streams: [{ id: 9, is_live: 1 }],
            vods: [{ id: 'vod_public', watch_id: 'tdLVs5wad4A', title: 'First video', visibility: 'public', created_at: '2026-11-07T20:15:00Z' },
                { id: 'vod_private', title: 'Private video', visibility: 'private' }],
        });
        if (u.pathname === '/api/pastes/by-user/ana') return json(200, { subject_id: A, pastes: [
            { subject_id: A, slug: 'avatar-shot', title: 'Avatar upload', type: 'screenshot', visibility: 'public' },
            { subject_id: A, slug: 'first-paste', title: 'A public note', visibility: 'public' },
            { subject_id: A, slug: 'hidden-paste', title: 'Hidden note', visibility: 'unlisted' },
            { subject_id: 'usr_01JZ0000000000000000000BBB', slug: 'other-paste', title: 'Wrong account', visibility: 'public' },
            { slug: 'no-owner', title: 'Unverified', visibility: 'public' },
        ] });
        if (u.pathname === `/api/v1/people/${A}/spaces`) return json(200, { spaces: [
            { name: 'Ana Site', slug: 'ana-site' }, { name: 'Bad slug', slug: '../elsewhere' },
        ] });
        // Space's public read of the person's live websites (plan §AD.10 step 6); a malformed one is dropped.
        if (u.pathname === `/api/v1/people/${A}/sites`) return json(200, { sites: [{ name: 'ana-recipes', hostname: 'ana-recipes.openvibe.website', url: 'https://ana-recipes.openvibe.website/', updated_at: '2026-11-15T15:00:00Z' }, { name: 'Bad Name', hostname: 'x', url: 'javascript:alert(1)' }] });
        if (u.pathname === '/api/v1/kinds') return json(200, { kinds: KINDS });
        if (u.pathname === `/api/v1/people/${A}/equipped`) return json(200, { subject: A, slots: { 'live.hat:hat': { instance_id: INSTANCES[0].id, definition_id: INSTANCES[0].definition_id }, 'live.name_effect:name_effect': { instance_id: INSTANCES[1].id, definition_id: INSTANCES[1].definition_id, token: 'name-fx-rainbow' }, 'network.badge:badge': { instance_id: INSTANCES[3].id, definition_id: INSTANCES[3].definition_id, media_id: 'med_01JZ00000000000000000000B1' } } });
        if (u.pathname === `/api/v1/people/${A}/items`) return json(200, { subject: A, instances: INSTANCES, definitions: DEFS, next_cursor: null });
        const owner = /^\/api\/v1\/people\/(usr_[0-9A-Z]{26})\/(equipped|items)$/.exec(u.pathname);
        if (owner && owners.has(owner[1])) {
            const o = owners.get(owner[1]);
            if (owner[2] === 'equipped') return json(200, { subject: owner[1], slots: o.slots });
            const at = Number(u.searchParams.get('cursor') || 0);
            return json(200, { subject: owner[1], instances: o.pages[at] || [], definitions: o.definitions, next_cursor: at + 1 < o.pages.length ? String(at + 1) : null });
        }
        if (u.pathname === `/api/v1/people/${A}/achievements`) return json(200, { subject: A, total: 3, titles: [{ title: 'salvage-rush', name: 'Salvage <Rush>', achievements: [{ id: 'big-haul', name: 'Big Haul', description: 'Bring back 50 parts', unlocked_at: '2026-10-20T10:00:00Z' }, { id: 'first-haul', name: 'First Haul', description: '', unlocked_at: '2026-10-19T10:00:00Z' }] }, { title: 'vibe-heroes', name: 'Vibe Heroes', achievements: [{ id: 'hello', name: 'Hello', unlocked_at: '2026-10-01T10:00:00Z' }] }] });
        if (u.pathname === `/api/v1/profiles/${A}/badges`) return json(200, { subject: A, badges: [{ id: 'first-follow', name: 'First Follow', awarded_at: '2026-10-02T10:00:00Z', site: 'openvibe.network', icon: 'heart' }, { id: 'thread-starter', name: 'Thread <Starter>', awarded_at: '2026-10-05T10:00:00Z' }] });
        return json(404, { code: 'inventory.unknown_subject' });
    });
    await new Promise((r) => inv.listen(0, '127.0.0.1', r));
    // A fixed clock in the next year: a Lately card's date says its year (it is not this year's).
    let clock = Date.parse('2027-01-05T12:00:00Z');
    const selfToken = (aud, caps) => `tok:${aud}:${caps.join(',')}`;
    const fakeService = `http://127.0.0.1:${inv.address().port}`;
    // 12-12 ("interconnect … everything better"): what Ana did lately on every site, from Network's own feed.
    const feedRow = (source, id, kind, title, url, site, extra = {}) => db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name, actor_subject, visibility, picture_url, occurred_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(source, extra.type || kind, id, kind, title, url, site, extra.siteName || site, extra.subject || A, extra.visibility || 'public', extra.picture || null, extra.at || '2026-12-10T12:00:00Z');
    await feedRow('deals', 'd1', 'deal', 'Trail boots at <half> price', 'https://openvibe.deals/d/boots', 'deals', { siteName: 'Deals', picture: 'https://m.media-amazon.com/images/I/boots.jpg', at: '2026-12-11T09:00:00Z' });
    await feedRow('community', 'p1', 'post', 'My first build log', 'https://openvibe.community/p/build-log', 'community', { siteName: 'Community', at: '2026-12-10T08:00:00Z' });
    await feedRow('community', 'p2', 'post', 'Only for followers', 'https://openvibe.community/p/followers', 'community', { visibility: 'followers', at: '2026-12-11T10:00:00Z' });
    await feedRow('network', 'av1', 'pic', 'Ana has a new profile picture', 'https://openvibe.network/@ana', 'network', { type: 'avatar', at: '2026-12-11T11:00:00Z' });
    await feedRow('deals', 'd2', 'deal', 'The same boots again', 'https://openvibe.deals/d/boots', 'deals', { type: 'offer2', at: '2026-12-09T09:00:00Z' });
    await feedRow('community', 'x1', 'post', 'Someone else', 'https://openvibe.community/p/other', 'community', { subject: 'usr_01JZ0000000000000000000BBB' });
    const pictures = { addressOf: (u) => `https://openvibe.network/api/v1/feed/picture?u=${encodeURIComponent(u)}&s=sig` };
    const profiles = createPublicProfiles({ db, selfToken, pictures, inventoryUrl: fakeService, questUrl: fakeService, playUrl: fakeService, liveUrl: fakeService, communityUrl: fakeService, spaceUrl: fakeService, now: () => clock, log: { warn() {} } });

    const app = express();
    app.get('/@:username', profiles.pageHandler);
    app.get('/u/:subject_id', profiles.subjectHandler);
    app.use(require('../server/seo/routes').createSeoRoutes({ db }));
    app.get('/api/v1/people/@:handle/page', profiles.pageApi);
    app.use('/api/v1/profiles', profiles.api);
    app.use((req, res) => res.status(404).send('not found'));
    const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const b = `http://127.0.0.1:${srv.address().port}`;
    const get = async (p, headers = {}) => { const r = await fetch(b + p, { redirect: 'manual', headers }); return { status: r.status, headers: r.headers, text: await r.text() }; };

    try {
        // A public profile.
        let r = await get('/@ana');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes(`<meta name="ov-open-view" content="{&quot;service&quot;:&quot;network&quot;,&quot;kind&quot;:&quot;profile&quot;,&quot;id&quot;:&quot;${A}&quot;,&quot;site&quot;:&quot;network&quot;}">`), 'the profile opens a network:profile view with its stable subject key');
        assert.ok(r.text.includes('<script src="/shared/ov-views.js" defer></script>') && r.text.includes('window.OpenVibeViews.open(ref)'), 'the shared views client opens the page view');
        assert.ok(r.text.includes("!(navigator.globalPrivacyControl===true||navigator.doNotTrack==='1')"), 'the page checks the browser DNT/GPC preference before starting the view');
        for (const [header, value] of [['DNT', '1'], ['Sec-GPC', '1']]) {
            const optedOut = await get('/@ana', { [header]: value });
            assert.strictEqual(optedOut.status, 200);
            assert.ok(!optedOut.text.includes('ov-open-view') && !optedOut.text.includes('/shared/ov-views.js') && !optedOut.text.includes('OpenVibeViews.open'), `${header}: ${value} renders no view ref, client or open call`);
        }
        assert.ok(r.text.includes('<h1><img class="pf-name-badge" src="https://openvibe.media/o/med_01JZ00000000000000000000B1?w=96&amp;fmt=webp" alt="" title="OG Viewer" width="32" height="32"><span class="ov-fx name-fx-rainbow" title="Rainbow" data-ov-subject="' + A + '">Ana</span></h1>') && r.text.includes('@ana'), 'her community badge, then her name in its effect');
        // 12-15 (the owner: "Broken icons"): item pictures are Media's WebP, never the stored SVG (120 name xmlns twice).
        assert.ok(r.text.includes('src="https://openvibe.media/o/med_01JZ00000000000000000000B1?w=160&amp;fmt=webp"'), 'an item\'s picture is Media\'s WebP');
        assert.ok(!/openvibe\.media\/o\/med_[0-9A-Z]{26}"/.test(r.text), 'no picture asks for a drawing\'s own SVG');
        assert.ok(r.text.includes('<link rel="stylesheet" href="/shared/items.css">'), 'with the shared effects stylesheet');
        {
            const at = r.text.indexOf('<h2 id="pf-recent">Lately on OpenVibe</h2>');
            assert.ok(at > 0, 'Lately on OpenVibe');
            const section = r.text.slice(at, r.text.indexOf('</section>', at));
            // A counted card's line is its words and then its view count (profile-view-counts.test.js).
            const titles = [...section.matchAll(/<strong>([^<]*)<\/strong><span(?: class="pf-meta"><span class="pf-meta-t")?>([^<]*)<\/span>(?:<span class="pf-meta-w">&#160;·&#160;([^<]*)<\/span>)?/g)].map((m) => `${m[1]} | ${[m[2], m[3]].filter(Boolean).join(' · ')}`);
            assert.deepStrictEqual(titles, ['Trail boots at &lt;half&gt; price | Deal · Deals · Dec 11, 2026', 'My first build log | Post · Community · Dec 10, 2026'],
                'newest first, any site, once per address; never followers-only, never a new profile picture, never someone else\'s');
            assert.ok(section.includes('src="https://openvibe.network/api/v1/feed/picture?u=https%3A%2F%2Fm.media-amazon.com%2Fimages%2FI%2Fboots.jpg&amp;s=sig"'), 'a shop\'s picture through the feed\'s own address');
        }
        assert.ok(/<span class="pf-hat" title="Royal Crown" aria-hidden="true">👑<\/span>/.test(r.text), 'her hat sits on her picture');
        assert.ok(!r.text.includes('<script>alert(1)</script>') && r.text.includes('Hello there'), 'the saved public-page bio is shown as text');
        assert.ok(r.text.includes('href="https://example.com/"'), 'HTTPS public links render');
        assert.ok(r.text.includes('aria-labelledby="pf-places"') && r.text.includes('Live now') && r.text.includes('First video') && r.text.includes('Video · Nov 7, 2026') && r.text.includes('A public note') && r.text.includes('Ana Site'));
        assert.ok(r.text.includes('href="https://ana-recipes.openvibe.website/"') && r.text.includes('Website · ana-recipes.openvibe.website'), 'her website is on her page');
        assert.ok(!r.text.includes('javascript:alert'), 'a malformed site is never drawn');
        assert.ok(/<a href="https:\/\/openvibe\.live\/u\/usr_01JZ0000000000000000000AAA"><span class="pf-place-i pf-place-i--live"[^>]*>[\s\S]*?<strong>@ana<\/strong>/.test(r.text), 'her Live channel is named by its @handle, as its address is, with the mark of what it is');
        assert.ok(/class="pf-place pf-place--video"/.test(r.text) && /<span class="pf-place-i pf-place-i--site"/.test(r.text) && /Community paste/.test(r.text), 'each card says what kind of thing it is');
        assert.ok(!r.text.includes('Private video') && !r.text.includes('Hidden note') && !r.text.includes('Hidden Site'), 'private or unlisted places are omitted');
        assert.ok(r.text.includes('Sparkles &lt;b&gt;') && !r.text.includes('Sparkles <b>'), 'item names are escaped');
        assert.ok(r.text.includes('id="pf-wearing"') && /pf-worn r-legendary[\s\S]*Royal Crown/.test(r.text), 'the crown is in the showcase');
        assert.ok(r.text.includes('Member since') && r.text.includes('October 2026'));
        assert.ok(/<span class="pf-stat-k">Rarest<\/span><span class="pf-stat-v">Legendary<\/span>/.test(r.text));
        // A phone: the stats are two even columns, an odd last one across both (11-29: ragged tiles left a third of the row empty).
        assert.ok(/@media \(max-width:560px\)\{[^@]*\.pf-stats\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}[^@]*\.pf-stats li:last-child:nth-child\(odd\)\{grid-column:1\/-1\}/.test(r.text), 'two even columns on a phone');
        assert.ok(r.text.includes('<span class="pf-count">4</span>'), 'four items');
        assert.ok(r.text.includes('"@type":"ProfilePage"') && r.text.includes('<link rel="canonical" href="https://openvibe.network/@ana">'), 'profiles live on openvibe.network');
        assert.ok(r.text.includes('--pf-color:#ff0066'));
        assert.ok(r.text.includes('https://openvibe.my/inventory/itd_01JZ00000000000000000001R1'), 'items link to their Inventory page');
        assert.ok(!/name="robots" content="noindex"/.test(r.text));
        r = await get('/@Ana');
        assert.deepStrictEqual([r.status, r.headers.get('location')], [302, '/@ana'], 'case variants redirect to the canonical handle');
        r = await get('/@ana');
        assert.ok(calls.filter((c) => c.path === '/api/v1/kinds' || c.path === `/api/v1/people/${A}/equipped` || c.path === `/api/v1/people/${A}/items`).every((c) => c.auth === 'Bearer tok:openvibe.inventory:inventory.item.read'), 'Network\'s own token for Inventory');
        assert.strictEqual(calls.find((c) => c.path.endsWith('/achievements')).auth, '', 'Play\'s read is public: no token');
        assert.ok(r.text.includes('id="pf-games"') && r.text.includes('Salvage &lt;Rush&gt;') && !r.text.includes('Salvage <Rush>'), 'games, escaped');
        assert.ok(/pf-game-n">2 achievements<[\s\S]*Big Haul[\s\S]*First Haul[\s\S]*Vibe Heroes[\s\S]*1 achievement</.test(r.text), 'each game with its achievements, newest first');
        assert.ok(r.text.includes('href="https://openvibe.games/achievements#game-salvage-rush"'), 'a game links to its row on OpenVibe.Games');
        assert.ok(/<span class="pf-stat-k">Achievements<\/span><span class="pf-stat-v">3<\/span>/.test(r.text));
        assert.strictEqual(calls.find((c) => c.path.endsWith('/badges')).auth, 'Bearer tok:openvibe.quest:quest.badge.read', 'and for Quest');
        assert.ok(r.text.includes('id="pf-badges"') && /Thread &lt;Starter&gt;[\s\S]*First Follow/.test(r.text), 'badges, newest first, escaped');
        // A badge wears its own picture (Quest #174: what it was earned for) and names its site in its title; one with no
        // picture keeps the medal.
        const follow = r.text.slice(r.text.lastIndexOf('<li>', r.text.indexOf('<span>First Follow</span>')), r.text.indexOf('<span>First Follow</span>'));
        assert.ok(follow.includes('class="pf-badge-ic is-glyph"') && follow.includes('<svg') && follow.includes('an OpenVibe.Network quest'), 'First Follow shows its heart and its site');
        const thread = r.text.slice(r.text.lastIndexOf('<li>', r.text.indexOf('Thread &lt;Starter&gt;')), r.text.indexOf('Thread &lt;Starter&gt;'));
        assert.ok(thread.includes('🏅') && !thread.includes('is-glyph'), 'a badge with no picture keeps the medal');
        // The worn badge's image rule (.85em square) once shared the chips' class and squeezed every chip into it.
        const css = (sel) => (r.text.match(new RegExp(`\\n${sel.replace('.', '\\.')}\\{([^}]*)\\}`)) || [])[1] || '';
        assert.ok(/padding:7px 14px/.test(css('.pf-badge')) && !/width/.test(css('.pf-badge')), 'a badge chip sizes to its name');
        assert.ok(/width:\.85em/.test(css('.pf-name-badge')), 'the badge image beside the name has its own rule');
        assert.ok(/@media \(max-width:560px\)\{[^\n]*\.pf-badge small\{display:none\}/.test(r.text), 'on phones a chip drops its month (still in its title), so two fit a row');
        assert.ok(/<span class="pf-stat-k">Badges<\/span><span class="pf-stat-v">2<\/span>/.test(r.text));

        // Place reads time out quickly and stay cached for five minutes across page and API reads.
        assert.strictEqual(PUBLIC_PLACE_TIMEOUT_MS, 2000);
        assert.strictEqual(PUBLIC_PLACE_TTL_MS, 300_000);
        const placeCalls = calls.filter((c) => c.path.startsWith('/api/streams/channel/') || c.path === '/api/pastes/by-user/ana' || c.path === `/api/v1/people/${A}/spaces` || c.path === `/api/v1/people/${A}/sites`);
        assert.deepStrictEqual(placeCalls.map((c) => c.path).sort(), ['/api/pastes/by-user/ana', `/api/streams/channel/by-subject/${A}`, `/api/v1/people/${A}/spaces`, `/api/v1/people/${A}/sites`].sort());
        // HTML may refresh after 60 seconds; place data stays cached.
        const n = calls.length;
        await get('/@ana');
        assert.strictEqual(calls.length, n, 'a second view within 60 s is cache');

        // The JSON every site reads.
        r = await get('/api/v1/profiles/Ana');
        assert.strictEqual(r.status, 200);
        const p = JSON.parse(r.text).profile;
        assert.deepStrictEqual([p.username, p.private, p.color, p.member_since, p.items.count, p.showcase.map((s) => s.name)], ['ana', false, '#ff0066', '2026-10-01', 4, ['Rainbow', 'Royal Crown', 'OG Viewer']]);
        assert.strictEqual(p.avatar_url, `https://openvibe.network/avatar/u/${A}?s=160`);
        assert.strictEqual(p.inventory_url, `https://openvibe.my/inventory/u/${A}`);
        assert.strictEqual(p.subject, A, 'a public profile names its subject, so the name wears its effect (§Z.3)');
        assert.deepStrictEqual(p.collection.map((c) => c.name), ['Royal Crown', 'Rainbow', 'Sparkles <b>', 'OG Viewer'], 'collection carries every owned item, worn or not (12-20)');
        assert.strictEqual(p.collection.find((c) => c.name.startsWith('Sparkles')).kind, 'live.particle', 'the unequipped decor is in the collection');
        assert.ok(!p.showcase.some((s) => s.name.startsWith('Sparkles')), 'showcase stays equipped-only');
        assert.deepStrictEqual(p.collection.map((c) => c.instance_id), INSTANCES.map((i) => i.id), 'each collection entry is its own instance, in Inventory\'s order');
        assert.deepStrictEqual(p.showcase.map((s) => s.instance_id), [INSTANCES[1].id, INSTANCES[0].id, INSTANCES[3].id], 'each worn entry is the equipped instance');
        for (const s of p.showcase) {
            const c = p.collection.find((x) => x.instance_id === s.instance_id);
            assert.ok(c && c.definition_id === s.definition_id && c.name === s.name, `worn ${s.name} is the same instance in the collection, so readers dedupe exactly`);
        }
        assert.deepStrictEqual(p.items.by_kind.map((k) => k.kind).sort(), ['live.hat', 'live.name_effect', 'live.particle', 'network.badge']);
        assert.deepStrictEqual(p.badges.map((b) => b.id), ['thread-starter', 'first-follow']);
        assert.deepStrictEqual([p.achievements.total, p.achievements.games.map((g) => [g.title, g.count])], [3, [['salvage-rush', 2], ['vibe-heroes', 1]]], 'achievements in the JSON every site reads');
        r = await get('/api/v1/people/@ana/page');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(JSON.parse(r.text).person.links, [{ label: 'My site', url: 'https://example.com/' }]);
        assert.strictEqual(JSON.parse(r.text).person.bio, 'Hello there');
        assert.strictEqual(JSON.parse(r.text).person.profile_url, 'https://openvibe.network/@ana');
        assert.strictEqual(JSON.parse(r.text).person.places.live.is_live, true);
        assert.deepStrictEqual(JSON.parse(r.text).person.places.videos.map((v) => v.title), ['First video']);
        assert.deepStrictEqual(JSON.parse(r.text).person.places.videos.map((v) => v.url), ['https://openvibe.video/watch?v=tdLVs5wad4A'], 'a video links to its watch page');
        assert.deepStrictEqual(JSON.parse(r.text).person.places.community.map((v) => v.title), ['A public note'], 'an avatar upload screenshot is not a shared paste');
        assert.deepStrictEqual(JSON.parse(r.text).person.places.spaces.map((v) => v.title), ['Ana Site']);
        assert.deepStrictEqual(JSON.parse(r.text).person.places.sites, [{ name: 'ana-recipes', hostname: 'ana-recipes.openvibe.website', url: 'https://ana-recipes.openvibe.website/' }], 'her live website, and nothing malformed');
        const person = JSON.parse(r.text).person;
        r = await get('/api/v1/people/@Ana/page');
        assert.deepStrictEqual([r.status, r.headers.get('location')], [307, '/api/v1/people/@ana/page']);
        // openvibe.my is the person's own hub; a profile address there moves to openvibe.network (the owner, 11-08).
        // fetch cannot set Host, so this one request goes out raw.
        const onMy = await new Promise((resolve, reject) => {
            const u = new URL(b);
            require('http').get({ host: u.hostname, port: u.port, path: '/@ana', headers: { Host: 'openvibe.my' } }, (res) => { res.resume(); resolve({ status: res.statusCode, location: res.headers.location }); }).on('error', reject);
        });
        assert.deepStrictEqual([onMy.status, onMy.location], [302, 'https://openvibe.network/@ana']);
        assert.strictEqual(person.username, 'ana');
        assert.strictEqual(person.subject, A);
        assert.strictEqual(person.identity_version, 1);

        // A hidden profile: name and picture, nothing else, not indexed. It still counts its own view.
        r = await get('/@hidden');
        assert.strictEqual(r.status, 200);
        assert.ok(!r.text.includes('ov-open-view') && !r.text.includes('ov-views.js') && !r.text.includes('usr_01JZ0000000000000000000BBB'), 'a hidden profile leaks no private subject and sends no view beacon');
        assert.ok(r.text.includes('This profile is private.') && r.text.includes('name="robots" content="noindex"'));
        assert.ok(!r.text.includes('secret bio') && !r.text.includes('Member since') && !r.text.includes('class="pf-grid"'));
        assert.ok(r.text.includes('<h1>Hidden</h1>') && !r.text.includes('class="pf-hat"') && !r.text.includes('/shared/items.css'), 'a hidden profile wears nothing');
        r = await get('/api/v1/profiles/hidden');
        assert.deepStrictEqual(JSON.parse(r.text).profile, { username: 'hidden', display_name: 'Hidden', avatar_url: 'https://openvibe.network/avatar/hidden?s=160', profile_url: 'https://openvibe.network/@hidden', private: true, level: { xp: 0, level: 1, into: 0, span: 100, next_at: 100 } });

        // No profile: anonymous, deleted, unknown — and no view ref on a 404.
        for (const name of ['ghost', 'gone', 'nobody', 'x']) {
            const missing = await get(`/@${name}`);
            assert.strictEqual(missing.status, 404, `/@${name}`);
            assert.ok(!missing.text.includes('ov-open-view'), `/@${name}: a 404 carries no view ref`);
            assert.strictEqual((await get(`/api/v1/profiles/${name}`)).status, 404, `api ${name}`);
        }
        // A case variant, old name and durable link all move directly to the latest canonical URL.
        for (const path of ['/@oldana', '/@OLDANA', '/@ANA', '/u/' + A]) {
            r = await get(path + '?tab=videos&utm_source=tests&return=https://example.org&code=secret');
            assert.deepStrictEqual([r.status, r.headers.get('location'), r.headers.get('cache-control')],
                [302, '/@ana?tab=videos&utm_source=tests', 'no-store']);
        }
        assert.strictEqual((await get('/u/usr_01JZ0000000000000000000BBB')).status, 404, 'private subject is not published');
        assert.strictEqual((await get('/u/bad')).status, 404);
        r = await get('/api/v1/profiles/oldana');
        assert.deepStrictEqual([r.status, r.headers.get('location'), r.headers.get('cache-control')], [307, '/api/v1/profiles/ana', 'no-store']);
        assert.strictEqual(JSON.parse(r.text).moved_to, 'ana');
        r = await get('/sitemap.xml');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('https://openvibe.network/@ana</loc>') && !r.text.includes('oldana') && !r.text.includes('hidden'));
        await db.prepare("UPDATE username_registry SET suppress_redirect = true WHERE canonical = 'oldana'").run();
        assert.strictEqual((await get('/@oldana')).status, 404, 'suppression bypasses a warm redirect');
        await db.prepare("UPDATE username_registry SET suppress_redirect = false, expires_at = ? WHERE canonical = 'oldana'").run(Date.now() - 1);
        assert.strictEqual((await get('/@oldana')).status, 404, 'expired before any cleanup');
        const replacement = 'usr_01JZ0000000000000000000CCC';
        await db.tx(async t => {
            await require('../server/identity/username-policy').setReuse(t);
            await t.prepare("INSERT INTO users(username, display_name, password_hash, subject_id) VALUES ('oldana', 'OldAna', 'x', ?)").run(replacement);
        });
        r = await get('/api/v1/profiles/oldana');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(JSON.parse(r.text).profile.subject, replacement, 'the newly claimed spelling is no longer an alias');
        assert.strictEqual((await get('/u/' + A)).headers.get('location'), '/@ana', 'a durable profile link still targets the original account');

        // The collection other sites merge under the worn showcase (12-21 review): distinct copies of one design stay
        // distinct and the worn copy keeps its own id; at most the first 24 in Inventory's order; totals stay whole.
        {
            const sub = (tag) => `usr_01JZ0000000000000000000${tag}`;
            const inst = (tag, n, def) => ({ id: `inv_01JZ00000000000000000${tag}${String(n).padStart(3, '0')}`, definition_id: def, state: 'owned', acquired_at: '2026-11-01T00:00:00Z' });
            const crown = 'itd_01JZ00000000000000000001R1';
            owners.set(sub('CP1'), {
                pages: [[inst('CP', 1, crown), inst('CP', 2, crown), inst('CP', 3, crown)]],
                definitions: { [crown]: DEFS[crown] },
                slots: { 'live.hat:hat': { instance_id: inst('CP', 2, crown).id, definition_id: crown } },
            });
            const rows = [['copies', sub('CP1')], ['owns0', sub('E00')]];
            const capKinds = ['live.hat', 'live.particle', 'network.badge'];
            for (const n of [23, 24, 25]) {
                const definitions = {};
                const list = [];
                for (let k = 1; k <= n; k++) {
                    const id = `itd_01JZ00000000000000000C${n}${String(k).padStart(2, '0')}`;
                    definitions[id] = { id, kind: capKinds[k % 3], name: `Item ${String(n - k).padStart(2, '0')}`, rarity: 'common', art: { emoji: '🎁' } };
                    list.push(inst(`C${n}`, k, id));
                }
                // Two pages (20 + the rest), names counting down: the order is Inventory's, never re-sorted.
                owners.set(sub(`C${n}`), { pages: [list.slice(0, 20), list.slice(20)], definitions, slots: { 'live.hat:hat': { instance_id: list[n - 1].id, definition_id: list[n - 1].definition_id } }, list });
                rows.push([`owns${n}`, sub(`C${n}`)]);
            }
            owners.set(sub('E00'), { pages: [[]], definitions: {}, slots: {} });
            for (const [name, subject] of rows) {
                await db.prepare("INSERT INTO users (username, password_hash, display_name, created_at, subject_id, profile_public, is_anon) VALUES (?, 'x', ?, '2026-10-01 10:00:00', ?, 1, 0)").run(name, name, subject);
            }

            let c = JSON.parse((await get('/api/v1/profiles/copies')).text).profile;
            assert.deepStrictEqual(c.collection.map((x) => [x.instance_id, x.definition_id]), [1, 2, 3].map((k) => [inst('CP', k, crown).id, crown]), 'three copies of one design are three entries, each its own instance');
            assert.strictEqual(new Set(c.collection.map((x) => x.instance_id)).size, 3, 'no two copies share an id');
            assert.deepStrictEqual(c.showcase.map((x) => x.instance_id), [inst('CP', 2, crown).id], 'the worn copy is the equipped one, not merely the same design');
            assert.deepStrictEqual([c.items.count, c.items.more, c.items.by_kind], [3, false, [{ kind: 'live.hat', name: 'Hat', count: 3 }]]);

            for (const n of [23, 24, 25]) {
                const o = owners.get(sub(`C${n}`));
                const read = async () => JSON.parse((await get(`/api/v1/profiles/owns${n}`)).text).profile;
                const q = await read();
                const want = o.list.slice(0, 24).map((i) => i.id);
                assert.deepStrictEqual(q.collection.map((x) => x.instance_id), want, `${n} owned: the collection is the first ${Math.min(n, 24)} in Inventory's order`);
                assert.deepStrictEqual(q.collection.map((x) => x.definition_id), o.list.slice(0, 24).map((i) => i.definition_id));
                assert.strictEqual(q.collection.length, Math.min(n, 24), `${n} owned: capped at 24`);
                assert.strictEqual(q.items.count, n, `${n} owned: the total is every item, not the cap`);
                assert.strictEqual(q.items.more, false);
                assert.strictEqual(q.items.by_kind.reduce((t, k) => t + k.count, 0), n, `${n} owned: counts by kind cover every item`);
                assert.deepStrictEqual(Object.fromEntries(q.items.by_kind.map((k) => [k.kind, k.count])), Object.fromEntries(capKinds.map((kind) => [kind, o.list.filter((i) => o.definitions[i.definition_id].kind === kind).length])));
                const worn = q.showcase[0].instance_id;
                assert.strictEqual(worn, o.list[n - 1].id, `${n} owned: the last item is worn`);
                assert.strictEqual(q.collection.some((x) => x.instance_id === worn), n <= 24, `${n} owned: the worn item is in the collection only while it is within the first 24`);
                clock += 61_000;   // past the item cache: a fresh read keeps the same first 24
                assert.deepStrictEqual((await read()).collection.map((x) => x.instance_id), want, `${n} owned: the same 24 on the next read`);
            }
            assert.ok((await get('/@owns25')).text.includes('<span class="pf-count">25</span>'), 'the page counts every item');

            c = JSON.parse((await get('/api/v1/profiles/owns0')).text).profile;
            assert.deepStrictEqual([c.collection, c.showcase, c.items.count, c.items.by_kind, c.items.unavailable], [[], [], 0, [], false], 'an empty Inventory: an empty collection');
        }

        // Inventory down (and the cache expired): the profile still answers.
        down = true;
        clock += 61_000;
        r = await get('/@ana');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('The items could not be loaded just now'));
        r = await get('/api/v1/profiles/Ana');
        assert.strictEqual(JSON.parse(r.text).profile.items.unavailable, true);
        assert.deepStrictEqual([JSON.parse(r.text).profile.collection, JSON.parse(r.text).profile.showcase, JSON.parse(r.text).profile.items.count], [[], [], 0], 'Inventory down: no collection, never a stale or made-up one');
        r = await get('/api/v1/profiles/owns25');
        assert.deepStrictEqual([JSON.parse(r.text).profile.collection, JSON.parse(r.text).profile.items.unavailable], [[], true], 'and for a full inventory too');
        assert.strictEqual(JSON.parse(r.text).profile.badges_unavailable, true, 'Quest down too: said, not hidden');
        assert.strictEqual(JSON.parse(r.text).profile.achievements.unavailable, true, 'and Play');
        console.log('public profiles: all checks passed');
    } finally {
        srv.close();
        inv.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
