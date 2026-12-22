'use strict';
// Plan card 31 (SRC-01), durable receipts: a site's list without `withdrawn` removes a row it stopped naming only after
// two reads in a row missed it. One bad read leaves a receipt and the row; a read that names the row again clears the
// receipt; a read that rolls back leaves no receipt; the receipt outlives a restart; the second read is never a 304.
// Synthetic rows only.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { createSiteFeeds } = require('../server/feed/site-feeds');

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-22T12:00:00Z');
    const item = (id, at) => ({ id, type: 'note', kind: 'post', title: `Note ${id}`, url: `https://openvibe.notes/n/${id}`, at });
    const A = item('note_a', '2026-12-22T11:00:00.000Z');
    const B = item('note_b', '2026-12-22T10:00:00.000Z');
    const C = item('note_c', '2026-12-22T09:00:00.000Z');
    let body = { items: [A, B, C] };
    let tag = '"n1"';
    const inm = [];
    const fetchImpl = async (url, opts) => {
        const sent = opts.headers['If-None-Match'] || null;
        inm.push(sent);
        if (sent && sent === tag) return new Response(null, { status: 304 });
        return new Response(JSON.stringify({ site: 'notes', site_name: 'Notes', ...body }), { status: 200, headers: { 'content-type': 'application/json', etag: tag } });
    };
    const sites = [{ id: 'notes', name: 'Notes', url: 'https://openvibe.notes' }];
    let feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites });
    const poll = async () => { t += 60_000; inm.length = 0; return await feeds.run(); };
    const ids = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'notes' ORDER BY source_id").all()).map((x) => x.source_id);
    const misses = async (id) => {
        const r = await db.prepare(`SELECT m.misses FROM feed_item_misses m JOIN feed_items i ON i.id = m.item_id
            WHERE i.source_service = 'notes' AND i.source_id = ?`).get(id);
        return r ? Number(r.misses) : 0;
    };

    // Another site's row and an old row of this site outside the list's time: neither is ever asked about.
    await db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name, occurred_at)
        VALUES ('other', 'note', 'note_b', 'post', 'Not this site', 'https://openvibe.other/b', 'other', 'Other', '2026-12-22T10:00:00Z'),
               ('notes', 'note', 'note_old', 'post', 'History', 'https://openvibe.notes/n/old', 'notes', 'Notes', '2026-12-01T00:00:00Z')`).run();

    await poll();
    assert.deepStrictEqual(await ids(), ['note_a', 'note_b', 'note_c', 'note_old'], 'the first list is stored');

    // One bad read drops note_b from the middle of the list: it stays, with one receipt, and no validator is kept.
    body = { items: [A, C] };
    tag = '"n2"';
    let r = await poll();
    assert.strictEqual(r.changed, 1);
    assert.deepStrictEqual(await ids(), ['note_a', 'note_b', 'note_c', 'note_old'], 'one read that misses a row does not remove it');
    assert.strictEqual(await misses('note_b'), 1, 'the miss is a receipt');
    // The next poll asks for the whole list again (no 304 of the first answer) and misses note_b a second time.
    await poll();
    assert.deepStrictEqual(inm, [null], 'a miss waiting for its second read asks for the whole list, not a 304');
    assert.deepStrictEqual(await ids(), ['note_a', 'note_c', 'note_old'], 'the second read in a row that misses it removes it');
    // The site lists it again: it comes back, with no receipt.
    body = { items: [A, B, C] };
    tag = '"n3"';
    await poll();
    assert.deepStrictEqual(await ids(), ['note_a', 'note_b', 'note_c', 'note_old']);
    assert.strictEqual(await misses('note_b'), 0, 'a row back in the list has no receipt');

    // A miss, then a read that names the row again, then a miss: never two in a row, so the row stays.
    body = { items: [A, C] }; tag = '"n4"';
    await poll();
    assert.strictEqual(await misses('note_b'), 1);
    body = { items: [A, B, C] }; tag = '"n5"';
    await poll();
    assert.strictEqual(await misses('note_b'), 0, 'naming it again clears the receipt');
    body = { items: [A, C] }; tag = '"n6"';
    await poll();
    assert.deepStrictEqual(await ids(), ['note_a', 'note_b', 'note_c', 'note_old'], 'miss, seen, miss is not two misses in a row');
    assert.strictEqual(await misses('note_b'), 1);

    // A read that fails partway rolls back whole: its miss is not counted, so note_b is still here with one receipt.
    body = { items: [item('note_d', '2026-12-22T11:30:00.000Z'), A, C] }; tag = '"n7"';
    const upsert = store.upsertItem;
    store.upsertItem = async (...args) => { if (args[1] && args[1].source_id === 'note_d') throw new Error('write failed'); return await upsert(...args); };
    try { r = await poll(); } finally { store.upsertItem = upsert; }
    assert.strictEqual(r.changed, 0, 'the failed read changed nothing');
    assert.deepStrictEqual(await ids(), ['note_a', 'note_b', 'note_c', 'note_old'], 'a rolled-back read removes nothing');
    assert.strictEqual(await misses('note_b'), 1, 'and counts no miss');

    // The receipt is in the database: a new reader (a restart) asks without a validator and its miss is the second.
    feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites });
    await poll();
    assert.deepStrictEqual(inm, [null], 'the retry after a restart is unconditional');
    assert.deepStrictEqual(await ids(), ['note_a', 'note_c', 'note_d', 'note_old'], 'the second miss in a row removes note_b; history stays');
    assert.strictEqual(await misses('note_b'), 0, 'the removed row takes its receipt with it');
    const other = await db.prepare("SELECT title FROM feed_items WHERE source_service = 'other' AND source_id = 'note_b'").get();
    assert.ok(other && other.title === 'Not this site', 'another site\'s row with the same id is never touched');

    // Nothing waits now: the validator is kept and the next poll gets a 304.
    await poll();
    assert.deepStrictEqual(inm, ['"n7"'], 'with no receipt waiting, the next poll is conditional');

    // The empty list on the generic path names no type, so it removes nothing (explicit `withdrawn` handles that).
    body = { items: [] }; tag = '"n8"';
    await poll();
    assert.deepStrictEqual(await ids(), ['note_a', 'note_c', 'note_d', 'note_old'], 'an empty list without withdrawals removes nothing');
    console.log('feed-site-feeds-misses: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
