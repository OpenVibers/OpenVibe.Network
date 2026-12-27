'use strict';
// The slow sweep and the consumer acknowledgement together (#1600 merged with #1633): a read whose body committed but
// whose ack POST failed still tells the sweep what the site lists now. The sweep never asks a page the newest
// committed list names, and it asks a row that list dropped. The ETag stays cleared, as main's ack rule requires.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-22T12:00:00Z');
    let body = null;
    let ackOk = false;
    const asked = [];
    const gets = [];
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        const method = opts.method || 'GET';
        if (u.pathname === '/api/v1/feed/public' && method === 'GET') {
            gets.push((opts.headers || {})['If-None-Match'] || null);
            return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', etag: `"${body.ack}"` } });
        }
        if (u.pathname === '/api/v1/feed/public/ack') return new Response('{}', { status: ackOk ? 200 : 503 });
        asked.push(`${method} ${u.pathname}`);
        return new Response(null, { status: 200 });
    };
    const quest = (id, at) => ({ id, type: 'quest', kind: 'quest', title: `Ack sweep ${id}`, url: `https://openvibe.acksweep/q/${id}`, at });
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, drill: false, sites: [
        { id: 'acksweep', name: 'Ack Sweep', url: 'https://openvibe.acksweep' },
    ] });

    // The first read commits, its ack fails: the sweep still knows the list, so it asks none of the listed rows.
    body = { site: 'acksweep', items: [quest('one', '2026-12-22T10:00:00Z')], ack: 'a'.repeat(32) };
    await feeds.run();
    const one = await db.prepare("SELECT via FROM feed_items WHERE source_service = 'acksweep' AND source_id = 'one'").get();
    assert.strictEqual(one && one.via, 'site', 'the row was stored by the reader');
    assert.deepStrictEqual(await feeds.sweep(), { asked: 0, removed: 0 }, 'a listed row is not asked, ack or no ack');
    assert.deepStrictEqual(asked, []);

    // The next read drops "one" and lists "two"; its ack fails too. The sweep asks "one" (dropped), never "two".
    t += 5 * 60 * 1000;
    body = { site: 'acksweep', items: [quest('two', '2026-12-22T11:00:00Z')], ack: 'b'.repeat(32) };
    await feeds.run();
    assert.strictEqual(gets[gets.length - 1], null, 'after a failed ack the read is unconditional');
    const swept = await feeds.sweep();
    assert.deepStrictEqual(asked, ['HEAD /q/one'], 'the sweep asks the dropped row and not the one the committed list names');
    assert.deepStrictEqual(swept, { asked: 1, removed: 0 });

    // A later read whose ack succeeds keeps its ETag (main's rule), and the sweep still never asks "two".
    t += 5 * 60 * 1000;
    ackOk = true;
    await feeds.run();
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.strictEqual(gets[gets.length - 1], `"${'b'.repeat(32)}"`, 'the ETag is kept once the ack goes through');
    t += 25 * 60 * 60 * 1000;
    await feeds.sweep();
    assert.ok(!asked.includes('HEAD /q/two'), 'a row the site lists is never asked');

    console.log('feed-site-feeds-ack-sweep: a failed acknowledgement still tells the sweep what the site lists');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
