'use strict';
// A quiet site's own feed shows its things (12-22, the recheck of #1576): production held Tips' two goals (August) and
// Inventory's 50 items (October), read by site-feeds, yet ?site=tips and ?site=inventory answered
// {"items":[],"next_cursor":null}: every page read only the last 60 days. A scoped page (a site, a list of sites, a chip,
// a search) reaches back a year; the general feed keeps its 60 days.
//
// The review of #1684: past the 60 days only the rows a site's latest whole read still answers for. Community's collector
// removes only within 30 days, and a site's list without `withdrawn` only back to its oldest item, so an older thing the
// site has since deleted or hidden stays stored; a year's read put a 90-day paste deleted on Community and a 100-day
// Tips goal hidden on Tips back on their sites' own feeds. Here the rows come in through the real readers (site-feeds and
// the Community collector, against stub sites), never written by hand where a reader writes them.
const assert = require('assert');
const express = require('express');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createFeedApi } = require('../server/feed/api');
const { createFeedSources } = require('../server/feed/sources');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const { createFrameService } = require('../server/frame/service');

const DAY = 86400000;

(async () => {
    const db = getDb();
    const at = (days) => new Date(Date.now() - days * DAY).toISOString();
    const stored = (site, type, id, title, days) => store.upsertItem(db, {
        source_service: site, source_type: type, source_id: id, kind: 'update', title, text: null,
        url: `https://openvibe.${site}/x/${id}`, site, site_name: site, origin: 'system', counts: {}, occurred_at: at(days),
    });
    const listed = (site, type, id, title, days) => ({ id, type, kind: 'update', title, url: `https://openvibe.${site}/x/${id}`, at: at(days) });

    // Rows an earlier read stored that the sites no longer name: a Tips goal hidden on Tips (older than the oldest goal
    // Tips lists, so its list's removals never reach it) and one over a year old.
    await stored('tips', 'goal', 'tgoal_hidden', 'Hidden on Tips', 200);
    await stored('tips', 'goal', 'tgoal_ancient', 'Gone by now', 400);
    await stored('live', 'clip', 'clip_new', 'A fresh clip', 0.01);

    // The sites' lists: Tips without `withdrawn` (openvibe-shared/feed-source), Inventory with it (#1576).
    const lists = {
        tips: { site: 'tips', items: [listed('tips', 'goal', 'tgoal_old', 'Raspi Robot', 133)] },
        inventory: { site: 'inventory', withdrawn: [], items: [
            listed('inventory', 'item', 'itd_a', 'Bass Boss', 61), listed('inventory', 'item', 'itd_b', 'Neon Cap', 64),
            listed('inventory', 'item', 'itd_c', 'Gold Mic', 70)] },
    };
    const answer = { tips: 'list', inventory: 'list' };
    const version = {};
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(String(url));
        const reply = (status, body, etag = null) => ({ status, ok: status >= 200 && status < 300,
            headers: { get: (h) => (String(h).toLowerCase() === 'etag' ? etag : null) }, json: async () => body });
        if (u.hostname === 'community.test') {
            return reply(200, { items: [{ id: 'fresh', type: 'thread', title: 'A fresh thread', url: 'https://openvibe.community/forum/status/f', at: at(0.01) }] });
        }
        const site = u.hostname.replace(/^openvibe\./, '');
        const mode = answer[site];
        if (!mode) return reply(404, {});
        if (mode === 'missing') return reply(404, {});
        if (mode === 'down') throw new Error('connect ECONNREFUSED');
        const etag = `"${site}-${version[site] || 1}"`;
        if (mode === 'list' && opts.headers && opts.headers['If-None-Match'] === etag) return reply(304, null, etag);
        if (mode === 'partial') return reply(200, { ...lists[site], partial: true });
        return reply(200, lists[site], etag);
    };
    const siteFeeds = createSiteFeeds({ db, fetchImpl, log: { warn() {} }, sites: [
        { id: 'tips', name: 'Tips', url: 'https://openvibe.tips' }, { id: 'inventory', name: 'Inventory', url: 'https://openvibe.inventory' }] });

    // A Community paste stored 90 days ago and deleted on Community since: its collector reads, and removes within, 30 days.
    await store.upsertItem(db, { source_service: 'community', source_type: 'paste', source_id: 'paste_deleted', kind: 'pic', title: 'A deleted paste',
        url: 'https://openvibe.community/p/paste_deleted', site: 'community', site_name: 'Community', origin: 'user', counts: {}, occurred_at: at(90) });
    const community = createFeedSources({ db, log: { warn() {} }, fetchImpl, config: { feed: { communityUrl: 'https://community.test', sites: [] } } });
    await community.communityActivity();
    await siteFeeds.run();
    assert.ok(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 'paste_deleted'").get(), 'the deleted paste is still stored (outside what Community\'s read removes)');
    assert.ok(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 'tgoal_hidden'").get(), 'so is the hidden goal (older than Tips\' list)');

    const feed = createFeedApi({ db, config: { jwt: { issuer: 'network.test' } }, publicKey: 'x', startCollectors: false });
    const app = express();
    app.use('/api/v1/feed', feed.router);
    app.use('/api/frame', (await createFrameService(db, { services: {} }, null, { feed })).router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (p) => {
        const r = await fetch(`${base}${p}`);
        assert.strictEqual(r.status, 200, `${p} answers`);
        const d = await r.json();
        return { titles: (d.items || []).map((x) => x.title), next: d.next_cursor };
    };
    try {
        assert.deepStrictEqual((await get('/api/v1/feed?site=tips&limit=20')).titles, ['Raspi Robot'],
            'a goal from August shows on Tips\' own feed; one Tips hid, or one over a year old, does not');
        assert.deepStrictEqual((await get('/api/v1/feed?sites=tips,inventory&limit=20')).titles, ['Bass Boss', 'Neon Cap', 'Gold Mic', 'Raspi Robot'],
            'a site\'s own Feed page (a list of sites) shows them too, newest first');
        assert.deepStrictEqual((await get('/api/frame/feed?site=inventory&limit=20')).titles, ['Bass Boss', 'Neon Cap', 'Gold Mic'],
            'the menu\'s Inventory chip shows Inventory\'s items');

        // What a site deleted or hid stays out of every scoped read: the site, a list of sites, a chip, the wall, a search.
        assert.deepStrictEqual((await get('/api/v1/feed?site=community&limit=20')).titles, ['A fresh thread'], 'Community\'s feed leaves the deleted paste out');
        assert.deepStrictEqual((await get('/api/v1/feed?kind=pic&limit=20')).titles, [], 'so does the Pictures chip');
        assert.deepStrictEqual((await get('/api/v1/feed?sites=tips,community&limit=20')).titles, ['A fresh thread', 'Raspi Robot'], 'and a list of sites');
        assert.deepStrictEqual((await get('/api/v1/feed/wall?site=community&limit=20')).titles, ['A fresh thread'], 'and the wall');
        assert.deepStrictEqual((await get('/api/v1/feed/search?q=deleted&limit=20')).titles, [], 'and a search');
        assert.deepStrictEqual((await get('/api/v1/feed/search?q=hidden&site=tips&limit=20')).titles, [], 'a search of Tips leaves the hidden goal out');
        assert.deepStrictEqual((await get('/api/v1/feed/search?q=raspi&limit=20')).titles, ['Raspi Robot'], 'and still finds what Tips lists');

        // Older things page on: the next page starts below the first, and the last page ends.
        const first = await get('/api/v1/feed?site=inventory&limit=2');
        assert.deepStrictEqual(first.titles, ['Bass Boss', 'Neon Cap'], 'the first page');
        assert.ok(first.next, 'and a next page, since older items exist');
        const second = await get(`/api/v1/feed?site=inventory&limit=2&cursor=${encodeURIComponent(first.next)}`);
        assert.deepStrictEqual(second.titles, ['Gold Mic'], 'the next page has the rest');
        assert.strictEqual(second.next, null, 'and it is the end');

        // The general feed keeps its 60 days.
        assert.deepStrictEqual((await get('/api/v1/feed?limit=20')).titles, ['A fresh thread', 'A fresh clip'], 'the general feed still reads 60 days');

        // A 304 keeps what the last whole read answered for.
        await siteFeeds.run();
        assert.deepStrictEqual((await get('/api/v1/feed?site=tips&limit=20')).titles, ['Raspi Robot'], 'after a 304, Tips\' goal still shows');
        // A read that answers for nothing (a partial list, then no list at all) leaves the old rows to the 60 days.
        answer.tips = 'partial';
        await siteFeeds.run();
        assert.deepStrictEqual((await get('/api/v1/feed?site=tips&limit=20')).titles, [], 'a partial list vouches for nothing older than 60 days');
        answer.tips = 'list';
        await siteFeeds.run();
        assert.deepStrictEqual((await get('/api/v1/feed?site=tips&limit=20')).titles, ['Raspi Robot'], 'the next whole read does again');
        answer.inventory = 'missing';
        await siteFeeds.run();
        assert.deepStrictEqual((await get('/api/v1/feed?site=inventory&limit=20')).titles, [], 'a site with no list any more vouches for nothing');

        // The review of #1684, point 2: a goal Tips listed at 90 days, then hid while it still lists the 133-day one. That
        // first omission leaves only a miss receipt (two reads remove a row) and the read covers goals from 133 days on, so
        // the hidden goal was back on Tips' own feed, its search and its chip until a second read, and for as long as the
        // polls after it failed. A row waiting for its second miss stays out of everything past the 60 days.
        const raspi = lists.tips.items[0];   // the same item, its date unchanged, as Tips lists it
        lists.tips = { site: 'tips', items: [listed('tips', 'goal', 'tgoal_arm', 'Robot Arm', 90), raspi] };
        version.tips = 2;
        await siteFeeds.run();
        assert.deepStrictEqual((await get('/api/v1/feed?site=tips&limit=20')).titles, ['Robot Arm', 'Raspi Robot'], 'both goals Tips lists show');
        lists.tips = { site: 'tips', items: [raspi] };
        version.tips = 3;
        await siteFeeds.run();
        const armHidden = async (when) => {
            assert.ok(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 'tgoal_arm'").get(), `${when}: one miss does not remove the goal`);
            assert.deepStrictEqual((await get('/api/v1/feed?site=tips&limit=20')).titles, ['Raspi Robot'], `${when}: Tips' feed leaves the hidden goal out`);
            assert.deepStrictEqual((await get('/api/v1/feed?sites=tips,inventory&limit=20')).titles, ['Raspi Robot'], `${when}: so does a list of sites`);
            assert.deepStrictEqual((await get('/api/frame/feed?site=tips&limit=20')).titles, ['Raspi Robot'], `${when}: and the menu's Tips chip`);
            assert.deepStrictEqual((await get('/api/v1/feed/wall?site=tips&limit=20')).titles, ['Raspi Robot'], `${when}: and the wall`);
            assert.deepStrictEqual((await get('/api/v1/feed/search?q=robot&limit=20')).titles, ['Raspi Robot'], `${when}: and a search`);
        };
        await armHidden('after the first omission');
        answer.tips = 'down';
        await siteFeeds.run();
        await siteFeeds.run();
        await armHidden('while Tips is unreachable');
        answer.tips = 'list';
        await siteFeeds.run();
        assert.strictEqual(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 'tgoal_arm'").get(), undefined, 'the second whole read removes it');
        assert.deepStrictEqual((await get('/api/v1/feed?site=tips&limit=20')).titles, ['Raspi Robot'], 'and Tips still shows the goal it lists');
    } finally {
        server.close();
    }
    console.log('feed-quiet-site: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
