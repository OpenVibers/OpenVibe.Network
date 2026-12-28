'use strict';
// SRC-01 (silence is not a withdrawal): a site list without `withdrawn` removes a row it stops naming only when the
// response proves the list was not cut. Each case runs on a site of its own, from the same clean list of three rows
// (the 19th, 16th and 10th), then a response that names the 19th and the 10th:
//   - a page that says it is cut (`partial`, `has_more`, a `next_cursor`, a `total` above what it served) keeps the
//     16th; so does a page whose 10th is malformed (an off-site address, a loose date): a row this reader cannot take
//     proves no cutoff. The same two rows on a clean list afterwards do prove it (fewer than the three before).
//   - a total that contradicts the list (below what it served, or not a number) or a day the calendar lacks
//     (2026-02-30, which Date.parse rolls into March) proves no cutoff either (coverage-and-calendar).
//   - one shortened page is not enough: the row leaves on the second read in a row that misses it, and that read is
//     never a 304 of the first. A reader that has seen no longer list (a restart) has nothing to compare and removes
//     nothing, however often it reads the short one.
//   - a post listed under a new id whose address is already a row updates that row (store.upsertItem); that stored
//     row is what the item is, so it stays. A `restored` row stays the same way.
//   - that sighting also clears the stored row's receipt, on a read that proves nothing for its type: miss, then the
//     row seen again under a new id, then a miss is never two misses in a row (review of #1593).
// Synthetic rows only.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');

