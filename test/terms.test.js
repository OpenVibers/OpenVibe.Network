'use strict';
// OpenVibe Terms (plan-link-graph-1218 piece 2; the owner, 12-18: "Connect … actually link to the site that it's on, or
// Mac and Linux installer link to a relevant installer, or Tailscale Funnel or Cloudflare Tunnel would link to a wiki
// article on openvibe"): the registry is built from the sites, the tools and the curated features, answered requests
// join it, and requests are concepts, never people.
const assert = require('assert');
const http = require('http');
const express = require('express');
const T = require('../server/terms');

// A stand-in for the statements the module runs (the real tables are migrations/0108_term_requests.sql and
// 0138_term_clicks.sql; test/term-clicks-migration.test.js runs the real click SQL on PGlite).
const rows = new Map();
const clickRows = new Map(); // term_clicks_daily stand-in: `${term_id}|${day}` -> clicks
const db = { prepare(sql) {
    const q = sql.trim();
    return {
        get: async (...a) => {
            if (/^INSERT INTO term_clicks_daily/.test(q)) {
                const [termId, day] = a;
                const k = `${termId}|${day}`;
                const n = (clickRows.get(k) || 0) + 1;
                clickRows.set(k, n);
                return { clicks: n };
            }
            if (/term_clicks_daily/.test(q) && /SUM\(clicks\)/.test(q) && /AS today/.test(q)) {
                const [day, termId] = a;
                const fromDay = new Date(Date.parse(day) - 29 * 86400000).toISOString().slice(0, 10);
                let total = 0;
                for (const [k, n] of clickRows) {
                    const [t, d] = k.split('|');
                    if (t === termId && d >= fromDay && d <= day) total += n;
                }
                return { last_30d: total, today: clickRows.get(`${termId}|${day}`) || 0 };
            }
            return null;
        },
        run: async (...a) => {
            if (/^INSERT INTO term_requests/.test(q)) {
                const [k, name, ctx] = a;
                const r = rows.get(k);
                if (r) r.count++; else rows.set(k, { name, count: 1, status: 'open', context_url: ctx });
                return { changes: 1 };
            }
            if (/^UPDATE term_requests SET status = 'done'/.test(q)) {
                const [url, summary, k] = a;
                const r = rows.get(k);
                if (!r) return { changes: 0 };
                Object.assign(r, { status: 'done', url, summary });
                return { changes: 1 };
            }
            return { changes: 0 };
        },
        all: async (...a) => {
            if (/status = 'done'/.test(q)) return [...rows.values()].filter((r) => r.status === 'done');
            if (/status = 'open'/.test(q)) return [...rows.values()].filter((r) => r.status === 'open').sort((x, y) => y.count - x.count).slice(0, a[0]);
            return [];
        },
    };
} };
const sites = [
    { id: 'live', name: 'Live', host: 'openvibe.live', tagline: 'Go live from your browser', status: 'open' },
    { id: 'soonish', name: 'Soonish', host: 'openvibe.soonish', status: 'soon' },
];
const catalog = { peek: () => ({ catalog: { tools: [
    { id: 'yt', name: 'YouTube Downloader', tagline: 'Save a video', hosts: { canonical: 'yt.openvibe.tools' } },
    { id: 'calc', name: 'Calculator', hosts: { canonical: 'calc.openvibe.tools' } },
] } }) };
const terms = T.createTerms({ db, sites, catalog, log: { warn() {} } });

