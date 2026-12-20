'use strict';
// Search for agents (plan-agent-web item 04): OpenVibe.Network's cross-site GET|QUERY /.well-known/search delegates
// to OpenVibe.Search's fabric over operator config with network,web default scopes and site= filter, returns Markdown
// passages with twin URL and score (public only anonymously), forwards Authorization for signed-in fabric rules,
// never caches Exposed excerpts publicly (Search's no-store policy), keeps per-caller budgets, preserves upstream auth/throttling
// statuses and backoff, keeps HEAD nonbillable, handles empty/huge/bad inputs and unindexed scopes, and maps failure to 503.
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { searchFacade } = require('../server/search-facade');

let searchCalls = [];
let searchStatus = 200;
let searchHeaders = {};
let searchAnswer = {
    results: [
        { title: 'Solstice guide', url: 'https://openvibe.blog/p/solstice', snippet: 'A public passage about solstice.', score: 0.91, site: 'openvibe.blog' },
        { title: 'Other', url: 'https://openvibe.wiki/p/other', snippet: 'Another site.', score: 0.42, site: 'openvibe.wiki' },
    ],
};
const searchServer = http.createServer((req, res) => {
    searchCalls.push({ url: req.url, auth: req.headers.authorization || null, xff: req.headers['x-forwarded-for'] || null });
    res.statusCode = searchStatus;
    res.setHeader('content-type', 'application/json');
    for (const [k, v] of Object.entries(searchHeaders)) res.setHeader(k, v);
    res.end(JSON.stringify(searchStatus === 200 ? searchAnswer : { error: 'down' }));
});
const queryHttp = (base, path, body, { headers = {}, chunks = null } = {}) => new Promise((resolve, reject) => {
    const u = new URL(path, base);
    const req = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, method: 'QUERY', headers: { 'content-type': 'text/plain', ...headers } }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (chunks) { for (const c of chunks) req.write(c); req.end(); }
    else req.end(body);
});

