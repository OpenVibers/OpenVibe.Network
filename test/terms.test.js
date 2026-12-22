'use strict';
// OpenVibe Terms (plan-link-graph-1218 piece 2; the owner, 12-18: "Connect … actually link to the site that it's on, or
// Mac and Linux installer link to a relevant installer, or Tailscale Funnel or Cloudflare Tunnel would link to a wiki
// article on openvibe"): the registry is built from the sites, the tools and the curated features, answered requests
// join it, and requests are concepts, never people.
const assert = require('assert');
const http = require('http');
const express = require('express');
const T = require('../server/terms');

// A stand-in for the statements the module runs (the real table is migrations/0108_term_requests.sql).
const rows = new Map();
const db = { prepare(sql) {
    const q = sql.trim();
    return {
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
        assert.strictEqual((await post('/request', { name: 'Cloudflare Tunnel' })).status, 401);
        r = await post('/request', { name: 'Cloudflare Tunnel' }, 'Bearer ok');
        assert.strictEqual((await r.json()).requested, 'Cloudflare Tunnel');
        assert.strictEqual((await post('/requests/done', { name: 'Cloudflare Tunnel', url: 'https://openvibe.wiki/x' }, 'Bearer ok')).status, 403, 'only staff answer');
        assert.deepStrictEqual((await fetch(`${base}/requests`).then((x) => x.json())).requests.map((x) => x.name), ['Cloudflare Tunnel']);
    } finally { server.close(); }
    // The request limit (plan 330): a name is checked before it is counted, each caller has their own 30 a day, and the
    // counters are bounded by forgetting the oldest caller, never by emptying everyone's count at once.
    let clock = Date.parse('2026-12-22T10:00:00Z');
    const limited = express();
    limited.use((req, _res, next) => { const m = /^Bearer (usr_\w+)$/.exec(req.headers.authorization || ''); if (m) req.user = { subject_id: m[1], role: 'user' }; next(); });
    limited.use('/api/v1/terms', T.router({ terms, requireAuth: (req, res, next) => (req.user ? next() : res.status(401).end()), limits: { maxActors: 3, now: () => clock } }));
    const server2 = http.createServer(limited).listen(0);
    const ask = (who, name) => fetch(`http://127.0.0.1:${server2.address().port}/api/v1/terms/request`, { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${who}` }, body: JSON.stringify({ name }) });
    try {
        for (let i = 0; i < 35; i++) assert.strictEqual((await ask('usr_typo', '@someone')).status, 400, 'a name that is not a concept is refused');
        assert.strictEqual((await ask('usr_typo', 'OpenVibe Connect')).status, 200, 'refused names never spent the day');
        for (let i = 0; i < T.REQUESTS_PER_DAY - 1; i++) assert.strictEqual((await ask('usr_typo', 'OpenVibe Connect')).status, 200);
        const over = await ask('usr_typo', 'OpenVibe Connect');
        assert.strictEqual(over.status, 429, 'the 31st request of the day is refused');
        assert.strictEqual((await over.json()).error, 'rate_limited');
        assert.ok(Number(over.headers.get('retry-after')) > 0, 'and says when to try again');
        assert.strictEqual((await ask('usr_other', 'OpenVibe Connect')).status, 200, 'one caller spending their day leaves the others theirs');
        assert.strictEqual((await ask('usr_third', 'OpenVibe Connect')).status, 200);
        assert.strictEqual((await ask('usr_typo', 'OpenVibe Connect')).status, 429);
        for (const who of ['usr_new1', 'usr_new2', 'usr_new3']) assert.strictEqual((await ask(who, 'OpenVibe Connect')).status, 200);
        assert.strictEqual((await ask('usr_new4', 'OpenVibe Connect')).status, 200);
        assert.strictEqual((await ask('usr_typo', 'OpenVibe Connect')).status, 200, 'past the cap the oldest counter is forgotten');
        for (let i = 0; i < T.REQUESTS_PER_DAY - 1; i++) await ask('usr_typo', 'OpenVibe Connect');
        assert.strictEqual((await ask('usr_typo', 'OpenVibe Connect')).status, 429);
        for (const who of ['usr_x1', 'usr_x2']) { assert.strictEqual((await ask(who, 'OpenVibe Connect')).status, 200); await ask('usr_typo', 'OpenVibe Connect'); }
        assert.strictEqual((await ask('usr_typo', 'OpenVibe Connect')).status, 429, 'new callers at the cap do not reset a caller who keeps asking');
        clock += 24 * 3600_000;
        assert.strictEqual((await ask('usr_typo', 'OpenVibe Connect')).status, 200, 'a new UTC day is a new 30');
    } finally { server2.close(); }
    // Mounted on the network.
    assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'index.js'), 'utf8'), /app\.use\('\/api\/v1\/terms', require\('\.\/terms'\)\.router\(\{ terms, requireAuth \}\)\)/);
    console.log('terms: sites, tools and curated features are terms; requests are concepts, counted, answered by an OpenVibe page; public read with an ETag; 30 requests a day for each caller, counted after the name is checked');
})().catch((e) => { console.error(e); process.exit(1); });
