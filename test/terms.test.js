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
// 0171_term_clicks.sql; test/term-clicks-migration.test.js runs the real click SQL on PGlite).
const rows = new Map();
const clickRows = new Map(); // term_clicks_daily stand-in: `${term_id}|${day}` -> clicks
const mentionRows = new Map();
const days = new Map();   // term_request_days (migrations/0138_term_request_days.sql)
const db = { prepare(sql) {
    const q = sql.trim();
    return {
        get: async (...a) => {
            if (/SELECT status FROM term_requests/.test(q)) { const r = rows.get(a[0]); return r ? { status: r.status } : undefined; }
            if (/^SELECT revision FROM term_mentions/.test(q)) return mentionRows.get(`${a[0]}|${a[1]}`);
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
            if (/^INSERT INTO term_request_days/.test(q)) {
                const [who, day, max] = a;
                const n = days.get(`${who}|${day}`) || 0;
                if (n >= max) return undefined;
                days.set(`${who}|${day}`, n + 1);
                return { count: n + 1 };
            }
            return undefined;   // no publication head: discovery never saw these pages (withdrawals: term-mentions-migration.test.js)
        },
        run: async (...a) => {
            if (/^INSERT INTO term_mentions/.test(q)) {   // ON CONFLICT DO NOTHING
                const [termId, url, key, site, title, revision] = a;
                if (mentionRows.has(`${termId}|${url}`)) return { changes: 0 };
                mentionRows.set(`${termId}|${url}`, { term_id: termId, url, publication_key: key, site, title, revision, seen_at: '2026-12-19 00:00:00' });
                return { changes: 1 };
            }
            if (/^UPDATE term_mentions SET/.test(q)) {
                const [key, site, title, revision, termId, url] = a;
                Object.assign(mentionRows.get(`${termId}|${url}`), { publication_key: key, site, title, revision });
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
                if (/AND status = 'open'/.test(q) && r.status !== 'open') return { changes: 0 };
                Object.assign(r, { status: 'done', url, summary });
                return { changes: 1 };
            }
            return { changes: 0 };
        },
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
    // typed-names: a name is a JSON string; an array, a number or an object is refused, never made into text first.
    for (const bad of [['Tailscale Serve'], ['Tailscale', 'Serve'], 12345, { name: 'Tailscale Serve' }, true]) {
        assert.strictEqual(T.conceptName(bad), null, `${JSON.stringify(bad)} is not a concept name`);
        assert.deepStrictEqual(await terms.request(bad), { ok: false, error: 'not a concept name' });
    }
    assert.deepStrictEqual(await terms.request('Tailscale Serve', ['https://openvibe.blog/x']), { ok: false, error: 'context_url must be a string' });
    assert.ok(![...rows.keys()].some((k) => /serve|12345/.test(k)), 'nothing typed wrong was recorded');
    assert.strictEqual((await terms.done(['Tailscale Funnel'], 'https://openvibe.wiki/glossary/tailscale-funnel')).ok, false, 'done takes a string name');
    assert.strictEqual((await terms.done('Tailscale Funnel', ['https://openvibe.wiki/glossary/tailscale-funnel'])).ok, false, 'and a string url');
    assert.strictEqual((await terms.done('Tailscale Funnel', 'https://openvibe.wiki/glossary/tailscale-funnel', { s: 1 })).ok, false, 'and a string summary');
    assert.strictEqual(rows.get('tailscale funnel').status, 'open', 'none of them answered the request');
    assert.deepStrictEqual((await terms.open()).map((r) => r.name), ['Tailscale Funnel']);
    // dots-and-hosts: a middle dot (·, ・, ･), a two-dot leader (‥) or any other dot lookalike reads as a dot, and a host
    // name under any top-level domain is a domain, for the stored request and for the public list.
    const DOTTED = ['Server 10\u00b70\u00b70\u00b71', 'Server 10\u30fb0\u30fb0\u30fb1', 'Server 10\uff650\uff650\uff651', 'Server 10\u20250\u20250\u20251',
        'Visit example\u00b7shop', 'Visit example.shop', 'Visit example.online', 'Mail \u4f8b\u5b50.\u4e2d\u56fd', 'Visit example.xn--p1ai'];
    for (const d of DOTTED) {
        assert.ok(T.conceptName(d), `${d} passes conceptName alone`);
        assert.ok(T.isPrivateIdentifier(d), `${d} reads as a private identifier`);
        assert.deepStrictEqual(await terms.request(d), { ok: false, error: 'not a concept name' }, `${d} is refused`);
    }
    assert.ok(![...rows.values()].some((r) => DOTTED.includes(r.name)), 'none of them was recorded');
    for (const ok of ['Node.js', 'Vue.js 3', 'Ph.D Program', 'Web 2.0', 'Caf\u00e9 \u00b7 Bar']) assert.ok(!T.isPrivateIdentifier(ok), `${ok} stays a concept`);
    // A row kept from before this rule (main stored "Server 10·0·0·1") is not shown on the public list.
    rows.set('server 10\u00b70\u00b70\u00b71', { name: 'Server 10\u00b70\u00b70\u00b71', count: 9, status: 'open' });
    rows.set('visit example.shop', { name: 'Visit example.shop', count: 8, status: 'open' });
    assert.deepStrictEqual((await terms.open()).map((r) => r.name), ['Tailscale Funnel'], 'an old dotted row is not listed');
    rows.delete('server 10\u00b70\u00b70\u00b71');
    rows.delete('visit example.shop');
    assert.strictEqual((await terms.done('Tailscale Funnel', 'https://example.com/x')).ok, false, 'only an OpenVibe page answers a request');
    assert.strictEqual((await terms.done('Tailscale Funnel', 'https://openvibe.wiki/glossary/tailscale-funnel', 'Publish a local service to the internet')).ok, true);
    const secondAnswer = await terms.done('Tailscale Funnel', 'https://openvibe.wiki/other', 'overwrite attempt');
    assert.deepStrictEqual([secondAnswer.ok, secondAnswer.conflict], [false, true], 'a second answer conflicts instead of overwriting');
    assert.strictEqual(rows.get('tailscale funnel').url, 'https://openvibe.wiki/glossary/tailscale-funnel', 'the first answer stands');
    const missing = await terms.done('No Such Concept', 'https://openvibe.wiki/x');
    assert.deepStrictEqual([missing.ok, missing.missing], [false, true], 'answering a missing request reports missing, not success');
    g = terms.get();
    const tf = g.terms.find((t) => t.label === 'Tailscale Funnel');
    assert.ok(tf && tf.url === 'https://openvibe.wiki/glossary/tailscale-funnel' && tf.kind === 'concept' && tf.id === 'concept:tailscale-funnel');
    assert.notStrictEqual(g.version, v1, 'the version moves when the registry does');

    // Mentions: only known terms on pages of open OpenVibe sites are recorded, and they read back as backlinks.
    assert.deepStrictEqual(await terms.recordMentions([
        { term_id: 'connect', url: 'https://openvibe.live/post-1', site: 'blog', title: 'Post one', revision: '1' },
        { term_id: 'nope', url: 'https://openvibe.live/post-1', revision: '1' },
        { term_id: 'connect', url: 'https://example.com/x', revision: '1' },
        { term_id: 'connect', url: 'http://openvibe.live/insecure', revision: '1' },
        { term_id: 'connect', url: 'https://openvibe.soonish/x', revision: '1' },
    ]), { ok: true, recorded: 1, withdrawn: 0, stale: 0 }, 'only known terms on pages of open OpenVibe sites are recorded');
    // Review of 97368052, point 2: a report is bound to the publication revision it was rendered from. Without one it
    // cannot be checked and is dropped; an older one never overwrites the row a newer revision wrote.
    assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.live/post-1', title: 'No revision' }]),
        { ok: true, recorded: 0, withdrawn: 0, stale: 0 }, 'a report without a revision is not recorded');
    assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.live/post-1', title: 'Post one, edited', revision: '3' }]),
        { ok: true, recorded: 1, withdrawn: 0, stale: 0 });
    assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.live/post-1', title: 'Post one', revision: '2' }]),
        { ok: true, recorded: 0, withdrawn: 0, stale: 1 }, 'a delayed older report is stale');
    assert.strictEqual((await terms.backlinks('connect'))[0].title, 'Post one, edited', 'the newer revision\'s title stays');
    await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.live/post-1', title: 'Post one', revision: '3' }]);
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
        assert.strictEqual((await post('/mentions', { mentions: [{ term_id: 'connect', url: 'https://openvibe.live/@a', revision: '1' }] })).status, 401, 'recording mentions needs sign-in');
        assert.strictEqual((await post('/mentions', { mentions: [{ term_id: 'connect', url: 'https://openvibe.live/@a', site: 'live', title: 'Alex is live', revision: '1' }] }, 'Bearer ok')).status, 403, 'a plain signed-in user cannot publish mentions: staff/service only');
        assert.ok(!(await terms.backlinks('connect')).some((b) => b.url === 'https://openvibe.live/@a'), 'the refused user write recorded nothing');
        r = await post('/mentions', { mentions: [{ term_id: 'connect', url: 'https://openvibe.live/@a', site: 'live', title: 'Alex is live', revision: '1' }] }, 'Bearer staff');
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
                    const rr = await post2('/mentions', { mentions: [{ term_id: 'connect', url: `https://openvibe.live/@${n}`, revision: '1' }] }, 'Bearer staff');
                    assert.strictEqual(rr.status, 200);
                }
                assert.strictEqual((await post2('/mentions', { mentions: [{ term_id: 'connect', url: 'https://openvibe.live/@b3', revision: '1' }] }, 'Bearer staff')).status, 429, 'past the per-caller daily bound: refused');
                assert.ok(!(await terms.backlinks('connect')).some((b) => b.url === 'https://openvibe.live/@b3'), 'the over-quota write recorded nothing');
                const app3 = express();
                app3.use('/api/v1/terms', T.router({ terms, requireAuth, mentionsPerDay: 3 }));
                const server3 = http.createServer(app3).listen(0);
                const base3 = `http://127.0.0.1:${server3.address().port}/api/v1/terms`;
                try {
                    const post3 = (urls) => fetch(`${base3}/mentions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer staff' }, body: JSON.stringify({ mentions: urls.map((u) => ({ term_id: 'connect', url: u, revision: '1' })) }) });
                    const batch = await Promise.all(Array.from({ length: 6 }, (_, i) => post3([`https://openvibe.live/@c${i}a`, `https://openvibe.live/@c${i}b`])));
                    const accepted = batch.filter((r) => r.status === 200);
                    assert.strictEqual(accepted.length, 2, 'concurrent batches never exceed the daily quota');
                    assert.strictEqual(batch.filter((r) => r.status === 429).length, 4);
                    assert.ok((await terms.backlinks('connect', 200)).filter((b) => b.url.includes('@c')).length <= 3, 'at most the quota reaches the store');
                } finally { server3.close(); }
            } finally { server2.close(); }
        }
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
            assert.strictEqual(over.headers.get('access-control-allow-origin'), null, 'the refusal lays no * over the app\'s allow-list answer');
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
    let clickClock = Date.parse('2026-12-01T23:59:00Z');
    const clickTerms = T.createTerms({ db, sites, catalog, now: () => clickClock, log: { warn() {} } });
    await clickTerms.refresh();
    const clickApp = express();
    clickApp.use('/api/v1/terms', T.router({ terms: clickTerms, requireAuth }));
    const clickServer = http.createServer(clickApp).listen(0);
    const clickBase = `http://127.0.0.1:${clickServer.address().port}/api/v1/terms`;
    try {
        for (let i = 0; i < 30; i++) assert.strictEqual((await fetch(`${clickBase}/rss/click`, { method: 'POST' })).status, 200);
        assert.strictEqual((await fetch(`${clickBase}/rss/click`, { method: 'POST' })).status, 429, '30 a day on the injected day');
        clickClock = Date.parse('2026-12-02T00:01:00Z');
        const next = await fetch(`${clickBase}/rss/click`, { method: 'POST' });
        assert.strictEqual(next.status, 200, 'the limit rolls over with the injected clock, not the wall clock');
        const out = await next.json();
        assert.deepStrictEqual([out.day, out.clicks], ['2026-12-02', 1], 'and the row is stored on that same day');
    } finally { clickServer.close(); }
    // Review of 420b8c26, point 1. The route behind the app's real origin guard (server/index.js mounts the gate and its
    // 403 handler before every route): the click is not an any-origin endpoint, and an OpenVibe page gets the
    // allow-list's own answer (its Origin echoed with credentials), not a * laid over it that the browser refuses.
    const pc = require('../server/public-cors');
    const guard = pc.originGuard((o) => o === 'https://openvibe.live', { log: { warn() {} } });
    let failNext = null;   // 'throw': the write fails; 'gone': the term went away between the route's check and the write
    let failDetail = false;
    const flaky = { ...terms,
        click: async (id) => {
            const f = failNext; failNext = null;
            if (f === 'throw') throw new Error('database unavailable');
            if (f === 'gone') return { ok: false };
            return terms.click(id);
        },
        clicks: async (id) => { if (failDetail) throw new Error('database unavailable'); return terms.clicks(id); },
    };
    const app3 = express();
    app3.use(pc.gate(pc.restrictedCors(guard.origin), pc.bearerCors(guard.origin)));
    app3.use(guard.denied);
    app3.use('/api/v1/terms', T.router({ terms: flaky, requireAuth }));
    const server3 = http.createServer(app3).listen(0);
    const base3 = `http://127.0.0.1:${server3.address().port}/api/v1/terms`;
    const click3 = (id, origin) => fetch(`${base3}/${id}/click`, { method: 'POST', headers: origin ? { origin } : {} });
    try {
        const before = (await terms.clicks('link-download')).today;
        const foreign = await click3('link-download', 'https://evil.example');
        assert.strictEqual(foreign.status, 403, 'an unlisted web origin is refused before the route runs');
        assert.strictEqual((await foreign.json()).code, 'cors.origin_denied');
        assert.strictEqual((await terms.clicks('link-download')).today, before, 'and counts nothing');
        const own = await click3('link-download', 'https://openvibe.live');
        assert.strictEqual(own.status, 200);
        assert.strictEqual(own.headers.get('access-control-allow-origin'), 'https://openvibe.live', 'an OpenVibe page gets its Origin echoed, never *');
        assert.strictEqual(own.headers.get('access-control-allow-credentials'), 'true');
        assert.strictEqual((await click3('link-download')).status, 200, 'no Origin (not a browser) reaches the limit, not a CORS check');
        assert.ok(!/answers any origin/.test(require('fs').readFileSync(require.resolve('../server/terms'), 'utf8')), 'the header no longer says any origin');

        // A click that was not counted does not spend the address's slot: a failed write (503) and a term that went
        // away meanwhile (404) each give it back, so 30 counted clicks still go through and the 31st is refused.
        failNext = 'throw';
        assert.strictEqual((await click3('tool:yt')).status, 503);
        failNext = 'gone';
        assert.strictEqual((await click3('tool:yt')).status, 404);
        for (let i = 1; i <= 30; i++) assert.strictEqual((await click3('tool:yt')).status, 200, `counted click ${i} of 30 after two uncounted ones`);
        assert.strictEqual((await click3('tool:yt')).status, 429, 'the 31st counted click is refused');
        assert.strictEqual((await terms.clicks('tool:yt')).today, 30, 'exactly 30 were stored');
        // Two at once at the edge: the slot is taken before the write, so they cannot both be the 30th.
        for (let i = 1; i <= 29; i++) assert.strictEqual((await click3('rss')).status, 200);
        const edge = await Promise.all([click3('rss'), click3('rss')]);
        assert.deepStrictEqual(edge.map((x) => x.status).sort(), [200, 429], 'one of two clicks at once is the 30th');

        // A failed detail read is not zero clicks, and is not cached.
        failDetail = true;
        const broken = await fetch(`${base3}/connect`);
        assert.strictEqual(broken.status, 200, 'the term itself is still served');
        const brokenBody = await broken.json();
        assert.strictEqual(brokenBody.clicks, null, 'unknown, not { today: 0, last_30d: 0 }');
        assert.ok(Array.isArray(brokenBody.backlinks) && !brokenBody.backlinks_unavailable, 'a failed click read leaves the backlinks served');
        assert.strictEqual(broken.headers.get('cache-control'), 'no-store', 'and not cached');
        failDetail = false;
        const healthy = await fetch(`${base3}/connect`);
        assert.strictEqual(healthy.headers.get('cache-control'), 'no-cache', 'main\'s rule for the term page (it carries backlinks)');
        const healthyBody = await healthy.json();
        assert.ok(healthyBody.clicks.today >= 3, 'the next read has the real count');
        assert.ok(healthyBody.backlinks.some((b) => b.url === 'https://openvibe.live/@a'), 'the term page carries its clicks and its backlinks');
        // The backlinks read failing (main's backlinks_unavailable) keeps the clicks and is not cached either.
        const noLinks = express();
        noLinks.use('/api/v1/terms', T.router({ terms: { ...flaky, backlinks: async () => { throw new Error('down'); } }, requireAuth }));
        const server4 = http.createServer(noLinks).listen(0);
        try {
            const r4 = await fetch(`http://127.0.0.1:${server4.address().port}/api/v1/terms/connect`);
            assert.strictEqual(r4.headers.get('cache-control'), 'no-store');
            const b4 = await r4.json();
            assert.strictEqual(b4.backlinks_unavailable, true);
            assert.deepStrictEqual(b4.backlinks, []);
            assert.ok(b4.clicks && b4.clicks.today >= 3, 'the clicks are still read');
        } finally { server4.close(); }
    } finally { server3.close(); }

    // The refund is for the day the slot was taken: a click that straddles midnight changes nothing on the new day.
    let refundClock = Date.UTC(2026, 11, 22, 23, 59, 59);
    const take = (l, req) => { let ok = false; l(req, { setHeader() {}, end() {} }, () => { ok = true; }); return ok; };
    const pairReq = () => ({ ip: '192.0.2.7', params: { id: 'x' } });
    const lim2 = T.clickLimiter({ now: () => refundClock });
    const late = pairReq();
    assert.strictEqual(take(lim2, late), true);                         // its write is still in flight at midnight
    refundClock = Date.UTC(2026, 11, 23, 0, 0, 1);
    for (let i = 0; i < T.CLICKS_PER_DAY; i++) assert.strictEqual(take(lim2, pairReq()), true);
    lim2.refund(late);                                                  // ...and fails after it
    assert.strictEqual(take(lim2, pairReq()), false, 'yesterday\'s refund does not free today\'s slot');
    // A late failure after a refused hit: the refused one took no slot, so the failed one's slot is free again.
    const lim3 = T.clickLimiter({ now: () => refundClock });
    for (let i = 1; i < T.CLICKS_PER_DAY; i++) assert.strictEqual(take(lim3, pairReq()), true);
    const inFlight = pairReq();
    assert.strictEqual(take(lim3, inFlight), true);                     // the 30th, in flight
    assert.strictEqual(take(lim3, pairReq()), false);                   // refused meanwhile
    lim3.refund(inFlight);                                              // the in-flight write failed
    lim3.refund(inFlight);                                              // a second refund of one click gives nothing more
    assert.strictEqual(take(lim3, pairReq()), true, 'the failed click\'s slot is free');
    assert.strictEqual(take(lim3, pairReq()), false, 'and only that one');
    assert.deepStrictEqual(lim3.stats(), { allowed: 31, limited: 2, actors: 1, returned: 0 }, 'the given-back slot is counted as allowed, not limited');

    // Review of a34845c9, point 2 (privacy): at the UTC day change every address:term pair and every given-back slot
    // leaves memory, not only the counts. On a34845c9 the SDK kept yesterday's counters (its window only zeroes a
    // count) and the refund Map kept yesterday's refunds until that same pair clicked again.
    let rollClock = Date.UTC(2026, 11, 22, 23, 0, 0);
    const lim4 = T.clickLimiter({ now: () => rollClock });
    const at = (ip, id) => ({ ip, params: { id } });
    assert.strictEqual(take(lim4, at('192.0.2.10', 'whip')), true);
    const failed = at('192.0.2.11', 'connect');
    assert.strictEqual(take(lim4, failed), true);
    lim4.refund(failed);                                                // its write failed: one slot given back
    assert.deepStrictEqual(lim4.stats(), { allowed: 2, limited: 0, actors: 2, returned: 1 });
    rollClock = Date.UTC(2026, 11, 23, 0, 0, 1);
    assert.strictEqual(take(lim4, at('192.0.2.12', 'rss')), true, 'one new pair after midnight');
    assert.deepStrictEqual(lim4.stats(), { allowed: 3, limited: 0, actors: 1, returned: 0 }, 'only today\'s pair is held: yesterday\'s pairs and refund are gone');
    rollClock = Date.UTC(2026, 11, 24, 0, 0, 1);
    assert.strictEqual(lim4.stats().actors, 0, 'a day with no click still drops the last day\'s pairs');

    // Review of a34845c9, point 2 (counting): a given-back slot belongs to the counter it was taken from. With a
    // one-entry cap, a failed click's refund outlived its counter on a34845c9: the pair came back to the SDK's fresh 30
    // and the old refund made it 31 counted clicks.
    const lim5 = T.clickLimiter({ maxActors: 1, now: () => refundClock });
    const a = () => at('192.0.2.20', 'whip');
    const lost = a();
    assert.strictEqual(take(lim5, lost), true);
    lim5.refund(lost);                                                  // the write failed: a slot is given back
    assert.strictEqual(take(lim5, at('192.0.2.21', 'whip')), true);     // another pair evicts the first counter
    for (let i = 1; i <= T.CLICKS_PER_DAY; i++) assert.strictEqual(take(lim5, a()), true, `click ${i} on the fresh counter`);
    assert.strictEqual(take(lim5, a()), false, 'the evicted counter\'s refund went with it: 30, not 31');
    // A request in flight while its counter is evicted, failing after the pair came back on a new counter: its slot
    // was on the old counter, so the new one gets nothing.
    const lim6 = T.clickLimiter({ maxActors: 1, now: () => refundClock });
    const inFlight6 = a();
    assert.strictEqual(take(lim6, inFlight6), true);
    assert.strictEqual(take(lim6, at('192.0.2.21', 'whip')), true);     // evicts it while the write is in flight
    for (let i = 1; i <= T.CLICKS_PER_DAY; i++) assert.strictEqual(take(lim6, a()), true);
    lim6.refund(inFlight6);                                             // the old write fails now
    assert.strictEqual(take(lim6, a()), false, 'a refund for an evicted counter frees nothing on its successor');
    // The same at a larger cap, where the order matters: the pair clicked least recently goes, with its refund, while a
    // pair that kept clicking keeps its counter and its refund.
    const p = (n) => at(`198.51.100.${n}`, 'whip');
    const lim8 = T.clickLimiter({ maxActors: 3, now: () => refundClock });
    let last1;
    let last2;
    for (let i = 1; i <= T.CLICKS_PER_DAY; i++) { last1 = p(1); last2 = p(2); assert.strictEqual(take(lim8, last1), true); assert.strictEqual(take(lim8, last2), true); }
    lim8.refund(last1);
    lim8.refund(last2);
    assert.strictEqual(lim8.stats().returned, 2);
    assert.strictEqual(take(lim8, p(2)), true, 'pair 2 spends its given-back slot (and moves to the end)');
    assert.strictEqual(take(lim8, p(3)), true);                         // order now: 1, 2, 3 (full)
    assert.strictEqual(take(lim8, p(4)), true);                         // pair 1, least recently seen, goes with its refund
    assert.deepStrictEqual(lim8.stats(), { allowed: 63, limited: 0, actors: 3, returned: 0 });
    for (let i = 1; i <= T.CLICKS_PER_DAY; i++) assert.strictEqual(take(lim8, p(1)), true, `pair 1 is back on a fresh counter (${i})`);
    assert.strictEqual(take(lim8, p(1)), false, 'and its old refund is not added to it');
    // The request limit (plan 330): a name is checked before it is counted, each caller has their own 30 a day. Here the
    // process's own counters (what counts when the database fails, store: null): bounded by forgetting the oldest
    // caller, never by emptying everyone's count at once.
    let clock = Date.parse('2026-12-22T10:00:00Z');
    const limited = express();
    // A real session carries its standing in the token (req.tokenClaims.stn, server/auth/session.js); level 4 is Trusted.
    limited.use((req, _res, next) => { const m = /^Bearer (usr_\w+)$/.exec(req.headers.authorization || ''); if (m) { req.user = { subject_id: m[1], role: 'user' }; if (m[1] === 'usr_trusted') req.tokenClaims = { stn: 4 }; } next(); });
    limited.use('/api/v1/terms', T.router({ terms, requireAuth: (req, res, next) => (req.user ? next() : res.status(401).end()), limits: { store: null, maxActors: 3, now: () => clock } }));
    const server2 = http.createServer(limited).listen(0);
    const askAt = (srv, who, name, more = {}) => fetch(`http://127.0.0.1:${srv.address().port}/api/v1/terms/request`, { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${who}` }, body: JSON.stringify({ name, ...more }) });
    const ask = (who, name, more) => askAt(server2, who, name, more);
    try {
        for (let i = 0; i < 35; i++) assert.strictEqual((await ask('usr_typo', '@someone')).status, 400, 'a name that is not a concept is refused');
        // typed-names at the route: refused with 400 before the limit counts them.
        for (const bad of [['OpenVibe Connect'], 12345, { a: 1 }]) {
            for (let i = 0; i < 12; i++) {
                const r = await ask('usr_typo', bad);
                assert.strictEqual(r.status, 400, `a ${typeof bad} name is refused`);
                assert.strictEqual((await r.json()).error, 'not a concept name');
            }
        }
        for (let i = 0; i < 31; i++) assert.strictEqual((await ask('usr_typo', 'OpenVibe Connect', { context_url: ['https://openvibe.blog/x'] })).status, 400, 'a context_url that is not a string is refused');
        // private-names-first: main's rule (requestName) reads a name in its NFKC safety form and refuses a private
        // identifier. Each of these is a concept name to conceptName alone, so the route checks the same rule before it
        // counts: 66 private identifiers get 400 and the caller keeps the day's 30.
        for (const priv of ['Alice\uff20example\uff0ecom', 'Server 10.0.0.1', 'Visit example.com', 'Server 10\u00b70\u00b70\u00b71', 'Server 10\u20250\u20250\u20251', 'Visit example.shop']) {
            assert.ok(T.conceptName(priv), `${priv} passes conceptName alone`);
            for (let i = 0; i < 11; i++) {
                const r = await ask('usr_typo', priv);
                assert.strictEqual(r.status, 400, `${priv} is refused before it is counted`);
                assert.strictEqual((await r.json()).error, 'not a concept name');
            }
        }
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
        // standing-flat: the documented 30 a day is the same for every standing, not the SDK's ×8 for a Trusted account.
        let trusted = 0;
        for (let i = 0; i < T.REQUESTS_PER_DAY + 10; i++) if ((await ask('usr_trusted', 'OpenVibe Connect')).status === 200) trusted++;
        assert.strictEqual(trusted, T.REQUESTS_PER_DAY, 'a Trusted caller also gets exactly 30 a day');
        clock += 24 * 3600_000;
        assert.strictEqual((await ask('usr_typo', 'OpenVibe Connect')).status, 200, 'a new UTC day is a new 30');
    } finally { server2.close(); }

    // count-retention: the day's counts are in the database (migrations/0138_term_request_days.sql), so a restart, a
    // deploy or a second process keeps counting the same day; a new UTC day starts again and drops the old rows.
    if (!globalThis.__ovNetworkTestDb) await import('./helpers/pg-preload.mjs');
    const realDb = require('../server/db/database').getDb();
    let clock2 = Date.parse('2026-12-23T08:00:00Z');
    const boot = () => {
        const t = T.createTerms({ db: realDb, sites, catalog, log: { warn() {} } });
        const a = express();
        a.use((req, _res, next) => { const m = /^Bearer (usr_\w+)$/.exec(req.headers.authorization || ''); if (m) req.user = { subject_id: m[1], role: 'user' }; next(); });
        a.use('/api/v1/terms', T.router({ terms: t, requireAuth: (req, res, next) => (req.user ? next() : res.status(401).end()), limits: { now: () => clock2 } }));
        return http.createServer(a).listen(0);
    };
    const first = boot();
    try {
        for (let i = 0; i < T.REQUESTS_PER_DAY; i++) assert.strictEqual((await askAt(first, 'usr_keep', 'OpenVibe Connect')).status, 200);
    } finally { first.close(); }
    const second = boot();   // the service restarted: a new process, new memory, the same database
    try {
        const over = await askAt(second, 'usr_keep', 'OpenVibe Connect');
        assert.strictEqual(over.status, 429, 'a restart does not give a caller a new 30 the same day');
        assert.strictEqual((await over.json()).error, 'rate_limited');
        assert.strictEqual(Number(over.headers.get('retry-after')), 16 * 3600, 'until the next UTC midnight');
        assert.strictEqual((await askAt(second, 'usr_fresh', 'OpenVibe Connect')).status, 200, 'other callers keep theirs');
        const burst = await Promise.all(Array.from({ length: T.REQUESTS_PER_DAY + 5 }, () => askAt(second, 'usr_burst', 'OpenVibe Connect')));
        assert.strictEqual(burst.filter((r) => r.status === 200).length, T.REQUESTS_PER_DAY, 'requests at once still take exactly 30');
        const stored = await realDb.prepare('SELECT who, day, count FROM term_request_days ORDER BY count DESC').all();
        assert.deepStrictEqual(stored.map((x) => [x.day, Number(x.count)]), [['2026-12-23', 30], ['2026-12-23', 30], ['2026-12-23', 1]]);
        assert.ok(!JSON.stringify(stored).includes('usr_'), 'the table keeps a hash, never the account id');
        clock2 += 24 * 3600_000;
        assert.strictEqual((await askAt(second, 'usr_keep', 'OpenVibe Connect')).status, 200, 'a new UTC day is a new 30');
        assert.deepStrictEqual((await realDb.prepare('SELECT DISTINCT day FROM term_request_days').all()).map((x) => x.day), ['2026-12-24'], 'and the old day is gone');
    } finally { second.close(); }
    // upgrade-from-current-main-schema: the day's counts table reaches a database production already migrated. The
    // openvibe-sdk/db runner refuses a pending file numbered below an applied one, and two files with one number, and the
    // boot stops; so the table's number is its own, and it reaches a database that has every migration before it. Later
    // migrations come after it as usual.
    {
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { createTestDb } = require('openvibe-sdk/testing');
        const { createDb } = require('openvibe-sdk/db');
        const MIGRATIONS = path.join(__dirname, '..', 'migrations');
        const quiet = { log() {}, warn() {}, error() {} };
        const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f));
        const own = files.filter((f) => /_term_request_days\.sql$/.test(f));
        assert.strictEqual(own.length, 1, 'one migration makes the table');
        const id = own[0].slice(0, 4);
        const newest = files.map((f) => f.slice(0, 4)).filter((n) => n < id).sort().pop();
        assert.deepStrictEqual(files.filter((f) => f.slice(0, 4) === id), own, 'and no other migration has its number');
        // The schema just before it: every earlier migration.
        const before = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-terms-upgrade-'));
        for (const f of files) if (f.slice(0, 4) <= newest) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
        const t = await createTestDb({ migrations: before, store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: quiet });
        const asOwner = async (fn) => {
            if (!t.directUrl) return fn(t.db);
            const owner = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: quiet });
            try { return await fn(owner); } finally { await owner.close(); }
        };
        try {
            assert.strictEqual((await t.db.prepare('SELECT max(id) AS id FROM ov_migrations').get()).id, newest);
            const up = await asOwner((d) => d.migrate({ dir: MIGRATIONS, log: quiet }));
            assert.ok(up.applied.some((m) => m.id === id && m.name === 'term_request_days'), 'the upgrade applies the table');
            assert.ok(await t.db.prepare("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'term_request_days'").get());
            assert.deepStrictEqual((await asOwner((d) => d.migrate({ dir: MIGRATIONS, log: quiet }))).applied, [], 'once');
        } finally { await t.close(); fs.rmSync(before, { recursive: true, force: true }); }
    }
    // Mounted on the network.
    assert.match(require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'index.js'), 'utf8'), /app\.use\('\/api\/v1\/terms', require\('\.\/terms'\)\.router\(\{ terms, requireAuth \}\)\)/);
    console.log('terms: sites, tools and curated features are terms; requests are concepts, counted, answered by an OpenVibe page; public read with an ETag; 30 requests a day for each caller, counted after the name is checked, kept in the database across restarts');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