(async () => {
    await terms.refresh();
    let g = terms.get();
    const byId = new Map(g.terms.map((t) => [t.id, t]));
    assert.strictEqual(byId.get('connect').url, 'https://connect.openvibe.link/');
    assert.ok(byId.get('connect').aliases.includes('Connect'));
    assert.strictEqual(byId.get('link-download').url, 'https://openvibe.network/download');
    assert.ok(byId.get('link-download').aliases.includes('Mac and Linux installer'));
    assert.deepStrictEqual([byId.get('site:live').label, byId.get('site:live').url], ['OpenVibe.Live', 'https://openvibe.live/']);
    assert.ok(!byId.has('site:soonish'), 'a site that is not open is not a term');
    assert.ok(byId.has('tool:yt') && !byId.has('tool:calc'), 'one-word tool names are left out');
    assert.ok(g.terms.every((t) => /^https:\/\//.test(t.url)));
    const v1 = g.version;

    // Requests: concepts only, counted, and an answered one joins the registry.
    assert.strictEqual((await terms.request('Tailscale Funnel', 'https://openvibe.blog/x')).requested, 'Tailscale Funnel');
    await terms.request('tailscale  funnel');
    assert.strictEqual(rows.get('tailscale funnel').count, 2, 'the same concept is counted, whatever its spacing or case');
    const refused = await Promise.all(['@someone', 'jackool', 'see https://x.y/z', 'a b c d e f g', '<script>'].map((x) => terms.request(x)));
    assert.ok(refused.every((r) => r.ok === false), 'handles, bare lower-case words, links, long phrases and markup are refused');
    assert.strictEqual((await terms.request('OpenVibe Connect')).known, true, 'a known term is not requested');
    assert.deepStrictEqual((await terms.open()).map((r) => r.name), ['Tailscale Funnel']);
    assert.strictEqual((await terms.done('Tailscale Funnel', 'https://example.com/x')).ok, false, 'only an OpenVibe page answers a request');
    assert.strictEqual((await terms.done('Tailscale Funnel', 'https://openvibe.wiki/glossary/tailscale-funnel', 'Publish a local service to the internet')).ok, true);
    g = terms.get();
    const tf = g.terms.find((t) => t.label === 'Tailscale Funnel');
    assert.ok(tf && tf.url === 'https://openvibe.wiki/glossary/tailscale-funnel' && tf.kind === 'concept' && tf.id === 'concept:tailscale-funnel');
    assert.notStrictEqual(g.version, v1, 'the version moves when the registry does');

    // The routes: public read with an ETag, signed-in requests, staff answers.
    const app = express();
    const requireAuth = (req, res, next) => {
        if (req.headers.authorization === 'Bearer ok') { req.user = { subject_id: 'usr_1', role: 'user' }; return next(); }
        return res.status(401).end();
    };
    app.use('/api/v1/terms', T.router({ terms, requireAuth }));
    const server = http.createServer(app).listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/v1/terms`;
    const post = (path, body, auth) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });
    try {
        let r = await fetch(base);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        const body = await r.json();
        assert.strictEqual(r.headers.get('etag'), `"${body.version}"`);
        assert.strictEqual((await fetch(base, { headers: { 'If-None-Match': `W/"${body.version}"` } })).status, 304, 'a weak ETag still matches (gzip)');
        assert.strictEqual((await fetch(`${base}/connect`).then((x) => x.json())).term.label, 'OpenVibe Connect');
        // Privacy-safe click counts (piece 7): a signed-out beacon increments today's aggregate only.
        let c = await fetch(`${base}/connect/click`, { method: 'POST' });
        assert.strictEqual(c.status, 200);
        assert.strictEqual((await c.json()).clicks, 1);
        assert.strictEqual((await (await fetch(`${base}/connect/click`, { method: 'POST' })).json()).clicks, 2);
        const detail = await (await fetch(`${base}/connect`)).json();
        assert.deepStrictEqual(detail.clicks, { today: 2, last_30d: 2 }, 'detail carries today and 30-day aggregate clicks, never who clicked');
        assert.strictEqual((await fetch(`${base}/no-such-term/click`, { method: 'POST' })).status, 404);
        assert.deepStrictEqual(await terms.click('connect'), { ok: true, term_id: 'connect', day: new Date().toISOString().slice(0, 10), clicks: 3 });
        // Multi-day totals from one snapshot: today + the 29 days behind it count, older rows do not.
        const dayStr = (offset) => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
        clickRows.set(`connect|${dayStr(5)}`, 7);
        clickRows.set(`connect|${dayStr(29)}`, 3);
        clickRows.set(`connect|${dayStr(30)}`, 100);
        const aged = await (await fetch(`${base}/connect`)).json();
        assert.deepStrictEqual(aged.clicks, { today: 3, last_30d: 13 }, 'last_30d sums the real 30-day window, nothing older');
        for (let i = 0; i < 30; i++) await fetch(`${base}/whip/click`, { method: 'POST' });
        assert.strictEqual((await fetch(`${base}/whip/click`, { method: 'POST' })).status, 429, 'one address cannot inflate a term past 30 clicks a day');
        assert.strictEqual((await post('/request', { name: 'Cloudflare Tunnel' })).status, 401);
        r = await post('/request', { name: 'Cloudflare Tunnel' }, 'Bearer ok');
        assert.strictEqual((await r.json()).requested, 'Cloudflare Tunnel');
        assert.strictEqual((await post('/requests/done', { name: 'Cloudflare Tunnel', url: 'https://openvibe.wiki/x' }, 'Bearer ok')).status, 403, 'only staff answer');
        assert.deepStrictEqual((await fetch(`${base}/requests`).then((x) => x.json())).requests.map((x) => x.name), ['Cloudflare Tunnel']);
    } finally { server.close(); }
    // Click limits (plan 330): the term is looked up before anything is counted, and the counters are the SDK's
    // bounded per-address, per-term ones in UTC-day windows, so filling them never resets or locks out anyone else.
    // The limiter runs on the terms module's one clock (createTerms({ now })), here capped at 3 counters.
    {
        let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
        const limitedTerms = T.createTerms({ db, sites, catalog, now: () => clock, log: { warn() {} } });
        await limitedTerms.refresh();
        const limitedApp = express();
        limitedApp.set('trust proxy', true);   // X-Forwarded-For stands in for distinct addresses
        const clickLimits = T.clickLimiter({ maxActors: 3, now: limitedTerms.now });
        limitedApp.use('/api/v1/terms', T.router({ terms: limitedTerms, requireAuth, clicksLimit: clickLimits }));
        const ls = http.createServer(limitedApp).listen(0);
        const lb = `http://127.0.0.1:${ls.address().port}/api/v1/terms`;
        const click = (id, addr) => fetch(`${lb}/${encodeURIComponent(id)}/click`, { method: 'POST', headers: { 'x-forwarded-for': addr } });
        try {
            for (let i = 0; i < 40; i++) assert.strictEqual((await click(`not-a-term-${i}`, '198.51.100.1')).status, 404, 'an unknown term is refused before it is counted');
            for (let i = 0; i < T.CLICKS_PER_DAY; i++) assert.strictEqual((await click('whip', '198.51.100.1')).status, 200, `click ${i + 1} of the day counts, unknown ids used none`);
            let over = await click('whip', '198.51.100.1');
            assert.strictEqual(over.status, 429, 'the 31st click of the day from one address on one term is refused');
            assert.strictEqual(over.headers.get('access-control-allow-origin'), '*', 'a browser can read the refusal');
            assert.strictEqual((await over.json()).error, 'rate_limited');
            assert.strictEqual(Number(over.headers.get('retry-after')), 12 * 3600, 'Retry-After points at the next UTC midnight');
            assert.strictEqual((await click('connect', '198.51.100.1')).status, 200, 'the same address keeps its own limit on another term');
            assert.strictEqual((await click('whip', '198.51.100.2')).status, 200, 'another address keeps its own limit on the same term');
            // The cap (3 counters) is full: a new address is still served, and the least recently seen counter goes,
            // not the one still being refused.
            assert.strictEqual((await click('whip', '198.51.100.1')).status, 429);
            assert.strictEqual((await click('whip', '198.51.100.3')).status, 200, 'a new address is not locked out when the counters are full');
            assert.strictEqual((await click('whip', '198.51.100.1')).status, 429, 'new addresses at the cap do not reset a caller who keeps clicking');
            // Unknown ids never reach the counters, so a flood of them cannot push out the refused caller's counter
            // (with the limiter ahead of the lookup, 40 made-up ids would evict it at the cap and hand back a fresh 30).
            const held = clickLimits.stats();
            for (let i = 0; i < 40; i++) assert.strictEqual((await click(`made-up-${i}`, '198.51.100.1')).status, 404);
            assert.deepStrictEqual(clickLimits.stats(), held, 'a 404 touches no counter');
            assert.strictEqual((await click('whip', '198.51.100.1')).status, 429, 'unknown ids at the cap do not reset a caller who is refused');
            clock = Date.UTC(2026, 11, 23, 0, 0, 1);
            assert.strictEqual((await click('whip', '198.51.100.1')).status, 200, 'a new UTC day gives a fresh 30');
        } finally { ls.close(); }
    }

    // The click limit cannot be frozen (review of b7e1ebdf, point 2): a full Map forgets the pair clicked least
    // recently instead of answering 429 to every new visitor until midnight, and a pair still being clicked keeps
    // its count.
    let limClock = Date.UTC(2026, 11, 22, 12, 0, 0);
    const lim = T.clickLimiter({ now: () => limClock });
    const hit = (addr, id) => { let ok = false; lim({ ip: addr, params: { id } }, { setHeader() {}, end() {} }, () => { ok = true; }); return ok; };
    for (let i = 0; i < 31; i++) hit('203.0.113.9', 'whip');
    for (let i = 0; i < 50_000; i++) { hit(`198.51.${i}`, 'connect'); if (i % 1000 === 0) hit('203.0.113.9', 'whip'); }
    assert.strictEqual(lim.stats().actors, 50_000, 'the Map stays bounded');
    assert.strictEqual(hit('192.0.2.1', 'connect'), true, 'a new visitor is counted when the Map is full');
    assert.strictEqual(hit('203.0.113.9', 'whip'), false, 'a pair still being clicked keeps its count past the cap');
    limClock = Date.UTC(2026, 11, 23, 0, 0, 1);
    assert.strictEqual(hit('203.0.113.9', 'whip'), true, 'a new day starts over');

    // One clock (point 3): the route's limit day and the stored row's day both come from createTerms({ now }).
    let clock = Date.parse('2026-12-01T23:59:00Z');
    const clocked = T.createTerms({ db, sites, catalog, now: () => clock, log: { warn() {} } });
    await clocked.refresh();
    const app2 = express();
    app2.use('/api/v1/terms', T.router({ terms: clocked, requireAuth }));
    const server2 = http.createServer(app2).listen(0);
    const base2 = `http://127.0.0.1:${server2.address().port}/api/v1/terms`;
    try {
        for (let i = 0; i < 30; i++) assert.strictEqual((await fetch(`${base2}/rss/click`, { method: 'POST' })).status, 200);
        assert.strictEqual((await fetch(`${base2}/rss/click`, { method: 'POST' })).status, 429, '30 a day on the injected day');
        clock = Date.parse('2026-12-02T00:01:00Z');
        const next = await fetch(`${base2}/rss/click`, { method: 'POST' });
        assert.strictEqual(next.status, 200, 'the limit rolls over with the injected clock, not the wall clock');
        const out = await next.json();
        assert.deepStrictEqual([out.day, out.clicks], ['2026-12-02', 1], 'and the row is stored on that same day');
    } finally { server2.close(); }
    // Mounted on the network.
    assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'index.js'), 'utf8'), /app\.use\('\/api\/v1\/terms', require\('\.\/terms'\)\.router\(\{ terms, requireAuth \}\)\)/);
    console.log('terms: sites, tools and curated features are terms; requests are concepts, counted, answered by an OpenVibe page; public read with an ETag');
})().catch((e) => { console.error(e); process.exit(1); });
