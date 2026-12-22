'use strict';

const store = require('./store');
const { cardOf, searchMatches, couponsRun, clean } = require('./card');
const { esc } = require('openvibe-shared/kit');
const shell = require('openvibe-shared/shell');

const PAGE = 'https://openvibe.network/feed/coupons';
const validHour = (hour) => typeof hour === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour)
    && Number.isFinite(Date.parse(`${hour}:00:00.000Z`))
    && new Date(`${hour}:00:00.000Z`).toISOString().slice(0, 13) === hour;

function couponRunUrl({ hour, q, edge }) {
    const out = new URL(PAGE);
    out.searchParams.set('hour', hour);
    if (q) out.searchParams.set('q', q);
    if (edge) out.searchParams.set('cursor', `${Date.parse(edge.occurred_at)}:${edge.id}`);
    return out.toString();
}

// The store already applied literal title/terms matching for public, actorless Coupon offers.
// Time/kind still use the feed rules, and the continuation pins them to this selected hour.
function couponOfferMatches(card, q, now) {
    const literal = couponsRun(card.kind, card.site) && !card.subject && String(card.id).startsWith('f:coupons:coupon:');
    return searchMatches(card, q, { now, terms: !literal });
}

function couponOfferPage({ db }) {
    return async (req, res, next) => {
        const { hour, q: raw, cursor } = req.query || {};
        res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' });
        if (!validHour(hour) || (raw != null && (typeof raw !== 'string' || raw.length > 80))
            || (cursor != null && (typeof cursor !== 'string' || !/^\d{1,13}:[1-9]\d{0,15}$/.test(cursor)))) {
            return res.status(400).type('text/plain').send('Choose a valid UTC hour or open the offers from the feed again.');
        }
        const q = clean(raw, 80);
        let before = null;
        if (cursor != null) {
            const [when, id] = cursor.split(':').map(Number);
            const start = Date.parse(`${hour}:00:00.000Z`);
            if (!Number.isSafeInteger(id) || when < start || when >= start + 3600_000) {
                return res.status(400).type('text/plain').send('That page of offers does not belong to this hour.');
            }
            before = [new Date(when).toISOString(), id];
        }
        try {
            const { rows, hasMore } = await store.listCouponOffers(db, { hour, q, before });
            const entries = rows.map((row) => {
                const card = cardOf(row);
                // This is the Coupons producer's canonical /c/:id path. Don't turn unrelated stored URLs into links.
                const url = `https://openvibe.coupons/c/${encodeURIComponent(row.source_id)}`;
                return `<li><a class="coupon-offer-link" href="${esc(url)}">${esc(card.title)}</a>${card.text ? `<p>${esc(card.text)}</p>` : ''}</li>`;
            });
            const first = couponRunUrl({ hour, q });
            const more = hasMore ? couponRunUrl({ hour, q, edge: rows.at(-1) }) : '';
            return res.type('html').send(shell.page({
                name: 'network', service: 'network', siteName: 'OpenVibe.Network', title: 'Coupon offers',
                description: 'Public coupon offers from this hour on OpenVibe.Coupons.', canonical: first, robots: 'noindex',
                head: `<style>.coupon-offers{max-width:45rem;margin-inline:auto;padding:1rem;overflow-wrap:anywhere}.coupon-offers li{margin-block:1rem}.coupon-offers p{margin:.25rem 0}.coupon-offer-link,.coupon-offer-nav{display:inline-flex;align-items:center;min-height:44px;min-width:44px;max-width:100%}</style>`,
                body: `<main class="coupon-offers"><h1>Coupon offers</h1><p>Published in the hour starting <time datetime="${hour}:00:00Z">${hour.replace('T', ' ')}:00 UTC</time>${q ? ` matching “${esc(q)}”` : ''}.</p>
${entries.length ? `<ul>${entries.join('')}</ul>` : '<p>No matching public offers on this page.</p>'}
<nav aria-label="Offer pages">${more ? `<a class="coupon-offer-nav" rel="next" href="${esc(more)}">More offers</a> ` : ''}${before ? `<a class="coupon-offer-nav" href="${esc(first)}">First page</a>` : ''}</nav></main>`,
            }));
        } catch (err) { return next(err); }
    };
}

module.exports = { couponOfferPage, couponRunUrl, couponOfferMatches };
