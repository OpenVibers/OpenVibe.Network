'use strict';
/**
 * The admin's Crawlers page (server/admin/crawlers.js) against a stub OpenVibe.Report: staff only; cards for today and
 * 7 days; every crawler sorted by bandwidth (or requests) with who runs it and why; OpenVibe's own services apart; a
 * Report that fails or hangs is said on the page, never shown as zero; one crawler's page with its trend.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const contracts = require('openvibe-contracts');
const { ROWS } = require('openvibe-shared/analytics/agents');
const { createCrawlersRouter, OPERATORS, bytesText } = require('../server/admin/crawlers');

const ADMIN_CAPS = contracts.staff.capabilitiesOf({ role: 'admin' });
const MOD_CAPS = contracts.staff.capabilitiesOf({ role: 'global_mod' });

const bot = (agent, who, requests, bytes, extra = {}) => ({ agent, who, requests, bytes, sites: 3, ok: requests, redirects: 0, missing: 0, refused: 0, errors: 0,
    verified_yes: 0, verified_no: 0, last_at: '2026-12-23T10:00:00.000Z', ...extra });
const summary = (people) => ({
    totals: { people, own: 777, bots: 4321, total: people + 777 + 4321 },
    bots: [
        bot('Googlebot', 'search', 3000, 2e6, { verified_yes: 3000 }),
        bot('GPTBot', 'ai_crawler', 1000, 9e9, { verified_yes: 400, verified_no: 600, missing: 100, errors: 50 }),
        bot('Weirdbot', 'bot', 321, 5e3),
        bot('OpenVibe', 'own', 777, 8e12),
    ],
});

(async () => {
    const seen = [];
    const mode = { day1: 'ok', bot: 'ok' };
    const upstream = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        seen.push(u.pathname + u.search);
        const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        // Report is Express with loose routing: /api/v1/traffic/ is /api/v1/traffic (where /traffic/bots/.. resolves to).
        if (u.pathname.replace(/\/$/, '') === '/api/v1/traffic') {
            const days = u.searchParams.get('days');
            if (days === '1' && mode.day1 === 'fail') return send(500, { error: 'boom' });
            if (days === '1' && mode.day1 === 'hang') return;   // never answers
            if (days === '1' && mode.day1 === 'html') return res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Back soon</h1>');
            if (days === '1' && mode.day1 === 'other') return send(200, { ok: true });
            return send(200, summary(days === '1' ? 111 : 9999));
        }
        if (u.pathname === '/api/v1/traffic/bots/GPTBot') {
            if (mode.bot === 'missing') return send(404, { error: 'traffic.not_found' });
            if (mode.bot === 'fail') return send(503, { error: 'traffic.unavailable' });
            if (mode.bot === 'noroute') return send(404, { error: 'Not found' });   // an older Report, or a proxy: not Report's "not seen"
            if (mode.bot === 'html') return res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Back soon</h1>');
            if (mode.bot === 'other') return send(200, summary(5));               // another route's answer
            return send(200, { agent: 'GPTBot', who: 'ai_crawler', days: 30,
                totals: { requests: 1000, bytes: 9e9, missing: 100, refused: 0, errors: 50, verified_yes: 1000, verified_no: 0, sites: 4, last_at: '2026-12-23T10:00:00.000Z' },
                daily: [{ day: '2026-12-22', requests: 400 }, { day: '2026-12-23', requests: 600 }],
                sites: [{ host: 'openvibe.live', requests: 700, bytes: 8e9 }], reads: [{ kind: 'page', path: '/c/*', requests: 500 }] });
        }
        send(404, { error: 'nope' });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const reportUrl = `http://127.0.0.1:${upstream.address().port}`;

    const requireAuth = (req, res, next) => {
        const raw = req.headers['x-test-user'];
        if (!raw) return res.status(401).json({ error: 'Authentication required' });
        const u = JSON.parse(raw);
        req.user = { id: u.id, role: u.role };
        req.tokenClaims = { staff_caps: u.caps || [] };
        next();
    };
    const app = express();
    app.use('/admin/crawlers', createCrawlersRouter({ requireAuth, config: { baseUrl: 'https://openvibe.network', feed: { reportUrl } }, timeoutMs: 400 }));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const as = (caps) => ({ 'x-test-user': JSON.stringify({ id: 7, role: 'admin', caps }) });
    const get = async (path, headers = as(ADMIN_CAPS)) => { const r = await fetch(base + path, { headers }); return { status: r.status, text: await r.text(), cache: r.headers.get('cache-control') }; };
    // fetch() resolves %2E segments itself; a raw request (a script, a proxy) sends them as they are.
    const raw = (path, headers = as(ADMIN_CAPS)) => new Promise((ok, no) => http.get({ host: '127.0.0.1', port: server.address().port, path, headers }, (res) => {
        let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; }); res.on('end', () => ok({ status: res.statusCode, text }));
    }).on('error', no));
    const order = (text, names) => names.map((n) => text.indexOf(`>${n}</a>`));

    try {
        // Staff who read the site's numbers only: a moderator holds no staff.site.view.
        assert.strictEqual((await get('/admin/crawlers', {})).status, 401);
        assert.strictEqual((await get('/admin/crawlers', as(MOD_CAPS))).status, 403);

        // The overview: both windows' cards, the table by bandwidth, our own services apart from the crawlers.
        let p = await get('/admin/crawlers');
        assert.strictEqual(p.status, 200);
        assert.strictEqual(p.cache, 'no-store');
        assert.match(p.text, /noindex, nofollow/);
        assert.ok(p.text.includes('>Today</h2>') && p.text.includes('>7 days</h2>'), 'cards for today and 7 days');
        assert.ok(p.text.includes('<dd>111</dd>') && p.text.includes('<dd>9,999</dd>'), 'people today and over 7 days');
        assert.ok(p.text.includes('<dd>777</dd>'), 'OpenVibe services counted in their own card');
        assert.ok(p.text.includes(`<dd>${bytesText(9e9 + 2e6 + 5e3)}</dd>`), 'bandwidth sent to crawlers, without our own services');
        assert.ok(!p.text.includes('>OpenVibe</a>'), 'our own services are not a crawler row');
        const [g, gpt, w] = order(p.text, ['Googlebot', 'GPTBot', 'Weirdbot']);
        assert.ok(gpt > 0 && gpt < g && g < w, 'most bandwidth first: GPTBot (9 GB) before Googlebot (2 MB) before Weirdbot');
        assert.ok(p.text.includes('OpenAI') && p.text.includes('AI training'), 'who runs GPTBot and what for');
        assert.ok(p.text.includes('60% only claim the name'), 'requests from addresses that were not OpenAI\'s');
        assert.ok(p.text.includes('Proven'), 'Googlebot from Google\'s own addresses');
        assert.ok(p.text.includes('Name only: not checked'), 'a bot nobody can check says so');
        assert.ok(p.text.includes('15%'), 'GPTBot\'s errors: 150 of 1000');
        assert.ok(p.text.includes('href="/admin/crawlers/GPTBot"'), 'each crawler links its own page');
        assert.ok(!/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(p.text.replace(/\sd="[^"]*"/g, '').replace(/127\.0\.0\.1/g, '')), 'no address on the page (icon drawings aside)');

        p = await get('/admin/crawlers?sort=requests&days=30');
        const [g2, gpt2] = order(p.text, ['Googlebot', 'GPTBot']);
        assert.ok(g2 > 0 && g2 < gpt2, 'by requests Googlebot (3000) comes first');
        assert.ok(seen.includes('/api/v1/traffic?days=30'), 'the table reads the window it was asked for');

        // Report fails for today: the page says so and still shows 7 days; today is not a row of zeros.
        mode.day1 = 'fail';
        p = await get('/admin/crawlers');
        assert.strictEqual(p.status, 200);
        assert.ok(p.text.includes('did not answer for today'), 'the missing window is named');
        assert.ok(!p.text.includes('>Today</h2>') && p.text.includes('>7 days</h2>'));
        assert.ok(!p.text.includes('<dd>111</dd>'));

        // Report hangs for today: the page still comes, after the timeout, with the same notice.
        mode.day1 = 'hang';
        const t0 = Date.now();
        p = await get('/admin/crawlers');
        assert.ok(Date.now() - t0 < 5000, 'a hanging Report does not hold the page');
        assert.ok(p.text.includes('did not answer for today'));

        // Report answers 200 but not its traffic (a maintenance page, another JSON): missing, not zero.
        for (const m of ['html', 'other']) {
            mode.day1 = m;
            p = await get('/admin/crawlers');
            assert.strictEqual(p.status, 200);
            assert.ok(p.text.includes('did not answer for today'), `a ${m} answer for today is named as missing`);
            assert.ok(!p.text.includes('>Today</h2>'), `a ${m} answer for today is no cards of zeros`);
        }
        mode.day1 = 'ok';

        // One crawler: who runs it with its maker's page, 30 days of requests, its sites and pages.
        p = await get('/admin/crawlers/GPTBot');
        assert.strictEqual(p.status, 200);
        assert.ok(p.text.includes(`href="${OPERATORS.GPTBot[2]}"`), 'the maker\'s own page');
        assert.ok(p.text.includes('Requests a day') && p.text.includes('ovk-chart'), 'the trend');
        assert.ok(p.text.includes('openvibe.live') && p.text.includes('/c/*'), 'sites and pages it reads');
        assert.ok(seen.includes('/api/v1/traffic/bots/GPTBot?days=30'));

        mode.bot = 'missing';
        p = await get('/admin/crawlers/GPTBot');
        assert.strictEqual(p.status, 404);
        assert.ok(p.text.includes('Not seen in 30 days'));
        mode.bot = 'fail';
        p = await get('/admin/crawlers/GPTBot');
        assert.strictEqual(p.status, 502, 'a Report that failed is not "never seen"');
        assert.ok(p.text.includes('did not answer') && !p.text.includes('Not seen in 30 days'));
        // Only Report's own traffic.not_found is "not seen": a 404 without it (an older Report, a proxy) did not answer.
        mode.bot = 'noroute';
        p = await get('/admin/crawlers/GPTBot');
        assert.strictEqual(p.status, 502, 'a 404 that is not Report\'s "not found" is not "never seen"');
        assert.ok(p.text.includes('did not answer') && !p.text.includes('Not seen in 30 days'));
        // A 200 that is not this crawler's answer is no answer, not a page of zeros.
        for (const m of ['html', 'other']) {
            mode.bot = m;
            p = await get('/admin/crawlers/GPTBot');
            assert.strictEqual(p.status, 502, `a ${m} 200 is not GPTBot's numbers`);
            assert.ok(p.text.includes('did not answer') && !p.text.includes('Requests, 30 days'));
        }
        mode.bot = 'ok';

        // "." and ".." are path steps: sent on, /traffic/bots/.. is Report's /traffic. They are no crawler, and Report is not asked.
        for (const dot of ['%2E%2E', '..', '%2e', '.']) {
            const before = seen.length;
            p = await raw(`/admin/crawlers/${dot}`);
            assert.strictEqual(p.status, 404, `${dot}: not a crawler`);
            assert.ok(p.text.includes('Not seen in 30 days') && !p.text.includes('Requests, 30 days'), `${dot}: no page built from /traffic`);
            assert.strictEqual(seen.length, before, `${dot}: Report is not asked`);
        }

        // The one table names only crawlers the shared classifier can give, each with a known purpose.
        const names = new Set(ROWS.map((r) => r[0]));
        for (const [name, [operator, purpose, source]] of Object.entries(OPERATORS)) {
            assert.ok(names.has(name), `${name} is a name openvibe-shared/analytics/agents gives`);
            assert.ok(operator && ['search', 'ai_training', 'ai_answers', 'seo', 'preview', 'monitor', 'unknown'].includes(purpose), name);
            assert.ok(source === null || /^https:\/\//.test(source), `${name}: its source is an https page`);
        }
        console.log('admin-crawlers: ok');
    } finally {
        server.close();
        upstream.closeAllConnections();
        upstream.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
