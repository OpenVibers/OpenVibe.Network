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

    // The receipt is in the database, but a new reader (a restart) has seen no clean list to compare this one with, so
    // its read proves nothing: it removes nothing and leaves the receipt as it was (SRC-01: a shortened page proves
    // nothing by itself). It also asks without a validator, as the receipt is still waiting.
    const X = item('note_x', '2026-12-22T08:00:00.000Z');
    body = { items: [item('note_d', '2026-12-22T11:30:00.000Z'), A, C, X] }; tag = '"n7"';
    feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites });
    await poll();
    assert.deepStrictEqual(inm, [null], 'the retry after a restart is unconditional');
    assert.deepStrictEqual(await ids(), ['note_a', 'note_b', 'note_c', 'note_d', 'note_old', 'note_x'], 'a restarted reader that has nothing to compare removes nothing');
    assert.strictEqual(await misses('note_b'), 1, 'and keeps the receipt');
    // Now the list is shorter than the one just seen: the second miss in a row removes note_b; history stays.
    body = { items: [item('note_d', '2026-12-22T11:30:00.000Z'), A, C] }; tag = '"n8a"';
    await poll();
    assert.deepStrictEqual(await ids(), ['note_a', 'note_c', 'note_d', 'note_old', 'note_x'], 'the second miss in a row removes note_b; history stays');
    assert.strictEqual(await misses('note_b'), 0, 'the removed row takes its receipt with it');
    const other = await db.prepare("SELECT title FROM feed_items WHERE source_service = 'other' AND source_id = 'note_b'").get();
    assert.ok(other && other.title === 'Not this site', 'another site\'s row with the same id is never touched');

    // Nothing waits now: the validator is kept and the next poll gets a 304.
    await poll();
    assert.deepStrictEqual(inm, ['"n8a"'], 'with no receipt waiting, the next poll is conditional');

    // The empty list on the generic path names no type, so it removes nothing (explicit `withdrawn` handles that).
    body = { items: [] }; tag = '"n8"';
    await poll();
    assert.deepStrictEqual(await ids(), ['note_a', 'note_c', 'note_d', 'note_old', 'note_x'], 'an empty list without withdrawals removes nothing');
    // coverage-sighting-matrix (review of #1628): only two whole, believable reads in a row that miss a row remove it.
    // A page marked partial or one dating an item impossibly infers no removal; a sighting in `items` (also on a read
    // with `withdrawn`) or in `restored` clears the receipt, so miss → sighting → miss removes nothing.
    {
        const K1 = { ...item('cv_k1', '2026-12-22T11:00:00.000Z'), url: 'https://openvibe.cover/n/cv_k1' };
        const V = { ...item('cv_v', '2026-12-22T10:00:00.000Z'), url: 'https://openvibe.cover/n/cv_v' };
        const K2 = { ...item('cv_k2', '2026-12-22T09:00:00.000Z'), url: 'https://openvibe.cover/n/cv_k2' };
        let page = { items: [K1, V, K2] };
        let n = 0;
        const coverInm = [];
        const coverFetch = async (url, opts) => {
            coverInm.push(opts.headers['If-None-Match'] || null);
            n++;
            return new Response(JSON.stringify({ site: 'cover', site_name: 'Cover', ...page }), { status: 200, headers: { 'content-type': 'application/json', etag: `"c${n}"` } });
        };
        const cover = createSiteFeeds({ db, fetchImpl: coverFetch, now: () => t, log: null, sites: [{ id: 'cover', name: 'Cover', url: 'https://openvibe.cover' }] });
        const read = async (p) => { page = p; t += 60_000; return await cover.run(); };
        const coverIds = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'cover' ORDER BY source_id").all()).map((x) => x.source_id);
        const coverMisses = async (id) => {
            const row = await db.prepare(`SELECT m.misses FROM feed_item_misses m JOIN feed_items i ON i.id = m.item_id
                WHERE i.source_service = 'cover' AND i.source_id = ?`).get(id);
            return row ? Number(row.misses) : 0;
        };
        await db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name, occurred_at)
            VALUES ('cover', 'note', 'cv_hist', 'post', 'History', 'https://openvibe.cover/n/cv_hist', 'cover', 'Cover', '2026-12-01T00:00:00Z')`).run();
        const all = ['cv_hist', 'cv_k1', 'cv_k2', 'cv_v'];
        await read({ items: [K1, V, K2] });
        assert.deepStrictEqual(await coverIds(), all, 'matrix: the first list is stored');

        // Two pages that say they are partial, in each way a list can say it, infer nothing.
        for (const mark of [{ partial: true }, { complete: false }, { truncated: true }, { sources: { notes: 'ok', posts: 'error' } }]) {
            await read({ items: [K1, K2], ...mark });
            await read({ items: [K1, K2], ...mark });
            assert.deepStrictEqual(await coverIds(), all, `matrix: two pages marked ${JSON.stringify(mark)} remove nothing`);
            assert.strictEqual(await coverMisses('cv_v'), 0, `matrix: a page marked ${JSON.stringify(mark)} leaves no receipt`);
        }
        // A miss, then a partial page, then a miss: the partial page breaks the chain, so the row stays.
        await read({ items: [K1, K2] });
        assert.strictEqual(await coverMisses('cv_v'), 1);
        await read({ items: [K1, K2], partial: true });
        assert.strictEqual(await coverMisses('cv_v'), 0, 'matrix: a partial page clears the receipts');
        await read({ items: [K1, K2] });
        assert.deepStrictEqual(await coverIds(), all, 'matrix: miss, partial, miss is not two whole misses in a row');
        await read({ items: [K1, V, K2] });
        assert.strictEqual(await coverMisses('cv_v'), 0);

        // An impossible date: the listed row itself unparsable (it is named, never missed), and a date that would stretch
        // the list's time over all history (1970) or one far ahead (9999). Two such reads infer no removal.
        for (const [label, p] of [
            ['an unparsable date on a listed row', { items: [K1, { ...V, at: '2026-13-01T00:00:00Z' }, K2] }],
            ['a 1970 date', { items: [K1, { ...K2, at: '1970-01-01T00:00:00.000Z' }] }],
            ['a 9999 date', { items: [{ ...K1, at: '9999-12-31T00:00:00.000Z' }, K2] }],
            // Impossible calendar days Date.parse rolls over into a real one (review of #1628): each would stretch the
            // list's time back to March or May and, believed, remove cv_v and the history row cv_hist.
            ['an impossible calendar day (Feb 30)', { items: [K1, { ...K2, at: '2026-02-30T09:00:00.000Z' }] }],
            ['an impossible calendar day (Apr 31)', { items: [K1, { ...K2, at: '2026-04-31T09:00:00.000Z' }] }],
            ['Feb 29 of a common year', { items: [K1, { ...K2, at: '2026-02-29T09:00:00.000Z' }] }],
            ['an impossible day written loosely', { items: [K1, { ...K2, at: 'Feb 30 2026 09:00 UTC' }] }],
        ]) {
            await read(p);
            await read(p);
            const left = await coverIds();
            for (const id of all) assert.ok(left.includes(id), `matrix: two reads with ${label} keep ${id}`);
            assert.strictEqual(await coverMisses('cv_v'), 0, `matrix: ${label} leaves no receipt`);
            assert.strictEqual(await coverMisses('cv_hist'), 0, `matrix: ${label} leaves no receipt on history`);
            await read({ items: [K1, V, K2] });
        }
        assert.deepStrictEqual(await coverIds(), all);
        // Control: a real leap day is a believable date, so its read counts a miss (then a partial page clears it).
        await read({ items: [K1, { ...K2, at: '2024-02-29T09:00:00.000Z' }] });
        assert.strictEqual(await coverMisses('cv_v'), 1, 'matrix: a real leap day is believed');
        await read({ items: [K1, V, K2], partial: true });
        assert.strictEqual(await coverMisses('cv_v'), 0);
        assert.strictEqual(await coverMisses('cv_hist'), 0);
        await read({ items: [K1, V, K2] });
        assert.deepStrictEqual(await coverIds(), all);

        // Miss → a sighting on a read with `withdrawn` → miss: the receipt is cleared and nothing is removed.
        await read({ items: [K1, K2] });
        assert.strictEqual(await coverMisses('cv_v'), 1);
        await read({ items: [K1, V, K2], withdrawn: [] });
        assert.strictEqual(await coverMisses('cv_v'), 0, 'matrix: an explicit read that names the row clears its receipt');
        await read({ items: [K1, K2] });
        assert.deepStrictEqual(await coverIds(), all, 'matrix: miss, explicit sighting, miss removes nothing');
        assert.strictEqual(await coverMisses('cv_v'), 1);
        await read({ items: [K1, V, K2] });

        // Miss → a sighting in `restored` (no `withdrawn`) → miss: the restored row is named, so it is never missed.
        await read({ items: [K1, K2] });
        assert.strictEqual(await coverMisses('cv_v'), 1);
        await read({ items: [K1, K2], restored: [V] });
        assert.deepStrictEqual(await coverIds(), all, 'matrix: a read that restores the row does not remove it');
        assert.strictEqual(await coverMisses('cv_v'), 0, 'matrix: a restored sighting clears the receipt');
        await read({ items: [K1, K2] });
        assert.deepStrictEqual(await coverIds(), all, 'matrix: miss, restored sighting, miss removes nothing');
        assert.strictEqual(await coverMisses('cv_v'), 1);

        // Controls: the next whole miss is the second in a row and removes it (unconditionally asked); history stays.
        coverInm.length = 0;
        await read({ items: [K1, K2] });
        assert.deepStrictEqual(coverInm, [null], 'matrix: a waiting receipt makes the next read unconditional');
        assert.deepStrictEqual(await coverIds(), ['cv_hist', 'cv_k1', 'cv_k2'], 'matrix: two genuine misses in a row still remove the row');
    }

    console.log('feed-site-feeds-misses: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
