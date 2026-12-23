'use strict';
// A quiet site's own feed shows its things (12-22, the recheck of #1576): production held Tips' two goals (August) and
// Inventory's 50 items (October), read by site-feeds, yet ?site=tips and ?site=inventory answered
// {"items":[],"next_cursor":null}: every page read only the last 60 days. A scoped page (a site, a list of sites, a chip)
// reads a year, as search does; the general feed keeps its 60 days.
const assert = require('assert');
const express = require('express');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createFeedApi } = require('../server/feed/api');
const { createFrameService } = require('../server/frame/service');

const DAY = 86400000;

(async () => {
    const db = getDb();
    const at = (days) => new Date(Date.now() - days * DAY).toISOString();
    const item = (site, type, id, title, days) => store.upsertItem(db, {
        source_service: site, source_type: type, source_id: id, kind: 'update', title, text: null,
        url: `https://openvibe.${site}/x/${id}`, site, site_name: site, origin: 'system', counts: {}, occurred_at: at(days),
    });
    await item('tips', 'goal', 'tgoal_old', 'Raspi Robot', 133);
    await item('tips', 'goal', 'tgoal_ancient', 'Gone by now', 400);
    await item('inventory', 'item', 'itd_a', 'Bass Boss', 61);
    await item('inventory', 'item', 'itd_b', 'Neon Cap', 64);
    await item('inventory', 'item', 'itd_c', 'Gold Mic', 70);
    await item('live', 'clip', 'clip_new', 'A fresh clip', 0.01);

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
            'a goal from August shows on Tips\' own feed; one over a year old does not');
        assert.deepStrictEqual((await get('/api/v1/feed?sites=tips,inventory&limit=20')).titles, ['Bass Boss', 'Neon Cap', 'Gold Mic', 'Raspi Robot'],
            'a site\'s own Feed page (a list of sites) shows them too, newest first');
        assert.deepStrictEqual((await get('/api/frame/feed?site=inventory&limit=20')).titles, ['Bass Boss', 'Neon Cap', 'Gold Mic'],
            'the menu\'s Inventory chip shows Inventory\'s items');

        // Older things page on: the next page starts below the first, and the last page ends.
        const first = await get('/api/v1/feed?site=inventory&limit=2');
        assert.deepStrictEqual(first.titles, ['Bass Boss', 'Neon Cap'], 'the first page');
        assert.ok(first.next, 'and a next page, since older items exist');
        const second = await get(`/api/v1/feed?site=inventory&limit=2&cursor=${encodeURIComponent(first.next)}`);
        assert.deepStrictEqual(second.titles, ['Gold Mic'], 'the next page has the rest');
        assert.strictEqual(second.next, null, 'and it is the end');

        // The general feed keeps its 60 days.
        assert.deepStrictEqual((await get('/api/v1/feed?limit=20')).titles, ['A fresh clip'], 'the general feed still reads 60 days');
    } finally {
        server.close();
    }
    console.log('feed-quiet-site: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
