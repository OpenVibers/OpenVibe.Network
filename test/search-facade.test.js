'use strict';
// Search for agents (plan-agent-web item 04): OpenVibe.Network's cross-site GET|QUERY /.well-known/search delegates
// to OpenVibe.Search's fabric over operator config with network,web default scopes and site= filter, returns Markdown
// passages with twin URL and score (public only anonymously), forwards Authorization for signed-in fabric rules,
// caches anonymous GET with ETag, handles empty/huge/bad inputs locally, and maps upstream failure to 503 Retry-After.
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { searchFacade } = require('../server/search-facade');

let searchCalls = [];
let searchStatus = 200;
let searchAnswer = {
    results: [
        { title: 'Solstice guide', url: 'https://openvibe.blog/p/solstice', snippet: 'A public passage about solstice.', score: 0.91, site: 'openvibe.blog' },
        { title: 'Other', url: 'https://openvibe.wiki/p/other', snippet: 'Another site.', score: 0.42, site: 'openvibe.wiki' },
    ],
};
const searchServer = http.createServer((req, res) => {
    searchCalls.push({ url: req.url, auth: req.headers.authorization || null });
    res.statusCode = searchStatus;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(searchStatus === 200 ? searchAnswer : { error: 'down' }));
});
const queryHttp = (base, path, body) => new Promise((resolve, reject) => {
    const u = new URL(path, base);
    const req = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, method: 'QUERY', headers: { 'content-type': 'text/plain' } }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
});

(async () => {
    await new Promise((resolve) => searchServer.listen(0, '127.0.0.1', resolve));
    const app = express();
    app.use(searchFacade({ config: { services: { search: { internalUrl: `http://127.0.0.1:${searchServer.address().port}` } } }, log: { warn() {} } }));
    app.use((req, res) => res.status(404).end());
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const first = await fetch(`${base}/.well-known/search?q=solstice&limit=99`);
        assert.equal(first.status, 200);
        assert.equal(first.headers.get('content-type'), 'text/markdown; charset=utf-8');
        assert.equal(first.headers.get('cache-control'), 'public, max-age=60');
        assert.match(first.headers.get('vary'), /Accept/);
        assert.match(first.headers.get('vary'), /Authorization/);
        const text = await first.text();
        assert.match(text, /^# Search results for: "solstice"/);
        assert.match(text, /## https:\/\/openvibe\.blog\/p\/solstice\.md \(score: 0\.91\)/);
        assert.match(text, /A public passage about solstice\./);
        let target = new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`);
        assert.equal(target.pathname, '/api/v1/query');
        assert.equal(target.searchParams.get('q'), 'solstice');
        assert.equal(target.searchParams.get('scopes'), 'network,web');
        assert.equal(target.searchParams.get('limit'), '10');
        assert.equal(searchCalls[0].auth, null, 'anonymous forwards no bearer');
        const etag = first.headers.get('etag');
        const cached = await fetch(`${base}/.well-known/search?q=solstice&limit=99`, { headers: { 'if-none-match': etag } });
        assert.equal(cached.status, 304);
        assert.equal(await cached.text(), '');

        searchCalls = [];
        const narrowed = await fetch(`${base}/.well-known/search?q=solstice&site=openvibe.blog&scopes=network`);
        assert.equal(narrowed.status, 200);
        target = new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`);
        assert.equal(target.searchParams.get('site'), 'openvibe.blog');
        assert.equal(target.searchParams.get('scopes'), 'network');

        searchCalls = [];
        const signed = await fetch(`${base}/.well-known/search?q=solstice`, { headers: { authorization: 'Bearer person-jwt' } });
        assert.equal(signed.status, 200);
        assert.equal(searchCalls[0].auth, 'Bearer person-jwt', 'signed-in caller token is forwarded to the fabric');
        assert.equal(signed.headers.get('cache-control'), 'no-store');

        searchCalls = [];
        const queried = await queryHttp(base, '/.well-known/search', 'solstice');
        assert.equal(queried.status, 200);
        assert.match(queried.headers.vary, /Accept/);
        assert.match(queried.headers.vary, /Authorization/);
        assert.equal(new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`).searchParams.get('q'), 'solstice');
        assert.match(queried.text, /Solstice guide/);

        searchCalls = [];
        const empty = await fetch(`${base}/.well-known/search?q=`);
        assert.equal(empty.status, 200);
        assert.match(await empty.text(), /No query was given/);
        const huge = await fetch(`${base}/.well-known/search?q=${'x'.repeat(201)}`);
        assert.equal(huge.status, 400);
        assert.match(await huge.text(), /too long/);
        assert.equal((await fetch(`${base}/.well-known/search?q=solstice&scopes=bogus`)).status, 400);
        assert.equal((await fetch(`${base}/.well-known/search?q=solstice&site=bad site`)).status, 400);
        assert.equal(searchCalls.length, 0, 'invalid local input never calls Search');

        searchStatus = 503;
        const down = await fetch(`${base}/.well-known/search?q=solstice`);
        assert.equal(down.status, 503);
        assert.equal(down.headers.get('retry-after'), '30');
        assert.match(await down.text(), /unavailable/i);
        console.log('network-search-facade: cross-site Markdown passages with twin/score, network,web default, site/scopes, auth forwarding, public ETag cache, local input guards and 503 Retry-After pass');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await new Promise((resolve) => searchServer.close(resolve));
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
