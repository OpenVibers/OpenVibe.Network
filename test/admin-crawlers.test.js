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
const { createCrawlersRouter, OPERATORS, bytesText, crawlerRows, listOf } = require('../server/admin/crawlers');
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

// 101 crawlers in the window: Bot001 (101 requests, 1 KB) … Bot100 (2 requests, 5 KB, the most of the first 100 by
// requests) and Bot101 (1 request, 1 GB: the true bandwidth leader).
const groups = Array.from({ length: 101 }, (_, i) => bot(`Bot${String(i + 1).padStart(3, '0')}`, 'bot', 101 - i, i === 100 ? 1e9 : i === 99 ? 5e3 : 1e3));
const sumOf = (rows) => rows.reduce((a, b) => a + b.requests, 0);
// A stub of OpenVibe.Report's /traffic over the rows it holds (`db`), each answer read at once: the totals, the rows and
// their count from one snapshot. 'old' is Report before OpenVibe.Report#536 (query.js summary: ORDER BY SUM(requests)
// DESC LIMIT 100, no word on its order or count); 'new' is Report with it: ranks by ?sort=bytes|requests before the limit
// and says bots_sort and bots_count, counted by the statement that read the rows (its test/traffic-bots-rank.test.js
// runs that query over these 101 groups in a real database).
const answerOf = (db, sort, kind) => {
    const all = db.map((b) => ({ ...b }));
    const by = kind === 'new' && sort === 'bytes' ? 'bytes' : 'requests';
    const bots = [...all].sort((a, b) => b[by] - a[by] || a.agent.localeCompare(b.agent)).slice(0, 100);
    const S = sumOf(all.filter((b) => b.who !== 'own'));
    const own = sumOf(all.filter((b) => b.who === 'own'));
    return { daily, totals: { people: 5, own, bots: S, total: 5 + S + own }, bots, ...(kind === 'new' ? { bots_sort: by, bots_count: all.length } : {}) };
};
// The race #1732's review found: Report's totals read with S requests over the 101 groups, one request to Bot001 lands, the
// rows read after (the top 100, Bot001 now 102): their requests are S - 1 (Bot101 left out) + 1 = S, the totals exactly.
// Replayed (a cache, a proxy), a second read is the same answer and agrees with it.
const raced = () => {
    const S = sumOf(groups);
    return { daily, totals: { people: 5, own: 0, bots: S, total: 5 + S },
        bots: groups.slice(0, 100).map((b) => (b.agent === 'Bot001' ? { ...b, requests: b.requests + 1 } : { ...b })) };
};

