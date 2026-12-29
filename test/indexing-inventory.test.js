'use strict';
// The indexing inventory (plan 341): one reason per address, read from parsed markup; a failed robots.txt or sitemap
// is never read as "nothing to fix"; at most ten examples per reason; only GET, redirects not followed.
//   node test/indexing-inventory.test.js
const assert = require('assert');
const inv = require('../scripts/lib/indexing-inventory');
const cli = require('../scripts/indexing-inventory');
const { directoryHosts, sitemapIndexXml } = require('../server/seo/routes');

const page = (head, body = '<h1>A real page</h1><p>Words.</p>') => `<!doctype html><html><head><title>A page</title>${head}</head><body>${body}</body></html>`;
const html = (text, headers = {}) => new Response(text, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
const xml = (text) => new Response(text, { status: 200, headers: { 'content-type': 'application/xml' } });
const status = (code, headers = {}) => new Response(code === 204 ? null : 'x', { status: code, headers });
const urlset = (locs) => `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.map((l) => `<url><loc>${l}</loc></url>`).join('')}</urlset>`;
const index = (locs) => `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.map((l) => `<sitemap><loc>${l}</loc></sitemap>`).join('')}</sitemapindex>`;

function stub(routes) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        calls.push({ url, method: init.method || 'GET', redirect: init.redirect });
        const route = routes[url];
        if (!route) return status(404);
        return typeof route === 'function' ? route(init) : route.clone();
    };
    return { fetchImpl, calls };
}

