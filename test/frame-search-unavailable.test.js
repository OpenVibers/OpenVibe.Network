'use strict';
// Actual navbar-facing routes, synthetic anonymous searches only. Both servers are loopback and all other fetches are denied.
const assert = require('node:assert/strict');
const http = require('node:http');
const realFetch = globalThis.fetch;
let denied = 0;
globalThis.fetch = (input, ...opts) => {
    const u = new URL(typeof input === 'string' ? input : input.url || input.href);
    if (u.hostname !== '127.0.0.1') { denied++; throw Error('nonlocal fetch forbidden'); }
    return realFetch(input, ...opts);
};
const express = require('express');
const { getDb } = require('../server/db/database');
const { createFrameService } = require('../server/frame/service');

(async () => {
    let mode = 'down', count = 0;
    const search = http.createServer((req, res) => {
        count++;
        res.setHeader('content-type', 'application/json');
        if (mode === 'down') { res.statusCode = 503; return res.end('{}'); }
        if (mode === 'bad-json') return res.end('not JSON');
        if (mode === 'bad-shape') return res.end('{}');
        const suggest = new URL(req.url, 'http://fixture.invalid').pathname.endsWith('/suggest');
        res.end(JSON.stringify(suggest ? { suggestions: [] } : { results: [], groups: {}, answer: null, citations: [], route: { explain: [], cost_usd: 0 }, next_cursor: null }));
    });
    let server;
    try {
        await new Promise(ok => search.listen(0, '127.0.0.1', ok));
        const svc = await createFrameService(getDb(), { services: { search: { internalUrl: `http://127.0.0.1:${search.address().port}` } } }, null);
        const app = express();
        app.use('/api/frame', svc.router);
        server = app.listen(0, '127.0.0.1');
        await new Promise(ok => server.once('listening', ok));
        const get = async (kind, q) => {
            const r = await fetch(`http://127.0.0.1:${server.address().port}/api/frame/${kind}?q=${encodeURIComponent(q)}`);
            return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() };
        };
        for (const [kind, field, ttl] of [['suggest', 'suggestions', 30], ['query', 'results', 60]]) {
            const before = count;
            const blank = await get(kind, '');
            assert.equal(blank.status, 200); assert.deepEqual(blank.body[field], []); assert.equal(count, before);
            for (const failure of ['down', 'bad-json', 'bad-shape']) {
                mode = failure;
                const r = await get(kind, failure);
                assert.equal(r.status, 503, `${kind}: ${failure} is not a successful empty search`);
                assert.match(r.cache, /no-store/); assert.equal(r.body.error, 'Search is unavailable');
                mode = 'empty';
                const recovered = await get(kind, failure);
                assert.equal(recovered.status, 200); assert.deepEqual(recovered.body[field], [], 'the same question recovers to a real no-match answer');
                assert.equal(recovered.cache, `public, max-age=${ttl}`);
                const hit = count;
                mode = 'down';
                const cached = await get(kind, failure);
                assert.equal(cached.status, 200); assert.deepEqual(cached.body[field], []); assert.equal(count, hit, 'a valid cached answer is still valid without another call');
            }
        }
        assert.equal(denied, 0, 'no nonlocal fetch attempted');
        console.log('frame-search-unavailable: 2 routes × 3 failure/recovery/cache controls; empty input and genuine empties remain successful');
    } finally { if (server) server.close(); search.close(); }
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
