'use strict';
// Search for agents (plan-agent-web item 04): OpenVibe.Network's cross-site GET|QUERY /.well-known/search delegates
// to OpenVibe.Search's fabric over operator config with network,web default scopes and site= filter, returns Markdown
// passages with twin URL and score (public only anonymously), forwards Authorization for signed-in fabric rules,
// never caches Exposed excerpts publicly (Search's no-store policy), keeps per-caller budgets, preserves upstream auth/throttling
// statuses and backoff, keeps HEAD nonbillable, handles empty/huge/bad inputs and unindexed scopes, and maps failure to 503.
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { searchFacade, searchMarkdown } = require('../server/search-facade');

let searchCalls = [];
let searchStatus = 200;
let searchHeaders = {};
let searchErrorBody = { error: 'down' };
let searchPages = null;
let searchPagesScope = null;
let searchPageFailures = null;
let facadeFetchCalls = 0;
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
    let body = searchStatus === 200 ? searchAnswer : searchErrorBody;
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const requestedLimit = parseInt(parsedUrl.searchParams.get('limit'), 10);
    const scopesParam = parsedUrl.searchParams.get('scopes') || '';
    const cursor = parsedUrl.searchParams.get('cursor') || '';
    if (searchStatus === 200 && searchPageFailures && searchPageFailures[cursor]) {
        const f = searchPageFailures[cursor];
        res.statusCode = f.status;
        for (const [k, v] of Object.entries(f.headers || {})) res.setHeader(k, v);
        res.end(JSON.stringify(f.body === undefined ? { error: 'failed' } : f.body));
        return;
    }
    if (searchStatus === 200 && searchPages) {
        if (searchPagesScope && scopesParam !== searchPagesScope) {
            body = { results: [], next_cursor: null, route: { explain: [{ scope: scopesParam.split(',')[0] || 'web', step: 'index', ok: true, count: 0 }] } };
        } else {
            body = searchPages[cursor] || searchPages[''] || searchAnswer;
        }
    } else if (searchStatus === 200 && Array.isArray(searchAnswer.results) && Number.isFinite(requestedLimit)) {
        body = { ...searchAnswer, results: searchAnswer.results.slice(0, Math.max(1, requestedLimit)) };
    }
    res.end(JSON.stringify(body));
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
        app.use(searchFacade({
            config: { services: { search: { internalUrl: `http://127.0.0.1:${searchServer.address().port}` } } },
            log: { warn() {} },
            fetchImpl: (...args) => { facadeFetchCalls++; return fetch(...args); },
        }));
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
        assert.equal(target.searchParams.get('limit'), '50', 'a site filter asks Search for its full limit so hits below the global top ten survive');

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
        assert.deepEqual([jq.searchParams.get('q'), jq.searchParams.get('limit'), jq.searchParams.get('site'), jq.searchParams.get('scopes')], ['solar', '50', 'openvibe.blog', 'network'], 'a site request asks Search for its full limit and applies limit locally');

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
        assert.equal(unindexed.status, 503, 'only-unindexed answers are not reported as an indexed empty search');
        assert.equal(unindexed.headers.get('retry-after'), null, 'unindexed has no retry backoff (distinct from unavailable)');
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

        // GET and HEAD share response metadata; HEAD is answered locally without touching Search (zero spend).
        searchCalls = [];
        facadeFetchCalls = 0;
        const getHead = await fetch(`${base}/.well-known/search?q=solstice`);
        assert.equal(getHead.status, 200);
        assert.equal(searchCalls.length, 1);
        assert.equal(facadeFetchCalls, 1);
        searchCalls = [];
        const headSame = await fetch(`${base}/.well-known/search?q=solstice`, { method: 'HEAD' });
        assert.equal(headSame.status, 200);
        assert.equal(await headSame.text(), '');
        assert.equal(headSame.headers.get('cache-control'), 'no-store');
        assert.equal(headSame.headers.get('content-type'), getHead.headers.get('content-type'));
        assert.equal(headSame.headers.get('vary'), getHead.headers.get('vary'));
        assert.equal(headSame.headers.get('etag'), null, 'HEAD does not fabricate a body validator without reading Search');
        assert.equal(searchCalls.length, 0, 'HEAD never calls Search');
        assert.equal(facadeFetchCalls, 1, 'only the preceding GET reached upstream');
        searchCalls = [];
        facadeFetchCalls = 0;
        const signedHead = await fetch(`${base}/.well-known/search?q=solstice`, { method: 'HEAD', headers: { authorization: 'Bearer person-jwt' } });
        assert.equal(signedHead.status, 200);
        assert.equal(await signedHead.text(), '');
        assert.equal(signedHead.headers.get('cache-control'), 'no-store');
        assert.equal(searchCalls.length, 0, 'authenticated HEAD never calls Search');
        assert.equal(facadeFetchCalls, 0, 'authenticated HEAD never starts a quick/hybrid embedding or provider');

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

        // Further regressions run on fresh facades so the per-caller budget starts clean.
        searchStatus = 200;
        searchHeaders = {};
        searchErrorBody = { error: 'down' };
        searchAnswer = {
            results: [
                { title: 'Solstice guide', url: 'https://openvibe.blog/p/solstice', snippet: 'A public passage about solstice.', score: 0.91, site: 'openvibe.blog' },
                { title: 'Other', url: 'https://openvibe.wiki/p/other', snippet: 'Another site.', score: 0.42, site: 'openvibe.wiki' },
            ],
        };
        const featureApp = makeApp();
        const featureServer = featureApp.listen(0, '127.0.0.1');
        await new Promise((resolve) => featureServer.once('listening', resolve));
        const featureBase = `http://127.0.0.1:${featureServer.address().port}`;
        try {
            // A valid site hit below Search's global top ten survives when site is configured.
            const topTenOthers = Array.from({ length: 10 }, (_, i) => ({
                title: `Other ${i}`, url: `https://openvibe.wiki/p/other-${i}`, snippet: 'Other wiki page.', score: 0.9 - i / 100, site: 'openvibe.wiki',
            }));
            const defaultAnswer = searchAnswer;
            searchAnswer = {
                results: [
                    ...topTenOthers,
                    { title: 'Deep blog one', url: 'https://openvibe.blog/p/deep-1', snippet: 'First deep blog match.', score: 0.6, site: 'openvibe.blog' },
                    { title: 'Deep blog two', url: 'https://openvibe.blog/p/deep-2', snippet: 'Second deep blog match.', score: 0.5, site: 'openvibe.blog' },
                ],
            };
            searchCalls = [];
            const deepSite = await fetch(`${featureBase}/.well-known/search?q=solstice&site=openvibe.blog&limit=2`);
            assert.equal(deepSite.status, 200);
            const deepTarget = new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`);
            assert.equal(deepTarget.searchParams.get('site'), 'openvibe.blog');
            assert.equal(deepTarget.searchParams.get('limit'), '50');
            const deepText = await deepSite.text();
            assert.match(deepText, /Deep blog one/);
            assert.match(deepText, /Deep blog two/);
            assert.ok(!deepText.includes('Other 0'), 'site filtering happens before the local limit');

            // www/bare site aliases are normalized for Search (Search's host matcher does not strip www from site).
            searchAnswer = { results: [{ title: 'www blog hit', url: 'https://www.openvibe.blog/p/www', snippet: 'Alias hit.', score: 0.7, site: 'www.openvibe.blog' }] };
            searchCalls = [];
            const aliasSite = await fetch(`${featureBase}/.well-known/search?q=alias&site=www.openvibe.blog&scopes=network`);
            assert.equal(aliasSite.status, 200);
            assert.match(await aliasSite.text(), /www blog hit/);
            assert.equal(new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`).searchParams.get('site'), 'openvibe.blog', 'site filter is normalized to the bare host upstream');
            searchAnswer = defaultAnswer;

            // Default Network+web asks each scope separately so a rank-52 site hit follows the network cursor.
            searchPages = {
                '': { results: topTenOthers, next_cursor: 'page-2', route: { explain: [{ scope: 'network', step: 'index', ok: true, count: 10 }] } },
                'page-2': { results: [
                    { title: 'Rank 52 blog hit', url: 'https://openvibe.blog/p/rank-52', snippet: 'Found after the first page.', score: 0.75, site: 'openvibe.blog' },
                ], next_cursor: null, route: { explain: [{ scope: 'network', step: 'index', ok: true, count: 1 }] } },
            };
            searchPagesScope = 'network';
            searchCalls = [];
            const splitSite = await fetch(`${featureBase}/.well-known/search?q=deep&site=openvibe.blog&limit=1`);
            assert.equal(splitSite.status, 200);
            const splitText = await splitSite.text();
            assert.match(splitText, /Rank 52 blog hit/, 'default Network+web follows the per-scope cursor instead of dropping the rank-52 site hit');
            assert.ok(!splitText.includes('Other 0'));
            const splitUrls = searchCalls.map((c) => new URL(c.url, `http://127.0.0.1:${searchServer.address().port}`));
            assert.ok(splitUrls.some((u) => u.searchParams.get('scopes') === 'network' && !u.searchParams.get('cursor')), 'Network is requested alone');
            assert.ok(splitUrls.some((u) => u.searchParams.get('scopes') === 'network' && u.searchParams.get('cursor') === 'page-2'), 'the network scope follows its cursor');
            assert.ok(splitUrls.some((u) => u.searchParams.get('scopes') === 'web'), 'web is requested separately');

            // A failed continuation preserves the site hits already collected from earlier pages.
            searchPages = {
                '': { results: [
                    ...topTenOthers,
                    { title: 'Page one blog hit', url: 'https://openvibe.blog/p/page-one', snippet: 'Kept before the failed continuation.', score: 0.8, site: 'openvibe.blog' },
                ], next_cursor: 'page-2', route: { explain: [{ scope: 'network', step: 'index', ok: true, count: 11 }] } },
                'page-2': { results: [], next_cursor: null },
            };
            searchPageFailures = { 'page-2': { status: 503, headers: { 'retry-after': '17' }, body: { error: 'down' } } };
            searchCalls = [];
            const failedContinuation = await fetch(`${featureBase}/.well-known/search?q=keep&site=openvibe.blog&scopes=network&limit=2`);
            assert.equal(failedContinuation.status, 200, 'a failed continuation preserves earlier hits instead of returning an error');
            const failedContinuationText = await failedContinuation.text();
            assert.match(failedContinuationText, /Page one blog hit/);
            assert.equal(searchCalls.length, 2, 'page one and the attempted continuation were requested');
            searchPages = null;
            searchPagesScope = null;
            searchPageFailures = null;
            searchAnswer = defaultAnswer;

            // Private mine/authorized Network hits keep canonical URLs; only verified public pages get .md twins.
            const privateMineMd = searchMarkdown('q', [{ title: 'Private mine', url: 'https://openvibe.wiki/p/private', snippet: 'secret', score: 0.5, scope: 'mine' }]);
            assert.ok(privateMineMd.includes('## https://openvibe.wiki/p/private (score: 0.50)\n') && !privateMineMd.includes('/private.md'));
            const signedNetMd = searchMarkdown('q', [{ title: 'Authorized network', url: 'https://openvibe.wiki/p/private-net', snippet: 'n', score: 0.5, scope: 'network' }], null, { signedIn: true });
            assert.ok(signedNetMd.includes('## https://openvibe.wiki/p/private-net (score: 0.50)\n') && !signedNetMd.includes('/private-net.md'));
            const publicNetMd = searchMarkdown('q', [{ title: 'Public network', url: 'https://openvibe.wiki/p/public-net', snippet: 'p', visibility: 'public', scope: 'network' }], null, { signedIn: true });
            assert.ok(publicNetMd.includes('## https://openvibe.wiki/p/public-net.md\n'), 'an explicitly public page still gets its known twin');
            const bareMd = searchMarkdown('q', [{ title: 'Bare', url: 'https://openvibe.wiki/p/bare', snippet: 'b' }]);
            assert.ok(bareMd.includes('## https://openvibe.wiki/p/bare.md\n'));
            const pathPrivateMd = searchMarkdown('q', [{ title: 'Private path', url: 'https://openvibe.wiki/account/settings', snippet: 'x' }]);
            assert.ok(pathPrivateMd.includes('## https://openvibe.wiki/account/settings\n') && !pathPrivateMd.includes('/account/settings.md'));

            // Declared text/plain bodies beginning with [ or { are search text, not JSON.
            searchCalls = [];
            const bracketText = await queryHttp(featureBase, '/.well-known/search', '[solstice]');
            assert.equal(bracketText.status, 200, 'text/plain [..] is not parsed as JSON');
            assert.equal(new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`).searchParams.get('q'), '[solstice]');
            searchCalls = [];
            const braceText = await queryHttp(featureBase, '/.well-known/search', '{"q":"plain text"}');
            assert.equal(braceText.status, 200, 'text/plain {..} is not sniffed as JSON');
            assert.equal(new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`).searchParams.get('q'), '{"q":"plain text"}');
            searchCalls = [];
            const braceBroken = await queryHttp(featureBase, '/.well-known/search', '{"q":');
            assert.equal(braceBroken.status, 200, 'malformed JSON sent as text/plain searches as text');
            assert.equal(new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`).searchParams.get('q'), '{"q":');
            assert.equal((await queryHttp(featureBase, '/.well-known/search', '[1,2]', { headers: { 'content-type': 'application/json' } })).status, 400, 'declared JSON arrays are still refused');

            // Exact 64 KiB QUERY boundary: 65536 accepted, 65537 refused locally.
            searchCalls = [];
            const jsonPad = (length) => {
                const core = JSON.stringify({ q: 'solstice' });
                return ' '.repeat(length - core.length) + core;
            };
            const exactJson = jsonPad(65536);
            assert.equal(Buffer.byteLength(exactJson, 'utf8'), 65536);
            const exact64 = await queryHttp(featureBase, '/.well-known/search?q=solstice', exactJson, { headers: { 'content-type': 'application/json' } });
            assert.equal(exact64.status, 200, 'a QUERY JSON body of exactly 64 KiB is accepted');
            assert.equal(new URL(searchCalls[0].url, `http://127.0.0.1:${searchServer.address().port}`).searchParams.get('q'), 'solstice');
            const fetchBefore413 = facadeFetchCalls;
            assert.equal((await queryHttp(featureBase, '/.well-known/search', jsonPad(65537), { headers: { 'content-type': 'application/json' } })).status, 413);
            assert.equal((await queryHttp(featureBase, '/.well-known/search', 'x'.repeat(65537))).status, 413);
            assert.equal(facadeFetchCalls, fetchBefore413, 'an oversized QUERY body never calls Search');
            searchCalls = [];
            assert.equal((await queryHttp(featureBase, '/.well-known/search?q=solstice', '   ')).status, 400, 'a nonempty whitespace-only QUERY body is refused, not answered from the URL query');
            assert.equal((await queryHttp(featureBase, '/.well-known/search?q=solstice', '\n\t ')).status, 400, 'whitespace control bodies are refused too');
            assert.equal(searchCalls.length, 0, 'refused whitespace QUERY bodies never reach Search');
            assert.equal((await queryHttp(featureBase, '/.well-known/search', JSON.stringify({ q: 42 }), { headers: { 'content-type': 'application/json' } })).status, 400, 'a non-string JSON q is refused');
            assert.equal((await queryHttp(featureBase, '/.well-known/search', JSON.stringify({ q: ['solstice'] }), { headers: { 'content-type': 'application/json' } })).status, 400);
            assert.equal((await queryHttp(featureBase, '/.well-known/search', '[]', { headers: { 'content-type': 'application/json' } })).status, 400, 'a JSON array body is refused');

            // Mixed scopes keep upstream explanations alongside results; signed-out mine is sign-in required.
            searchAnswer = {
                results: [{ title: 'Network hit', url: 'https://openvibe.blog/p/hit', snippet: 'A network passage.', score: 0.8, site: 'openvibe.blog' }],
                route: { explain: [
                    { scope: 'network', step: 'index', ok: true, count: 1 },
                    { scope: 'images', step: 'index', ok: false, count: 0, skipped: 'not indexed yet' },
                    { scope: 'mine', step: 'index', ok: false, count: 0, skipped: 'needs a signed-in person' },
                ] },
            };
            const partial = await fetch(`${featureBase}/.well-known/search?q=hit&scopes=network,images,mine`);
            assert.equal(partial.status, 200);
            const partialText = await partial.text();
            assert.match(partialText, /Network hit/);
            assert.match(partialText, /images: not indexed yet/i);
            assert.match(partialText, /mine: needs a signed-in person/i);

            searchAnswer = { results: [], route: { explain: [{ scope: 'mine', step: 'index', ok: false, count: 0, skipped: 'needs a signed-in person' }] } };
            const mineOut = await fetch(`${featureBase}/.well-known/search?q=mine&scopes=mine`);
            assert.equal(mineOut.status, 200);
            const mineText = await mineOut.text();
            assert.match(mineText, /signed-in|sign-in/i);
            assert.ok(!mineText.includes('No public passages matched'), 'signed-out mine is not reported as indexed-empty');

            searchAnswer = { results: [], route: { explain: [
                { scope: 'network', step: 'index', ok: true, count: 0 },
                { scope: 'images', step: 'index', ok: false, count: 0, skipped: 'not indexed yet' },
            ] } };
            const emptyPartial = await fetch(`${featureBase}/.well-known/search?q=none&scopes=network,images`);
            const emptyPartialText = await emptyPartial.text();
            assert.match(emptyPartialText, /No public passages matched/);
            assert.match(emptyPartialText, /images: not indexed yet/i, 'an indexed-empty answer still explains a skipped scope');

            // A site match below Search's first page survives by following the upstream cursor.
            searchAnswer = defaultAnswer;
            const otherFifty = Array.from({ length: 50 }, (_, i) => ({
                title: `Filler ${i}`, url: `https://openvibe.wiki/p/filler-${i}`, snippet: 'Elsewhere.', score: 0.9, site: 'openvibe.wiki',
            }));
            searchPages = {
                '': { results: otherFifty, next_cursor: 'page-2', route: { explain: [{ scope: 'network', step: 'index', ok: true, count: 50 }] } },
                'page-2': { results: [
                    { title: 'Page two blog hit', url: 'https://openvibe.blog/p/page-two', snippet: 'Found on the second page.', score: 0.8, site: 'openvibe.blog' },
                ], next_cursor: null, route: { explain: [{ scope: 'network', step: 'index', ok: true, count: 1 }] } },
            };
            searchCalls = [];
            const cursorSite = await fetch(`${featureBase}/.well-known/search?q=solstice&site=openvibe.blog&scopes=network&limit=1`);
            assert.equal(cursorSite.status, 200);
            const cursorText = await cursorSite.text();
            assert.match(cursorText, /Page two blog hit/, 'a valid site match at position 51 is returned by following the upstream cursor');
            assert.equal(searchCalls.length, 2, 'the facade follows Search next_cursor when the first page has no site match');
            const cursorSecond = new URL(searchCalls[1].url, `http://127.0.0.1:${searchServer.address().port}`);
            assert.equal(cursorSecond.searchParams.get('cursor'), 'page-2');
            assert.equal(cursorSecond.searchParams.get('site'), 'openvibe.blog');
            searchPages = null;

            // Failed providers appear in explanations for partial and empty answers; signed-in mine is not called public-only.
            searchAnswer = {
                results: [{ title: 'Network hit', url: 'https://openvibe.blog/p/hit', snippet: 'Passage.', score: 0.8, site: 'openvibe.blog' }],
                route: { explain: [
                    { scope: 'network', step: 'index', ok: true, count: 1 },
                    { scope: 'web', step: 'exchange', ok: false, count: 0, ms: 12 },
                ] },
            };
            const failedPartial = await fetch(`${featureBase}/.well-known/search?q=hit&scopes=network,web`);
            assert.equal(failedPartial.status, 200);
            const failedPartialText = await failedPartial.text();
            assert.match(failedPartialText, /Network hit/);
            assert.match(failedPartialText, /web: exchange unavailable/i, 'a failed provider is explained alongside partial results');
            searchAnswer = { results: [], route: { explain: [
                { scope: 'web', step: 'exchange', ok: false, count: 0, ms: 12 },
                { scope: 'web', step: 'deepseek', ok: false, count: 0, ms: 12 },
            ] } };
            const failedEmpty = await fetch(`${featureBase}/.well-known/search?q=hit&scopes=web`);
            assert.equal(failedEmpty.status, 503, 'all-unavailable answer is 503 so it does not look like an indexed empty search');
            assert.equal(failedEmpty.headers.get('retry-after'), '30', 'unavailable carries the default retry backoff');
            const failedEmptyText = await failedEmpty.text();
            assert.match(failedEmptyText, /exchange unavailable/i);
            assert.match(failedEmptyText, /deepseek unavailable/i);
            assert.ok(!failedEmptyText.includes('No public passages matched'), 'provider failure is not reported as a searched-empty index');
            searchAnswer = { results: [], route: { explain: [{ scope: 'mine', step: 'index', ok: true, count: 0 }] } };
            const signedMine = await fetch(`${featureBase}/.well-known/search?q=mine&scopes=mine`, { headers: { authorization: 'Bearer person-jwt' } });
            const signedMineText = await signedMine.text();
            assert.match(signedMineText, /mine scope was searched and matched nothing/i);
            assert.ok(!signedMineText.includes('No public passages matched'), 'signed-in mine empty is not described as public-only');

            // Retry-After preserves delta-seconds, zero and valid HTTP-date values; missing/invalid falls back.
            searchAnswer = defaultAnswer;
            searchStatus = 429;
            searchHeaders = { 'retry-after': '0' };
            const zeroRetry = await fetch(`${featureBase}/.well-known/search?q=solstice`);
            assert.equal(zeroRetry.status, 429);
            assert.equal(zeroRetry.headers.get('retry-after'), '0', 'Retry-After: 0 is preserved, not turned into 30');
            searchHeaders = {};
            searchHeaders = { 'retry-after': 'Wed, 21 Oct 2099 07:28:00 GMT' };
            const dateRetry = await fetch(`${featureBase}/.well-known/search?q=solstice`);
            assert.equal(dateRetry.status, 429);
            assert.equal(dateRetry.headers.get('retry-after'), 'Wed, 21 Oct 2099 07:28:00 GMT', 'a valid HTTP-date Retry-After is preserved, not turned into 30');
            searchHeaders = {};
            searchErrorBody = { error: 'down' };
            const missingRetry = await fetch(`${featureBase}/.well-known/search?q=solstice`);
            assert.equal(missingRetry.headers.get('retry-after'), '30');
            searchHeaders = { 'retry-after': 'not a date' };
            searchErrorBody = { retry_after_seconds: 42 };
            const bodyRetry = await fetch(`${featureBase}/.well-known/search?q=solstice`);
            assert.equal(bodyRetry.headers.get('retry-after'), '42', 'invalid header falls back to the body backoff');
            searchStatus = 503;
            searchHeaders = {};
            searchErrorBody = null;
            const nullBodyRetry = await fetch(`${featureBase}/.well-known/search?q=solstice`);
            assert.equal(nullBodyRetry.status, 503);
            assert.equal(nullBodyRetry.headers.get('retry-after'), '30', 'a JSON null error body falls back to 30, not 0');
            searchErrorBody = { retry_after_seconds: 0 };
            const zeroBodyRetry = await fetch(`${featureBase}/.well-known/search?q=solstice`);
            assert.equal(zeroBodyRetry.headers.get('retry-after'), '0', 'an actual zero body backoff stays 0');
            searchErrorBody = { retry_after_seconds: null };
            const nullFieldRetry = await fetch(`${featureBase}/.well-known/search?q=solstice`);
            assert.equal(nullFieldRetry.headers.get('retry-after'), '30', 'a null body field is absent, not zero');
            searchErrorBody = { retry_after_seconds: true };
            const boolFieldRetry = await fetch(`${featureBase}/.well-known/search?q=solstice`);
            assert.equal(boolFieldRetry.headers.get('retry-after'), '30', 'a boolean body field is invalid, not one second');
            searchStatus = 200;
            searchHeaders = {};
            searchErrorBody = { error: 'down' };
        } finally { await new Promise((resolve) => featureServer.close(resolve)); }

        // HEAD is metadata-only locally: valid, signed, empty, invalid and rate-limited HEADs never call fetchImpl.
        const headApp = makeApp();
        const headServer = headApp.listen(0, '127.0.0.1');
        await new Promise((resolve) => headServer.once('listening', resolve));
        const headBase = `http://127.0.0.1:${headServer.address().port}`;
        try {
            facadeFetchCalls = 0;
            searchCalls = [];
            const headValid = await fetch(`${headBase}/.well-known/search?q=solstice`, { method: 'HEAD' });
            assert.equal(headValid.status, 200);
            assert.equal(await headValid.text(), '');
            assert.equal(headValid.headers.get('cache-control'), 'no-store');
            assert.equal(headValid.headers.get('content-type'), 'text/markdown; charset=utf-8');
            const headAuth = await fetch(`${headBase}/.well-known/search?q=solstice&scopes=web`, { method: 'HEAD', headers: { authorization: 'Bearer person-jwt' } });
            assert.equal(headAuth.status, 200);
            assert.equal(await headAuth.text(), '');
            assert.equal(headAuth.headers.get('cache-control'), 'no-store');
            const headEmpty = await fetch(`${headBase}/.well-known/search?q=`, { method: 'HEAD' });
            assert.equal(headEmpty.status, 200);
            const headLong = await fetch(`${headBase}/.well-known/search?q=${'x'.repeat(201)}`, { method: 'HEAD' });
            assert.equal(headLong.status, 400);
            const headBadScope = await fetch(`${headBase}/.well-known/search?q=solstice&scopes=bogus`, { method: 'HEAD' });
            assert.equal(headBadScope.status, 400);
            const headBadSite = await fetch(`${headBase}/.well-known/search?q=solstice&site=bad%20site`, { method: 'HEAD' });
            assert.equal(headBadSite.status, 400);
            assert.equal(facadeFetchCalls, 0, 'no valid, signed or invalid HEAD calls fetchImpl');
            assert.equal(searchCalls.length, 0, 'no HEAD reaches Search');
        } finally { await new Promise((resolve) => headServer.close(resolve)); }

        const headBudgetApp = makeApp();
        const headBudgetServer = headBudgetApp.listen(0, '127.0.0.1');
        await new Promise((resolve) => headBudgetServer.once('listening', resolve));
        try {
            const headBudgetBase = `http://127.0.0.1:${headBudgetServer.address().port}`;
            facadeFetchCalls = 0;
            searchCalls = [];
            let lastHead = null;
            for (let i = 0; i < 31; i++) lastHead = await fetch(`${headBudgetBase}/.well-known/search?q=solstice`, { method: 'HEAD' });
            assert.equal(lastHead.status, 429, '31st anonymous HEAD is still limited locally');
            assert.ok(Number(lastHead.headers.get('retry-after')) >= 1);
            assert.equal(facadeFetchCalls, 0, 'rate-limited HEAD never calls fetchImpl');
            assert.equal(searchCalls.length, 0);
        } finally { await new Promise((resolve) => headBudgetServer.close(resolve)); }

        console.log('network-search-facade: cross-site Markdown passages, site/scopes, no-store responses, auth/throttle statuses, HEAD parity/zero-spend, explain notes, per-caller budget, Retry-After dates, actual QUERY middleware order and local guards pass');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await new Promise((resolve) => searchServer.close(resolve));
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
