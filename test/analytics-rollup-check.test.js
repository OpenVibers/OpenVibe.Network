'use strict';
// Network's own analytics rollups against their raw requests (server/analytics/rollup-check.js; Ask 19): the real
// openvibe-shared tracker on the test database, with the clock moved.
//  - a missed day: the service saved requests late on a day and no pass ran the next day; the tracker's own passes
//    after it never count that day again, the check does (its hours too), and a day equals the sum of its hours;
//  - a late request: saved for a day after its last pass; the check counts the day and the hour again;
//  - a double run: twice, and twice at once beside the tracker's own pass, counts nothing twice;
//  - the bot window: a day older than the raw bot rows is never counted again (its bot hits would become 0);
//  - a failed read is "not checked", never "complete"; the admin overview carries the result;
//  - review of 6f3899d0: "visitors not known" stays across checks, restarts and script repairs (overview, line,
//    chart); a gap that appears during a repair is counted or reported; a refused reload leaves no old line; a
//    dry run never stands in for a repair.
//   node test/analytics-rollup-check.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const networkAnalytics = require('../server/analytics/network');
const { createRollupCheck, WINDOW_DAYS } = require('../server/analytics/rollup-check');

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log('  ✓', name); } catch (e) { failures++; console.log('  ✗', name, '\n     ', e.stack); }
}
const quiet = { log() {}, warn() {} };
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const T = (s) => Date.parse(s);

