'use strict';
// Plan 196: a person pins one of their own public videos or clips as the featured item on their public page
// (users.public_page_featured, server/profile/featured.js). The account hub offers only their own public videos and
// clips from Network's feed (by subject), the PUT refuses anything else, and the page shows the pin first with its
// OpenVibe.Media picture from MediaHub's public read GET /api/v1/video/watchable. All of it is off while
// OV_PROFILE_FEATURED_VIDEO_URL (config.profile.featuredVideoUrl) is unset.
//   node --import ./test/helpers/pg-preload.mjs test/profile-featured.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const { getDb } = require('../server/db/database');
const { createPublicProfiles, publicPlacesHtml, renderPage } = require('../server/profile/public');
const featured = require('../server/profile/featured');

const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const VIDEO = 'https://openvibe.video/watch?v=tdLVs5wad4A';
const CLIP = 'https://openvibe.video/c/42';
const FOLLOWERS = 'https://openvibe.video/watch?v=followersAA';
const BOBS = 'https://openvibe.video/watch?v=bobsvideoAA';
const POST = 'https://openvibe.community/p/hello';
const PIC = 'https://openvibe.media/o/med_01JZ00000000000000000000V1';

(async () => {
    // Pure checks: an address is https without a user part; the read is on only with a plain base address.
    assert.strictEqual(featured.cleanUrl(VIDEO), VIDEO);
    for (const bad of ['', null, 'http://openvibe.video/c/1', 'javascript:alert(1)', 'https://a:b@openvibe.video/c/1', `https://openvibe.video/${'x'.repeat(2100)}`]) assert.strictEqual(featured.cleanUrl(bad), null, String(bad).slice(0, 40));
    assert.strictEqual(featured.readBase({}), '', 'off by default');
    assert.strictEqual(featured.readBase({ profile: { featuredVideoUrl: '' } }), '');
    assert.strictEqual(featured.readBase({ profile: { featuredVideoUrl: 'https://openvibe.video/' } }), 'https://openvibe.video');
    assert.strictEqual(featured.readBase({ profile: { featuredVideoUrl: 'https://openvibe.video/x?y' } }), '', 'a base, not a page');
    assert.strictEqual(require('../server/config').profile.featuredVideoUrl, process.env.OV_PROFILE_FEATURED_VIDEO_URL || '', 'only the operator turns it on');

    // The column's migration has a number of its own: the runner keys migrations by number and refuses to boot on two
    // with one number (openvibe-sdk/db migrate.js), so a number main has since taken (0144_feed_content_at, 0150_user_reports_site, 0151_mesh_domains) is a
    // merged tree that never starts.
    const migrations = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => /^\d{4,}_.*\.sql$/.test(f));
    const numbers = migrations.map((f) => f.slice(0, f.indexOf('_')));
    assert.deepStrictEqual(numbers.filter((n, i) => numbers.indexOf(n) !== i), [], 'no two migrations share a number');
    const ours = migrations.filter((f) => /_public_page_featured\.sql$/.test(f));
    assert.deepStrictEqual(ours, ['0153_public_page_featured.sql'], 'the featured migration comes after main\'s 0151_mesh_domains (0152 is claimed by open changes)');

    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    await db.prepare(`INSERT INTO users (id, username, password_hash, role, display_name, subject_id, profile_public) VALUES
        (81, 'ana', 'x', 'user', 'Ana', '${A}', 1), (82, 'bob', 'x', 'user', 'Bob', '${B}', 1), (83, 'nosubject', 'x', 'user', 'No', NULL, 1)`).run();
    const feed = (id, kind, url, subject, at, visibility = 'public') => db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name,
        actor_subject, visibility, occurred_at) VALUES ('media-hub', 'video', ?, ?, ?, ?, 'video', 'Video', ?, ?, ?)`).run(id, kind, `Title ${id}`, url, subject, visibility, at);
    await feed('v1', 'video', VIDEO, A, '2026-12-01T10:00:00Z');
    await feed('c1', 'clip', CLIP, A, '2026-12-02T10:00:00Z');
    await feed('f1', 'video', FOLLOWERS, A, '2026-12-03T10:00:00Z', 'followers');
    await feed('b1', 'video', BOBS, B, '2026-12-04T10:00:00Z');
    await feed('p1', 'post', POST, A, '2026-12-05T10:00:00Z');

    // The account hub's choices: only Ana's own public videos and clips, newest first.
    assert.deepStrictEqual((await featured.choices(db, A)).map((c) => [c.kind, c.url, c.date]), [['clip', CLIP, '2026-12-02'], ['video', VIDEO, '2026-12-01']]);
    assert.deepStrictEqual(await featured.choices(db, null), []);
    assert.strictEqual(await featured.owns(db, A, VIDEO), true);
    for (const [why, subject, url] of [['another person\'s video', A, BOBS], ['followers only', A, FOLLOWERS], ['not a video', A, POST], ['not in the feed', A, 'https://openvibe.video/c/7'], ['no subject', null, VIDEO]]) {
        assert.strictEqual(await featured.owns(db, subject, url), false, why);
    }

    // ── The setting: GET /api/auth/profile/featured and PUT /api/auth/profile { public_page_featured } ──
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const cfg = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' }, profile: { featuredVideoUrl: '' } };
    const { signToken } = require('../server/auth/routes');
    const app = express();
    app.use(express.json());
    const pings = [];   // IndexNow: the page changed, so search engines are told (routes.js publicPageIndexNow)
    Object.assign(app.locals, { db, config: cfg, privateKey: keys.privateKey, publicKey: keys.publicKey, publicPageIndexNow: { pingSoon: (url) => pings.push(url) } });
    app.use('/api/auth', require('../server/auth/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const token = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, cfg);
    const call = async (method, p, { body, as } = {}) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${await token(as)}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    const pinOf = async (id) => (await db.prepare('SELECT public_page_featured FROM users WHERE id = ?').get(id)).public_page_featured;

    // Off: nothing offered, a pin refused, and the column stays empty.
    let r = await call('GET', '/api/auth/profile/featured', { as: 81 });
    assert.deepStrictEqual([r.status, r.body], [200, { on: false, current: null, choices: [] }]);
    r = await call('PUT', '/api/auth/profile', { as: 81, body: { public_page_featured: VIDEO } });
    assert.deepStrictEqual([r.status, r.body.error], [400, 'Featured videos are not on yet']);
    assert.strictEqual(await pinOf(81), null);

    cfg.profile.featuredVideoUrl = 'http://video.test';
    assert.strictEqual((await call('GET', '/api/auth/profile/featured')).status, 401, 'signed out');
    r = await call('GET', '/api/auth/profile/featured', { as: 81 });
    assert.deepStrictEqual([r.body.on, r.body.current, r.body.choices.map((c) => c.url)], [true, null, [CLIP, VIDEO]]);
    r = await call('GET', '/api/auth/profile/featured', { as: 82 });
    assert.deepStrictEqual(r.body.choices.map((c) => c.url), [BOBS], 'each person sees only their own');
    for (const bad of [BOBS, FOLLOWERS, POST, 'javascript:alert(1)', 42, { url: VIDEO }]) {
        r = await call('PUT', '/api/auth/profile', { as: 81, body: { public_page_featured: bad } });
        assert.deepStrictEqual([r.status, r.body.error], [400, 'Choose one of your own public videos or clips'], JSON.stringify(bad));
    }
    r = await call('PUT', '/api/auth/profile', { as: 83, body: { public_page_featured: VIDEO } });
    assert.strictEqual(r.status, 400, 'an account without a subject owns nothing in the feed');
    assert.strictEqual(await pinOf(81), null, 'no refused pin was written');
    r = await call('PUT', '/api/auth/profile', { as: 81, body: { public_page_featured: VIDEO, public_page_bio: 'Hi' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.user.public_page_featured, VIDEO);
    assert.strictEqual((await call('GET', '/api/auth/profile/featured', { as: 81 })).body.current, VIDEO);
    r = await call('PUT', '/api/auth/profile', { as: 81, body: { public_page_bio: 'Hi again' } });
    assert.strictEqual(await pinOf(81), VIDEO, 'saving the rest keeps the pin');
    // A change of the pin alone changes the page: IndexNow is told, as for the bio or links. The same pin again is no change.
    pings.length = 0;
    r = await call('PUT', '/api/auth/profile', { as: 81, body: { public_page_featured: '' } });
    assert.deepStrictEqual([r.status, await pinOf(81)], [200, null], 'empty unpins');
    assert.deepStrictEqual(pings, ['https://openvibe.network/@ana'], 'unpinning alone pings IndexNow');
    await call('PUT', '/api/auth/profile', { as: 81, body: { public_page_featured: VIDEO } });
    assert.deepStrictEqual(pings.length, 2, 'pinning alone pings IndexNow');
    await call('PUT', '/api/auth/profile', { as: 81, body: { public_page_featured: VIDEO } });
    assert.deepStrictEqual(pings.length, 2, 'the same pin again is no change');
    r = await call('PUT', '/api/auth/profile', { as: 81, body: { public_page_featured: null } });
    assert.deepStrictEqual([r.status, await pinOf(81)], [200, null], 'null unpins');
    // A page with no bio and no links is noindex (public.js pageFacts), so a pin there tells IndexNow nothing: search
    // engines are not to list that page, with or without a pin. The pin is saved all the same.
    pings.length = 0;
    r = await call('PUT', '/api/auth/profile', { as: 82, body: { public_page_featured: BOBS } });
    assert.deepStrictEqual([r.status, await pinOf(82), pings], [200, BOBS, []], 'a pin on a bio- and link-less page pings nothing');
    const bob = await db.prepare('SELECT * FROM users WHERE id = 82').get();
    assert.ok(renderPage(bob, { showcase: [], items: [], badges: [], achievements: { total: 0, games: [] }, total: 0 }).includes('<meta name="robots" content="noindex'), 'that page is noindex');
    await call('PUT', '/api/auth/profile', { as: 82, body: { public_page_featured: null } });
    await new Promise((done) => server.close(done));

    // ── The page: MediaHub's public read gives the picture, title and length, fresh within a minute ──
    const reads = [];
    const answers = new Map([[VIDEO, { kind: 'upload', title: 'My <best> run', page_url: VIDEO, thumbnail_url: PIC, duration_s: 754, channel: 'ana' }]]);
    const fetchImpl = async (url) => {
        const u = new URL(url);
        if (u.origin === 'http://video.test') {
            assert.strictEqual(u.pathname, '/api/v1/video/watchable');
            reads.push(u.searchParams.get('url'));
            const body = answers.get(u.searchParams.get('url'));
            return { ok: !!body, status: body ? 200 : 404, json: async () => body };
        }
        if (u.pathname === `/api/streams/channel/by-subject/${A}`) return { ok: true, status: 200, json: async () => ({ channel: { subject_id: A }, streams: [],
            vods: [{ id: 'v1', watch_id: 'tdLVs5wad4A', title: 'My best run', visibility: 'public', created_at: '2026-12-01T10:00:00Z' }, { id: 'v2', watch_id: 'otherVideo1', title: 'Other', visibility: 'public' }] }) };
        return { ok: false, status: 404, json: async () => null };
    };
    let clock = 1_000_000;
    const make = (videoUrl) => createPublicProfiles({ db, fetchImpl, now: () => clock, videoUrl, liveUrl: 'http://live.test', communityUrl: 'http://x.test', spaceUrl: 'http://x.test', log: { warn() {} } });
    const ana = { id: 81, username: 'ana', display_name: 'Ana', subject_id: A, identity_version: 1, profile_public: 1, public_page_featured: VIDEO };

    // Off (no read base): no featured card and no read of MediaHub, even with a pin saved.
    let page = await make('').pageOf(ana);
    assert.strictEqual(page.places.featured, undefined);
    assert.strictEqual(reads.length, 0);

    const profiles = make('http://video.test');
    page = await profiles.pageOf(ana);
    assert.deepStrictEqual(page.places.featured, { kind: 'video', title: 'My <best> run', url: VIDEO, thumb: PIC, seconds: 754 });
    assert.deepStrictEqual(reads, [VIDEO], 'one MediaHub read, by the pinned address');
    let html = publicPlacesHtml(page.places);
    assert.ok(html.startsWith('<section class="pf-section" aria-labelledby="pf-featured"><h2 id="pf-featured">Featured</h2>'), 'the pin comes first');
    assert.ok(html.includes(`<a class="pf-featured" href="${VIDEO}">`));
    assert.ok(html.includes(`<img src="${PIC}?w=960&amp;fmt=webp" alt=""`), 'its OpenVibe.Media picture');
    assert.ok(html.includes('<strong>My &lt;best&gt; run</strong><span>Video · 12:34</span>'), 'title escaped, kind and length');
    assert.ok(html.indexOf('pf-featured') < html.indexOf('id="pf-places"'), 'before the other places');
    assert.strictEqual(html.split(VIDEO).length - 1, 1, 'the pinned video is not listed twice');
    assert.ok(html.includes('https://openvibe.video/watch?v=otherVideo1'), 'the other videos stay');
    assert.ok(renderPage(ana, { showcase: [], items: [], badges: [], achievements: { total: 0, games: [] }, total: 0 }, undefined, page.places).includes('pf-featured-pic'), 'the full page draws it');

    // Within a minute: no second read. After it: the fresh title and picture.
    await profiles.pageOf(ana);
    assert.strictEqual(reads.length, 1);
    // Videos unticked under "Places to show": the pin is one of her videos, so it is not shown either, and MediaHub is
    // not asked. Ticked again (or never chosen): it is back.
    clock += 60_000;
    for (const places of [JSON.stringify({ live: true, media: false, space: true, community: true }), { media: false }]) {
        page = await profiles.pageOf({ ...ana, public_page_places: places });
        assert.strictEqual(page.places.featured, undefined, 'Videos off hides the pin');
        assert.ok(!publicPlacesHtml(page.places).includes('pf-featured'), 'and draws no featured card');
    }
    assert.strictEqual(reads.length, 1, 'no MediaHub read while Videos is off');
    assert.strictEqual((await profiles.pageOf({ ...ana, public_page_places: { media: true } })).places.featured.title, 'My <best> run');
    assert.strictEqual(reads.length, 2);
    answers.set(VIDEO, { kind: 'clip', title: 'Renamed', page_url: VIDEO, thumbnail_url: `${PIC}2`, duration_s: null });
    clock += 60_000;
    page = await profiles.pageOf(ana);
    assert.deepStrictEqual(page.places.featured, { kind: 'clip', title: 'Renamed', url: VIDEO, thumb: `${PIC}2`, seconds: null });
    assert.ok(publicPlacesHtml(page.places).includes('<span>Clip</span>'));

    // Only an OpenVibe.Media picture, and only an OpenVibe.Video page as the link.
    answers.set(VIDEO, { kind: 'upload', title: 'X', page_url: 'https://evil.test/x', thumbnail_url: 'https://evil.test/pic.jpg', duration_s: 5 });
    clock += 60_000;
    page = await profiles.pageOf(ana);
    assert.deepStrictEqual([page.places.featured.url, page.places.featured.thumb], [VIDEO, null]);
    html = publicPlacesHtml(page.places);
    assert.ok(!html.includes('evil.test') && html.includes('pf-place-i--video'), 'the video mark instead of a foreign picture');

    // MediaHub no longer finds it watchable (private, removed, labelled): no card.
    answers.delete(VIDEO);
    clock += 60_000;
    assert.strictEqual((await profiles.pageOf(ana)).places.featured, undefined);

    // It left the person's public feed: no card, and MediaHub is not asked.
    answers.set(VIDEO, { kind: 'upload', title: 'Back', page_url: VIDEO, thumbnail_url: PIC, duration_s: 1 });
    await db.prepare("UPDATE feed_items SET visibility = 'followers' WHERE source_id = 'v1'").run();
    clock += 60_000;
    const before = reads.length;
    assert.strictEqual((await profiles.pageOf(ana)).places.featured, undefined);
    assert.strictEqual(reads.length, before);
    await db.prepare("UPDATE feed_items SET visibility = 'public' WHERE source_id = 'v1'").run();

    // A pin of someone else's video written behind the setting's back still never shows.
    assert.strictEqual((await profiles.pageOf({ ...ana, public_page_featured: BOBS })).places.featured, undefined);
    // A hidden profile shows no pin and reads nothing.
    clock += 60_000;
    const hiddenReads = reads.length;
    const hidden = await profiles.pageOf({ ...ana, profile_public: 0 });
    assert.strictEqual(hidden.places.featured, undefined);
    assert.strictEqual(reads.length, hiddenReads);
    // No pin: no card, no read.
    assert.strictEqual((await profiles.pageOf({ ...ana, public_page_featured: null })).places.featured, undefined);
    assert.strictEqual(reads.length, hiddenReads);
    // MediaHub (or something in front of it) answers 200 with something that is not a watchable item: no card. Only a
    // watchable item says anyone may watch the pin; anything else is read as its 404, never as "watchable".
    for (const odd of [{}, [], 'ok', 0, { code: 'video.not_watchable', title: 'Not watchable', status: 404 }, { kind: 'picture', title: 'X', page_url: VIDEO }]) {
        const oddProfiles = createPublicProfiles({ db, fetchImpl: async (url) => String(url).startsWith('http://video.test') ? { ok: true, status: 200, json: async () => odd } : fetchImpl(url),
            now: () => clock, videoUrl: 'http://video.test', liveUrl: 'http://live.test', communityUrl: 'http://x.test', spaceUrl: 'http://x.test', log: { warn() {} } });
        page = await oddProfiles.pageOf(ana);
        assert.strictEqual(page.places.featured, undefined, `a 200 of ${JSON.stringify(odd)} draws no featured card`);
        assert.ok(!publicPlacesHtml(page.places).includes('pf-featured'), JSON.stringify(odd));
    }
    for (const kind of ['upload', 'vod', 'clip']) {
        const okProfiles = createPublicProfiles({ db, fetchImpl: async (url) => String(url).startsWith('http://video.test') ? { ok: true, status: 200, json: async () => ({ kind, title: 'Real', page_url: VIDEO, thumbnail_url: PIC, duration_s: 9 }) } : fetchImpl(url),
            now: () => clock, videoUrl: 'http://video.test', liveUrl: 'http://live.test', communityUrl: 'http://x.test', spaceUrl: 'http://x.test', log: { warn() {} } });
        assert.strictEqual((await okProfiles.pageOf(ana)).places.featured.title, 'Real', `a watchable ${kind} still shows`);
    }
    // MediaHub down: the rest of the page still answers.
    const down = createPublicProfiles({ db, fetchImpl: async (url) => { if (String(url).startsWith('http://video.test')) throw new Error('down'); return fetchImpl(url); },
        now: () => clock, videoUrl: 'http://video.test', liveUrl: 'http://live.test', communityUrl: 'http://x.test', spaceUrl: 'http://x.test', log: { warn() {} } });
    page = await down.pageOf(ana);
    assert.strictEqual(page.places.featured, undefined);
    assert.strictEqual(page.places.videos.length, 2);

    // ── edit-during-save: the account hub's Save marks saved only the pin it sent (review of #1646 on a580cad6) ──
    // The real block of public/js/my/profile.js, against a fake apiFetch that answers when the test says so. Pin B,
    // Save, choose C before the answer: B is the saved pin and C stays unsaved, so the next Save sends C.
    {
        const root = path.join(__dirname, '..');
        const profileJs = fs.readFileSync(path.join(root, 'public', 'js', 'my', 'profile.js'), 'utf8');
        const from = profileJs.indexOf('// Featured video (plan 196)');
        const editor = profileJs.indexOf('// Public-page editor:', from);
        assert.ok(from >= 0 && editor > from, 'the featured choices and the public-page editor are in profile.js');
        const block = profileJs.slice(from, profileJs.indexOf('\n})();', editor) + '\n})();'.length);
        const field = fs.readFileSync(path.join(root, 'public', 'my.html'), 'utf8').match(/<div class="form-field" id="public-page-featured-field" hidden>[\s\S]*?<\/div>\s*<\/div>/);
        assert.ok(field, 'the featured field is in my.html');
        const { window: win, document } = parseHTML(`<!doctype html><html><body><textarea id="public-page-bio"></textarea><textarea id="public-page-links"></textarea>${field[0]}
            ${['live', 'media', 'space', 'community'].map((k) => `<input type="checkbox" id="public-place-${k}" checked>`).join('')}
            <button id="public-page-preview-toggle"></button><div id="public-page-preview" hidden></div><button id="public-page-save"></button><p id="public-page-msg"></p></body></html>`);
        const calls = [];
        const apiFetch = (p, opts = {}) => new Promise((resolve, reject) => calls.push({ path: p, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined, resolve, reject }));
        const Option = function (text, value) { const o = document.createElement('option'); o.textContent = text; o.value = value; return o; };
        const ctx = { document, apiFetch, JSON, Object, Option, currentUser: null, usernameInput: { label: () => 'Ana' }, mergeProfileResponse() {} };
        // linkedom's <select> has no value setter: the browser's one, by the options' selected mark.
        const select = document.getElementById('public-page-featured');
        Object.defineProperty(select, 'value', { configurable: true,
            get() { const all = [...this.querySelectorAll('option')]; const o = all.find((x) => x.hasAttribute('selected')) || all[0]; return o ? o.value : ''; },
            set(v) { for (const o of this.querySelectorAll('option')) { if (o.value === String(v)) o.setAttribute('selected', ''); else o.removeAttribute('selected'); } } });
        vm.runInNewContext(block, ctx);
        const flush = () => new Promise((done) => setImmediate(done));
        const choose = (url) => { select.value = url; assert.strictEqual(select.value, url, `chose ${url}`); };
        const saveClick = () => document.getElementById('public-page-save').dispatchEvent(new win.Event('click'));
        const next = () => { assert.ok(calls.length, 'a request is waiting'); return calls.shift(); };

        ctx.loadFeaturedChoices();
        next().resolve({ on: true, current: null, choices: [{ kind: 'clip', title: 'C', url: CLIP }, { kind: 'video', title: 'B', url: VIDEO }] }); await flush();
        assert.deepStrictEqual([document.getElementById('public-page-featured-field').hidden, select.dataset.saved], [false, ''], 'shown, nothing pinned');

        choose(VIDEO); saveClick(); await flush();
        const first = next();
        assert.deepStrictEqual([first.method, first.body.public_page_featured], ['PUT', VIDEO], 'Save sends B');
        choose(CLIP);   // before the answer
        first.resolve({ user: { public_page_featured: VIDEO } }); await flush();
        assert.deepStrictEqual([select.dataset.saved, select.value], [VIDEO, CLIP], 'B is saved and C is still unsaved');

        saveClick(); await flush();
        const second = next();
        assert.strictEqual(second.body.public_page_featured, CLIP, 'the next Save sends C');
        second.reject(new Error('down')); await flush();
        assert.strictEqual(select.dataset.saved, VIDEO, 'a failed save leaves B as the saved pin');
        saveClick(); await flush();
        const third = next();
        assert.strictEqual(third.body.public_page_featured, CLIP, 'C is sent again after a failure');
        third.resolve({ user: { public_page_featured: CLIP } }); await flush();
        assert.strictEqual(select.dataset.saved, CLIP);
        saveClick(); await flush();
        assert.ok(!('public_page_featured' in next().body), 'an unchanged pin is not sent');
    }

    console.log('profile-featured: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
