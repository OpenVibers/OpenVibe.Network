'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const { validate } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const { createFeedApi } = require('../server/feed/api');
const { upsertItem } = require('../server/feed/store');

const NOW = Date.UTC(2026, 11, 22, 17, 50);
const HOUR = '2026-12-22T17';
const origin = 'https://openvibe.coupons';
const term = 'SAVELOCAL & PICKUP';
const couponId = (n) => 'cpn_' + String(n).padStart(26, '0');
const offer = (n, text = term, at = NOW - Math.floor(n / 2) * 1000) => ({
    id: couponId(n), type: 'coupon', kind: 'deal',
    title: `${text}: same-prefix independent offers`,
    text: `New customers only. Pickup branch ${n} (<size> & terms). Credit: DealNews.`,
    url: `${origin}/c/${couponId(n)}`, at: new Date(at).toISOString(),
});
const unescape = (text) => text.replaceAll('&amp;', '&');
const listing = '/feed/coupons';

(async () => {
    const db = getDb();
    const entry = require('node:fs').readFileSync(require.resolve('../server/index'), 'utf8');
    if (entry.includes('handleCouponOffers')) assert.ok(entry.includes("app.get('/feed/coupons', feedApi.handleCouponOffers)"));
    let matrix = 0;
    let publicOffers = [];
    let withdrawals = [], version = 0;
    const gather = createSiteFeeds({
        db, now: () => NOW, log: null, sites: [{ id: 'coupons', name: 'Coupons', url: origin }],
        fetchImpl: async (url, opts) => {
            assert.equal(new URL(url).pathname, '/api/v1/feed/public');
            const etag = `"fixture-${version}"`;
            if (opts.headers['If-None-Match'] === etag) return new Response(null, { status: 304 });
            return new Response(JSON.stringify({ site: 'coupons', site_name: 'Coupons', items: publicOffers, withdrawn: withdrawals }),
                { headers: { 'content-type': 'application/json', etag } });
        },
    });
    const api = createFeedApi({ db, startCollectors: false, now: () => NOW, fetchImpl: async () => new Response(null, { status: 503 }) });
    const app = express();
    app.use('/api/v1/feed', api.router);
    // Same mount as server/index.js. With the old code this route is absent and the new overflow check fails first.
    if (api.handleCouponOffers) app.get(listing, api.handleCouponOffers);
    const listener = app.listen(0, '127.0.0.1');
    await new Promise(resolve => listener.once('listening', resolve));
    const host = 'http://127.0.0.1:' + listener.address().port;
    const get = (p, opts) => fetch(host + p, opts);
    const fromUrl = (url) => { const dest = new URL(url); assert.equal(dest.origin, 'https://openvibe.network'); return dest.pathname + dest.search; };
    const ids = (html) => [...html.matchAll(/class="coupon-offer-link" href="https:\/\/openvibe\.coupons\/c\/(cpn_[^"]+)"/g)].map(m => m[1]);
    const next = (html) => html.match(/rel="next" href="([^"]+)"/)?.[1];
    const loadCard = async (query) => {
        const response = await get('/api/v1/feed' + query);
        assert.equal(response.status, 200);
        const card = (await response.json()).items.find(x => x.site === 'coupons');
        assert.ok(card, query);
        const checked = validate('feed.item@1', card);
        assert.equal(checked.valid, true, JSON.stringify(checked.errors));
        return card;
    };
    const offerOrder = (list) => [...list].sort((a, b) => b.at.localeCompare(a.at) || Number(b.id.slice(4)) - Number(a.id.slice(4))).map(x => x.id);

    async function openPage(url) {
        const response = await get(fromUrl(url));
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /^text\/html/);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        return response.text();
    }

    try {
        const archived = offer(98, 'Different hour', NOW - 3_600_000);
        publicOffers = [archived];
        version++;
        await gather.run();
        // A locally stored audience-limited item is not a public producer offer, even with a matching time and phrase.
        const hidden = offer(97);
        await upsertItem(db, { source_service: 'coupons', source_type: 'coupon', source_id: hidden.id,
            site: 'coupons', kind: 'deal', occurred_at: hidden.at, visibility: 'followers', title: hidden.title, text: hidden.text, url: hidden.url });

        for (const count of [19, 20, 21, 24]) {
            const current = Array.from({ length: count }, (_, i) => offer(i + 1));
            // Processing the same producer ID again must not add to either the count or the continuation.
            publicOffers = [archived, ...current, current[0]];
            version++;
            await gather.run();
            assert.equal((await gather.run()).changed, 0);
            const order = offerOrder(current);
            for (const query of ['?limit=1', '?site=coupons&limit=1',
                `?site=coupons&q=${encodeURIComponent(term)}&limit=1`,
                `/search?q=${encodeURIComponent(term)}&limit=1`,
                `/search?sites=coupons&q=${encodeURIComponent(term)}&limit=1`]) {
                const card = await loadCard(query);
                matrix++;
                assert.equal(card.group.count, count, query);
                assert.equal(card.counts.people, count);
                assert.equal(card.group.items.length, Math.min(20, count));
                assert.deepEqual(card.group.items.map(x => x.url), order.slice(0, 20).map(id => `${origin}/c/${id}`), query);
                if (count <= 20) {
                    assert.equal(card.url, origin + '/', 'a complete group needs no misleading See all link');
                    continue;
                }
                const reach = new URL(card.url);
                assert.equal(reach.origin, 'https://openvibe.network', 'an overflow group links to the real listing, not the sampled Coupons home');
                assert.equal(reach.pathname, listing);
                assert.equal(reach.searchParams.get('hour'), HOUR);
                assert.equal(reach.searchParams.get('q'), query.includes('q=') ? term : null);
                const first = await openPage(card.url);
                assert.deepEqual(ids(first), order.slice(0, 20));
                assert.ok(first.includes('New customers only.') && first.includes('&lt;size&gt; &amp; terms') && first.includes('Credit: DealNews.'));
                const following = new URL(unescape(next(first)));
                assert.equal(following.searchParams.get('q'), reach.searchParams.get('q'));
                assert.equal(following.searchParams.get('hour'), HOUR);
                const second = await openPage(following.toString());
                assert.deepEqual(ids(second), order.slice(20));
                assert.equal(next(second), undefined);
                assert.equal(new Set([...ids(first), ...ids(second)]).size, count);
            }
        }

        // Add a non-matching offer in the hour and remove one matching offer after page one was viewed.
        publicOffers.push(offer(90, 'Different discount'));
        version++;
        await gather.run();
        const q = `?site=coupons&q=${encodeURIComponent(term)}&limit=1`;
        const matched = await loadCard(q);
        assert.equal(matched.group.count, 24);
        const oldPage = await openPage(matched.url);
        assert.ok(!ids(oldPage).includes(couponId(90)));
        const suppressed = couponId(24);
        publicOffers = publicOffers.filter(x => x.id !== suppressed);
        withdrawals = [{ type: 'coupon', id: suppressed }];
        version++;
        await gather.run();
        const refreshed = await loadCard(q);
        assert.equal(refreshed.group.count, 23);
        assert.ok(![...ids(await openPage(refreshed.url)), ...ids(await openPage(unescape(next(oldPage))))].includes(suppressed));
        const head = await get(fromUrl(refreshed.url), { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(await head.text(), '');
        for (const invalid of [
            'hour=2026-02-31T17', `hour=${HOUR}&hour=${HOUR}`, `hour=${HOUR}&cursor=${'1'.repeat(80)}`,
            `hour=${HOUR}&cursor=${NOW - 3_600_000}:2`, `hour=${HOUR}&q=${'x'.repeat(81)}`,
        ]) assert.equal((await get(`${listing}?${invalid}`)).status, 400);

        // Search reads 400 rows. With 399 matching offers in the newer hour, that read meets one of the older hour's 24:
        // the older hour is still one counted group with its listing link, not a lone offer link.
        const store = (o) => upsertItem(db, { source_service: 'coupons', source_type: 'coupon', source_id: o.id, site: 'coupons',
            kind: 'deal', occurred_at: o.at, visibility: 'public', title: o.title, text: o.text, url: o.url });
        const OLDER = '2026-12-22T16';
        const older = Array.from({ length: 24 }, (_, i) => offer(501 + i, term, Date.UTC(2026, 11, 22, 16, 30) - Math.floor(i / 2) * 1000));
        // These offers are just the search fixture: preserve each real upsert, but commit the
        // setup once, and query only after the entire two-hour fixture is visible.
        await db.tx(async () => {
            for (let n = 101; n <= 476; n++) await store(offer(n, term, NOW - 60_000 - (n - 101) * 1000));
            for (const o of older) await store(o);
        });
        const searched = await get(`/api/v1/feed/search?q=${encodeURIComponent(term)}&limit=40`);
        assert.equal(searched.status, 200);
        const found = (await searched.json()).items.filter(x => x.site === 'coupons');
        const newer = found.find(x => x.group && x.id.endsWith(HOUR));
        assert.ok(newer, 'the newer hour is one group');
        assert.equal(newer.group.count, 399);
        const strand = found.find(x => String(x.at).slice(0, 13) === OLDER);
        assert.ok(strand, 'the older hour is on the search page');
        const valid = validate('feed.item@1', strand);
        assert.equal(valid.valid, true, JSON.stringify(valid.errors));
        assert.ok(strand.group, 'an hour with 24 matching offers is a group, not one offer');
        assert.equal(strand.group.count, 24);
        assert.equal(strand.counts.people, 24);
        assert.equal(strand.title, '24 new deals this hour');
        assert.equal(strand.media, null);
        const olderOrder = offerOrder(older);
        assert.deepEqual(strand.group.items.map(x => x.url), olderOrder.slice(0, 20).map(id => `${origin}/c/${id}`));
        const olderReach = new URL(strand.url);
        assert.equal(olderReach.pathname, listing);
        assert.equal(olderReach.searchParams.get('hour'), OLDER);
        assert.equal(olderReach.searchParams.get('q'), term);
        const olderFirst = await openPage(strand.url);
        assert.deepEqual(ids(olderFirst), olderOrder.slice(0, 20));
        const olderSecond = await openPage(unescape(next(olderFirst)));
        assert.deepEqual(ids(olderSecond), olderOrder.slice(20));
        assert.equal(next(olderSecond), undefined);
    } finally {
        await new Promise(resolve => listener.close(resolve));
        await globalThis.__ovNetworkTestDbClose?.();
    }
    console.log(`coupons continuation: ${matrix} mounted combinations at limit=1; boundary ties, literal terms, scope, withdrawal, no duplicate links, bounded cursors, and a 399+24 two-hour search`);
})().catch(err => { console.error(err); process.exit(1); });
