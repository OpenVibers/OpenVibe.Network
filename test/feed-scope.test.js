'use strict';
// The feed's scope never widens (12-21, plan W3-FEED-01): a chip's kind or site that names nothing valid closes the
// answer even beside a valid list, and search keeps the chip's kind, site and Following like the feed does.
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createFeedApi, scopeOf } = require('../server/feed/api');
const { createFrameService } = require('../server/frame/service');

(async () => {
    // ── scopeOf, by itself ──────────────────────────────────
    assert.deepStrictEqual(scopeOf({}), { kind: '', site: '', kinds: [], sites: [], following: null, closed: false }, 'no scope: the whole feed');
    assert.deepStrictEqual(scopeOf({ kind: '', site: ' ' }), { kind: '', site: '', kinds: [], sites: [], following: null, closed: false }, 'a blank chip is All');
    // Following keeps absent, an explicit off and on apart; anything else closes the answer, never All (the review of #1596).
    for (const v of ['1', 'true', 'YES', 'on', ' 1 ']) assert.deepStrictEqual([scopeOf({ following: v }).following, scopeOf({ following: v }).closed], [true, false], `following=${v} is on`);
    for (const v of ['', '0', 'false', 'No', 'off']) assert.deepStrictEqual([scopeOf({ following: v }).following, scopeOf({ following: v }).closed], [false, false], `following=${v} is an explicit off`);
    for (const v of ['maybe', '2', 'truthy', ['1', '1'], ['1', '0'], { a: '1' }]) {
        assert.deepStrictEqual([scopeOf({ following: v }).following, scopeOf({ following: v }).closed], [false, true], `following=${JSON.stringify(v)} closes the answer`);
    }
    assert.strictEqual(scopeOf({ kind: 'clip', kinds: 'video' }).kind, 'clip', 'a valid singular kind wins over its list');
    for (const q of [{ kind: 'nonsense' }, { site: 'Not.A.Site' }, { kind: 'nonsense', kinds: 'video' }, { site: 'Not.A.Site', sites: 'live' },
        { kind: 'video', site: 'Not.A.Site' }, { kinds: 'video', site: 'Not.A.Site' }, { sites: 'live', kind: 'nonsense' }, { kind: ['video', 'clip'] }]) {
        assert.strictEqual(scopeOf(q).closed, true, `${JSON.stringify(q)} closes the answer`);
    }

    const db = getDb();
    const at = (min) => new Date(Date.now() - min * 60000).toISOString();
    const me = (await db.prepare("INSERT INTO users (username, password_hash, subject_id) VALUES ('scopeme', 'x', 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V70') RETURNING id").get()).id;
    const FOLLOWED = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V71', OTHER = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V72';
    await db.prepare("INSERT INTO user_follows (follower_subject, target_type, target_id, active) VALUES ('usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V70', 'channel', ?, 1)").run(FOLLOWED);
    const item = (id, kind, site, actor, min) => store.upsertItem(db, { source_service: site, source_type: kind, source_id: id, kind, title: `Scope ${id}`, text: '',
        url: `https://openvibe.${site}/x/${id}`, site, site_name: site, actor_subject: actor, counts: {}, occurred_at: at(min), origin: 'user' });
    await item('v1', 'video', 'video', FOLLOWED, 5);
    await item('c1', 'clip', 'live', OTHER, 6);
    await item('p1', 'post', 'community', OTHER, 7);

    const key = crypto.randomBytes(32).toString('hex');
    const config = { jwt: { issuer: 'network.test' } };
    const token = jwt.sign({ sub: String(me) }, key, { issuer: config.jwt.issuer, expiresIn: '1h' });
    const feed = createFeedApi({ db, config, publicKey: key, startCollectors: false });
    const app = express();
    app.use(cookieParser());   // as server/index.js: the page's session cookie signs a feed request in too
    app.use('/api/v1/feed', feed.router);
    app.use('/api/frame', (await createFrameService(db, { services: {} }, null, { feed })).router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (p, signed = false) => {
        const headers = signed === 'cookie' ? { Cookie: `ov_token=${token}` } : signed ? { Authorization: `Bearer ${token}` } : {};
        const r = await fetch(`${base}${p}`, { headers });
        return { status: r.status, cache: r.headers.get('cache-control'), vary: r.headers.get('vary') || '', titles: ((await r.json()).items || []).map((x) => x.title).sort() };
    };
    try {
        const all = await get('/api/v1/feed?limit=20');
        assert.deepStrictEqual(all.titles, ['Scope c1', 'Scope p1', 'Scope v1'], 'the whole feed, unscoped');
        // An invalid chip never widens, even beside a valid list or a valid other chip (the feed, the wall, the menu).
        for (const path of ['/api/v1/feed', '/api/v1/feed/wall', '/api/frame/feed']) {
            for (const q of ['kind=nonsense', 'site=Not.A.Site', 'kinds=video&site=Not.A.Site', 'sites=live&kind=nonsense', 'kind=clip&site=Not.A.Site', 'kind=video&kind=clip']) {
                assert.deepStrictEqual((await get(`${path}?${q}&limit=20`)).titles, [], `${path}?${q}: nothing, not the wider feed`);
            }
        }
        assert.deepStrictEqual((await get('/api/v1/feed?kind=&limit=20')).titles, all.titles, 'a blank chip is still All');
        assert.deepStrictEqual((await get('/api/v1/feed?kind=clip&limit=20')).titles, ['Scope c1'], 'a valid chip keeps working');

        // Search keeps the chip: its kind, its site, and Following.
        assert.deepStrictEqual((await get('/api/v1/feed/search?q=scope&limit=20')).titles, all.titles, 'search without a scope is as wide as before');
        assert.deepStrictEqual((await get('/api/v1/feed/search?q=scope&kind=clip&limit=20')).titles, ['Scope c1'], 'search in a kind chip');
        assert.deepStrictEqual((await get('/api/frame/feed/search?q=scope&site=community&limit=20')).titles, ['Scope p1'], 'search in a site, through the menu');
        for (const q of ['kind=nonsense', 'site=Not.A.Site', 'kinds=video&site=Not.A.Site']) {
            assert.deepStrictEqual((await get(`/api/v1/feed/search?q=scope&${q}&limit=20`)).titles, [], `search ${q}: nothing, not the wider search`);
        }
        assert.strictEqual((await get('/api/v1/feed/search?q=scope&following=1')).status, 401, 'searching Following needs a session');
        assert.strictEqual((await get('/api/v1/feed/search?q=scope&following=1&kind=nonsense')).status, 401, 'and stays 401 with a bad chip');
        assert.deepStrictEqual((await get('/api/v1/feed/search?q=scope&following=1&limit=20', true)).titles, ['Scope v1'], 'search in Following: only people followed');
        assert.deepStrictEqual((await get('/api/v1/feed/search?q=scope&limit=20', true)).titles, all.titles, 'signed in, For you search is everyone');
        assert.deepStrictEqual((await get('/api/v1/feed?following=1&limit=20', true)).titles, ['Scope v1'], 'the Following feed agrees');

        // A malformed Following selector never becomes All, signed in or out, on the feed, the wall, the menu and search;
        // an explicit off and an absent one stay All (the review of #1596).
        for (const path of ['/api/v1/feed?', '/api/v1/feed/wall?', '/api/frame/feed?', '/api/v1/feed/search?q=scope&', '/api/frame/feed/search?q=scope&']) {
            for (const q of ['following=maybe', 'following=2', 'following=1&following=1', 'following=0&following=1', 'following[a]=1']) {
                for (const signed of [false, true]) {
                    const r = await get(`${path}${q}&limit=20`, signed);
                    assert.deepStrictEqual([r.status, r.titles], [200, []], `${path}${q} (${signed ? 'signed in' : 'signed out'}): nothing, not All`);
                }
            }
            for (const q of ['following=0', 'following=false', 'following=off', 'following=', 'limit=20']) {
                assert.deepStrictEqual((await get(`${path}${q}&limit=20`, true)).titles, all.titles, `${path}${q}: an explicit off or an absent Following is All`);
            }
            assert.deepStrictEqual((await get(`${path}following=true&limit=20`, true)).titles, ['Scope v1'], `${path}following=true is Following`);
        }

        // A personal answer is never kept by a shared cache: signed in by the page's cookie as much as by a Bearer.
        for (const path of ['/api/v1/feed?', '/api/v1/feed/wall?', '/api/frame/feed?', '/api/v1/feed/search?q=scope&', '/api/frame/feed/search?q=scope&']) {
            const own = await get(`${path}following=1&limit=20`, 'cookie');
            assert.deepStrictEqual(own.titles, ['Scope v1'], `${path}: the cookie signs the person in`);
            assert.strictEqual(own.cache, 'private, no-store', `${path}following=1 by cookie is private, no-store`);
            assert.strictEqual((await get(`${path}limit=20`, 'cookie')).cache, 'private, no-store', `${path} by cookie is private, no-store`);
            assert.ok(/\bCookie\b/.test(own.vary) && /\bAuthorization\b/.test(own.vary), `${path} varies on the cookie and the Bearer`);
            assert.strictEqual((await get(`${path}limit=20`, true)).cache, 'private, no-store', `${path} by Bearer is private, no-store`);
            assert.strictEqual((await get(`${path}following=maybe&limit=20`)).cache, 'private, no-store', `${path} with a Following selector is never shared`);
            assert.strictEqual((await get(`${path}limit=20`)).cache, 'public, max-age=30', `${path} signed out stays public`);
        }
    } finally {
        server.close();
    }
    console.log('feed-scope: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
