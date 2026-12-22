'use strict';

// The actual middleware receives normal browser/QUERY/HEAD requests on loopback. Its provider seam is in
// process: no outside requests, no actual query costs, and no real credentials.
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { searchFacade, searchMarkdown } = require('../server/search-facade');
const target = 'https://openvibe.blog/p/';
const item = (name, url = target + name) => ({ title: name, url, site: 'openvibe.blog', score: 0.4 });
const page = (results, next_cursor = null) => Response.json({ results, next_cursor, route: { explain: [{ scope: 'network', step: 'index', ok: true, count: results.length }] } });
const fail = (status, retry) => Response.json({}, { status, headers: retry == null ? {} : { 'Retry-After': retry } });
const calls = [];
let answer;
const wire = (port, method, url, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
});
const cases = [];
const check = (name, run) => cases.push([name, run]);
const route = '/.well-known/search?q=ordinary&scopes=network&site=openvibe.blog&limit=2';

check('matching URL and scope deduplication precede quota and dispatch', async (get) => {
    answer = (c) => c.cursor ? page([item('distinct')]) : page(
        [item('first'), item('copy', 'https://OPENVIBE.BLOG/p/first'), item('other', 'https://openvibe.tours/elsé')],
        'page-2');
    const found = await get(route.replace('network', 'network,network'));
    assert.equal(found.status, 200);
    assert.match(found.body, /\*\*distinct\*\*/);
    assert.doesNotMatch(found.body, /\*\*(?:copy|other)\*\*/);
    assert.deepEqual(calls.map((c) => [c.scope, c.cursor]), [['network', null], ['network', 'page-2']]);
    calls.length = 0;
    await get('/.well-known/search?q=ordinary&scopes=network,web,network,web');
    assert.deepEqual(calls.map((c) => c.scope), ['network,web']);
});

check('ordinary browser cookie, signed-out cookie, bearer precedence, and free HEAD', async (get) => {
    answer = (c) => page(c.cookie || c.auth ? [item('fixture personal')] : []);
    const url = '/.well-known/search?q=ordinary&scopes=mine';
    const guest = await get(url, { headers: { cookie: 'appearance=dark; other-site=session' } });
    assert.equal(guest.status, 200);
    assert.equal(calls.at(-1).cookie, null);
    assert.doesNotMatch(guest.body, /fixture personal/);
    const signed = await get(url, { headers: { cookie: 'appearance=dark; ov_token=fixture%2Ebrowser; other-site=session' } });
    assert.equal(signed.status, 200);
    assert.equal(calls.at(-1).cookie, 'ov_token=fixture%2Ebrowser');
    assert.equal(calls.at(-1).auth, null);
    assert.match(signed.body, /fixture personal/);
    assert.equal(signed.headers['cache-control'], 'no-store');
    assert.match(signed.headers.vary, /Cookie/);
    assert.equal(signed.headers.etag, undefined);
    await get(url, { headers: { cookie: 'ov_token=ignored', authorization: 'Bearer fixture-bearer' } });
    assert.deepEqual([calls.at(-1).cookie, calls.at(-1).auth], [null, 'Bearer fixture-bearer']);
    const before = calls.length;
    for (const headers of [{}, { cookie: 'ov_token=fixture' }, { authorization: 'Bearer fixture' }]) {
        const result = await get(url, { method: 'HEAD', headers });
        assert.equal(result.status, 200);
        assert.equal(result.headers.etag, undefined);
    }
    assert.equal(calls.length, before, 'HEAD must not dispatch even with a credential');
});

check('DNS label boundaries reject locally; normal bare/www inputs work', async (get) => {
    answer = () => page([]);
    for (const host of ['-openvibe.blog', 'openvibe-.blog', 'a.-blog', 'www.', 'www.-openvibe.blog', 'x..blog', 'x'.repeat(64)+'.blog']) {
        assert.equal((await get(route.replace('openvibe.blog', host))).status, 400, host);
    }
    assert.equal(calls.length, 0);
    for (const host of ['openvibe.blog', 'WWW.openvibe.blog.', 'x'.repeat(63)+'.blog']) {
        assert.equal((await get(route.replace('openvibe.blog', host))).status, 200, host);
    }
    assert.deepEqual(calls.map(c => c.site), ['openvibe.blog', 'openvibe.blog', 'x'.repeat(63)+'.blog']);
});