(async () => {
    const U = 'https://a.example/p';
    const reason = (res) => inv.classify(U, { res, text: null }).reason;
    const parsed = async (res) => inv.classify(U, { res, text: await res.clone().text() });

    // ── one reason per answer ──
    assert.strictEqual(reason(status(301, { location: '/q' })), 'redirect');
    assert.match(inv.classify(U, { res: status(308, { location: '/q' }) }).detail, /308 → \/q/);
    for (const s of [500, 502, 503, 429]) assert.strictEqual(reason(status(s)), 'server-error', `${s} is a passing failure`);
    for (const s of [404, 410]) assert.strictEqual(reason(status(s)), 'not-found');
    for (const s of [401, 403]) assert.strictEqual(reason(status(s)), 'auth');
    assert.strictEqual(reason(status(405, { allow: 'POST' })), 'post-only', 'a POST-only route is not a wrong link');
    assert.strictEqual(reason(status(405, { allow: 'GET, POST' })), 'other-status');
    assert.strictEqual(reason(status(400)), 'other-status');
    assert.strictEqual(reason(status(204)), 'other-status');
    assert.strictEqual(inv.classify(U, { error: 'timeout', detail: 'x' }).reason, 'timeout');

    // Parsed markup: a tag that spans lines counts, and only Google's names count.
    assert.strictEqual((await parsed(html(page('<meta\n  name="robots"\n  content="index,\n NOINDEX">')))).reason, 'noindex');
    assert.strictEqual((await parsed(html(page('<meta name="googlebot" content="none">')))).reason, 'noindex');
    assert.strictEqual((await parsed(html(page('<meta name="OpenVibeBot" content="noindex, nofollow">')))).reason, 'ok');
    assert.strictEqual((await parsed(html(page('<meta name="robots" content="index, follow, max-snippet:-1">')))).reason, 'ok');
    assert.strictEqual((await parsed(html(page(''), { 'x-robots-tag': 'noindex, nofollow' }))).reason, 'noindex');
    assert.strictEqual((await parsed(html(page(''), { 'x-robots-tag': 'googlebot: noindex' }))).reason, 'noindex');
    assert.strictEqual((await parsed(html(page(''), { 'x-robots-tag': 'OpenVibeBot: noindex' }))).reason, 'ok');
    assert.strictEqual((await parsed(html(page(''), { 'x-robots-tag': 'unavailable_after: 2030-01-01' }))).reason, 'ok');
    assert.strictEqual((await parsed(new Response('%PDF', { status: 200, headers: { 'content-type': 'application/pdf', 'x-robots-tag': 'noindex' } }))).reason, 'noindex');
    // Canonicals: itself (relative) is fine; another address is a duplicate, from the head or the Link header.
    assert.strictEqual((await parsed(html(page('<link rel="canonical" href="/p">')))).reason, 'ok');
    const dup = await parsed(html(page('<link\n rel="canonical"\n href="https://a.example/p/">')));
    assert.deepStrictEqual(dup, { reason: 'canonical-elsewhere', detail: 'canonical https://a.example/p/' });
    assert.strictEqual((await parsed(html(page(''), { link: '<https://a.example/other>; rel="canonical"' }))).reason, 'canonical-elsewhere');
    // A 200 that shows a missing page: Shared's kit.gone, or a not-found title, even when it also says noindex.
    assert.strictEqual((await parsed(html(page('<meta name="robots" content="noindex">', '<section class="ovk-gone"><h1>Gone</h1></section>')))).reason, 'soft-404');
    assert.strictEqual((await parsed(html('<html><head><title>\n  Page not found · OpenVibe\n</title></head><body><h1>Oops</h1></body></html>'))).reason, 'soft-404');
    assert.strictEqual((await parsed(html(page('', '<h1>Not found: lost cities, a tour</h1>')))).reason, 'soft-404');
    assert.strictEqual((await parsed(html(page('', '<h1>Found footage festival</h1>')))).reason, 'ok');

    // A 200 page with no element (empty, a bare doctype) is an empty page, not a crash that ends the whole run.
    for (const body of ['', ' \n', '<!doctype html>', '<!-- nothing -->']) {
        assert.deepStrictEqual(await parsed(html(body)), { reason: 'soft-404', detail: 'an empty page' }, JSON.stringify(body));
    }
    assert.strictEqual((await parsed(html('plain words'))).reason, 'ok');

    // The size cap holds for a body sent without a Content-Length: reading stops at the cap, it is not read whole.
    let pulled = 0;
    const endless = () => new ReadableStream({ pull(c) { pulled += 65536; if (pulled > 8 * 1024 * 1024) c.close(); else c.enqueue(new Uint8Array(65536).fill(97)); } });
    const capHost = await inv.auditHost('cap.example', { maxBytes: 256 * 1024, fetch: async (url) => (/robots\.txt$/.test(url)
        ? new Response('Sitemap: https://cap.example/sitemap.xml') : /sitemap\.xml$/.test(url) ? xml(urlset([]))
            : new Response(endless(), { status: 200, headers: { 'content-type': 'text/html' } })) });
    assert.deepStrictEqual(capHost.examples['other-status'], [{ url: 'https://cap.example/', detail: 'the page is larger than the size cap' }]);
    assert.ok(pulled <= 512 * 1024, `read ${pulled} bytes past a 256 KiB cap`);

    // ── robots.txt as Google reads it ──
    const robots = inv.parseRobots('User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nUser-agent: Bingbot\nAllow: /\nDisallow: /auth/ # sign-in\nDisallow: /*.json$\nAllow: /auth/public\n\nSitemap: https://a.example/sitemap.xml\n');
    assert.deepStrictEqual(robots.sitemaps, ['https://a.example/sitemap.xml']);
    assert.strictEqual(inv.robotsAllows(robots, '/'), true, 'the Googlebot group replaces *');
    assert.strictEqual(inv.robotsAllows(robots, '/', 'duckduckbot'), false, 'another agent reads *');
    assert.strictEqual(inv.robotsAllows(robots, '/auth/x'), false);
    assert.strictEqual(inv.robotsAllows(robots, '/auth/public/x'), true, 'the longest rule wins');
    assert.strictEqual(inv.robotsAllows(robots, '/feed.json'), false);
    assert.strictEqual(inv.robotsAllows(robots, '/feed.json?x=1'), true, '$ ends the pattern');
    assert.strictEqual(inv.robotsAllows(inv.parseRobots('User-agent: *\nDisallow: /a\nAllow: /a'), '/a'), true, 'Allow wins a tie');
    assert.strictEqual(inv.robotsAllows(inv.parseRobots('User-agent: *\nDisallow:'), '/a'), true, 'an empty Disallow allows');

    assert.deepStrictEqual(inv.spread([1, 2, 3, 4, 5, 6, 7, 8, 9], 3), [1, 5, 9], 'the sample keeps the first and the last');

    // ── a whole host: a sitemap index, duplicates, an off-host entry, every kind of page ──
    const H = 'https://site.example';
    const many = Array.from({ length: 14 }, (_, i) => `${H}/gone-${i}`);
    const routes = {
        [`${H}/robots.txt`]: new Response(`User-agent: *\nDisallow: /private/\nSitemap: ${H}/sitemap.xml\nSitemap: https://elsewhere.example/sitemap.xml\n`, { status: 200, headers: { 'content-type': 'text/plain' } }),
        [`${H}/sitemap.xml`]: xml(index([`${H}/s1.xml`, `${H}/s2.xml`, 'https://elsewhere.example/s3.xml'])),
        [`${H}/s1.xml`]: xml(urlset([`${H}/`, `${H}/ok`, `${H}/noindex`, `${H}/dup`, `${H}/private/me`, ...many])),
        [`${H}/s2.xml`]: xml(urlset([`${H}/ok`, `${H}/form`, `${H}/moved`, `${H}/busy`, 'https://elsewhere.example/x', `${H}/soft`])),
        [`${H}/`]: html(page(`<link rel="canonical" href="${H}/">`)),
        [`${H}/ok`]: html(page('')),
        [`${H}/noindex`]: html(page('<meta name="robots"\ncontent="noindex">')),
        [`${H}/dup`]: html(page(`<link rel="canonical" href="${H}/ok">`)),
        [`${H}/form`]: status(405, { allow: 'POST' }),
        [`${H}/moved`]: status(301, { location: `${H}/ok` }),
        [`${H}/busy`]: status(503),
        [`${H}/soft`]: html(page('', '<section class="ovk-gone"><h1>Not here</h1></section>')),
        [`${H}/private/me`]: () => { throw new Error('a robots-blocked address was fetched'); },
    };
    const { fetchImpl, calls } = stub(routes);
    const host = await inv.auditHost('site.example', { fetch: fetchImpl, sample: 100 });
    assert.strictEqual(host.listed, 24, 'an address in two sitemaps counts once');
    assert.strictEqual(host.checked, 24, 'the home is in the sitemap, so it is not checked twice');
    assert.deepStrictEqual(host.counts, { ok: 2, noindex: 1, 'canonical-elsewhere': 1, 'robots-blocked': 1, 'not-found': 14, 'post-only': 1, redirect: 1, 'server-error': 1, 'off-host': 1, 'soft-404': 1 });
    assert.strictEqual(host.examples['not-found'].length, inv.EXAMPLES, 'at most ten examples a reason');
    assert.deepStrictEqual(host.problems.map((p) => p.reason), ['off-host', 'off-host'], 'off-host sitemaps are named, not fetched');
    assert.ok(!calls.some((c) => /elsewhere\.example/.test(c.url)), 'nothing on another host is fetched');
    assert.ok(calls.every((c) => c.method === 'GET' && c.redirect === 'manual'), 'GET only, redirects not followed');
    assert.deepStrictEqual(host.examples.redirect, [{ url: `${H}/moved`, detail: `301 → ${H}/ok` }]);

    // A bounded sample keeps the home, the first and the last sitemap entry.
    const small = await inv.auditHost('site.example', { fetch: stub(routes).fetchImpl, sample: 3 });
    assert.strictEqual(small.checked, 3);
    assert.deepStrictEqual(Object.values(small.examples).flat().map((e) => e.url).sort(), [`${H}/`, `${H}/gone-7`, `${H}/soft`].sort());

    // A sitemap index with more children than are read says so: its count and its sample are not the whole site.
    const W = 'https://wide.example';
    const kids = Array.from({ length: inv.CHILD_SITEMAPS + 5 }, (_, i) => `${W}/s${i}.xml`);
    const wide = stub({
        [`${W}/robots.txt`]: new Response(`Sitemap: ${W}/sitemap.xml`),
        [`${W}/sitemap.xml`]: xml(index(kids)),
        ...Object.fromEntries(kids.map((k, i) => [k, xml(urlset([`${W}/p${i}`]))])),
        [`${W}/`]: html(page('')),
    });
    const wideHost = await inv.auditHost('wide.example', { fetch: wide.fetchImpl, sample: 3 });
    assert.strictEqual(wideHost.listed, inv.CHILD_SITEMAPS);
    assert.deepStrictEqual(wideHost.problems, [{ reason: 'sitemap-partial', triage: 'low', detail: `${W}/sitemap.xml: read ${inv.CHILD_SITEMAPS} of ${kids.length} sitemaps` }]);

    // ── a failure is never "nothing to fix" ──
    const R = (h) => `https://${h}/robots.txt`;
    const broken = stub({
        [R('down.example')]: status(503),
        [R('slow.example')]: () => new Promise(() => {}),
        [R('deaf.example')]: () => new Promise((resolve) => setTimeout(() => resolve(new Response('User-agent: *\nAllow: /')), 400)),
        [R('door.example')]: status(302, { location: 'https://site.example/robots.txt' }),
        [R('nomap.example')]: status(404),
        [R('mapdown.example')]: new Response('Sitemap: https://mapdown.example/sitemap.xml'),
        'https://mapdown.example/sitemap.xml': status(500),
        [R('mapbad.example')]: new Response('Sitemap: https://mapbad.example/sitemap.xml'),
        'https://mapbad.example/sitemap.xml': html('<html><body>Not a sitemap</body></html>'),
        [R('empty.example')]: new Response('Sitemap: https://empty.example/sitemap.xml'),
        'https://empty.example/sitemap.xml': xml(urlset([])),
        'https://empty.example/': html(page('')),
    });
    const started = Date.now();
    const report = await inv.inventory(['down.example', 'slow.example', 'deaf.example', 'door.example', 'nomap.example', 'mapdown.example', 'mapbad.example', 'empty.example'], { fetch: broken.fetchImpl, timeoutMs: 60 });
    assert.ok(Date.now() - started < 3000, 'a hung or late answer does not stall the run');
    const by = Object.fromEntries(report.results.map((r) => [r.host, r]));
    const reasons = (h) => by[h].problems.map((p) => p.reason);
    assert.deepStrictEqual(reasons('down.example'), ['robots-unavailable']);
    assert.strictEqual(by['down.example'].checked, 0, 'no page is checked when robots.txt failed');
    assert.deepStrictEqual(reasons('slow.example'), ['robots-unavailable']);
    assert.match(by['slow.example'].problems[0].detail, /^timeout/);
    assert.deepStrictEqual(reasons('deaf.example'), ['robots-unavailable'], 'an answer after the deadline is not used');
    assert.deepStrictEqual(reasons('door.example'), ['robots-redirects']);
    assert.ok(!broken.calls.some((c) => c.url.startsWith('https://site.example')), 'a redirect is reported, not followed');
    assert.deepStrictEqual(reasons('nomap.example'), ['no-sitemap-in-robots', 'sitemap-missing'], 'a 404 robots.txt has no rules, and names no sitemap');
    assert.deepStrictEqual(reasons('mapdown.example'), ['sitemap-unavailable'], 'a failed sitemap is not an empty one');
    assert.deepStrictEqual(reasons('mapbad.example'), ['sitemap-invalid']);
    assert.deepStrictEqual(reasons('empty.example'), ['sitemap-empty']);
    assert.deepStrictEqual(by['empty.example'].counts, { ok: 1 });
    assert.strictEqual(report.provider, 'not read');
    // The three hosts with no home page answer 404 there: three more to fix.
    assert.deepStrictEqual(by['mapdown.example'].counts, { 'not-found': 1 }, 'the home is still checked when a sitemap failed');
    assert.deepStrictEqual(report.totals.triage, { fix: 6, retry: 4, low: 2, ok: 1 });

    // ── the command: its hosts are the sitemap directory's, its exit says what is left ──
    const listed = new Set([...(await sitemapIndexXml()).matchAll(/<loc>https:\/\/([^/<]+)\//g)].map((m) => m[1]));
    assert.deepStrictEqual([...new Set(directoryHosts())].sort(), [...listed].sort(), 'the inventory audits the hosts the sitemap directory lists');
    assert.throws(() => cli.args(['--host', 'evil.example']), /not a host the sitemap directory lists/);
    assert.strictEqual(cli.args([]).hosts.length, directoryHosts().length);
    const lines = [];
    const run = (fetchImpl) => cli.main(['--host', 'openvibe.live', '--host', 'openvibe.chat'], { fetch: fetchImpl, log: (s) => lines.push(s) });
    const clean = (url) => /robots\.txt$/.test(url) ? new Response(`Sitemap: ${new URL(url).origin}/sitemap.xml`)
        : /sitemap\.xml$/.test(url) ? xml(urlset([`${new URL(url).origin}/a`])) : html(page(''));
    assert.strictEqual(await run(async (url) => clean(url)), 0, 'clean hosts exit 0');
    assert.match(lines[0], /2 hosts, 4 addresses checked/);
    assert.match(lines[0], /not what is indexed/);
    assert.strictEqual(await run(async (url) => (url === 'https://openvibe.chat/a' ? status(503) : clean(url))), 2, 'only a passing failure exits 2');
    assert.strictEqual(await run(async (url) => (url === 'https://openvibe.chat/a' ? status(404) : url === 'https://openvibe.live/a' ? status(503) : clean(url))), 1, 'something to fix exits 1');
    assert.match(lines[lines.length - 1], /openvibe\.chat\/a {2}404/);
    console.log('indexing-inventory: ok');
})().catch((err) => { console.error(err); process.exit(1); });
