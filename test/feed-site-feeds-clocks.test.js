'use strict';
// A site's list (#1600) under main's field clocks (#1595): store.upsertItem judges each field by its own clock, and the
// site reader's own marks still hold on every write.
//   1. a write older than the row (a list cached from before an edit, a late event) leaves the price and the words as
//      they are, as it leaves every other field;
//   2. any write, older or newer, still makes a row another producer touched shared (via cleared) and clears a
//      first 404/410 receipt (gone_at), so the sweep and a complete list never remove a row someone else writes;
//   3. a newer write states the price the #1600 way: a blank or left-out amount is unknown (never $0, the stored
//      price stays), a new price without its own price-before drops the old one, the same price restated keeps it.
//   node --import ./test/helpers/pg-preload.mjs test/feed-site-feeds-clocks.test.js
const assert = require('assert');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');

(async () => {
    const db = getDb();
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const row = (id) => db.prepare(`SELECT title, text, price_amount, price_currency, was_price, store_name, via, gone_at
        FROM feed_items WHERE source_service = 'deals' AND source_type = 'deal' AND source_id = ?`).get(id);
    const deal = (id, extra = {}) => ({ source_service: 'deals', source_type: 'deal', source_id: id, kind: 'deal',
        title: `Kettle ${id}`, text: 'Half off', url: `https://openvibe.deals/d/${id}`, site: 'deals', site_name: 'Deals',
        origin: 'system', occurred_at: iso(now - 3 * 3600e3), ...extra });

    // ── 1 and 2: an older write by another producer ─────────────────────────────────────────────────────────────
    await store.upsertItem(db, deal('k1', { via: 'site', content_at: iso(now - 600e3),
        price_amount: 10, price_currency: 'USD', was_price: 15, store_name: 'Shop' }));
    await db.prepare("UPDATE feed_items SET gone_at = ? WHERE source_service = 'deals' AND source_id = 'k1'").run(iso(now - 300e3));
    let r = await row('k1');
    assert.strictEqual(r.via, 'site', 'the reader marks the row it created');
    await store.upsertItem(db, deal('k1', { title: 'Kettle k1, old words', text: 'Old text', content_at: iso(now - 3600e3),
        price_amount: 1, price_currency: 'USD', was_price: 2, store_name: 'Other shop' }));
    r = await row('k1');
    assert.deepStrictEqual([r.title, r.text], ['Kettle k1', 'Half off'], 'an older write leaves the words');
    assert.deepStrictEqual([Number(r.price_amount), r.price_currency, Number(r.was_price), r.store_name], [10, 'USD', 15, 'Shop'],
        'an older write leaves the price, the price before and the shop');
    assert.strictEqual(r.via, null, 'another producer\'s write, even an older one, makes the row shared');
    assert.strictEqual(r.gone_at, null, 'any write clears a first gone receipt');

    // An older copy of the site's own list keeps the row the reader's own and clears its receipt.
    await store.upsertItem(db, deal('k2', { via: 'site', content_at: iso(now - 600e3), price_amount: 8, price_currency: 'EUR' }));
    await db.prepare("UPDATE feed_items SET gone_at = ? WHERE source_service = 'deals' AND source_id = 'k2'").run(iso(now - 300e3));
    await store.upsertItem(db, deal('k2', { via: 'site', title: 'Kettle k2, cached', content_at: iso(now - 1200e3), price_amount: 3, price_currency: 'EUR' }));
    r = await row('k2');
    assert.deepStrictEqual([r.title, Number(r.price_amount), r.via, r.gone_at], ['Kettle k2', 8, 'site', null],
        'a cached list changes nothing it is older than, stays the reader\'s own and clears the receipt');

    // ── 3: newer writes and the price ───────────────────────────────────────────────────────────────────────────
    await store.upsertItem(db, deal('k3', { via: 'site', content_at: iso(now - 600e3), price_amount: 20, price_currency: 'USD', was_price: 30 }));
    await store.upsertItem(db, deal('k3', { via: 'site', title: 'Kettle k3, edited', content_at: iso(now - 500e3), price_amount: '', price_currency: 'USD' }));
    r = await row('k3');
    assert.deepStrictEqual([r.title, Number(r.price_amount), r.price_currency, Number(r.was_price)], ['Kettle k3, edited', 20, 'USD', 30],
        'a blank amount is unknown: the newer words land, the price stays, never $0');
    await store.upsertItem(db, deal('k3', { via: 'site', content_at: iso(now - 400e3), price_amount: 20, price_currency: 'USD' }));
    r = await row('k3');
    assert.strictEqual(Number(r.was_price), 30, 'the same price restated without a price before keeps it');
    await store.upsertItem(db, deal('k3', { via: 'site', content_at: iso(now - 300e3), price_amount: 25, price_currency: 'USD' }));
    r = await row('k3');
    assert.deepStrictEqual([Number(r.price_amount), r.was_price, r.via], [25, null, 'site'],
        'a new price without its own price before drops the old one');

    // A new row stores the stated price and the reader's mark.
    await store.upsertItem(db, deal('k4', { via: 'site', price_amount: '0', price_currency: 'usd', was_price: false }));
    r = await row('k4');
    assert.deepStrictEqual([Number(r.price_amount), r.price_currency, r.was_price, r.via], [0, 'USD', null, 'site'],
        'a new row: a stated 0 is free, a false price before is unknown, the reader\'s mark is kept');

    console.log('feed site feeds under field clocks: older writes change no field but still share the row and clear its receipt; prices stay stated');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
