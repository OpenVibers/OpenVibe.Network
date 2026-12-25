'use strict';
// Consumer acknowledgement for ambiguous feed disconnects: Network polls with X-Feed-Ack: 1, applies a 200 body,
// then POSTs /api/v1/feed/public/ack before accepting its ETag. When the acknowledgement fails, the old ETag is not
// accepted and the next poll re-reads the body and retries the acknowledgement.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-22T12:00:00Z');
    const tokenA = 'a'.repeat(32);
    const tokenB = 'b'.repeat(32);
    const calls = [];
    let tag = '"ack1"';
    let body = {
        site: 'acktest', site_name: 'Ack Test',
        items: [{ id: 'ack_quest_1', type: 'quest', kind: 'quest', title: 'Ack quest one', url: 'https://openvibe.acktest/q/one', at: '2026-12-22T10:00:00Z' }],
        withdrawn: [], restored: [], ack: tokenA,
    };
    let ackMode = 'ok';
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(url);
        calls.push({ path: u.pathname, query: u.search, method: opts.method || 'GET', headers: opts.headers || {} });
        if ((opts.method || 'GET') === 'GET') {
            if ((opts.headers || {})['If-None-Match'] === tag) return new Response(null, { status: 304 });
            return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', etag: tag } });
        }
        if (u.pathname === '/api/v1/feed/public/ack') {
            if (ackMode === 'fail') return new Response('{"error":"temporarily unavailable"}', { status: 503 });
            if (ackMode === 'throw') throw new Error('ack connection lost');
            return new Response(JSON.stringify({ ok: true, acknowledged: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
    };
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [
        { id: 'acktest', name: 'Ack Test', url: 'https://openvibe.acktest' },
    ] });

    let r = await feeds.run();
    assert.deepStrictEqual(r, { asked: 1, changed: 1, created: 1, missing: 0 });
    const get1 = calls.find((c) => c.method === 'GET');
    assert.strictEqual(get1.headers['X-Feed-Ack'], '1', 'the poll advertises consumer acknowledgement support');
    const ack1 = calls.find((c) => c.method === 'POST');
    assert.strictEqual(ack1.path, '/api/v1/feed/public/ack');
    assert.strictEqual(ack1.query, `?ack=${tokenA}`, 'the response body is applied before its ack is sent');
    assert.strictEqual(calls.indexOf(ack1), 1, 'the ack follows the GET and its applied body');
    let rows = await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'acktest' ORDER BY source_id").all();
    assert.deepStrictEqual(rows.map((x) => x.source_id), ['ack_quest_1']);

    calls.length = 0;
    t += 5 * 60 * 1000;
    r = await feeds.run();
    assert.deepStrictEqual(r, { asked: 1, changed: 0, created: 0, missing: 0 });
    assert.strictEqual(calls.length, 1, '304 refresh neither re-acks nor re-reads the body');
    assert.strictEqual(calls[0].headers['If-None-Match'], '"ack1"', 'the ETag is accepted only after the ack succeeded');

    // A failed acknowledgement keeps the validator cleared so the next pass re-reads and retries, without losing rows.
    tag = '"ack2"';
    body = {
        site: 'acktest', site_name: 'Ack Test',
        items: [
            body.items[0],
            { id: 'ack_quest_2', type: 'quest', kind: 'quest', title: 'Ack quest two', url: 'https://openvibe.acktest/q/two', at: '2026-12-22T11:00:00Z' },
        ],
        withdrawn: [], restored: [], ack: tokenB,
    };
    ackMode = 'fail';
    calls.length = 0;
    t += 5 * 60 * 1000;
    r = await feeds.run();
    assert.strictEqual(r.changed, 1);
    assert.strictEqual(calls.filter((c) => c.method === 'POST').length, 1);
    rows = await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'acktest' ORDER BY source_id").all();
    assert.deepStrictEqual(rows.map((x) => x.source_id), ['ack_quest_1', 'ack_quest_2'], 'rows applied even when ack is pending');

    calls.length = 0;
    ackMode = 'throw';
    t += 5 * 60 * 1000;
    await feeds.run();
    const retryGet = calls.find((c) => c.method === 'GET');
    assert.strictEqual(retryGet.headers['If-None-Match'], undefined, 'a failed ack did not keep the old or new ETag');
    assert.strictEqual(calls.filter((c) => c.method === 'POST').length, 1, 'the next pass retries the acknowledgement');

    calls.length = 0;
    ackMode = 'ok';
    t += 5 * 60 * 1000;
    r = await feeds.run();
    assert.strictEqual(calls.find((c) => c.method === 'GET').headers['If-None-Match'], undefined, 'still unconditional after the throw');
    assert.strictEqual(calls.filter((c) => c.method === 'POST')[0].query, `?ack=${tokenB}`);
    rows = await db.prepare("SELECT COUNT(*)::int AS n FROM feed_items WHERE source_service = 'acktest'").get();
    assert.strictEqual(Number(rows.n), 2, 're-reading after a failed ack is idempotent');

    calls.length = 0;
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.deepStrictEqual(calls.map((c) => [c.method, c.headers['If-None-Match'] || null]), [['GET', '"ack2"']], 'ETag accepted after a successful retry, then 304');

    console.log('feed-site-feeds-ack: consumer acknowledgement commits after apply and retries on failure');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
