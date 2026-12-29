'use strict';
// SRC-01 (the page edge): a site list without explicit withdrawals is cut at the limit Network asks (50). When rows
// share the page's oldest time (a bulk import, a date-only `at`), the cut can fall between them: the rows past it were
// not listed, yet they are still public. Silence at the edge is not a deletion, so they stay (a full page proves
// nothing at all); a row strictly inside the page's time that a shorter, clean list no longer names leaves, older
// history stays, and an unchanged list (304) changes nothing.
// Synthetic rows only.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');

(async () => {
    const db = getDb();
    const DAY = '2026-12-20T00:00:00Z';   // a date-only publication time many rows share
    const item = (id, at, type = 'listing') => ({ id, type, kind: 'update', title: `Synthetic ${id}`, url: `https://openvibe.rent/x/${id}`, at });
    const ties = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => item(`t${String(from + i).padStart(2, '0')}`, DAY));
    let page = { tag: '"p1"', items: ties(1, 50) };
    const asked = [];
    const fetchImpl = async (url, opts) => {
        const u = new URL(url);
        asked.push({ limit: u.searchParams.get('limit'), inm: opts.headers['If-None-Match'] || null });
        if (opts.headers['If-None-Match'] === page.tag) return new Response(null, { status: 304 });
        return new Response(JSON.stringify({ site: 'rent', site_name: 'Rent', items: page.items }), { status: 200, headers: { 'content-type': 'application/json', etag: page.tag } });
    };
    let t = Date.parse('2026-12-21T12:00:00Z');
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'rent', name: 'Rent', url: 'https://openvibe.rent' }] });
    const ids = async (type = 'listing') => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'rent' AND source_type = ? ORDER BY source_id").all(type)).map((r) => r.source_id);

    // Older history, outside every page below.
    await feeds.run();
    assert.strictEqual((await ids()).length, 50, 'the first page: fifty rows of one day');
    assert.strictEqual(asked[0].limit, '50', 'the reader asks for fifty');
    await db.prepare("INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name, origin, visibility, occurred_at) VALUES ('rent', 'listing', 'old_1', 'update', 'Synthetic old', 'https://openvibe.rent/x/old_1', 'rent', 'Rent', 'system', 'public', '2026-12-10T00:00:00.000Z')").run();

    // Ten newer rows push the cut into the middle of the day's rows: t41..t50 are past the edge, not deleted.
    const news = Array.from({ length: 8 }, (_, i) => item(`n0${i + 1}`, `2026-12-21T0${i + 1}:00:00Z`));
    const guides = [item('g1', '2026-12-21T09:30:00Z', 'guide'), item('g2', '2026-12-21T09:30:00Z', 'guide')];
    page = { tag: '"p2"', items: [...guides, ...news, ...ties(1, 40)] };
    t += 5 * 60 * 1000;
    await feeds.run();
    const kept = await ids();
    assert.strictEqual(kept.length, 50 + 8 + 1, 'every row of the day stays, the new ones join, history stays');
    for (const id of ['t41', 't45', 't50', 'old_1']) assert.ok(kept.includes(id), `${id} past the page edge stays`);
    assert.deepStrictEqual(await ids('guide'), ['g1', 'g2']);

    // Unchanged: 304, nothing moves.
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.strictEqual(asked[asked.length - 1].inm, '"p2"');
    assert.strictEqual((await ids()).length, 59, 'a 304 changes nothing');

    // A clean list under the limit that names fewer listings than before (47 where 48 were) proves the missing one gone:
    // n04 (newer than the edge) leaves. A type's own oldest time is an edge too (a site may cap a type before the page
    // limit: Design's twelve releases), so g2, tied with g1 at the guides' oldest listed time and not listed, stays.
    page = { tag: '"p3"', items: [guides[0], ...news.filter((x) => x.id !== 'n04'), ...ties(1, 40)] };
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.ok((await ids()).includes('n04'), 'one shortened page does not remove it: a second read must miss it too');
    asked.length = 0;
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.strictEqual(asked[0].inm, null, 'the second read is not a 304 of the first');
    const after = await ids();
    assert.ok(!after.includes('n04'), 'a row inside the page that is no longer listed leaves on the second read');
    assert.ok(['t41', 't50', 'old_1', 'n03', 'n05'].every((id) => after.includes(id)), 'the edge and history stay');
    assert.deepStrictEqual(await ids('guide'), ['g1', 'g2'], 'a tie at a type\'s own oldest time may be past its cap: it stays');

    console.log('feed-site-feeds-edge: rows past the page edge stay; rows inside it that are gone leave');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