(async () => {
    await new Promise((resolve) => searchServer.listen(0, '127.0.0.1', resolve));
    const makeApp = () => {
        const app = express();
        // The real server's body-parser order: QUERY is left to the facade, which reads plain text or JSON itself.
        const jsonBody = express.json({ limit: '1mb' });
        const urlencoded = express.urlencoded({ extended: true });
        app.use((req, res, next) => (req.method === 'QUERY' ? next() : jsonBody(req, res, next)));
        app.use((req, res, next) => (req.method === 'QUERY' ? next() : urlencoded(req, res, next)));
        app.use(searchFacade({ config: { services: { search: { internalUrl: `http://127.0.0.1:${searchServer.address().port}` } } }, log: { warn() {} } }));
        app.use((req, res) => res.status(404).end());
        return app;
    };
    const app = makeApp();
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const first = await fetch(`${base}/.well-known/search?q=solstice&limit=99`);
        assert.equal(first.status, 200);
        assert.equal(first.headers.get('content-type'), 'text/markdown; charset=utf-8');
        assert.equal(first.headers.get('cache-control'), 'no-store', 'public excerpts are never publicly cached (Search no-store policy)');
        assert.match(first.headers.get('vary'), /Accept/);
        assert.match(first.headers.get('vary'), /Authorization/);
        assert.match(first.headers.get('vary'), /Cookie/);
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
        assert.ok(searchCalls[0].xff, 'anonymous caller address is forwarded so Search keeps a per-caller budget');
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
        assert.match(queried.headers.vary, /Cookie/);
        assert.equal(new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`).searchParams.get('q'), 'solstice');
        assert.match(queried.text, /Solstice guide/);

        // QUERY JSON through the real middleware order, and split UTF-8 chunks decode as one string.
        searchCalls = [];
        const jsonQuery = await queryHttp(base, '/.well-known/search', JSON.stringify({ q: 'solar', limit: 3, site: 'openvibe.blog', scopes: ['network'] }), { headers: { 'content-type': 'application/json' } });
        assert.equal(jsonQuery.status, 200);
        const jq = new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`);
        assert.deepEqual([jq.searchParams.get('q'), jq.searchParams.get('limit'), jq.searchParams.get('site'), jq.searchParams.get('scopes')], ['solar', '3', 'openvibe.blog', 'network']);

        searchCalls = [];
        const utf = Buffer.from('caf\u00e9 \u65e5\u672c', 'utf8');
        const splitQuery = await queryHttp(base, '/.well-known/search', null, { chunks: [utf.subarray(0, 4), utf.subarray(4, 6), utf.subarray(6)] });
        assert.equal(splitQuery.status, 200);
        assert.equal(new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`).searchParams.get('q'), 'caf\u00e9 \u65e5\u672c', 'split UTF-8 decodes without corruption');
        assert.equal((await queryHttp(base, '/.well-known/search', '{"q":', { headers: { 'content-type': 'application/json' } })).status, 400, 'malformed JSON is refused, not searched as text');
        const emptyQuery = await queryHttp(base, '/.well-known/search', '');
        assert.equal(emptyQuery.status, 200);
        assert.match(emptyQuery.text, /No query was given/);
        const tooBig = await queryHttp(base, '/.well-known/search', 'x'.repeat(65537));
        assert.equal(tooBig.status, 413, 'a QUERY body over 64 KiB is refused');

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

        // Unindexed scopes are distinct from an index that ran and found nothing; unknown scores/scores and
        // external canonical URLs are never invented as 0.00 or .md twins.
        searchAnswer = { results: [], route: { explain: [{ scope: 'images', step: 'index', ok: false, count: 0, skipped: 'not indexed yet' }] } };
        const unindexed = await fetch(`${base}/.well-known/search?q=none&scopes=images`);
        assert.equal(unindexed.status, 200);
        const unindexedText = await unindexed.text();
        assert.match(unindexedText, /not indexed yet/i);
        assert.ok(!unindexedText.includes('No public passages matched'), 'unindexed is not reported as indexed-empty');
        searchAnswer = { results: [], route: { explain: [{ scope: 'network', step: 'index', ok: true, count: 0 }] } };
        const emptyIndex = await fetch(`${base}/.well-known/search?q=none&scopes=network`);
        assert.match(await emptyIndex.text(), /No public passages matched/);
        searchAnswer = { results: [
            { title: 'External', url: 'https://example.com/page', snippet: 'Outside.', score: null, site: 'example.com' },
            { title: 'Wiki', url: 'https://openvibe.wiki/p/x', snippet: 'Inside.', score: 0.5, site: 'openvibe.wiki' },
            { title: 'Pic', url: 'https://openvibe.pics/i/cat', snippet: 'A picture.', site: 'openvibe.pics' },
        ] };
        const mixed = await fetch(`${base}/.well-known/search?q=things&scopes=network,web`);
        const mixedText = await mixed.text();
        assert.ok(mixedText.includes('## https://example.com/page\n'), 'an external URL keeps its canonical address');
        assert.ok(mixedText.includes('## https://openvibe.wiki/p/x.md (score: 0.50)'), 'a known OpenVibe twin keeps its .md address and real score');
        assert.ok(mixedText.includes('## https://openvibe.pics/i/cat\n'), 'a Pics picture has no twin and keeps its canonical URL');
        assert.ok(!mixedText.includes('score: 0.00'), 'missing scores are not fabricated as 0.00');
        searchAnswer = {
            results: [
                { title: 'Solstice guide', url: 'https://openvibe.blog/p/solstice', snippet: 'A public passage about solstice.', score: 0.91, site: 'openvibe.blog' },
                { title: 'Other', url: 'https://openvibe.wiki/p/other', snippet: 'Another site.', score: 0.42, site: 'openvibe.wiki' },
            ],
        };

        // Upstream auth and throttling statuses and Retry-After are preserved, never turned into 503.
        for (const [status, retry] of [[401, null], [403, null], [429, '17']]) {
            searchStatus = status;
            searchHeaders = retry ? { 'retry-after': retry } : {};
            const r = await fetch(`${base}/.well-known/search?q=solstice`);
            assert.equal(r.status, status, `upstream ${status} is preserved`);
            assert.equal(r.headers.get('cache-control'), 'no-store');
            if (retry) assert.equal(r.headers.get('retry-after'), retry, 'throttle backoff is preserved');
        }
        searchStatus = 200;
        searchHeaders = {};

        // Anonymous GET and HEAD have the same cache metadata/validator; credentialed HEAD stays nonbillable.
        const getHead = await fetch(`${base}/.well-known/search?q=solstice`);
        const headSame = await fetch(`${base}/.well-known/search?q=solstice`, { method: 'HEAD' });
        assert.equal(headSame.status, 200);
        assert.equal(await headSame.text(), '');
        assert.equal(headSame.headers.get('cache-control'), 'no-store');
        assert.equal(headSame.headers.get('etag'), getHead.headers.get('etag'));
        searchCalls = [];
        const signedHead = await fetch(`${base}/.well-known/search?q=solstice`, { method: 'HEAD', headers: { authorization: 'Bearer person-jwt' } });
        assert.equal(signedHead.status, 200);
        assert.equal(new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`).searchParams.get('depth'), 'quick', 'authenticated HEAD never asks for paid web work');

        // A fresh facade enforces one anonymous per-address budget per caller.
        const budgetApp = makeApp();
        const budgetServer = budgetApp.listen(0, '127.0.0.1');
        await new Promise((resolve) => budgetServer.once('listening', resolve));
        try {
            const budgetBase = `http://127.0.0.1:${budgetServer.address().port}`;
            let last = null;
            for (let i = 0; i < 31; i++) last = await fetch(`${budgetBase}/.well-known/search?q=solstice`);
            assert.equal(last.status, 429, '31st anonymous search from one address is limited');
            assert.ok(Number(last.headers.get('retry-after')) >= 1);
        } finally { await new Promise((resolve) => budgetServer.close(resolve)); }

        searchStatus = 503;
        const down = await fetch(`${base}/.well-known/search?q=solstice`);
        assert.equal(down.status, 503);
        assert.equal(down.headers.get('retry-after'), '30');
        assert.match(await down.text(), /unavailable/i);
        console.log('network-search-facade: cross-site Markdown passages, site/scopes, no-store responses, auth/throttle statuses, HEAD parity/nonbillable, per-caller budget, actual QUERY middleware order and local guards pass');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await new Promise((resolve) => searchServer.close(resolve));
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