(async () => {
    const db = await getDb();
    const SVC = networkAnalytics.SERVICE;
    let clock = 0;
    // A new tracker is a new process (a restart), as on production; timers off, the clock is the test's.
    const tracker = () => networkAnalytics.openAnalytics(db, { timers: false, now: () => clock });
    const save = async (when, { n = 1, type = 'pageview', bot = 0 } = {}) => {
        for (let i = 0; i < n; i++) {
            await db.query(`INSERT INTO analytics_events (service, event_type, path, method, status_code, response_time_ms, session_id, is_bot, authenticated, created_at)
                VALUES ($1, $2, '/', 'GET', 200, 12, 's1', $3, 0, $4)`, [SVC, type, bot, sqlTime(T(when) + i)]);
        }
    };
    const day = async (date) => db.maybe('SELECT pageviews::int AS pageviews, api_calls::int AS api_calls, bot_hits::int AS bot_hits FROM analytics_daily WHERE service = $1 AND date = $2', [SVC, date]);
    const hour = async (h) => db.maybe('SELECT pageviews::int AS pageviews FROM analytics_hourly WHERE service = $1 AND hour = $2', [SVC, h]);
    const hoursSum = async (date) => Number((await db.maybe("SELECT COALESCE(SUM(pageviews), 0)::int AS n FROM analytics_hourly WHERE service = $1 AND hour LIKE $2", [SVC, date + '%'])).n);
    const reset = async () => { for (const t of ['analytics_events', 'analytics_hourly', 'analytics_daily', 'analytics_visitor_days', 'analytics_visitors_unknown']) await db.query(`DELETE FROM ${t}`); };

    await check('a missed day: the tracker leaves it half counted, the check counts it and its hours again', async () => {
        await reset();
        clock = T('2026-12-18T11:00:00Z');                             // this pass counts 10:00 and 11:00
        await save('2026-12-18T10:15:00Z', { n: 10 });
        await save('2026-12-18T10:20:00Z', { n: 3, type: 'api_call' });
        await tracker().aggregate();
        assert.strictEqual((await day('2026-12-18')).pageviews, 10);
        // The evening's requests were saved, then no pass ran on 12-19 (the service or its database away).
        await save('2026-12-18T20:05:00Z', { n: 7 });
        await save('2026-12-18T23:59:59Z', { n: 1 });                   // the last second is still 12-18 (UTC)
        clock = T('2026-12-21T09:00:00Z');
        await tracker().aggregate();                                   // back up: the tracker's own pass
        assert.strictEqual((await day('2026-12-18')).pageviews, 10, 'without the check 12-18 stays half counted');
        assert.strictEqual(await hour('2026-12-18 20:00:00'), null, 'and its evening hours have no row');

        const lines = [];
        const result = await createRollupCheck(tracker(), { now: () => clock, log: { log: (l) => lines.push(l), warn: (l) => lines.push(l) } }).check();
        assert.strictEqual(result.complete, true);
        assert.deepStrictEqual(result.rebuilt.map((g) => `${g.kind} ${g.period}`), ['day 2026-12-18', 'hour 2026-12-18 20:00:00', 'hour 2026-12-18 23:00:00']);
        assert.deepStrictEqual(await day('2026-12-18'), { pageviews: 18, api_calls: 3, bot_hits: 0 });
        assert.strictEqual(await hoursSum('2026-12-18'), 18, 'the day is the sum of its hours');
        assert.strictEqual(await day('2026-12-19'), null, 'a day with no requests gets no row');
        assert.ok(lines.some((l) => /rollups: 3 incomplete period\(s\) counted again/.test(l) && /2026-12-18 \(day\) had 10 page views/.test(l)), lines.join('\n'));
        assert.strictEqual(result.from, '2026-12-15');
        assert.strictEqual(result.to, '2026-12-20');
    });

    await check('a late request: saved after its day\'s last pass, counted by the next check', async () => {
        await reset();
        clock = T('2026-12-18T23:30:00Z');                             // this pass counts 22:00 and 23:00
        await save('2026-12-18T22:00:00Z', { n: 6 });
        await tracker().aggregate();
        assert.strictEqual((await day('2026-12-18')).pageviews, 6);
        await save('2026-12-18T23:58:00Z', { n: 2 });                   // a flush retried after the day's passes
        clock = T('2026-12-22T08:00:00Z');
        await tracker().aggregate();
        assert.strictEqual((await day('2026-12-18')).pageviews, 6, 'without the check the late requests are not counted');
        const result = await createRollupCheck(tracker(), { now: () => clock, log: quiet }).check();
        assert.strictEqual(result.complete, true);
        assert.strictEqual((await day('2026-12-18')).pageviews, 8);
        assert.strictEqual((await hour('2026-12-18 23:00:00')).pageviews, 2);
        assert.deepStrictEqual(result.visitors_unknown, [], 'the day had a row: its visitors stay as counted');
    });

    await check('a double run counts nothing twice, also two at once beside the tracker\'s own pass', async () => {
        const rc = createRollupCheck(tracker(), { now: () => clock, log: quiet });
        const again = await rc.check();
        assert.strictEqual(again.complete, true);
        assert.deepStrictEqual(again.rebuilt, [], 'nothing left to count');
        await save('2026-12-19T09:00:00Z', { n: 4 });
        const t = tracker();
        const [a, b] = await Promise.all([rc.check(), rc.check(), t._aggregateDay('2026-12-19'), t._aggregateHour('2026-12-19 09:00:00')]);
        assert.strictEqual(a, b, 'a second call while one runs shares it');
        await rc.check();
        await rc.check();
        assert.strictEqual((await day('2026-12-19')).pageviews, 4);
        assert.strictEqual((await hour('2026-12-19 09:00:00')).pageviews, 4);
        assert.strictEqual((await day('2026-12-18')).pageviews, 8);
    });

    await check('the window stays inside the raw bot rows: an older day is never counted again', async () => {
        assert.strictEqual(WINDOW_DAYS, networkAnalytics.RETENTION.botDays - 1);
        await reset();
        clock = T('2026-12-23T10:00:00Z');
        // 12-16 is 7 days back: its bot rows are pruned, its rollup keeps them.
        await save('2026-12-16T10:00:00Z', { n: 5 });
        await db.query(`INSERT INTO analytics_daily (service, date, pageviews, api_calls, bot_hits) VALUES ($1, '2026-12-16', 5, 0, 50)`, [SVC]);
        const result = await createRollupCheck(tracker(), { now: () => clock, log: quiet }).check();
        assert.strictEqual(result.from, '2026-12-17');
        assert.deepStrictEqual(result.rebuilt, []);
        assert.strictEqual((await day('2026-12-16')).bot_hits, 50, 'its bot hits are not zeroed');
    });

    await check('a day with no row and no visitor hashes left is rebuilt with its visitors marked not known', async () => {
        await reset();
        clock = T('2026-12-23T10:00:00Z');
        await save('2026-12-20T15:00:00Z', { n: 9 });
        const result = await createRollupCheck(tracker(), { now: () => clock, log: quiet }).check();
        assert.deepStrictEqual(result.visitors_unknown, ['2026-12-20']);
        assert.strictEqual((await day('2026-12-20')).pageviews, 9);
    });

    await check('a check that cannot read is not "complete", and keeps no stale "complete"', async () => {
        const t = tracker();
        const rc = createRollupCheck(t, { now: () => clock, log: quiet });
        assert.strictEqual((await rc.check()).complete, true);
        t.db = { many: async () => { throw new Error('connection lost'); } };
        const result = await rc.check();
        t.db = db;
        assert.strictEqual(result.complete, null);
        assert.strictEqual(result.error, 'connection lost');
        assert.strictEqual(rc.state().complete, null);
    });

    await check('the admin overview carries the last result for OpenVibe.Network', async () => {
        const rc = createRollupCheck(tracker(), { now: () => clock, log: quiet });
        await rc.check();
        const closed = 'http://127.0.0.1:9';
        const config = { services: { live: { internalUrl: closed }, tools: { internalUrl: closed }, games: { internalUrl: closed }, media: { internalUrl: closed } } };
        const requireAuth = (req, res, next) => { req.user = { id: 1, role: 'admin' }; next(); };
        const app = express();
        app.use('/api/admin/analytics', require('../server/admin/analytics-routes')(tracker(), requireAuth, config, { rollups: rc.state }));
        const server = http.createServer(app).listen(0);
        try {
            const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/analytics/overview?days=7`);
            const body = await res.json();
            assert.strictEqual(res.status, 200);
            assert.strictEqual(body.overview.rollups.complete, true);
            assert.strictEqual(body.overview.rollups.to, '2026-12-22');
        } finally { server.close(); }
    });

    await check('the backfill script: a dry run changes nothing, --apply counts again, a second --apply finds nothing', async () => {
        await reset();
        clock = T('2026-12-23T10:00:00Z');
        await save('2026-12-21T08:00:00Z', { n: 5 });
        const out = [];
        const log = { log: (l) => out.push(l), warn: (l) => out.push(l), error: (l) => out.push(l) };
        const { main } = require('../scripts/analytics-rollups');
        assert.strictEqual(await main([], { db, log, now: () => clock }), 0);
        assert.match(out.join('\n'), /2 incomplete, 2026-12-17 to 2026-12-22:[\s\S]*2026-12-21 \(day\): rollup none, raw 5 page views/);
        assert.strictEqual(await day('2026-12-21'), null, 'a dry run writes nothing');
        assert.strictEqual(await main(['--apply'], { db, log, now: () => clock }), 0);
        assert.strictEqual((await day('2026-12-21')).pageviews, 5);
        out.length = 0;
        assert.strictEqual(await main(['--apply'], { db, log, now: () => clock }), 0);
        assert.match(out.join('\n'), /counted again 0$/);
        assert.strictEqual((await day('2026-12-21')).pageviews, 5, 'twice is still 5');
    });

    await check('the admin line says complete, rebuilt, still incomplete or not checked, in plain words', async () => {
        const fs = require('fs');
        const js = fs.readFileSync(require('path').join(__dirname, '../public/js/admin/analytics.js'), 'utf8');
        const src = js.match(/function rollupHealthLine\(r, unknown\) \{[\s\S]*?\n\}\n/)[0];
        const esc = (v) => String(v).replace(/</g, '&lt;');
        const line = new Function('esc', `${src}; return rollupHealthLine;`)(esc);
        const base = { checked_at: '2026-12-23T10:10:00.000Z', from: '2026-12-17', to: '2026-12-22', rebuilt: [], incomplete: [], visitors_unknown: [] };
        assert.strictEqual(line({ ...base, complete: true }), "OpenVibe.Network's own counts, 12-17 to 12-22: every day is complete (checked 10:10 UTC).");
        assert.match(line({ ...base, complete: true, rebuilt: [{ period: '2026-12-18' }, { period: '2026-12-18 20:00:00' }], visitors_unknown: ['2026-12-18'] }),
            /Counted again from the raw requests: 12-18\. Visitors for 12-18 are not known/);
        assert.match(line({ ...base, complete: false, incomplete: [{ period: '2026-12-19' }] }), /still incomplete for 12-19/);
        assert.match(line({ ...base, complete: null, error: '<b>down' }), /could not be checked \(&lt;b>down\)/);
        assert.doesNotMatch(line({ ...base, complete: null, error: 'x' }), /complete \(/);
        assert.match(fs.readFileSync(require('path').join(__dirname, '../public/admin.html'), 'utf8'), /id="analytics-rollups"/);
        assert.match(js, /rollupsEl\.innerHTML = rollupHealthLine\(ov\.rollups, ov\.visitors_unknown\)/);
    });


    // ── Review of 6f3899d0 ──────────────────────────────────────────────────────────────────────────────────────
    const closed = 'http://127.0.0.1:9';
    const routeConfig = { services: { live: { internalUrl: closed }, tools: { internalUrl: closed }, games: { internalUrl: closed }, media: { internalUrl: closed } } };
    const overview = async (state, { user = { id: 1, role: 'admin' } } = {}) => {
        const requireAuth = (req, res, next) => { if (!user) return res.status(401).json({ ok: false }); req.user = user; next(); };
        // The module keeps one express.Router(): a fresh copy per app, or the first app's gate would answer for all.
        delete require.cache[require.resolve('../server/admin/analytics-routes')];
        const app = express();
        app.use('/api/admin/analytics', require('../server/admin/analytics-routes')(tracker(), requireAuth, routeConfig, { rollups: state }));
        const server = http.createServer(app).listen(0);
        try {
            const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/analytics/overview?days=7`);
            return { status: res.status, body: await res.json() };
        } finally { server.close(); }
    };
    // The admin page's script in a sandbox: the real loadAnalyticsOverview with a stubbed api, DOM and Chart.
    const panel = () => {
        const vm = require('vm');
        const js = require('fs').readFileSync(require('path').join(__dirname, '../public/js/admin/analytics.js'), 'utf8');
        const els = new Map();
        const el = (id) => { if (!els.has(id)) els.set(id, { id, innerHTML: '', style: {}, value: id === 'analytics-period' ? '7' : undefined, classList: { add() {}, remove() {} } }); return els.get(id); };
        const charts = {};
        const ctx = {
            console, Map, Set, Array, Object, String, Number, JSON, Math, Date, parseInt, Promise,
            document: { getElementById: el, querySelectorAll: () => [] },
            esc: (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
            fmtBytes: (n) => `${n || 0} B`,
            Chart: class { constructor(c, config) { charts[c.id] = config; } destroy() {} },
            answer: null,
        };
        ctx.api = async (url) => { if (!url.startsWith('/api/admin/analytics/overview')) throw new Error('not in this test'); const a = ctx.answer; if (a instanceof Error) throw a; return a; };
        vm.createContext(ctx);
        vm.runInContext(js, ctx);
        return { load: (answer) => { ctx.answer = answer; return vm.runInContext('loadAnalyticsOverview()', ctx); }, el, charts };
    };

    await check('visitors not known stay so across later checks, a restart and a script repair (overview, line, chart)', async () => {
        await reset();
        clock = T('2026-12-23T10:00:00Z');
        await save('2026-12-20T15:00:00Z', { n: 9 });                    // no row, its private visitor keys long gone
        const rc = createRollupCheck(tracker(), { now: () => clock, log: quiet });
        assert.deepStrictEqual((await rc.check()).visitors_unknown, ['2026-12-20']);
        const next = await rc.check();                                  // the next hourly check rebuilds nothing
        assert.deepStrictEqual(next.rebuilt, []);
        assert.deepStrictEqual(next.visitors_unknown, ['2026-12-20'], 'the next check keeps it');
        const restarted = createRollupCheck(tracker(), { now: () => clock, log: quiet });
        assert.deepStrictEqual((await restarted.check()).visitors_unknown, ['2026-12-20'], 'and so does the first check after a restart');
        // The script in another process repairs another such day: the service's next check lists both.
        await save('2026-12-21T08:00:00Z', { n: 3 });
        const out = [];
        assert.strictEqual(await require('../scripts/analytics-rollups').main(['--apply'], { db, log: { log: (l) => out.push(l), error: (l) => out.push(l), warn() {} }, now: () => clock }), 0);
        assert.match(out.join('\n'), /visitors not known[^\n]*2026-12-20, 2026-12-21/);
        const after = await rc.check();
        assert.deepStrictEqual(after.visitors_unknown, ['2026-12-20', '2026-12-21']);
        assert.strictEqual(after.complete, true);

        // The overview reads them from the database: also before the first check after a start (state() null).
        const { status, body } = await overview(() => null);
        assert.strictEqual(status, 200);
        assert.deepStrictEqual(body.overview.visitors_unknown, ['2026-12-20', '2026-12-21']);
        assert.strictEqual(body.overview.dailyTrend.find((d) => d.date === '2026-12-20').visitors_unknown, true);
        assert.strictEqual(body.overview.dailyTrend.find((d) => d.date === '2026-12-22'), undefined);

        const p = panel();
        await p.load({ ok: true, overview: { ...body.overview, rollups: after } });
        const line = p.el('analytics-rollups').innerHTML;
        assert.match(line, /every day is complete/);
        assert.match(line, /Visitors for 12-20, 12-21 are not known/, line);
        await p.load({ ok: true, overview: { ...body.overview, rollups: null } });
        assert.match(p.el('analytics-rollups').innerHTML, /checked 10 minutes after a start[\s\S]*Visitors for 12-20, 12-21 are not known/);
        const labels = p.charts['chart-visitors-trend'].data.labels;
        const values = p.charts['chart-visitors-trend'].data.datasets[0].data;
        assert.strictEqual(values[labels.indexOf('12-20')], null, 'a gap in the visitor chart, not a 0');
        assert.strictEqual(p.charts['chart-traffic-trend'].data.datasets[2].data[labels.indexOf('12-20')], null);
        assert.match(p.el('analytics-stats').innerHTML, /Unique Visitors \(some days not known\)/);
    });

    await check('the overview with its marks stays admin only: no session 401, a global moderator 403', async () => {
        const none = await overview(() => ({ complete: true }), { user: null });
        assert.strictEqual(none.status, 401);
        const mod = await overview(() => ({ complete: true }), { user: { id: 2, role: 'global_mod' } });
        assert.strictEqual(mod.status, 403);
        assert.strictEqual(mod.body.overview, undefined);
    });

    await check('the service and the script at once mark a day once; a dry run never stands in for a repair', async () => {
        await reset();
        clock = T('2026-12-23T10:00:00Z');
        await save('2026-12-19T12:00:00Z', { n: 4 });
        const [a, b] = await Promise.all([createRollupCheck(tracker(), { now: () => clock, log: quiet }).check(),
            createRollupCheck(tracker(), { now: () => clock, log: quiet }).check()]);
        assert.deepStrictEqual([a.visitors_unknown, b.visitors_unknown], [['2026-12-19'], ['2026-12-19']]);
        assert.strictEqual(Number((await db.maybe('SELECT COUNT(*) AS n FROM analytics_visitors_unknown')).n), 1);
        await save('2026-12-21T12:00:00Z', { n: 2 });
        const rc = createRollupCheck(tracker(), { now: () => clock, log: quiet });
        const [dry, fix] = await Promise.all([rc.check({ repair: false }), rc.check()]);
        assert.notStrictEqual(dry, fix);
        assert.deepStrictEqual(dry.rebuilt, []);
        assert.strictEqual((await day('2026-12-21')).pageviews, 2, 'the repair asked for while a dry run ran did repair');
        assert.strictEqual(fix.complete, true);
    });

    await check('a gap that appears during a repair is counted again, or reported, never "complete" untouched', async () => {
        await reset();
        clock = T('2026-12-23T10:00:00Z');
        await save('2026-12-20T15:00:00Z', { n: 9 });
        const t = tracker();
        const own = t._aggregateDay.bind(t);
        let late = 1;                                                    // one late request lands during the repair
        t._aggregateDay = async (d) => { if (late-- > 0) await save('2026-12-19T09:00:00Z', { n: 2 }); return own(d); };
        const once = await createRollupCheck(t, { now: () => clock, log: quiet }).check();
        assert.strictEqual(once.complete, true);
        assert.ok(once.rebuilt.some((g) => g.kind === 'day' && g.period === '2026-12-19'), JSON.stringify(once.rebuilt));
        assert.strictEqual((await day('2026-12-19')).pageviews, 2);
        assert.strictEqual((await hour('2026-12-19 09:00:00')).pageviews, 2);

        late = Infinity;                                                 // late requests keep landing on 12-18
        t._aggregateDay = async (d) => { await own(d); if (late-- > 0) await save('2026-12-18T09:00:00Z'); };
        await save('2026-12-21T15:00:00Z', { n: 1 });
        const lines = [];
        const busy = await createRollupCheck(t, { now: () => clock, log: { log() {}, warn: (l) => lines.push(l) } }).check();
        assert.strictEqual(busy.complete, false);
        assert.ok(busy.incomplete.some((g) => g.kind === 'day' && g.period === '2026-12-18'), JSON.stringify(busy.incomplete));
        assert.ok(lines.some((l) => /still incomplete: 2026-12-18/.test(l)), lines.join('\n'));
    });

    await check('a refused reload after a good one leaves no old "complete" above the error', async () => {
        const p = panel();
        const good = { checked_at: '2026-12-23T10:10:00.000Z', from: '2026-12-17', to: '2026-12-22', complete: true, rebuilt: [], incomplete: [], visitors_unknown: [] };
        await p.load({ ok: true, overview: { totals: {}, services: [], dailyTrend: [], rollups: good, visitors_unknown: [] } });
        assert.match(p.el('analytics-rollups').innerHTML, /every day is complete/);
        await p.load(new Error('Admin access required'));
        assert.match(p.el('analytics-stats').innerHTML, /Error: Admin access required/);
        const line = p.el('analytics-rollups').innerHTML;
        assert.doesNotMatch(line, /complete/);
        assert.match(line, /not shown: the overview could not be loaded \(Admin access required\)/);
    });

    console.log(failures ? `\n${failures} failed` : '\nall passed');
    process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