(async () => {
    const seen = [];
    // full: false (the small summary), 'replay' (the raced answer, every time), or Report's rows: { db, kind, landing }
    // (landing: one more request to Bot001 after every answer, as traffic does between two reads).
    const mode = { day1: 'ok', bot: 'ok', full: false };
    // How many times each window was asked since the mode last changed.
    const asked = new Map();
    const setFull = (m) => { mode.full = m; asked.clear(); };
    const holding = (rows, kind, landing = false) => ({ db: rows.map((b) => ({ ...b })), kind, landing });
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
            asked.set(days, (asked.get(days) || 0) + 1);
            if (mode.full === 'replay') return send(200, raced());
            if (!mode.full) return send(200, summary(days === '1' ? 111 : 9999));
            const v = answerOf(mode.full.db, u.searchParams.get('sort'), mode.full.kind);
            if (mode.full.landing) mode.full.db.find((b) => b.agent === 'Bot001').requests += 1;
            return send(200, v);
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
        assert.ok(seen.includes('/api/v1/traffic?days=30&sort=requests'), 'the table reads the window and the order it was asked for');
        assert.ok(p.text.includes('>Every crawler</h2>') && !p.text.includes('busiest by requests'), 'a list under Report\'s cut is every crawler');

        // Report ranks by bandwidth before its limit (#1732 review, point 2): 101 crawlers, Most bandwidth shows the 100
        // that took the most, the leader first: Bot101 (1 request, 1 GB), which a list by requests never holds.
        setFull(holding(groups, 'new'));
        p = await get('/admin/crawlers?sort=bytes&days=7');
        assert.strictEqual(p.status, 200);
        assert.ok(seen.includes('/api/v1/traffic?days=7&sort=bytes'), 'Report is asked to rank by bandwidth');
        const [b101, b100, b001] = order(p.text, ['Bot101', 'Bot100', 'Bot001']);
        assert.ok(b101 > 0 && b101 < b100 && b100 < b001, 'Most bandwidth: Bot101 (1 GB) first, then Bot100 (5 KB), then the 1 KB ones');
        assert.ok(p.text.includes('>The 100 that took the most bandwidth</h2>') && !p.text.includes('Every crawler'), 'the heading says what the rows are');
        // A tie at 100th place (point 4): Bot098 is listed with 1 KB, Bot099 left out with 1 KB too (Report breaks the tie by
        // name), so the page never says every omitted crawler took less, only no more than the least listed.
        assert.ok(!p.text.includes('>Bot099</a>') && p.text.includes('>Bot098</a>'), 'the tie at the limit: Bot098 listed, Bot099 (as many bytes) left out');
        assert.ok(!p.text.includes('took less than any'), 'a tie at the limit: no claim that every omitted crawler took less');
        assert.ok(p.text.includes('no crawler outside them took more than the least of them (1.00 KB), and one can have taken as much'), 'the cut is said, and what it means');
        assert.ok(p.text.includes('Sent to the 100 that took the most'), 'the bandwidth card is of those 100');
        p = await get('/admin/crawlers?sort=requests&days=7');
        assert.ok(p.text.includes('>The 100 busiest by requests</h2>') && !p.text.includes('Every crawler'), 'by requests: the 100 busiest');
        assert.ok(!p.text.includes('>Bot101</a>') && order(p.text, ['Bot001', 'Bot100'])[0] < order(p.text, ['Bot001', 'Bot100'])[1], 'by requests: Bot001 first, Bot101 not among them');
        assert.ok(p.text.includes('A crawler outside them can take more bandwidth than any of them'), 'by requests: the cut is said');

        // Report as it runs today ranks by requests whatever is asked: a list at its limit has no bandwidth ranking.
        setFull(holding(groups, 'old'));
        p = await get('/admin/crawlers?sort=bytes&days=7');
        for (const n of ['Bot001', 'Bot100', 'Bot101']) assert.ok(!p.text.includes(`>${n}</a>`), `today's Report, cut: ${n} is not shown as a bandwidth ranking`);
        assert.ok(p.text.includes('>Most bandwidth: not known for this window</h2>'), 'the heading says there is no bandwidth ranking');
        assert.ok(p.text.includes('shows no bandwidth ranking') && !p.text.includes('Every crawler'));
        assert.ok(p.text.includes('href="/admin/crawlers?sort=requests&amp;days=7"'), 'the way to the list by requests');
        assert.ok(p.text.includes('Sent to the 100 busiest'), 'the card is of those 100');
        p = await get('/admin/crawlers?sort=requests&days=7');
        assert.ok(p.text.includes('>The 100 busiest by requests</h2>') && p.text.includes('>Bot001</a>'), "today's Report by requests: the 100 busiest");

        // Exactly 100 crawlers while requests keep landing (point 3): every read is one snapshot that says its own count,
        // so a request between two reads changes nothing. Every crawler, ranked by bandwidth, each window asked once.
        setFull(holding(groups.slice(0, 100), 'new', true));
        p = await get('/admin/crawlers?sort=bytes&days=7');
        assert.strictEqual(asked.get('7'), 1, 'one read a window: whether it is whole comes with its rows');
        assert.ok(p.text.includes('>Every crawler</h2>') && !p.text.includes('A crawler outside them') && !p.text.includes('no crawler outside them'), 'exactly 100, traffic landing: every crawler');
        assert.ok(p.text.includes('Sent to crawlers') && !p.text.includes('Sent to the 100'), 'exactly 100: the card is of every crawler');
        assert.ok(order(p.text, ['Bot100', 'Bot001'])[0] > 0 && order(p.text, ['Bot100', 'Bot001'])[0] < order(p.text, ['Bot100', 'Bot001'])[1], 'exactly 100: Bot100 (5 KB) first');
        p = await get('/admin/crawlers?sort=requests&days=7');
        assert.ok(p.text.includes('>Every crawler</h2>') && order(p.text, ['Bot001', 'Bot100'])[0] < order(p.text, ['Bot001', 'Bot100'])[1], 'exactly 100 by requests: Bot001 first');
        // 100 of 101 while requests land: never every crawler, the leader still first by bandwidth.
        setFull(holding(groups, 'new', true));
        p = await get('/admin/crawlers?sort=bytes&days=7');
        assert.ok(!p.text.includes('Every crawler') && order(p.text, ['Bot101', 'Bot100'])[0] < order(p.text, ['Bot101', 'Bot100'])[1], '100 of 101, traffic landing: cut, Bot101 first');
        // The raced 100 of 101 whose sums equal its totals, replayed on every read (Report sends max-age=60): not every
        // crawler. Today's Report says no count, so 100 rows are never proven whole by sums or by asking again.
        setFull('replay');
        for (const sort of ['bytes', 'requests']) {
            p = await get(`/admin/crawlers?sort=${sort}&days=7`);
            assert.ok(!p.text.includes('Every crawler') && !p.text.includes('Sent to crawlers'), `replayed race, ${sort}: not every crawler`);
        }
        assert.ok(p.text.includes('>The 100 busiest by requests</h2>'));
        assert.ok(!(await get('/admin/crawlers?sort=bytes&days=7')).text.includes('>Bot100</a>'), 'replayed race: no bandwidth ranking');
        setFull(false);

        // What an answer says of its own list, and nothing else.
        const hundred = groups.slice(0, 100);
        const listed = (extra, rows = hundred) => listOf({ daily, totals: {}, bots: rows, ...extra });
        assert.deepStrictEqual(listed({}), { ranked: 'requests', cut: true }, 'no count at the limit: cut, whatever the sums');
        assert.deepStrictEqual(listed({}, hundred.slice(1)), { ranked: 'requests', cut: false }, 'under the limit: every one its statement found');
        assert.deepStrictEqual(listed({ bots_sort: 'bytes', bots_count: 100 }), { ranked: 'bytes', cut: false }, 'Report counts 100: whole');
        assert.deepStrictEqual(listed({ bots_sort: 'bytes', bots_count: 101 }), { ranked: 'bytes', cut: true }, 'Report counts 101: cut');
        assert.strictEqual(listed({ bots_count: 120 }, hundred.slice(1)).cut, true, 'a count over the rows is a cut even under the limit');
        assert.strictEqual(listed({ bots_count: 99 }).cut, true, 'a count under the rows is no proof');
        for (const bad of ['100', 100.5, -1, null]) assert.strictEqual(listed({ bots_count: bad }).cut, true, `count ${JSON.stringify(bad)}: not a count, cut`);
        assert.strictEqual(listed({ bots_sort: 'speed' }).ranked, null, 'an order the page does not know is no order');
        assert.strictEqual(crawlerRows({ bots: hundred }, 'bytes')[0]._agent, 'Bot001', 'cut and ranked by requests: never put in bandwidth order');
        assert.strictEqual(crawlerRows({ bots: hundred.slice(1) }, 'bytes')[0]._agent, 'Bot100', 'under the limit: by bandwidth');
        // OpenVibe's own services are in Report's list and its count; they are not a crawler row.
        const withOwn = answerOf([...hundred.slice(1), bot('OpenVibe', 'own', 50, 8e12)], 'bytes', 'new');
        assert.strictEqual(listOf(withOwn).cut, false, 'own services counted on both sides');
        assert.strictEqual(crawlerRows(withOwn, 'bytes')[0]._agent, 'Bot100');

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
