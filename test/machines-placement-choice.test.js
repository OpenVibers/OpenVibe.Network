'use strict';
// Your machines: the person's choice of machines (the owner, 12-13: official only by default, community by choice).
// Network relays GET / PUT /api/v1/me/placement to OpenVibe.Run with the person's own token and keeps nothing; the page
// draws the switch above the list.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { placementRouter } = require('../server/registry/placement');

(async () => {
    const seen = [];
    const fakeRun = async (url, init) => {
        seen.push({ url, method: init.method, auth: init.headers.authorization, body: init.body || null });
        const community = init.method === 'PUT' ? JSON.parse(init.body).community : false;
        return new Response(JSON.stringify({ community, official_only: !community }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const app = express();
    app.use((req, _res, next) => { if (req.headers['x-test-token']) req.token = req.headers['x-test-token']; next(); });
    app.use('/api/v1/me/placement', placementRouter({ config: { services: { run: { internalUrl: 'http://run.test:4920/' } } }, fetchImpl: fakeRun }));
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/me/placement`;
    try {
        assert.strictEqual((await fetch(base)).status, 401, 'signed out: refused, Run never asked');
        assert.strictEqual(seen.length, 0);
        const got = await (await fetch(base, { headers: { 'x-test-token': 'tok-a' } })).json();
        assert.deepStrictEqual(got, { community: false, official_only: true });
        const put = await fetch(base, { method: 'PUT', headers: { 'x-test-token': 'tok-a', 'content-type': 'application/json' }, body: JSON.stringify({ community: true, extra: 'ignored' }) });
        assert.deepStrictEqual(await put.json(), { community: true, official_only: false });
        assert.deepStrictEqual(seen.map((s) => [s.url, s.method, s.auth, s.body]), [
            ['http://run.test:4920/api/v1/me/placement', 'GET', 'Bearer tok-a', null],
            ['http://run.test:4920/api/v1/me/placement', 'PUT', 'Bearer tok-a', '{"community":true}'],
        ], 'the person\'s own token, only the choice passed on');
    } finally { server.close(); }
    // The page: the switch above the list, off unless the person chose community machines, the risk said plainly.
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'machines.js'), 'utf8');
    assert.match(page, /'Use community machines too'/);
    assert.match(page, /Official machines only\. /);
    assert.match(page, /their owner could look inside it/);
    assert.match(page, /listEl\.before\(b\)/, 'above the list, once');
    console.log('machines placement choice: relayed with the person\'s token, nothing kept, the switch said plainly');
})().catch((e) => { console.error(e); process.exit(1); });