check('canonical is the fallback, even on our public hosts; only exact public proof can link a twin', async (get) => {
    const publicFiles = [
        'robots.txt', 'sitemap.xml', 'feed.json', 'docs/guide.pdf', 'updates/readme.md',
    ].map((path) => {
        const url = 'https://openvibe.blog/' + path;
        return { ...item(path, url), visibility: 'public', markdown_url: url + '.md' };
    });
    const safe = { ...item('verified'), visibility: 'public', markdown_url: target + 'verified.md' };
    const wrong = { ...item('wrong'), visibility: 'public', markdown_url: target + 'another.md' };
    const restricted = { ...item('restricted'), visibility: 'public', scope: 'mine', markdown_url: target + 'restricted.md' };
    answer = () => page([...publicFiles, safe, wrong, restricted]);
    const r = await get('/.well-known/search?q=ordinary&limit=10');
    for (const { url, markdown_url } of publicFiles) {
        assert.ok(r.body.includes('## ' + url + ' (score:'), 'file stays canonical: ' + url);
        assert.ok(!r.body.includes(markdown_url), 'file does not advertise a made-up twin: ' + url);
    }
    assert.match(r.body, /\/verified\.md \(score/);
    assert.match(r.body, /\/wrong \(score/);
    assert.match(r.body, /\/restricted \(score/);
    assert.doesNotMatch(r.body, /robots\.txt\.md|another\.md|restricted\.md/);
    assert.match(searchMarkdown('other', [item('no-proof')]), /\/no-proof \(score/);
    const versioned = { url: 'https://openvibe.blog/guide/v1.2', visibility: 'public',
        markdown_url: 'https://openvibe.blog/guide/v1.2.md' };
    assert.match(searchMarkdown('Versioned page', [versioned]), /\/guide\/v1\.2\.md/, 'a version-shaped page can still have a proved twin');
});

check('exhausted, omitted legacy cursor, failed and malformed continuations, loop, cap and backoff', async (get) => {
    for (const retain of [false, true]) {
        const hits = retain ? [item('retained')] : [];
        answer = (c) => c.cursor ? page([]) : page(hits, 'continue');
        const good = await get(route);
        assert.equal(good.status, 200);
        assert.equal(good.headers['retry-after'], undefined);
        assert.doesNotMatch(good.body, /did not finish|continuation/);
        for (const [problem, expectedRetry, reason] of [
            [() => fail(503, '0'), '0', /continuation unavailable/],
            [() => fail(429, 'Wed, 21 Oct 2099 07:28:00 GMT'), 'Wed, 21 Oct 2099 07:28:00 GMT', /continuation unavailable/],
            [() => new Response('bad response'), '30', /continuation unavailable/],
            [() => { throw Error('ordinary simulated timeout'); }, '30', /continuation unavailable/],
            [() => page([], 'continue'), '30', /repeated cursor/],
            [(c) => page([], String(Number(c.cursor === 'continue' ? 1 : c.cursor) + 1)), '30', /page limit reached/],
            [() => Response.json({ results: [] }), '30', /continuation status unavailable/],
        ]) {
            calls.length = 0;
            answer = (c) => c.cursor ? problem(c) : page(hits, 'continue');
            const r = await get(route);
            assert.equal(r.status, retain ? 200 : (expectedRetry.startsWith('Wed,') ? 429 : 503), String(reason));
            assert.equal(r.headers['retry-after'], expectedRetry);
            assert.match(r.body, reason);
            if (retain) assert.match(r.body, /retained/);
            else assert.match(r.body, /did not finish/);
            assert.equal(calls.length, reason.test('page limit reached') ? 10 : 2);
        }
    }
    calls.length = 0;
    answer = (c) => c.scope === 'network' ? page([item('kept')]) : fail(503, '17');
    const mixedFailure = await get(route.replace('network', 'network,web'));
    assert.equal(mixedFailure.status, 200);
    assert.equal(mixedFailure.headers['retry-after'], '17');
    assert.match(mixedFailure.body, /web: unavailable/);
    answer = (c) => c.scope === 'network' ? page([]) : Response.json({
        results: [], next_cursor: null,
        route: { explain: [{ scope: 'web', step: 'legacy', ok: false, skipped: 'site-filtered results are incomplete' }] },
    });
    const cappedWeb = await get(route.replace('network', 'network,web'));
    assert.equal(cappedWeb.status, 503);
    assert.match(cappedWeb.body, /site-filtered results are incomplete/);
    assert.doesNotMatch(cappedWeb.body, /No public passages matched/);
});

check('a failed Video or Places index stays partial even when another index matched', async (get) => {
    const date = 'Wed, 21 Oct 2099 07:28:00 GMT';
    const body = (results, explain, retry) => Response.json({ results, next_cursor: null, route: { explain } },
        { headers: retry == null ? {} : { 'Retry-After': retry } });
    for (const scope of ['video', 'places']) for (const site of ['', '&site=openvibe.blog']) {
        const url = '/.well-known/search?q=ordinary&scopes=' + scope + site;
        for (const hits of [[], [item('kept', target + scope)]]) {
            const healthy = { scope, step: 'index', ok: true, count: hits.length, ms: 3 };
            const failed = { scope, step: 'index', ok: false, count: 0, ms: 3 };
            for (const rows of [[healthy, failed], [failed, healthy]]) for (const retry of [null, '0', date]) {
                answer = () => body(hits, rows, retry);
                const partial = await get(url);
                assert.equal(partial.status, hits.length ? 200 : 503, scope + site);
                assert.equal(partial.headers['retry-after'], retry ?? '30', scope + site);
                assert.match(partial.body, /did not finish/);
                assert.doesNotMatch(partial.body, /No public passages matched/);
                assert.match(partial.body, new RegExp(scope + ': unavailable'));
                if (hits.length) {
                    assert.match(partial.body, /Partial results/);
                    assert.match(partial.body, /\*\*kept\*\*/);
                }
            }
        }
        answer = () => body([], [{ scope, step: 'index', ok: true, count: 0 }]);
        const complete = await get(url);
        assert.equal(complete.status, 200);
        assert.equal(complete.headers['retry-after'], undefined);
        assert.match(complete.body, /No public passages matched/);
    }
    answer = () => body([], { scope: 'places', ok: true }, '17');
    const malformed = await get('/.well-known/search?q=ordinary&scopes=places');
    assert.equal(malformed.status, 503, 'an invalid provider explanation does not look like a complete search');
    assert.equal(malformed.headers['retry-after'], '17');
    // A failed optional provider does not invalidate a completed web fallback.
    answer = () => body([], [
        { scope: 'web', step: 'legacy', ok: false, count: 0 },
        { scope: 'web', step: 'open_index', ok: true, count: 0 },
    ]);
    const fallback = await get('/.well-known/search?q=ordinary&scopes=web');
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers['retry-after'], undefined);
    assert.match(fallback.body, /No public passages matched/);
});

check('a failed Web open_index stays partial beside healthy siblings; skipped steps are not failures', async (get) => {
    // Search's web ladder reads each open-index owner separately and reports step open_index (never index).
    const date = 'Wed, 21 Oct 2099 07:28:00 GMT';
    const failedIndex = { scope: 'web', step: 'open_index', ok: false, count: 0, ms: 2 };
    const skippedPaid = [
        { scope: 'web', step: 'exchange', ok: false, count: 0, skipped: 'paid providers need a signed-in person' },
        { scope: 'web', step: 'deepseek', ok: false, count: 0, skipped: 'paid providers need a signed-in person' },
    ];
    const reply = (c, { network, web, hits }, retry) => {
        const asked = c.scope.split(',');
        const explain = [...(asked.includes('network') ? network : []), ...(asked.includes('web') ? web : [])];
        const results = hits.filter((r) => asked.includes(r.scope));
        return Response.json({ results, next_cursor: null, route: { explain } },
            { headers: retry == null ? {} : { 'Retry-After': retry } });
    };
    const network = (count) => [{ scope: 'network', step: 'index', ok: true, count }];
    const siblings = {
        'healthy owner': (count) => ({ scope: 'web', step: 'open_index', ok: true, count }),
        'healthy ladder': (count) => ({ scope: 'web', step: 'wikipedia', ok: true, count }),
    };
    for (const scopes of ['', '&scopes=web']) for (const site of ['', '&site=openvibe.blog']) {
        const url = '/.well-known/search?q=ordinary' + scopes + site;
        const label = (url.match(/scopes=\w+/) || ['default'])[0] + (site ? ' site' : '');
        for (const [siblingName, sibling] of Object.entries(siblings)) {
            for (const where of ['none', 'web', 'network']) {
                if (where === 'network' && scopes) continue;
                const hits = where === 'none' ? [] : [{ ...item('kept'), scope: where }];
                const webHits = where === 'web' ? 1 : 0;
                for (const order of [[failedIndex, sibling(webHits)], [sibling(webHits), failedIndex]]) {
                    for (const retry of [null, '0', date]) {
                        const shape = { network: network(where === 'network' ? 1 : 0), web: [...order, ...skippedPaid], hits };
                        answer = (c) => reply(c, shape, retry);
                        const name = `${label} ${siblingName} hits:${where} retry:${retry}`;
                        const r = await get(url);
                        assert.equal(r.status, hits.length ? 200 : 503, name);
                        assert.equal(r.headers['retry-after'], retry ?? '30', name);
                        assert.match(r.body, /did not finish/, name);
                        assert.match(r.body, /web: open_index unavailable/, name);
                        assert.doesNotMatch(r.body, /No public passages matched/, name);
                        if (hits.length) {
                            assert.match(r.body, /Partial results/, name);
                            assert.match(r.body, /\*\*kept\*\*/, name);
                        }
                    }
                }
            }
            // The same siblings without the failed owner are a complete search; skipped paid steps change nothing.
            for (const hit of [false, true]) {
                const hits = hit ? [{ ...item('kept'), scope: 'web' }] : [];
                answer = (c) => reply(c, { network: network(0), web: [sibling(hits.length), ...skippedPaid], hits }, null);
                const complete = await get(url);
                assert.equal(complete.status, 200, label + ' complete ' + siblingName);
                assert.equal(complete.headers['retry-after'], undefined, label + ' complete ' + siblingName);
                assert.doesNotMatch(complete.body, /did not finish|Partial results|unavailable/, label + ' complete ' + siblingName);
                if (hit) assert.match(complete.body, /\*\*kept\*\*/);
                else assert.match(complete.body, /No public passages matched/);
            }
        }
        // Wholly unavailable: every index read failed and the rest of the ladder was skipped or failed.
        for (const retry of [null, '17']) {
            answer = (c) => reply(c, {
                network: [{ scope: 'network', step: 'index', ok: false, count: 0 }],
                web: [failedIndex, ...skippedPaid, { scope: 'web', step: 'wikipedia', ok: false, count: 0 }], hits: [],
            }, retry);
            const down = await get(url);
            assert.equal(down.status, 503, label + ' wholly unavailable');
            assert.equal(down.headers['retry-after'], retry ?? '30', label + ' wholly unavailable');
            assert.match(down.body, /did not finish/);
            assert.doesNotMatch(down.body, /No public passages matched/);
        }
    }
});

check('unindexed + sign-in is not an outage, and all-unindexed is not complete-empty', async (get) => {
    const explain = [{ scope: 'images', ok: false, skipped: 'not indexed yet' }, { scope: 'mine', ok: false, skipped: 'needs a signed-in person' }];
    answer = () => Response.json({ results: [], next_cursor: null, route: { explain } });
    let r = await get('/.well-known/search?q=ordinary&scopes=images,mine');
    assert.equal(r.status, 200);
    assert.match(r.body, /not indexed yet/);
    assert.match(r.body, /Sign in to search/);
    assert.equal(r.headers['retry-after'], undefined);
    answer = () => Response.json({ results: [], next_cursor: null, route: { explain: [explain[0]] } });
    r = await get('/.well-known/search?q=ordinary&scopes=images');
    assert.equal(r.status, 503);
    assert.equal(r.headers['retry-after'], undefined);
});

(async () => {
    const app = express();
    app.use(searchFacade({
        config: { services: { search: { internalUrl: 'https://search.fixture.invalid' } } },
        fetchImpl: async (url, init) => {
            const parsed = new URL(url);
            assert.equal(parsed.origin, 'https://search.fixture.invalid');
            assert.equal(parsed.pathname, '/api/v1/query');
            assert.equal(init.redirect, 'error');
            const row = { scope: parsed.searchParams.get('scopes'), cursor: parsed.searchParams.get('cursor'),
                site: parsed.searchParams.get('site'), cookie: init.headers.Cookie || null, auth: init.headers.Authorization || null };
            calls.push(row);
            return answer(row);
        }, log: { warn() {} },
    }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((ok) => server.once('listening', ok));
    const get = (url, { method = 'GET', headers = {} } = {}) => wire(server.address().port, method, url,
        { authorization: 'Bearer fixture-budget', ...headers });
    try {
        for (const [name, run] of cases) {
            calls.length = 0;
            // Only this case needs the ambient browser paths; the others bypass the rate fixture normally as bearer calls.
            const guest = (url, { method = 'GET', headers = {} } = {}) => wire(server.address().port, method, url, headers);
            try { await run(name.startsWith('ordinary browser') ? guest : get); console.log('✓ ' + name); }
            catch (err) { console.error('✗ ' + name, err); process.exitCode = 1; }
        }
    } finally { await new Promise((ok) => server.close(ok)); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
