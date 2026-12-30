'use strict';
// Open stats (server/stats/open.js; owner, 2026-10-27: "publish the stats for all of the different platforms … make it
// all public for everyone to see"): /stats, /api/v1/stats and the CSV, from the navbar beacon, Live's own analytics,
// Network's accounts and coins, Prometheus and Live's home numbers. A source that does not answer leaves its part out.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb, initDb } = require('../server/db/database');
const { createOpenStats, render } = require('../server/stats/open');
const { liveSummaryProducer } = require('./helpers/live-analytics-summary');

(async () => {
    const db = await getDb();
    await initDb();
    const NOW = Date.parse('2026-10-27T12:00:00Z');
    const day = (back) => new Date(NOW - back * 86400000).toISOString().slice(0, 10);
    const at = (back) => new Date(NOW - back * 86400000).toISOString().slice(0, 19).replace('T', ' ');
    // The navbar beacon: Tools today and 3 days ago (a subdomain counts for its site), Chat 10 days ago (the window before).
    const hit = db.prepare('INSERT INTO frame_hits (day, host, hits) VALUES (?, ?, ?)');
    await hit.run(day(0), 'openvibe.tools', 40);
    await hit.run(day(3), 'yt.openvibe.tools', 20);
    await hit.run(day(2), 'openvibe.chat', 15);
    await hit.run(day(10), 'openvibe.chat', 30);
    await hit.run(day(1), 'evil.example', 999);
    const visitorDay = db.prepare('INSERT INTO frame_visitor_days (day, host, visitors) VALUES (?, ?, ?)');
    await visitorDay.run(day(0), 'openvibe.tools', 8);
    await visitorDay.run(day(3), 'openvibe.tools', 6);
    await visitorDay.run(day(9), 'openvibe.tools', 5);
    await visitorDay.run(day(1), 'evil.example', 100);
    for (let back = 0; back < 14; back++) await visitorDay.run(day(back), 'openvibe.chat', 1);
    // Accounts: two this week, one the week before; a guest and a banned account never count.
    const user = db.prepare('INSERT INTO users (id, username, password_hash, created_at, is_anon, is_banned) VALUES (?, ?, ?, ?, ?, ?)');
    await user.run(9001, 'osa', 'x', at(1), 0, 0);
    await user.run(9002, 'osb', 'x', at(5), 0, 0);
    await user.run(9003, 'osc', 'x', at(9), 0, 0);
    await user.run(9004, 'osguest', 'x', at(1), 1, 0);
    await user.run(9005, 'osbanned', 'x', at(1), 0, 1);
    await user.run(9006, 'ovprobe_os', 'x', at(1), 0, 0);
    await db.prepare('UPDATE users SET is_test = 1 WHERE id = 9006').run();

    // Email: what was sent, by kind and day (plan §AB.38); one row older than the window never counts.
    const mail = db.prepare('INSERT INTO email_delivery_log (email_type, recipient, subject, status, created_at) VALUES (?, ?, ?, ?, ?)');
    await mail.run('notification:OPERATOR_ALERT', 'ops@openvibe.test', 'Disk 91%', 'sent', at(0));
    await mail.run('notification:OPERATOR_ALERT', 'ops@openvibe.test', 'Disk 92%', 'sent', at(1));
    await mail.run('email_verification', 'a@openvibe.test', 'Confirm', 'sent', at(1));
    await mail.run('email_verification', 'b@openvibe.test', 'Confirm', 'failed', at(2));
    await mail.run('password_reset', 'c@openvibe.test', 'Reset', 'sent', at(20));

    // Live's analytics (its own endpoint's answer over synthetic rollups: 500 views today, 300 a week ago) and home
    // numbers; Prometheus down.
    const liveRows = new Map([[day(0), { pageviews: 500, unique_visitors: 120, unique_users: 30 }], [day(7), { pageviews: 300, unique_visitors: 90, unique_users: 20 }]]);
    const liveSummary = liveSummaryProducer(liveRows, { now: () => NOW });
    const fetchImpl = async (url, opts) => {
        const u = new URL(url);
        const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });
        if (u.pathname === '/internal/analytics-summary') {
            assert.ok(/^Bearer /.test(opts.headers.Authorization), 'Live is asked with a service token');
            return liveSummary(url);
        }
        if (u.pathname === '/api/home/hero') return json({ stats: { liveNow: 2, viewersNow: 9, streamers: 127, users: 437, chatMessages: 74680, vods: 829, weeklyActive: null } });
        throw new Error('down');
    };
    const stats = createOpenStats({ db, selfToken: () => 'tok', statusRows: () => [{ exposure: { state: 'live' }, status: 'up' }, { exposure: { state: 'live' }, status: 'down' }],
        prometheusUrl: 'http://prom.test', liveUrl: 'http://live.test', fetchImpl, now: () => NOW });

    const d = await stats.collect(7);
    const site = (id) => d.sites.find((s) => s.id === id);
    assert.strictEqual(site('tools').pageviews, 60, 'a subdomain counts for its site');
    assert.deepStrictEqual(site('tools').daily.map((p) => p.n), [null, null, null, 20, null, null, 40], 'one point a day, oldest first; uncovered days unknown');
    assert.strictEqual(site('tools').unique_visitors, 14, 'daily distinct visitors sum for the site');
    assert.strictEqual(site('tools').visitors_prev, 5, 'the preceding window uses the same daily visitor counter');
    assert.deepStrictEqual(site('tools').visitors_daily.map((p) => p.n), [0, 0, 0, 6, 0, 0, 8], 'visitor curve uses the already counted daily aggregates');
    assert.deepStrictEqual([site('chat').pageviews, site('chat').pageviews_prev, site('chat').change_pct], [15, 30, null], 'small previous periods have no percentage');
    assert.deepStrictEqual([site('live').pageviews, site('live').pageviews_prev, site('live').unique_visitors, site('live').daily], [500, 300, 120, null], 'Live counts its own visits');
    assert.deepStrictEqual([site('live').live_analytics.visits, site('live').live_analytics.visitors], [500, 120], 'Live visits remain separate from page views');
    {
        // Live's own analytics stands in (no daily counter): the page says so, not that Live has no page counts.
        const page = render(d, 7, { now: NOW });
        assert.ok(page.includes('counts its own visits</span>'), 'Live\'s card names its own count');
        assert.ok(page.includes('OpenVibe.Live counts its own visits and is in the totals above, not in these bars.'), 'the chart says Live is in the totals only');
    }
    assert.ok(!d.sites.some((s) => s.host === 'evil.example'), 'only OpenVibe sites');
    assert.strictEqual(d.sites[0].id, 'live', 'most visited first');
    assert.strictEqual(d.totals.pageviews, d.sites.reduce((a, s) => a + (s.pageviews || 0), 0));
    assert.strictEqual(d.accounts.new, 2, 'two new accounts this week (no guests, no banned, no test accounts)');
    assert.deepStrictEqual([d.email.sent, d.email.failed], [3, 1], 'what was sent and what failed in the window');
    assert.deepStrictEqual(d.email.by_kind, [{ kind: 'Email check', sent: 1, failed: 1 }, { kind: 'Operator alert', sent: 2, failed: 0 }], 'by kind, in words');
    assert.deepStrictEqual(d.email.daily.slice(-3).map((x) => [x.sent, x.failed]), [[0, 1], [2, 0], [1, 0]], 'one point a day, oldest first');
    assert.ok(!JSON.stringify(d.email).includes('@') && !JSON.stringify(d.email).includes('Disk'), 'never an address or a subject');
    assert.strictEqual(d.accounts.total, 3, 'a test account is not in the public account count');
    assert.strictEqual(d.accounts.daily.reduce((a, p) => a + p.n, 0), 2, 'the daily series leaves test accounts out too');
    assert.strictEqual(d.accounts.prev, 1);
    assert.deepStrictEqual(d.totals.services, { up: 1, checked: 2 });
    assert.strictEqual(d.live.live_now, 2);
    assert.strictEqual(d.live.chatted_7d, null, 'a number Live does not know yet (null) stays unknown, never a zero');
    assert.strictEqual(d.live.messages, 74680);
    assert.strictEqual(d.busiest_pages_24h, null, 'Prometheus down: no traffic part, never zeros');

    // 12-13: the 24-hour p95 took ~6.5 s on production, past the 6 s each query had, and its failure blanked every site's
    // traffic. Each query stands on its own now: the requests, errors and routes come through without the speed.
    {
        const promFetch = async (url, opts) => {
            const u = new URL(url);
            if (u.host !== 'prom.test') return fetchImpl(url, opts);
            const q = u.searchParams.get('query') || '';
            const json = (b) => ({ ok: true, status: 200, json: async () => b });
            if (q.startsWith('histogram_quantile')) throw new Error('aborted');
            if (q.includes('5xx')) return json({ status: 'success', data: { result: [{ metric: { job: 'tools' }, value: [0, '3'] }] } });
            if (q.startsWith('topk')) return json({ status: 'success', data: { result: [{ metric: { job: 'tools', route: '/api/v1/run' }, value: [0, '40'] }] } });
            return json({ status: 'success', data: { result: [{ metric: { job: 'tools' }, value: [0, '1200'] }] } });
        };
        const s2 = createOpenStats({ db, selfToken: () => 'tok', statusRows: () => [], prometheusUrl: 'http://prom.test', liveUrl: 'http://live.test', fetchImpl: promFetch, now: () => NOW });
        const d2 = await s2.collect(7);
        const tools = d2.sites.find((x) => x.id === 'tools');
        assert.deepStrictEqual(tools.traffic_24h, { requests: 1200, server_errors: 3, p95_ms: null }, 'the speed failed alone; the rest came through');
        assert.strictEqual(d2.totals.requests_24h, 1200);
        assert.deepStrictEqual(d2.busiest_pages_24h.map((r) => r.route), ['/api/v1/run']);
    }
    assert.strictEqual(site('tools').traffic_24h, null);

    // The page and the API over HTTP.
    const app = express();
    app.use(stats.router);
    const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const page = await fetch(`${base}/stats?days=7`);
        assert.strictEqual(page.status, 200);
        const html = await page.text();
        assert.ok(html.includes('<h1>Every OpenVibe site\'s numbers</h1>'));
        assert.ok(html.includes('aria-current="page">7 days</a>'), 'the window is chosen in the address, without script');
        // The page's own tabs stay three (a phone keeps them on its width); a Report overview window asked for in the
        // address is one tab more, the current one.
        const tabsOf = (h) => [...h.match(/<nav class="os-tabs"[^>]*>(.*?)<\/nav>/s)[1].matchAll(/>([^<]+)<\/a>/g)].map((m) => m[1]);
        assert.deepStrictEqual(tabsOf(html), ['7 days', '30 days', '90 days'], 'the page keeps its three range tabs');
        const overview = await (await fetch(`${base}/stats?days=28`)).text();
        assert.deepStrictEqual(tabsOf(overview), ['7 days', '28 days', '30 days', '90 days'], 'an overview window is shown as one tab more');
        assert.ok(overview.includes('aria-current="page">28 days</a>'), 'and it is the current one');
        assert.deepStrictEqual(tabsOf(await (await fetch(`${base}/stats?days=1`)).text()), ['Today', '7 days', '30 days', '90 days'], 'a one-day window is today');
        assert.ok(/class="os-site".*<span class="os-pre">OpenVibe.<\/span>Tools<\/b>/s.test(html) && html.includes('openvibe.tools'), 'a card per site');
        assert.ok(html.includes('"@type":"Dataset"'), 'described as a dataset for search engines');
        assert.ok(stats.ttlMs === 5 * 60 * 1000, 'held five minutes (server/index.js keeps the 30-day window warm)');
        assert.ok(html.includes('<a href="/api/v1/stats?days=7">JSON</a>'));
        // 11-15 (the owner's shot: every site's mark was the OpenVibe "V"): each mark is named, so the icon script keeps it.
        assert.ok(/class="ov-icon os-site-icon" data-icon="live" data-ovi="live"/.test(html), 'a site mark carries its name');
        assert.ok(/<svg class="os-spark"/.test(html) && /<figure class="os-chart"><svg [^>]*role="img" aria-label="Page views, /.test(html) && html.includes('<div class="os-axis">'), 'charts drawn on the server, each with its numbers in words');
        const api = await fetch(`${base}/api/v1/stats?days=7`);
        assert.strictEqual(api.headers.get('access-control-allow-origin'), '*', 'open to every site and agent');
        assert.strictEqual((await api.json()).window_days, 7);
        assert.strictEqual((await (await fetch(`${base}/api/v1/stats?days=28`)).json()).window_days, 28, 'the requested overview window is available');
        assert.strictEqual((await (await fetch(`${base}/api/v1/stats?days=365`)).json()).window_days, 365, 'the year window is available');
        const csv = await (await fetch(`${base}/api/v1/stats/pageviews.csv?days=7`)).text();
        assert.ok(csv.startsWith('day,site,pageviews\n') && csv.includes(`${day(0)},openvibe.tools,40`));
        assert.strictEqual((await (await fetch(`${base}/api/v1/stats?days=12`)).json()).window_days, 30, 'an unknown window is 30 days');
    } finally { server.close(); }

    // One computation at a time, and the warm-up's refresh keeps readers on the current numbers until the new ones are in.
    {
        let t = 0, calls = 0;
        const counting = { prepare: () => ({ all: async () => { calls++; return []; }, get: async () => ({ n: 1 }) }) };
        const s = createOpenStats({ db: counting, now: () => t, fetchImpl: async () => ({ ok: false }) });
        await Promise.all([s.collect(7), s.collect(7), s.collect(7)]);
        const once = calls;
        t = s.ttlMs - 15000;
        await s.collect(7, { refresh: true });
        assert.ok(calls > once, 'the refresh computes again before the numbers expire');
        const after = calls;
        t = s.ttlMs + 1000;
        await s.collect(7);
        assert.strictEqual(calls, after, 'a reader after the old numbers would have expired gets the refreshed ones, no wait');
    }
    // Expired with no warm-up (2026-11-19: a stale window made readers wait up to 9 s): the last numbers at once, one
    // recompute behind them, and the next reader has the new ones.
    {
        let t = 0, calls = 0, gate = null;
        const slow = { prepare: () => ({ all: async () => { calls++; if (gate) await gate.promise; return []; }, get: async () => ({ n: calls }) }) };
        const s = createOpenStats({ db: slow, now: () => t, fetchImpl: async () => ({ ok: false }) });
        const first = await s.collect(7);
        const before = calls;
        let release; gate = { promise: new Promise((r) => { release = r; }) };
        t = s.ttlMs + 1000;
        const started = Date.now();
        const stale = await Promise.race([s.collect(7), new Promise((r) => setTimeout(() => r('waited'), 500))]);
        assert.notStrictEqual(stale, 'waited', 'a stale window answers at once');
        assert.strictEqual(stale, first, 'with its last numbers');
        assert.ok(Date.now() - started < 500);
        await s.collect(7); await s.collect(7);
        const during = calls;
        assert.ok(during > before, 'a recompute started');
        release(); gate = null;
        await new Promise((r) => setTimeout(r, 20));
        const fresh = await s.collect(7);
        assert.notStrictEqual(fresh, first, 'the next reader has the new numbers');
        assert.ok(calls >= during, 'one recompute at a time');
        // When it was counted is said in the reader's own zone (plan item 13): a <time data-ov-time> the theme loader rewrites.
        if (fresh && fresh.generated_at) assert.match(render(fresh, 7), /Updated every five minutes · <time datetime="[^"]+" data-ov-time="day">[^<]+ UTC<\/time>/);
    }
    // The seven-day figures do not depend on the window shown (Tools: 40 today and 20 three days ago; Chat: 15 two
    // days ago and 30 ten days ago; Live: its own 500 this week and 300 the week before), and every window is one
    // the page offers.
    for (const days of [1, 7, 28, 30, 90, 365]) {
        const w = await stats.collect(days);
        assert.strictEqual(w.window_days, days);
        const of = (id) => w.sites.find((s) => s.id === id);
        assert.deepStrictEqual([of('tools').opens_24h, of('tools').opens_7d, of('tools').opens_prev_7d], [40, 60, undefined], `${days} days: the Tools week is the week`);
        assert.deepStrictEqual([of('chat').opens_7d, of('chat').opens_prev_7d, of('chat').growth_7d_pct], [15, 30, null], `${days} days: the week before is seven days (30 is too few for a percentage)`);
        assert.deepStrictEqual([of('live').opens_7d, of('live').opens_prev_7d], [500, 300], `${days} days: Live's week is its own`);
    }
    {
        // Live's numbers cover exactly the window they are labelled with, or they are unavailable. Synthetic rollups for
        // Live's own handler: 10 views and 10 visitors today, 20 yesterday, 1 a day before that for 400 days.
        const rows = new Map();
        for (let back = 0; back < 400; back++) {
            const n = back === 0 ? 10 : back === 1 ? 20 : 1;
            rows.set(day(back), { pageviews: n, unique_visitors: n, unique_users: 1 });
        }
        const liveOnly = (producer) => createOpenStats({ db, selfToken: () => 'tok', now: () => NOW, liveUrl: 'http://live.test',
            fetchImpl: async (url) => (new URL(url).pathname === '/internal/analytics-summary' ? producer(url) : { ok: false, json: async () => null }) });
        const real = liveOnly(liveSummaryProducer(rows, { now: () => NOW }));
        const tuple = async (s, days) => { const l = (await s.collect(days)).sites.find((x) => x.id === 'live'); return [l.pageviews, l.unique_visitors, l.pageviews_prev]; };
        // Live cannot answer one day's visitors (days=0 reads as 7): unavailable, never two days' worth.
        assert.deepStrictEqual(await tuple(real, 1), [10, null, 20], 'today: today alone, and yesterday before it');
        assert.deepStrictEqual(await tuple(real, 7), [35, 35, 7], 'seven days, not eight');
        assert.deepStrictEqual(await tuple(real, 28), [56, 56, 28], 'twenty-eight days, not twenty-nine');
        assert.deepStrictEqual(await tuple(real, 30), [58, 58, 30], 'thirty days, not thirty-one');
        assert.deepStrictEqual(await tuple(real, 90), [118, 118, null], 'ninety days; Live has no window before them');
        assert.deepStrictEqual(await tuple(real, 365), [null, undefined, null], 'Live stops at 90 days: a year is unavailable, not 91 days');
        // Live's browsers' counter saw today alone (12 views): Live cannot answer a year, and one day is not a year.
        await db.prepare('INSERT INTO frame_hits (day, host, hits) VALUES (?, ?, ?)').run(day(0), 'openvibe.live', 12);
        const year = (await liveOnly(liveSummaryProducer(rows, { now: () => NOW })).collect(365)).sites.find((x) => x.id === 'live');
        assert.deepStrictEqual([year.pageviews, year.pageviews_prev], [null, null], 'a year the counters do not cover is unknown, not one day');
        assert.deepStrictEqual([year.opens_24h, year.opens_7d], [12, 35], "today's count is today's, and the week stays Live's own");
        // The same for a window Live could answer but did not (Live down): the partial beacon is not the month.
        const down = (await liveOnly(async () => ({ ok: false, status: 503, json: async () => null })).collect(30)).sites.find((x) => x.id === 'live');
        assert.deepStrictEqual([down.pageviews, down.pageviews_prev, down.opens_7d], [null, null, undefined], 'one day is not a month or a week');
        await db.prepare('DELETE FROM frame_hits WHERE day = ? AND host = ?').run(day(0), 'openvibe.live');
        // A clock moved on: Live's answer is from the day before (computed before midnight, so without today's row).
        // The day it did not count is unknown; the window before, which it did count, stays.
        const yesterdays = new Map([...rows].filter(([d]) => d !== day(0)));
        const behind = liveOnly(liveSummaryProducer(yesterdays, { now: () => NOW - 86400000 }));
        assert.deepStrictEqual(await tuple(behind, 7), [null, null, 7], "yesterday's answer is not today's window");
        // A Live from before the daily series: its days cannot be checked, so nothing is published under a label.
        const old = liveOnly(liveSummaryProducer(rows, { now: () => NOW, daily: false }));
        assert.deepStrictEqual(await tuple(old, 7), [null, undefined, null], 'an answer without its days is unavailable');
    }
    {
        // The window's coins and accounts are its UTC days (noon UTC now): a 10-coin credit and an account from 18:00
        // yesterday are yesterday's, in the comparison, never in today's tile.
        await db.prepare('INSERT INTO users (id, username, password_hash, created_at, is_anon, is_banned) VALUES (?, ?, ?, ?, ?, ?)').run(9007, 'osd', 'x', `${day(1)} 18:00:00`, 0, 0);
        await db.prepare('INSERT INTO coin_transactions (user_id, delta, reason, created_at) VALUES (?, ?, ?, ?)').run(9007, 10, 'test', `${day(1)} 18:00:00`);
        await db.prepare('INSERT INTO coin_transactions (user_id, delta, reason, created_at) VALUES (?, ?, ?, ?)').run(9007, 4, 'test', `${day(0)} 06:00:00`);
        const fresh = () => createOpenStats({ db, now: () => NOW, fetchImpl: async () => ({ ok: false }) });
        const today = await fresh().collect(1);
        assert.deepStrictEqual([today.coins.earned_window, today.coins.earned_prev, today.coins.daily], [4, 10, [{ day: day(0), n: 4 }]], "today's coins are today's UTC day, and yesterday's whole day before it");
        assert.deepStrictEqual([today.accounts.new, today.accounts.prev], [0, 2], "today's accounts against all of yesterday's");
        const week = await fresh().collect(7);
        assert.strictEqual(week.coins.earned_window, week.coins.daily.reduce((a, p) => a + p.n, 0), 'the tile is the sum of its days');
        assert.strictEqual(week.accounts.new, 3, 'an account from any hour of the first day is in the window');
        await db.prepare('DELETE FROM coin_transactions WHERE user_id = ?').run(9007);
        await db.prepare('DELETE FROM users WHERE id = ?').run(9007);
    }
    // An unobserved day is unknown; the counter may have been silent that day.
    await db.prepare('DELETE FROM frame_visitor_days WHERE day = ? AND host = ?').run(day(5), 'openvibe.chat');
    const incomplete = await createOpenStats({ db, now: () => NOW, fetchImpl: async () => ({ ok: false }) }).collect(7);
    const incompleteTools = incomplete.sites.find((s) => s.id === 'tools');
    assert.strictEqual(incompleteTools.unique_visitors, null, 'a partial visitor window has no total');
    assert.strictEqual(incompleteTools.visitors_daily[1].n, null, 'the missing day is a gap, not zero');
    assert.strictEqual(incompleteTools.visitors_prev, 5, 'a complete preceding window remains available');
    // Nothing answered yet: the page still renders, saying so.
    assert.ok(render(null, 30).includes('The numbers are being gathered'));
    // A change of 1,000 % or more reads as a multiple (the owner's shot of /stats, 11-15: "10773%").
    const { pill } = require('../server/stats/open');
    assert.ok(pill(10773, 7).includes('▲ 109×') && pill(10773, 7).includes('109 times the 7 days before'), 'a big rise is a multiple');
    assert.ok(pill(-50, 7).includes('▼ 50%') && pill(240, 7).includes('▲ 240%'), 'an ordinary change stays a percentage');
    // 12-13 (UI note #692): at 390 px every site row hid Fast (p95) and Errors though the section says both are there.
    // A phone shows all four figures, two by two.
    {
        const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'stats', 'open.js'), 'utf8');
        assert.ok(!/\.os-site-meta div:nth-child\([^)]*\)\{display:none\}/.test(src), 'no figure is hidden on a phone');
        assert.ok(src.includes('<dt>Fast (p95)</dt>') && src.includes('<dt>Errors</dt>'), 'both figures are drawn');
    }
    {
        // The up and down pills take the theme's readable status text (12-16, Network notes 1067, 1083, 1206: the fixed
        // green read 2.01:1 on Gruvbox Light and 2.28:1 on Bright).
        const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'stats', 'open.js'), 'utf8');
        assert.ok(src.includes('.os-pill.is-up{color:var(--success-text,var(--up))'), 'up: the theme success text');
        assert.ok(src.includes('.os-pill.is-down{color:var(--error-text,var(--down))'), 'down: the theme error text');
    }
    {
        // non-page-count-threshold: the 100-view floor is for page counts only. New accounts (50 against 20) keep their
        // percentage; a page count is compared only against a window of 100 or more.
        const NOW2 = Date.parse('2027-03-10T12:00:00Z');   // clear of the December 26, 2026 counter gap
        const dayAt = (back) => new Date(NOW2 - back * 86400000).toISOString().slice(0, 10);
        const stamp = (back) => new Date(NOW2 - back * 86400000).toISOString().slice(0, 19).replace('T', ' ');
        const addUser = db.prepare('INSERT INTO users (id, username, password_hash, created_at, is_anon, is_banned) VALUES (?, ?, ?, ?, ?, ?)');
        for (let i = 0; i < 50; i++) await addUser.run(9100 + i, `thr${i}`, 'x', stamp(1 + (i % 5)), 0, 0);
        for (let i = 0; i < 20; i++) await addUser.run(9200 + i, `thp${i}`, 'x', stamp(8 + (i % 5)), 0, 0);
        const addHit = db.prepare('INSERT INTO frame_hits (day, host, hits) VALUES (?, ?, ?)');
        await addHit.run(dayAt(2), 'openvibe.chat', 100);      // 100 now, 200 before: a real fall
        await addHit.run(dayAt(9), 'openvibe.chat', 200);
        await addHit.run(dayAt(2), 'openvibe.games', 100);     // 100 now, 99 before: too few before to compare
        await addHit.run(dayAt(9), 'openvibe.games', 99);
        const t = await createOpenStats({ db, now: () => NOW2, fetchImpl: async () => ({ ok: false }) }).collect(7);
        assert.deepStrictEqual([t.accounts.new, t.accounts.prev], [50, 20]);
        assert.ok(render(t, 7, { now: NOW2 }).includes('▲ 150%'), 'accounts keep their percentage (50 against 20)');
        const of = (id) => t.sites.find((x) => x.id === id);
        assert.deepStrictEqual([of('chat').pageviews, of('chat').pageviews_prev, of('chat').change_pct], [100, 200, -50]);
        assert.ok(render(t, 7, { now: NOW2 }).includes('▼ 50%'), 'a page count of 100 against 200 is a fall of 50%');
        assert.deepStrictEqual([of('games').pageviews, of('games').pageviews_prev, of('games').change_pct], [100, 99, null], '99 page views before is too few');
    }
    console.log('open stats: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
