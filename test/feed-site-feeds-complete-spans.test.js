'use strict';
// #1600 merged with main's #1684 (feed_source_spans): a scoped page (a site's own feed, a chip, a search) reaches past the
// 60 days only for rows the site's latest whole read still answers for. This branch's `complete: true` list removes, on
// the second whole read that misses it, every row this reader alone stored for the site, at any age, and no other row.
// So a validated whole list covers its own rows of every age, and only those:
//   - an old item it lists shows on the site's own feed (a quiet site's older things, #1684);
//   - an old row stored before `via` existed, or by another producer, is not vouched for: the list removes none of them,
//     so one the site has since hidden stays out of the year's reach;
//   - an old item the list drops waits for its second miss out of view, then leaves;
//   - a read without the flag falls back to main's rules (#1593: a shorter clean list, twice), and MediaHub's videos, which this branch leaves to their
//     explicit receipt path, are covered by no time window.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createSiteFeeds } = require('../server/feed/site-feeds');

const DAY = 86400000;
const FEED = '/api/v1/feed/public';

(async () => {
    const db = getDb();
    const t0 = Date.now();   // one clock for the whole test: a site states each item's time once
    const at = (days) => new Date(t0 - days * DAY).toISOString();
    const lists = {};
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        if (u.pathname !== FEED || !lists[u.origin]) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify(lists[u.origin]()), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const feeds = createSiteFeeds({ db, fetchImpl, log: null, drill: false, sites: [
        { id: 'tours', name: 'Tours', url: 'https://openvibe.tours' },
        { id: 'media-hub', name: 'MediaHub', url: 'https://openvibe.video' },
    ] });
    const tour = (id, days) => ({ id, type: 'tour', kind: 'update', title: `Tour ${id}`, url: `https://openvibe.tours/t/${id}`, at: at(days) });
    const whole = (items) => ({ site: 'tours', site_name: 'Tours', complete: true, total: items.length, items });
    // What api.js asks for a scoped page: 60 days of every row, back a year for the covered ones.
    const scoped = async (site) => (await store.listItems(db, { site, limit: 100, since: at(60), reach: at(365) })).rows.map((r) => r.source_id).sort();

    // Stored before this release (no `via`): a tour Tours has since hidden, and Network's own card under Tours' name.
    await store.upsertItem(db, { source_service: 'tours', source_type: 'tour', source_id: 'legacy_hidden', kind: 'update', title: 'Hidden on Tours',
        url: 'https://openvibe.tours/t/legacy_hidden', site: 'tours', site_name: 'Tours', origin: 'system', occurred_at: at(120) });
    await store.upsertItem(db, { source_service: 'tours', source_type: 'stat', source_id: 'quarter', kind: 'report', title: 'Tours last quarter',
        url: 'https://openvibe.tours/stats', site: 'tours', site_name: 'Tours', origin: 'system', occurred_at: at(90) });

    // MediaHub answers from the first poll (a site that answers 404 is left alone for an hour).
    lists['https://openvibe.video'] = () => ({ site: 'media-hub', site_name: 'MediaHub', items: [
        { id: 'v_new', type: 'video', kind: 'video', title: 'A new video', url: 'https://openvibe.video/v/v_new', at: at(1) },
        { id: 'v_old', type: 'video', kind: 'video', title: 'An old video', url: 'https://openvibe.video/v/v_old', at: at(100) },
        { id: 'c_old', type: 'clip', kind: 'clip', title: 'An old clip', url: 'https://openvibe.video/c/c_old', at: at(100) }] });
    lists['https://openvibe.tours'] = () => whole([tour('t_new', 1), tour('t_old', 100)]);
    await feeds.run();
    assert.deepStrictEqual(await scoped('tours'), ['t_new', 't_old'],
        'a whole list covers its own 100-day tour; the hidden legacy tour and Network\'s card stay out of the year\'s reach');
    const span = await db.prepare("SELECT covered_since, via FROM feed_source_spans WHERE source_service = 'tours' AND source_type = 'tour'").get();
    assert.ok(span && span.covered_since == null && span.via === 'site', 'the span covers every age, for this reader\'s rows only');
    assert.ok(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 'legacy_hidden'").get(), 'the whole list removed no legacy row');
    assert.ok(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 'quarter'").get(), 'nor Network\'s card');

    // Tours drops the old tour: one whole read is a receipt, and the tour stays out of view while it waits.
    lists['https://openvibe.tours'] = () => whole([tour('t_new', 1)]);
    await feeds.run();
    assert.ok(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 't_old'").get(), 'one whole read removes nothing (SRC-01)');
    assert.deepStrictEqual(await scoped('tours'), ['t_new'], 'a tour awaiting its second miss is not back past the 60 days');
    await feeds.run();
    assert.ok(!(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 't_old'").get()), 'the second whole read removes it');

    // Without the flag, main's rule (#1593): a plain list proves a row gone only when it names fewer of the type than a
    // clean list did before (no cap of the site's is full), and its span starts after any row it cannot prove gone.
    const plainList = (items) => ({ site: 'tours', site_name: 'Tours', items });
    lists['https://openvibe.tours'] = () => plainList([tour('t_new', 1), tour('t_mid', 140), tour('t_back', 150)]);
    await feeds.run();
    const plain = await db.prepare("SELECT covered_since, via FROM feed_source_spans WHERE source_service = 'tours' AND source_type = 'tour'").get();
    assert.ok(plain && plain.covered_since != null && plain.via == null, 'a list without the flag covers from a time, every row');
    assert.ok(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 'legacy_hidden'").get(), 'a plain list naming more tours than before proves nothing');
    assert.deepStrictEqual(await scoped('tours'), ['t_new'],
        'its span starts after the legacy row it cannot prove gone, so neither that row nor the older listed tours show past the 60 days');
    lists['https://openvibe.tours'] = () => plainList([tour('t_new', 1), tour('t_back', 150)]);
    await feeds.run();
    assert.ok(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 'legacy_hidden'").get(), 'a shorter plain list removes nothing on its first read');
    assert.deepStrictEqual(await scoped('tours'), ['t_back', 't_new'],
        'within its span main\'s rule answers for the legacy row too: it waits for its second miss out of view');
    await feeds.run();
    assert.ok(!(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 'legacy_hidden'").get()), 'and leaves on the second read');
    assert.ok(!(await db.prepare("SELECT 1 FROM feed_items WHERE source_id = 't_mid'").get()), 'with the tour the list dropped');
    assert.deepStrictEqual(await scoped('tours'), ['t_back', 't_new'], 'the 150-day tour the list names still shows');

    // MediaHub's videos are not removed by the list's window on this branch, so the list covers no span of them.
    await feeds.run();
    const media = (await db.prepare("SELECT source_type FROM feed_source_spans WHERE source_service = 'media-hub' ORDER BY source_type").all()).map((x) => x.source_type);
    assert.deepStrictEqual(media, ['clip'], 'MediaHub\'s clips get main\'s span; its videos, left to their receipt path, get none');
    assert.deepStrictEqual(await scoped('media-hub'), ['c_old', 'v_new'], 'so its 100-day clip shows past the 60 days and its 100-day video does not');

    console.log('feed-site-feeds-complete-spans: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