(async () => {
    const db = getDb();
    const at = (d) => `2026-12-${d}T08:00:00.000Z`;
    const body = {};
    let n = 0;
    const sent = {};   // site → the If-None-Match of its last request
    const fetchImpl = async (url, opts) => {
        const site = new URL(url).hostname.split('.')[0];
        sent[site] = (opts && opts.headers && opts.headers['If-None-Match']) || null;
        const text = JSON.stringify({ site, site_name: site, ...body[site] });
        // The validator is the answer's own: a site answers 304 only to the same list it served before.
        const tag = `"${require('crypto').createHash('sha1').update(text).digest('hex')}"`;
        if (sent[site] && sent[site] === tag) return new Response(null, { status: 304 });
        n++;
        return new Response(text, { status: 200, headers: { 'content-type': 'application/json', etag: tag } });
    };
    const CASES = ['partial', 'more', 'cursor', 'total', 'totallow', 'totalstr', 'feb30', 'offsite', 'loose', 'restore', 'once', 'fresh'];
    const site = (id) => ({ id, name: id, url: `https://${id}.openvibe.test` });
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => Date.parse('2026-12-21T12:00:00Z'), log: null, sites: CASES.filter((c) => c !== 'fresh').map(site) });
    const seedFeeds = createSiteFeeds({ db, fetchImpl, now: () => Date.parse('2026-12-21T12:00:00Z'), log: null, sites: [site('fresh')] });
    const twinFeeds = createSiteFeeds({ db, fetchImpl, now: () => Date.parse('2026-12-21T12:00:00Z'), log: null, sites: [site('twin')] });
    const item = (site, id, d, extra = {}) => ({ id, type: 'note', kind: 'update', title: `Synthetic ${id}`, url: `https://${site}.openvibe.test/n/${id}`, at: at(d), ...extra });
    const post = (id, d, path) => ({ ...item('twin', id, d), type: 'post', url: `https://twin.openvibe.test/p/${path}` });
    const ids = async (site) => (await db.prepare('SELECT source_id FROM feed_items WHERE source_service = ? ORDER BY source_id').all(site)).map((r) => r.source_id);
    const three = (site) => [item(site, 'n19', 19), item(site, 'n16', 16), item(site, 'n10', 10)];
    const two = (site) => [item(site, 'n19', 19), item(site, 'n10', 10)];

    for (const s of CASES) body[s] = { items: three(s) };
    body.twin = { items: [post('n19', 19, 19), post('n16', 16, 16), post('n10', 10, 10)] };
    await feeds.run();
    await twinFeeds.run();
    await seedFeeds.run();
    for (const s of [...CASES, 'twin']) assert.deepStrictEqual(await ids(s), ['n10', 'n16', 'n19'], `${s}: the first list is stored`);

    // (2) A page that declares itself cut, or a malformed row at the 10th: neither proves the 16th withdrawn.
    body.partial = { items: two('partial'), partial: true };
    body.more = { items: two('more'), has_more: true };
    body.cursor = { items: two('cursor'), next_cursor: 'c2' };
    body.total = { items: two('total'), total: 3 };
    body.totallow = { items: two('totallow'), total: 1 };
    body.totalstr = { items: two('totalstr'), total: '3' };
    body.feb30 = { items: [item('feb30', 'n19', 19), { ...item('feb30', 'n10', 10), at: '2026-02-30T08:00:00.000Z' }] };
    body.offsite = { items: [item('offsite', 'n19', 19), { ...item('offsite', 'n10', 10), url: 'https://elsewhere.example/n10' }] };
    body.loose = { items: [item('loose', 'n19', 19), { ...item('loose', 'n10', 10), at: 'Thu, 10 Dec 2026 08:00:00 GMT' }] };
    // (3) The post at /p/19 is listed under a new id; the stored row for that address is n19, which the item updates.
    // The 16th is not listed and the list shrank (two posts where three were): it leaves. A restored row (republished,
    // outside the page) is stored as itself and stays the same way.
    body.twin = { items: [post('n19b', 19, 19), post('n10', 10, 10)] };
    body.restore = { items: two('restore'), restored: [item('restore', 'r15', 15)] };
    // (4) A shortened page, clean and under the limit, is one read: the row waits for a second one. `fresh` is read by
    // a reader that has seen no longer list, so its short page proves nothing.
    body.once = { items: two('once') };
    body.fresh = { items: two('fresh') };
    const freshFeeds = createSiteFeeds({ db, fetchImpl, now: () => Date.parse('2026-12-21T12:00:00Z'), log: null, sites: [site('fresh')] });
    const twoReads = async (...readers) => { for (const r of readers) await r.run(); };

    await feeds.run();
    await twinFeeds.run();
    assert.ok((await ids('twin')).includes('n16') && (await ids('restore')).includes('n16') && (await ids('once')).includes('n16'),
        'once: one shortened page does not remove the 16th, a second read must miss it too');
    sent.once = 'unset';
    await feeds.run();
    assert.strictEqual(sent.once, null, 'once: the second read asks for the whole list, a 304 of the first would ratify the loss');
    assert.ok(!(await ids('once')).includes('n16'), 'once: the second read in a row that misses the 16th removes it');
    // `fresh` is read by a reader with nothing to compare, twice: nothing is proven, nothing leaves.
    await freshFeeds.run();
    await freshFeeds.run();
    assert.ok((await ids('fresh')).includes('n16'), 'fresh: a reader that has seen no longer list proves nothing from a short one');
    for (const s of ['partial', 'more', 'cursor', 'total', 'totallow', 'totalstr', 'feb30']) assert.ok((await ids(s)).includes('n16'), `${s}: a page that says it is cut, or a total or day that contradicts it, proves nothing withdrawn`);
    assert.ok((await ids('offsite')).includes('n16'), 'offsite: a malformed row at the 10th sets no cutoff');
    assert.ok((await ids('loose')).includes('n16'), 'loose: a loose date at the 10th sets no cutoff');

    await twinFeeds.run();
    const twin = await db.prepare("SELECT source_id, url FROM feed_items WHERE source_service = 'twin' ORDER BY source_id").all();
    assert.deepStrictEqual(twin.map((r) => [r.source_id, r.url]), [['n10', 'https://twin.openvibe.test/p/10'], ['n19', 'https://twin.openvibe.test/p/19']],
        'twin: the post listed under a new id keeps its stored row; the post no longer listed (shrunken list) leaves');
    assert.deepStrictEqual(await ids('restore'), ['n10', 'n19', 'r15'], 'restore: the restored row stays; the 16th leaves on the shrunken list');

    // The same two rows on a clean list do prove it: fewer than the three of the last clean list, under the limit.
    const BAD = ['partial', 'more', 'cursor', 'total', 'totallow', 'totalstr', 'feb30', 'offsite', 'loose'];
    for (const s of BAD) body[s] = { items: two(s) };
    body.total = { items: two('total'), total: 2 };
    await twoReads(feeds, feeds);
    for (const s of BAD) assert.deepStrictEqual(await ids(s), ['n10', 'n19'], `${s}: a clean shrunken list, read twice, removes the 16th`);

    // Miss, sighting under a new id, miss. `relist` lists three posts; a clean read naming two leaves the 16th one
    // receipt; the next names /p/16 again under a new id (three posts, as many as before, so it proves nothing for the
    // type and runs no confirmMissing), which updates the stored n16; a third read misses it once more. That is one
    // miss after a sighting, not a second miss in a row: the stored row's receipt was cleared, and it stays.
    const rpost = (id, d) => ({ ...item('relist', id, d), type: 'post', url: `https://relist.openvibe.test/p/${d}` });
    const relistFeeds = createSiteFeeds({ db, fetchImpl, now: () => Date.parse('2026-12-21T12:00:00Z'), log: null, sites: [site('relist')] });
    const receipt = async (id) => {
        const r = await db.prepare(`SELECT m.misses FROM feed_item_misses m JOIN feed_items i ON i.id = m.item_id
            WHERE i.source_service = 'relist' AND i.source_id = ?`).get(id);
        return r ? Number(r.misses) : 0;
    };
    body.relist = { items: [rpost('n19', 19), rpost('n16', 16), rpost('n10', 10)] };
    await relistFeeds.run();
    body.relist = { items: [rpost('n19', 19), rpost('n10', 10)] };
    await relistFeeds.run();
    assert.strictEqual(await receipt('n16'), 1, 'relist: the first miss of the 16th is a receipt');
    body.relist = { items: [rpost('n19', 19), rpost('n16b', 16), rpost('n10', 10)] };
    await relistFeeds.run();
    assert.deepStrictEqual(await ids('relist'), ['n10', 'n16', 'n19'], 'relist: the post under a new id updates its stored row');
    assert.strictEqual(await receipt('n16'), 0, 'relist: seeing the post under a new id clears the stored row\'s receipt');
    body.relist = { items: [rpost('n19', 19), rpost('n10', 10)] };
    await relistFeeds.run();
    assert.ok((await ids('relist')).includes('n16'), 'relist: miss, sighting under a new id, miss is not two misses in a row; the card stays');
    assert.strictEqual(await receipt('n16'), 1, 'relist: the miss after the sighting is a first receipt again');

    console.log('feed-site-feeds-proof: cut or malformed lists keep rows; stored identities stay; clean shrunken lists remove');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
