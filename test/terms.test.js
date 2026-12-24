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
const mentionRows = new Map();
const db = { prepare(sql) {
    const q = sql.trim();
    return {
        run: async (...a) => {
            if (/^INSERT INTO term_mentions/.test(q)) {
                const [termId, url, key, site, title] = a;
                mentionRows.set(`${termId}|${url}`, { term_id: termId, url, publication_key: key, site, title, seen_at: '2026-12-19 00:00:00' });
                return { changes: 1 };
            }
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
        get: async () => undefined,   // no publication head: discovery never saw these pages (withdrawals: term-mentions-migration.test.js)
        all: async (...a) => {
            if (/FROM term_mentions/.test(q)) return [...mentionRows.values()].filter((r) => r.term_id === a[0]).reverse().slice(0, a[1]);
            if (/status = 'done'/.test(q)) return [...rows.values()].filter((r) => r.status === 'done');
            if (/status = 'open'/.test(q)) return [...rows.values()].filter((r) => r.status === 'open').sort((x, y) => y.count - x.count).slice(0, a[0]);
            return [];
        },
    };
}, tx: (fn) => fn() };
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

    // Mentions: only known terms on pages of open OpenVibe sites are recorded, and they read back as backlinks.
    assert.deepStrictEqual(await terms.recordMentions([
        { term_id: 'connect', url: 'https://openvibe.live/post-1', site: 'blog', title: 'Post one' },
        { term_id: 'nope', url: 'https://openvibe.live/post-1' },
        { term_id: 'connect', url: 'https://example.com/x' },
        { term_id: 'connect', url: 'http://openvibe.live/insecure' },
        { term_id: 'connect', url: 'https://openvibe.soonish/x' },
    ]), { ok: true, recorded: 1, withdrawn: 0 }, 'only known terms on pages of open OpenVibe sites are recorded');
    const links0 = await terms.backlinks('connect');
    assert.strictEqual(links0.length, 1);
    assert.strictEqual(links0[0].title, 'Post one');
    assert.strictEqual(links0[0].site, 'live', 'the site is the one the page belongs to, not what the report claims');

    // The routes: public read with an ETag, signed-in requests, staff answers.
    const app = express();
    const requireAuth = (req, res, next) => {
        if (req.headers.authorization === 'Bearer ok') { req.user = { subject_id: 'usr_1', role: 'user' }; return next(); }
        if (req.headers.authorization === 'Bearer staff') { req.user = { subject_id: 'usr_staff', role: 'admin' }; return next(); }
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
        assert.strictEqual((await post('/mentions', { mentions: [{ term_id: 'connect', url: 'https://openvibe.live/@a' }] })).status, 401, 'recording mentions needs sign-in');
        assert.strictEqual((await post('/mentions', { mentions: [{ term_id: 'connect', url: 'https://openvibe.live/@a', site: 'live', title: 'Alex is live' }] }, 'Bearer ok')).status, 403, 'a plain signed-in user cannot publish mentions: staff/service only');
        assert.ok(!(await terms.backlinks('connect')).some((b) => b.url === 'https://openvibe.live/@a'), 'the refused user write recorded nothing');
        r = await post('/mentions', { mentions: [{ term_id: 'connect', url: 'https://openvibe.live/@a', site: 'live', title: 'Alex is live' }] }, 'Bearer staff');
        assert.strictEqual(r.status, 200);
        assert.strictEqual((await r.json()).recorded, 1);
        const one = await fetch(`${base}/connect`).then((x) => x.json());
        assert.ok(one.backlinks.some((b) => b.url === 'https://openvibe.live/@a'), 'the term page carries its backlinks');
        // Per-caller daily bound: a trusted writer past its quota gets 429, not more rows.
        {
            const app2 = express();
            app2.use('/api/v1/terms', T.router({ terms, requireAuth, mentionsPerDay: 2 }));
            const server2 = http.createServer(app2).listen(0);
            const base2 = `http://127.0.0.1:${server2.address().port}/api/v1/terms`;
            const post2 = (path, body, auth) => fetch(`${base2}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });
            try {
                for (const n of ['b1', 'b2']) {
                    const rr = await post2('/mentions', { mentions: [{ term_id: 'connect', url: `https://openvibe.live/@${n}` }] }, 'Bearer staff');
                    assert.strictEqual(rr.status, 200);
                }
                assert.strictEqual((await post2('/mentions', { mentions: [{ term_id: 'connect', url: 'https://openvibe.live/@b3' }] }, 'Bearer staff')).status, 429, 'past the per-caller daily bound: refused');
                assert.ok(!(await terms.backlinks('connect')).some((b) => b.url === 'https://openvibe.live/@b3'), 'the over-quota write recorded nothing');
                const app3 = express();
                app3.use('/api/v1/terms', T.router({ terms, requireAuth, mentionsPerDay: 3 }));
                const server3 = http.createServer(app3).listen(0);
                const base3 = `http://127.0.0.1:${server3.address().port}/api/v1/terms`;
                try {
                    const post3 = (urls) => fetch(`${base3}/mentions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer staff' }, body: JSON.stringify({ mentions: urls.map((u) => ({ term_id: 'connect', url: u })) }) });
                    const batch = await Promise.all(Array.from({ length: 6 }, (_, i) => post3([`https://openvibe.live/@c${i}a`, `https://openvibe.live/@c${i}b`])));
                    const accepted = batch.filter((r) => r.status === 200);
                    assert.strictEqual(accepted.length, 2, 'concurrent batches never exceed the daily quota');
                    assert.strictEqual(batch.filter((r) => r.status === 429).length, 4);
                    assert.ok((await terms.backlinks('connect', 200)).filter((b) => b.url.includes('@c')).length <= 3, 'at most the quota reaches the store');
                } finally { server3.close(); }
            } finally { server2.close(); }
        }
    } finally { server.close(); }
    // Mounted on the network.
    assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'index.js'), 'utf8'), /app\.use\('\/api\/v1\/terms', require\('\.\/terms'\)\.router\(\{ terms, requireAuth \}\)\)/);
    console.log('terms: sites, tools and curated features are terms; requests are concepts, counted, answered by an OpenVibe page; public read with an ETag');
})().catch((e) => { console.error(e); process.exit(1); });
