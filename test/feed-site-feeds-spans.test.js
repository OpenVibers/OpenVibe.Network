'use strict';
// SRC-01 meets main's #1684 (feed_source_spans): a site's own feed shows a row older than 60 days only while the site's
// latest whole read answers for it. Main's reader removed every unnamed row from a type's oldest listed time on, so a
// span from that time covered only rows it had named or held a miss receipt for. This branch's reader keeps rows it
// cannot prove gone: a tie at the oldest listed time, and every unnamed row of a type whose cap may be full. Such a row
// may be one the site hid, so the span must start after it, and it stays out of the site's own feed past the 60 days
// while it stays stored. Synthetic rows only.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createSiteFeeds } = require('../server/feed/site-feeds');

const DAY = 86400000;

(async () => {
    const db = getDb();
    const t0 = Date.now();
    const at = (days) => new Date(t0 - days * DAY).toISOString();
    const lists = {};
    const version = {};
    const fetchImpl = async (url, opts = {}) => {
        const site = new URL(String(url)).hostname.replace(/^openvibe\./, '');
        const etag = `"${site}-${version[site] || 1}"`;
        const reply = (status, body) => ({ status, ok: status >= 200 && status < 300,
            headers: { get: (h) => (String(h).toLowerCase() === 'etag' ? etag : null) }, json: async () => body });
        if (opts.headers && opts.headers['If-None-Match'] === etag) return reply(304, null);
        return reply(200, { site, items: lists[site] });
    };
    const item = (site, type, id, days) => ({ id, type, kind: 'update', title: id, url: `https://openvibe.${site}/x/${id}`, at: at(days) });
    const feeds = createSiteFeeds({ db, fetchImpl, log: null, sites: [
        { id: 'design', name: 'Design', url: 'https://openvibe.design' }, { id: 'tips', name: 'Tips', url: 'https://openvibe.tips' }] });
    // A site's own feed past the 60 days, as GET /api/v1/feed?site= reads it (server/feed/api.js: since 60 days, reach a year).
    const shown = async (site) => (await store.listItems(db, { site, limit: 40, since: at(60), reach: at(365) })).rows.map((r) => r.source_id);
    const stored = async (site) => (await db.prepare('SELECT source_id FROM feed_items WHERE source_service = ? ORDER BY source_id').all(site)).map((r) => r.source_id);

    // A type whose cap is full: Design lists three releases, then a new one pushes out r90, which it may still publish.
    lists.design = [item('design', 'release', 'r80', 80), item('design', 'release', 'r90', 90), item('design', 'release', 'r100', 100)];
    lists.tips = [item('tips', 'goal', 'g90', 90), item('tips', 'goal', 'g133a', 133), item('tips', 'goal', 'g133b', 133)];
    await feeds.run();
    assert.deepStrictEqual(await shown('design'), ['r80', 'r90', 'r100'], 'a whole read covers its type from the oldest listed release');
    assert.deepStrictEqual((await shown('tips')).sort(), ['g133a', 'g133b', 'g90'], 'and its goals from the oldest listed goal');

    lists.design = [item('design', 'release', 'r70', 70), item('design', 'release', 'r80', 80), item('design', 'release', 'r100', 100)];
    version.design = 2;
    await feeds.run();
    assert.ok((await stored('design')).includes('r90'), 'the release the cap pushed out stays stored (SRC-01)');
    assert.deepStrictEqual(await shown('design'), ['r70', 'r80'], 'but the read does not vouch for it: the span starts after it');

    // A shrink below the type's most: g133b, tied with the oldest listed goal, is neither removed nor given a receipt.
    lists.tips = [item('tips', 'goal', 'g90', 90), item('tips', 'goal', 'g133a', 133)];
    version.tips = 2;
    await feeds.run();
    assert.ok((await stored('tips')).includes('g133b'), 'a goal at the oldest listed time stays stored (SRC-01)');
    assert.deepStrictEqual(await shown('tips'), ['g90'], 'and stays out of Tips\' own feed past the 60 days');

    // A 304 keeps what the last whole read answered for.
    await feeds.run();
    assert.deepStrictEqual(await shown('design'), ['r70', 'r80'], 'after a 304, the span is unchanged');

    console.log('feed-site-feeds-spans: a span never covers a row the read could not prove gone');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
