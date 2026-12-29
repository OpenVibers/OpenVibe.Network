'use strict';
// Plan card 31 (SRC-01) with consumer acknowledgement (#1633): a read whose acknowledgement fails has still committed,
// so its ETag is not accepted (the next poll re-reads) but what it proved about the list stays. A later clean list that
// names fewer of the type than that read did is a proven shrink, and the row it drops leaves after two reads.
// Synthetic rows only.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-22T12:00:00Z');
    const item = (id, at) => ({ id, type: 'note', kind: 'post', title: `Note ${id}`, url: `https://openvibe.acknotes/n/${id}`, at });
    const A = item('note_a', '2026-12-22T11:00:00.000Z');
    const B = item('note_b', '2026-12-22T10:00:00.000Z');
    const C = item('note_c', '2026-12-22T09:00:00.000Z');
    const D = item('note_d', '2026-12-22T11:30:00.000Z');
    let items = [A, B, C];
    let tag = '"k1"';
    let ackOk = true;
    let n = 0;
    const sent = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        if ((opts.method || 'GET') === 'GET') {
            const inm = (opts.headers || {})['If-None-Match'] || null;
            sent.push(inm);
            if (inm && inm === tag) return new Response(null, { status: 304 });
            n++;
            const ack = String(n % 10).repeat(32);
            return new Response(JSON.stringify({ site: 'acknotes', site_name: 'Ack Notes', items, ack }), { status: 200, headers: { 'content-type': 'application/json', etag: tag } });
        }
        if (u.pathname === '/api/v1/feed/public/ack') {
            return ackOk ? new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 503 });
        }
        return new Response('{}', { status: 404 });
    };
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'acknotes', name: 'Ack Notes', url: 'https://openvibe.acknotes' }] });
    const poll = async () => { t += 60_000; sent.length = 0; return await feeds.run(); };
    const ids = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'acknotes' ORDER BY source_id").all()).map((x) => x.source_id);

    await poll();
    assert.deepStrictEqual(await ids(), ['note_a', 'note_b', 'note_c'], 'the first list is stored');

    // A newer note arrives and the list grows to four; this read commits but its acknowledgement fails.
    items = [D, A, B, C]; tag = '"k2"'; ackOk = false;
    await poll();
    assert.deepStrictEqual(await ids(), ['note_a', 'note_b', 'note_c', 'note_d'], 'the read with a failed ack committed');
    ackOk = true;

    // Main's rule: the failed ack's ETag was not accepted, so the next poll asks for the whole list.
    items = [D, A, C]; tag = '"k3"';
    await poll();
    assert.deepStrictEqual(sent, [null], 'after a failed acknowledgement the next poll sends no validator');
    assert.deepStrictEqual(await ids(), ['note_a', 'note_b', 'note_c', 'note_d'], 'one shortened read removes nothing');
    // The second clean read naming three of the four the failed-ack read named: note_b leaves.
    await poll();
    assert.deepStrictEqual(await ids(), ['note_a', 'note_c', 'note_d'],
        'a shrink below what a committed read with a failed ack named is proven: the dropped row leaves on the second read');

    console.log('feed-site-feeds-ack-proof: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
