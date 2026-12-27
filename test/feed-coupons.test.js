'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const { schema, validate } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const { createFeedApi } = require('../server/feed/api');
const { cardOf, foldCards } = require('../server/feed/card');

(async () => {
    const db = getDb();
    const now = Date.UTC(2026, 11, 21, 18, 50);
    const site = { id: 'coupons', name: 'Coupons', url: 'https://openvibe.coupons' };
    const id = (x) => 'cpn_' + String(x).padStart(26, '0');
    const title = 'SAVELOCAL — four distinct winter offers at participating shops';
    const items = [1, 2, 3, 4].map(i => ({
        id: id(i), type: 'coupon', kind: 'deal', title: i === 4 ? title + ' this weekend' : title,
        text: (`New customers only. Region: US. Pickup at branch ${i}. Code via DealNews.`
            + (i < 3 ? ' Redeem online.' : '') + (i === 4 ? ' ' + Array(10).fill('Offer conditions and exclusions.').join(' ') : '')).slice(0, 280).trim(),
        url: site.url + '/c/' + id(i), at: new Date(now - i * 1000).toISOString(),
    }));
    const offer = (x, caption) => ({ id: 'offer-' + x, type: 'offer', kind: 'deal', title: caption, text: caption,
        url: 'https://openvibe.deals/d/' + x, at: new Date(now - 60000 - x * 1000).toISOString() });
    const deals = [offer(1, 'Same product'), offer(2, 'Same product'), offer(3, 'Another product')];
    let fresh = true;
    const collect = createSiteFeeds({ db, sites: [site, { id: 'deals', name: 'Deals', url: 'https://openvibe.deals' }], now: () => now, log: null,
        fetchImpl: async (url, opts) => {
            const incoming = new URL(url);
            assert.equal(incoming.pathname, '/api/v1/feed/public');
            const coupons = incoming.origin === site.url;
            const tag = coupons ? (fresh ? '"first"' : '"second"') : '"deals"';
            if (opts.headers['If-None-Match'] === tag) return new Response(null, { status: 304 });
            return new Response(JSON.stringify(coupons
                ? { site: 'coupons', site_name: 'Coupons', items: fresh ? items : items.filter(x => x.id !== id(4)), withdrawn: fresh ? [] : [{ type: 'coupon', id: id(4) }] }
                : { site: 'deals', site_name: 'Deals', items: deals }), { headers: { 'content-type': 'application/json', etag: tag } });
        },
    });
    const api = createFeedApi({ db, startCollectors: false, now: () => now, fetchImpl: async () => new Response(null, { status: 503 }) });
    const app = express();
    app.use('/api/v1/feed', api.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    async function get(search = '') {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/feed${search}`);
        assert.equal(response.status, 200);
        return (await response.json()).items;
    }
    function verified(card) {
        assert.ok(card);
        const result = validate('feed.item@1', card);
        assert.equal(result.valid, true, JSON.stringify(result.errors));
        return card;
    }
    function couponCard(cards) { return verified(cards.find(card => card.site === site.id)); }
    try {
        const first = await collect.run();
        assert.equal(first.created, 7);
        assert.equal((await collect.run()).changed, 0, 'unchanged response preserves every stored offer');
        for (const query of ['', '?site=coupons', '/search?sites=coupons&q=SAVELOCAL']) {
            const card = couponCard(await get(query));
            const shown = items.slice(0, 3);
            assert.equal(card.group.count, 4);
            assert.deepEqual(card.group.items.map(x => x.id), shown.map(x => 'f:coupons:coupon:' + x.id), query || 'general feed');
            assert.deepEqual(card.group.items.map(x => x.url), shown.map(x => x.url));
            const field = schema('feed.item@1').properties.group.properties.items.items.properties.text;
            if (field) {
                assert.deepEqual(card.group.items.map(x => x.text), shown.map(x => x.text.trim().slice(0, 280)),
                    'the declared wire field keeps each offer’s own material terms and source credit');
            } else {
                assert.ok(card.group.items.every(x => !Object.hasOwn(x, 'text')),
                    'the old closed schema goes out byte-compatible until the pin lands');
            }
            assert.ok(card.url.startsWith('https://openvibe.network/api/v1/feed/groups/'), 'the group opens every offer');
            assert.equal(card.text, '', 'one shopper restriction is not presented as applying to the whole group');
        }
        const single = couponCard(await get('?site=coupons&q=branch+2'));
        assert.equal(single.id, 'f:coupons:coupon:' + id(2));
        assert.equal(single.url, items[1].url);
        assert.equal(single.text, items[1].text, 'single kept its own material restrictions and credit');
        const matched = await get('?site=coupons&q=Redeem+online');
        assert.equal(matched.length, 2, 'only more than two matching items are grouped');
        assert.deepEqual(matched.map(x => x.url), items.slice(0, 2).map(x => x.url));
        const generic = verified((await get('?site=deals')).find(card => card.site === 'deals'));
        assert.equal(generic.group.count, 3);
        assert.deepEqual(generic.group.items.map(x => x.title), ['Same product', 'Same product', 'Another product'], 'distinct items with the same title are kept');
        const cards = items.map(x => cardOf({ source_service: 'coupons', source_type: 'coupon', source_id: x.id, kind: 'deal',
            title: x.title, url: x.url, text: x.text, site: 'coupons', site_name: 'Coupons', occurred_at: x.at }));
        assert.equal(foldCards([cards[0], { ...cards[0] }])[0].group, undefined, 'duplicate receipt is still one offer');
        assert.equal(foldCards([cards[0], { ...cards[0], title: 'renamed title' }, cards[1]])[0].group.count, 2);
        fresh = false;
        await collect.run();
        const withdrawn = couponCard(await get('?site=coupons'));
        assert.equal(withdrawn.group.count, 3);
        assert.ok(!withdrawn.group.items.some(x => x.url === items[3].url));
    } finally {
        await new Promise(resolve => server.close(resolve));
        await globalThis.__ovNetworkTestDbClose?.();
    }
    console.log('coupons feed: 4 stable links by ID, real singleton terms, unchanged Deals and withdrawal');
})().catch(err => { console.error(err); process.exit(1); });
