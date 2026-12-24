'use strict';
/**
 * The admin's Crawlers page (server/admin/crawlers.js) against a stub OpenVibe.Report: staff only; cards for today and
 * 7 days; every crawler sorted by bandwidth (or requests) with who runs it and why; OpenVibe's own services apart; a
 * Report that fails or hangs is said on the page, never shown as zero; one crawler's page with its trend.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const contracts = require('openvibe-contracts');
const { ROWS } = require('openvibe-shared/analytics/agents');
const { createCrawlersRouter, OPERATORS, bytesText, crawlerRows, isCut } = require('../server/admin/crawlers');
const { makeRequireAuth } = require('../server/auth/session');

const ADMIN_CAPS = contracts.staff.capabilitiesOf({ role: 'admin' });
const MOD_CAPS = contracts.staff.capabilitiesOf({ role: 'global_mod' });

const bot = (agent, who, requests, bytes, extra = {}) => ({ agent, who, requests, bytes, sites: 3, ok: requests, redirects: 0, missing: 0, refused: 0, errors: 0,
    verified_yes: 0, verified_no: 0, last_at: '2026-12-23T10:00:00.000Z', ...extra });
// Report's daily rows: one a day of the window (an answer's window is its first and last day).
const daily = [{ day: '2026-12-17' }, { day: '2026-12-23' }];
const summary = (people) => ({
    daily,
    totals: { people, own: 777, bots: 4321, total: people + 777 + 4321 },
    bots: [
        bot('Googlebot', 'search', 3000, 2e6, { verified_yes: 3000 }),
        bot('GPTBot', 'ai_crawler', 1000, 9e9, { verified_yes: 400, verified_no: 600, missing: 100, errors: 50 }),
        bot('Weirdbot', 'bot', 321, 5e3),
        bot('OpenVibe', 'own', 777, 8e12),
    ],
});

// 101 crawlers in the window: Bot001 (101 requests, 1 KB) … Bot100 (2 requests, 5 KB, the most of any row Report sends)
// and Bot101 (1 request, 1 GB: the true bandwidth leader). Report's /traffic does what OpenVibe.Report
// server/traffic/query.js does: ORDER BY SUM(requests) DESC LIMIT 100, so Bot101 never reaches Network.
const groups = Array.from({ length: 101 }, (_, i) => bot(`Bot${String(i + 1).padStart(3, '0')}`, 'bot', 101 - i, i === 100 ? 1e9 : i === 99 ? 5e3 : 1e3));
const full = () => ({
    daily,
    totals: { people: 5, own: 0, bots: groups.reduce((a, b) => a + b.requests, 0), total: 5 + groups.reduce((a, b) => a + b.requests, 0) },
    bots: [...groups].sort((a, b) => b.requests - a.requests).slice(0, 100),
});
// Exactly 100 crawlers in the window (Bot001 … Bot100): Report sends every one, and its totals (counted with no limit)
// are their requests, so the list is whole and ranks by bandwidth (Bot100, 5 KB, first).
const hundred = groups.slice(0, 100);
const exact = () => ({
    daily,
    totals: { people: 5, own: 0, bots: hundred.reduce((a, b) => a + b.requests, 0), total: 5 + hundred.reduce((a, b) => a + b.requests, 0) },
    bots: hundred.map((b) => ({ ...b })),
});
// 101 crawlers, and Report's totals and rows are two queries of one answer. The totals are read first (S requests, the
// 101 groups); one request to Bot001 lands; the rows are read (the top 100, Bot001 now 102): their requests are
// S - 1 (Bot101 left out) + 1 = S, the totals exactly. The next answer's totals count that request too: S + 1.
const raced = (later) => {
    const S = groups.reduce((a, b) => a + b.requests, 0) + (later ? 1 : 0);
    return { daily, totals: { people: 5, own: 0, bots: S, total: 5 + S },
        bots: groups.slice(0, 100).map((b) => (b.agent === 'Bot001' ? { ...b, requests: b.requests + 1 } : { ...b })) };
};

(async () => {
    const seen = [];
    const mode = { day1: 'ok', bot: 'ok', full: false };
    // How many times each window was asked since the mode last changed: the first answer, then any later one.
    const asked = new Map();
    const setFull = (m) => { mode.full = m; asked.clear(); };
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
            const n = (asked.get(days) || 0) + 1;
            asked.set(days, n);
            const later = n > 1;
            if (mode.full === 'race') return send(200, raced(later));
            if (later && mode.full === 'exact-fail') return send(503, { error: 'traffic.unavailable' });
            if (later && mode.full === 'exact-hang') return;   // the later answer never comes
            if (later && mode.full === 'exact-other') return send(200, { ok: true });
            if (later && mode.full === 'exact-shift') return send(200, { ...exact(), daily: [{ day: '2026-12-18' }, { day: '2026-12-24' }] });
            if (later && mode.full === 'exact-lower') { const v = exact(); v.totals.total -= 1; return send(200, v); }
            // Exactly 100, the first answer's totals read before one more request to Bot001 landed and its rows after.
            if (!later && mode.full === 'exact-over') { const v = exact(); v.bots[0].requests += 1; return send(200, v); }
            if (later && mode.full === 'exact-over') { const v = exact(); v.bots[0].requests += 1; v.totals.bots += 1; v.totals.total += 1; return send(200, v); }
            return send(200, String(mode.full).startsWith('exact') ? exact() : mode.full ? full() : summary(days === '1' ? 111 : 9999));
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
    // The real session guard (server/auth/session.js) over an account row the test changes: authentication loads the
    // account as it is now and keeps the claims the token was signed with.
    const SECRET = 'admin-crawlers-test-secret';
    const sessionConfig = { jwt: { issuer: 'https://openvibe.network' } };
    const accounts = new Map();
    const db = { prepare: () => ({ get: async (id) => accounts.get(Number(id)) }) };
    const realAuth = makeRequireAuth(() => ({ db, publicKey: SECRET, config: sessionConfig }), null);
    const signed = (id, claims) => jwt.sign({ sub: id, id, ...claims }, SECRET, { algorithm: 'HS256', issuer: sessionConfig.jwt.issuer, expiresIn: 3600 });
    const app = express();
    app.use('/admin/crawlers', createCrawlersRouter({ requireAuth, config: { baseUrl: 'https://openvibe.network', feed: { reportUrl } }, timeoutMs: 400 }));
    app.use('/session/crawlers', createCrawlersRouter({ requireAuth: realAuth, config: { baseUrl: 'https://openvibe.network', feed: { reportUrl } }, timeoutMs: 400 }));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const as = (caps, role = 'admin') => ({ 'x-test-user': JSON.stringify({ id: 7, role, caps }) });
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

        // A demoted admin: the account is a user now, the token still carries the admin's claims. Both are asked.
        for (const path of ['/admin/crawlers', '/admin/crawlers/GPTBot']) {
            assert.strictEqual((await get(path, as(ADMIN_CAPS, 'user'))).status, 403, `${path}: the account as it is now decides too`);
            assert.strictEqual((await get(path, as(MOD_CAPS, 'admin'))).status, 403, `${path}: the token presented decides too`);
        }
        // The same through the real session guard: signed as an admin, demoted by PUT /users/:id/role (role only, no revocation).
        accounts.set(41, { id: 41, role: 'admin', username: 'was-admin', is_banned: 0 });
        const adminToken = signed(41, { role: 'admin', staff_caps: ADMIN_CAPS });
        const bearer = { authorization: `Bearer ${adminToken}` };
        for (const path of ['/session/crawlers', '/session/crawlers/GPTBot']) {
            accounts.get(41).role = 'admin';
            assert.strictEqual((await get(path, bearer)).status, 200, `${path}: an admin opens it`);
            accounts.get(41).role = 'user';
            const r = await get(path, bearer);
            assert.strictEqual(r.status, 403, `${path}: demoted, the old token no longer opens it`);
            assert.ok(r.text.includes('Staff only') && !r.text.includes('GPTBot</'), `${path}: nothing from Report`);
            accounts.get(41).role = 'global_mod';
            assert.strictEqual((await get(path, bearer)).status, 403, `${path}: demoted to moderator, still refused`);
        }
        // Promoted after signing: the old token without the claim is not enough either.
        accounts.set(42, { id: 42, role: 'admin', username: 'new-admin', is_banned: 0 });
        assert.strictEqual((await get('/session/crawlers', { authorization: `Bearer ${signed(42, { role: 'user' })}` })).status, 403);
        accounts.get(41).is_banned = 1;
        assert.strictEqual((await get('/session/crawlers', bearer)).status, 403, 'a banned account');
        assert.strictEqual((await get('/session/crawlers', {})).status, 401, 'no session');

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
        assert.ok(p.text.includes('>Every crawler</h2>') && !p.text.includes('busiest by requests'), 'a list under Report\'s cut is every crawler');

        // Report's list is at its cut (100, by requests): one ranked 101st can take more bandwidth than any row, so the
        // page never calls the table every crawler nor shows a bandwidth order.
        setFull(true);
        for (const sort of ['bytes', 'requests']) {
            p = await get(`/admin/crawlers?sort=${sort}&days=7`);
            assert.strictEqual(p.status, 200);
            assert.ok(!p.text.includes('Every crawler'), `${sort}: a cut list is not every crawler`);
            assert.ok(p.text.includes('A crawler outside them can take more bandwidth than any of them'), `${sort}: the cut is said`);
            assert.ok(p.text.includes('Sent to the 100 busiest'), `${sort}: the bandwidth card is of those 100`);
        }
        assert.ok(p.text.includes('>The 100 busiest by requests</h2>'), 'requests: the heading says what the rows are');
        assert.ok(p.text.includes('>Bot001</a>') && order(p.text, ['Bot001', 'Bot100'])[0] < order(p.text, ['Bot001', 'Bot100'])[1], 'requests: the 100 in request order');
        // Most bandwidth asked of a cut list: the leader (Bot101, 1 GB) is not in it, so no row stands as a bandwidth
        // ranking: neither Bot001 (1 KB, first by requests) nor Bot100 (5 KB, first of the rows by bytes) is shown.
        p = await get('/admin/crawlers?sort=bytes&days=7');
        for (const n of ['Bot001', 'Bot100', 'Bot101']) assert.ok(!p.text.includes(`>${n}</a>`), `Most bandwidth of a cut list: ${n} is not shown as a ranking`);
        assert.ok(p.text.includes('>Most bandwidth: not known for this window</h2>'), 'the heading says there is no bandwidth ranking');
        assert.ok(p.text.includes('Report does not rank by bandwidth, so this page cannot say which crawler took the most, and shows no bandwidth ranking'));
        assert.ok(p.text.includes('href="/admin/crawlers?sort=requests&amp;days=7"'), 'the way to the 100 busiest by requests');
        // A list under the cut still ranks by bandwidth: 99 groups, every one there, Bot100 (5 KB) first.
        const under = groups.slice(1, 100);
        assert.strictEqual(crawlerRows({ bots: under }, 'bytes')[0]._agent, 'Bot100', 'every crawler there: the most bandwidth first');
        assert.strictEqual(crawlerRows({ bots: groups.slice(0, 100) }, 'bytes')[0]._agent, 'Bot001', 'at the cut with no later answer: request order');

        // Exactly 100 crawlers, every one sent: a later answer's totals are their requests, so the table is every crawler
        // and Most bandwidth ranks it (Bot100, 5 KB, before Bot001, 1 KB).
        setFull('exact');
        p = await get('/admin/crawlers?sort=bytes&days=7');
        assert.strictEqual(p.status, 200);
        assert.strictEqual(asked.get('7'), 2, 'a list at the limit is asked for again, once');
        assert.ok(p.text.includes('>Every crawler</h2>') && !p.text.includes('busiest by requests'), 'exactly 100, all there: every crawler');
        assert.ok(!p.text.includes('A crawler outside them'), 'exactly 100, all there: no cut notice');
        assert.ok(p.text.includes('Sent to crawlers') && !p.text.includes('Sent to the 100 busiest'), 'exactly 100, all there: the card is of every crawler');
        const [lead, low] = order(p.text, ['Bot100', 'Bot001']);
        assert.ok(lead > 0 && lead < low, 'exactly 100, all there: the most bandwidth (Bot100, 5 KB) first');
        p = await get('/admin/crawlers?sort=requests&days=7');
        const [r1, r100] = order(p.text, ['Bot001', 'Bot100']);
        assert.ok(r1 > 0 && r1 < r100, 'exactly 100 by requests: Bot001 (101 requests) first');

        // 100 of 101 whose rows were read after a new request to a listed crawler: the first answer's own sums agree, the
        // later answer's totals (that request counted) do not. A cut list, never "every", never ranked by bandwidth.
        setFull('race');
        p = await get('/admin/crawlers?sort=requests&days=7');
        assert.strictEqual(asked.get('7'), 2, 'the raced answer is checked against a later one');
        assert.ok(!p.text.includes('Every crawler') && p.text.includes('>The 100 busiest by requests</h2>'), 'raced 100 of 101: not every crawler');
        assert.ok(p.text.includes('Sent to the 100 busiest') && !p.text.includes('Sent to crawlers'), 'raced 100 of 101: the card is of those 100');
        p = await get('/admin/crawlers?sort=bytes&days=7');
        assert.ok(!p.text.includes('>Bot100</a>') && p.text.includes('>Most bandwidth: not known for this window</h2>'), 'raced 100 of 101: no bandwidth ranking');
        // Exactly 100 whose rows were read after a request its totals had not counted: the rows sum over the totals, and the
        // later answer (that request counted) proves them whole.
        setFull('exact-over');
        p = await get('/admin/crawlers?sort=bytes&days=7');
        assert.strictEqual(asked.get('7'), 2, 'rows over the totals: asked again');
        assert.ok(p.text.includes('>Every crawler</h2>') && order(p.text, ['Bot100', 'Bot001'])[0] < order(p.text, ['Bot100', 'Bot001'])[1], 'rows over the totals, proven whole: by bandwidth');
        // Rows short of the first totals stay short of any later ones: not asked again, cut.
        setFull(true);
        await get('/admin/crawlers?sort=bytes&days=7');
        assert.strictEqual(asked.get('7'), 1, 'rows short of the totals: not asked again');
        // A later answer that cannot vouch for the first leaves the list cut: failed, never come (the page still does, after
        // the timeout), not traffic, another window, lower totals.
        for (const m of ['exact-fail', 'exact-hang', 'exact-other', 'exact-shift', 'exact-lower']) {
            setFull(m);
            p = await get('/admin/crawlers?sort=bytes&days=7');
            assert.strictEqual(p.status, 200, m);
            assert.ok(p.text.includes('>7 days</h2>'), `${m}: the first answer's numbers still show`);
            assert.ok(!p.text.includes('Every crawler') && !p.text.includes('>Bot100</a>'), `${m}: no later proof, a cut list`);
        }
        setFull(false);

        const sumOf = (rows) => rows.reduce((a, b) => a + b.requests, 0);
        assert.strictEqual(isCut(exact()), true, 'one answer at the limit never proves itself whole');
        assert.strictEqual(isCut(exact(), exact()), false, 'a later answer counting exactly its rows does');
        assert.strictEqual(isCut(raced(false), raced(true)), true, 'raced: the later totals count one more');
        assert.strictEqual(crawlerRows(exact(), 'bytes', isCut(exact(), exact()))[0]._agent, 'Bot100', 'exactly 100, proven whole: by bandwidth');
        assert.strictEqual(isCut(full(), full()), true, '100 of 101: one request short of the totals');
        // OpenVibe's own services are in Report's list and in totals.own: a whole list with them is still whole.
        const withOwn = { daily, totals: { bots: sumOf(hundred.slice(1)), own: 50, total: sumOf(hundred) + 50 }, bots: [...hundred.slice(1), bot('OpenVibe', 'own', 50, 8e12)] };
        assert.strictEqual(isCut(withOwn, withOwn), false, 'own services counted on both sides');
        assert.strictEqual(crawlerRows(withOwn, 'bytes', false)[0]._agent, 'Bot100');
        // Anything that is not exactly the later totals is a cut, never "every".
        for (const [why, totals] of [['one short', { bots: sumOf(hundred) + 1, own: 0, total: 1e6 }], ['one over', { bots: sumOf(hundred) - 1, own: 0, total: 1e6 }],
            ['no totals', undefined], ['totals not numbers', { bots: String(sumOf(hundred)), own: 0, total: 1e6 }], ['no own count', { bots: sumOf(hundred), total: 1e6 }]]) {
            const v = { daily, totals, bots: hundred };
            assert.strictEqual(isCut(v, v), true, `${why}: cut`);
            assert.strictEqual(crawlerRows(v, 'bytes')[0]._agent, 'Bot001', `${why}: request order`);
        }
        assert.strictEqual(isCut({ ...exact(), daily: undefined }, { ...exact(), daily: undefined }), true, 'no window to compare: cut');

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
