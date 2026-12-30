'use strict';
const pageLinks = require('../frame/page-links');
/**
 * Open stats (owner, 2026-10-27: "on the network site, we should publish the stats for all of the different platforms
 * and publish all the full analytics … make it all public for everyone to see"): every OpenVibe site's numbers on one
 * page, for anyone, and the same numbers as JSON and CSV for agents and bots.
 *
 *   GET /stats                          server-rendered, indexable, works without JavaScript; ?days=1|7|28|30|90|365
 *   GET /api/v1/stats                   the same numbers as JSON (CORS *); ?days=1|7|28|30|90|365
 *   GET /api/v1/stats/pageviews.csv     day,site,pageviews over the window
 *
 * Counts only, never about a person:
 *   - page views per site and day: the shared navbar's anonymous beacon (frame_hits: day, host, hits), and
 *     Live uses the same daily page counter as every other site; its own analytics (live.analytics.read) stands in
 *     only for a window that counter does not cover day by day, and is also reported in its own labelled field
 *   - accounts (Network's users, no guests or banned accounts) and OpenCoins (Network's ledger)
 *   - requests, server errors and response time per service over 24 hours, and the busiest pages (Prometheus, by
 *     route template: never a URL with anyone's data in it)
 *   - OpenVibe.Live's public home numbers (live now, watching, streamers, messages, recordings)
 *   - how many services answered their last health check (the status registry)
 * Each source is optional: one that does not answer leaves its part out, never a made-up zero. Everything is held for
 * five minutes, so the page is cheap however many people read it.
 */
const express = require('express');
const seo = require('openvibe-shared/seo');
const icons = require('openvibe-shared/ov-icons');
const { SITES, siteForHost, ICON_ALIAS } = require('../frame/sites');
const { createP1Source } = require('./p1-source');
// The rule for the P1 scope lives with the ingest route: one configuration, one reading of it.
const { parseSourceSites } = require('../analytics/p1-routes');
// The Tools catalog gives a tool's own hosts, name and icon: a tool is a destination beside a site.
const toolsCatalog = () => require('../domains/catalog').peek().catalog;

const esc = seo.esc;
const DAY = 86400000;
const CHART_PACE_START = 5 * 60 * 60 * 1000;
const WINDOWS = [1, 7, 28, 30, 90, 365];
// The page's own range tabs: the other windows are there for the Report overview (JSON), and a page asked for one of
// them shows it as one tab more, so a phone keeps the row on its width.
const PAGE_WINDOWS = [7, 30, 90];
const TTL_MS = 5 * 60 * 1000;
const LIVE_NUMBER_TTL_MS = DAY;
// The network's own share card, the one the home page and /sites carry (served at /shared/social/network.jpg).
const shareCard = require('openvibe-shared/social').url('network', 'https://openvibe.network/shared');
// Routes that are plumbing, not something a person uses (as the admin insights): left out of the busiest pages.
const PLUMBING = /^(\/metrics|\/api\/(ready|health)|static|\/release\.json|\/robots\.txt|\/favicon\.ico|\/internal\/|\/api\/frame\/hit|\/oauth\/token|\/\.well-known\/|\/api\/admin)/;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
// A number, or null when the source does not know it. Number(null) is 0: a source's null (Live's chat count while
// Chat's numbers are not read yet) must stay unknown, not become a zero on the public page (11-03: "Messages 0").
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
// A count of traffic, as this page publishes it: one to four is hidden (null), a zero and five and up are
// published. One rule for every source (the navbar beacon and the P1 rollups), so the page never shows a hidden
// count beside a published one. A zero is published: it names nobody.
// A count of people is not a count of traffic: the visitors and the signed-in people keep the numbers the page has
// always published (the old source's own answer). Hiding them is a decision about people, not about traffic, and
// it belongs to its own change - not to a side effect of this one.
const publish = (v) => {
    if (v == null) return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    if (n === 0) return 0;
    return n >= 5 ? n : null;
};
// A day's count, as the source has it: a day it does not have is a zero (the source counts that site), a day it
// cannot say is null and stays unknown.
const dayValue = (map, day) => (map && map.has(day) ? map.get(day) : null);
const fmt = (n) => {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    const v = Number(n), a = Math.abs(v);
    if (a >= 1e9) return `${(v / 1e9).toFixed(a >= 1e10 ? 0 : 1).replace(/\.0$/, '')}B`;
    if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace(/\.0$/, '')}M`;
    if (a >= 1e5) return `${Math.round(v / 1e3)}k`;
    return Math.round(v).toLocaleString('en-US');
};
const exact = (n) => (n == null ? '—' : Math.round(Number(n)).toLocaleString('en-US'));
/** Change against the window before, as a percentage, or null when there is nothing to compare with. */
const change = (now, before) => (before > 0 && now != null ? Math.round(((now - before) / before) * 100) : null);
/** The same for page-view and open counts only: a window before of fewer than 100 is too few to call a percentage. */
const pageCountChange = (now, before) => (before >= 100 ? change(now, before) : null);
const counterGap = (days) => days.includes('2026-12-26');
// An email's kind in words, as Network's Email tab says it (public/js/admin/content.js emailKindWords), never the
// machine word ("notification:OPERATOR_ALERT" is "Operator alert").
const EMAIL_KINDS = { email_verification: 'Email check', password_reset: 'Password reset', password_changed: 'Password changed',
    account_security: 'Account security', notification_digest: 'Notification digest', test: 'Test email' };
function emailKind(type) {
    const raw = String(type || '').trim();
    const words = (t) => { const w = String(t || '').replace(/[_:.-]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase(); return w ? w.charAt(0).toUpperCase() + w.slice(1) : 'Other'; };
    if (EMAIL_KINDS[raw]) return EMAIL_KINDS[raw];
    if (raw.startsWith('notification_digest:')) return 'Notification digest';
    if (raw.startsWith('notification:')) return words(raw.slice('notification:'.length));
    if (raw.startsWith('webhook:')) return 'Provider report';
    return words(raw).slice(0, 60);
}
function windowOf(q) { const d = parseInt(q, 10); return WINDOWS.includes(d) ? d : 30; }
/** The configured P1 scope: the sites this deployment approved for the store. Nothing configured, nothing published. */
function scopeFromEnv() {
    try {
        const sources = parseSourceSites(process.env.NETWORK_ANALYTICS_P1_SOURCES);
        return new Set([...sources.values()].flatMap((s) => [...s]));
    } catch { return new Set(); }
}

function createOpenStats({ db, selfToken = () => null, statusRows = () => [], prometheusUrl, liveUrl, release = null, fetchImpl = globalThis.fetch, now = () => Date.now(), toolsOf = toolsCatalog, sites = SITES, p1Public, p1Sites }) {
    const prom = String(prometheusUrl || 'http://127.0.0.1:9090').replace(/\/+$/, '');
    const live = String(liveUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const cache = new Map();   // days → { at, promise }
    // Live's headline numbers do not depend on the selected stats window. Keep only their last observed values.
    const liveKnown = new Map();    // field → { value, at }, in this process only
    // Each answered live object → field → when its value was observed, so a cached window cannot outlive a field's day.
    const liveSeen = new WeakMap();
    // The new source: the P1 rollups. It answers null when the store is not on this deployment, and the old
    // source answers then. It is read only where the deployment has approved publishing it: the ingest switch may
    // be on for a canary (docs/analytics-p1.md), and a canary's rows are not this page's business.
    // The sites the deployment configured for the P1 store: the same configuration the ingest route reads
    // (NETWORK_ANALYTICS_P1_SOURCES) and the same scope the public summary counts. A rollup for a site outside it
    // is not this page's business, whatever the site catalog says.
    const p1Scope = p1Sites == null ? scopeFromEnv() : new Set(p1Sites);
    const p1Source = createP1Source({ db, now, scope: p1Scope });
    // The deployment's own switch decides (NETWORK_ANALYTICS_P1_PUBLIC): the ingest switch may be on for a
    // canary, and a canary's rows are not the public page's business. A caller may say so for a test.
    const p1Approved = p1Public == null ? process.env.NETWORK_ANALYTICS_P1_PUBLIC === '1' : !!p1Public;
    // The publication gate: the sites this page publishes. A site that is not one of them is not counted at all, so
    // its numbers never reach the chart, the headline or the CSV.
    const openSites = sites.filter((s) => s.status === 'open');
    const published = new Set(openSites.map((s) => s.id));

    async function getJson(url, headers, timeoutMs = 6000) {
        try {
            const r = await fetchImpl(url, { headers: { Accept: 'application/json', ...(headers || {}) }, signal: AbortSignal.timeout(timeoutMs) });
            return r.ok ? await r.json() : null;
        } catch { return null; }
    }
    const all = async (sql, ...p) => { try { return await db.prepare(sql).all(...p); } catch { return null; } };
    const one = async (sql, ...p) => { try { const r = await db.prepare(sql).get(...p); return r ? num(r.n) : null; } catch { return null; } };

    /** The days of the window, oldest first, from the one as-of moment the computation is made at. */
    function daysOf(days, at) { const out = []; const t = at == null ? now() : at; for (let i = days - 1; i >= 0; i--) out.push(dayOf(t - i * DAY)); return out; }

    // ── Page views: the P1 rollups where a service reports, the navbar beacon for every other site ──
    // One site, one day, one source: the new source wins the days it counted, the old source answers the days it
    // does not cover, so a day the new source only just started counting never erases the history before it.
    async function pageviews(days, at) {
        const [beacon, p1] = await Promise.all([beaconPageviews(days, at), p1Approved ? p1Source.pageviews(days, at) : null]);
        if (!beacon && !p1) return null;            // neither source answered: the page says so, never a zero
        const windowDays = daysOf(days, at);
        const prevDays = daysBefore(days, at);
        const bySite = new Map();
        const ids = new Set([...(beacon ? beacon.keys() : []), ...(p1 ? p1.keys() : [])]);
        for (const id of ids) {
            if (!published.has(id)) continue;        // the publication gate: a site that is not published is not counted
            const b = beacon ? beacon.get(id) : null;
            const p = p1 ? p1.get(id) : null;
            const daily = new Map();
            const prevDaily = new Map();
            let coveredNow = 0, coveredBefore = 0;
            for (const day of windowDays) {
                if (p && p.daily.has(day)) { daily.set(day, p.daily.get(day)); coveredNow++; }
                else if (p && p.hiddenNow && p.hiddenNow.has(day)) { daily.set(day, null); coveredNow++; }
                else if (b && b.daily.has(day)) { daily.set(day, b.daily.get(day)); coveredNow++; }
            }
            for (const day of prevDays) {
                if (p && p.prevDaily.has(day)) { prevDaily.set(day, p.prevDaily.get(day)); coveredBefore++; }
                else if (p && p.hiddenBefore && p.hiddenBefore.has(day)) { prevDaily.set(day, null); coveredBefore++; }
                else if (b && b.prevDaily.has(day)) { prevDaily.set(day, b.prevDaily.get(day)); coveredBefore++; }
            }
            const p1SourceDays = !!(p && (p.daily.size || p.prevDaily.size
                || (p.hiddenNow && p.hiddenNow.size) || (p.hiddenBefore && p.hiddenBefore.size)));
            const bSourceDays = !!(b && (b.daily.size || b.prevDaily.size));
            bySite.set(id, {
                total: null, prev: null,
                daily, prevDaily,
                // Every source that supplied rows is credited, including a day it only reported as hidden.
                source: [...(p1SourceDays ? ['p1'] : []), ...(bSourceDays ? ['beacon'] : [])],
                coveredNow, coveredBefore,
                // A window is covered by the new source only when every day of it was reported: one reported day
                // must not turn the other days into zeros or displace Live's own window total.
                p1FullNow: !!(p && windowDays.every((d) => p.coveredNow && p.coveredNow.has(d))),
                p1FullBefore: !!(p && prevDays.every((d) => p.coveredBefore && p.coveredBefore.has(d))),
            });
        }
        return bySite.size ? bySite : null;
    }

    // A day's count: a covered numeric day is visible (or hidden by the publication rule), a covered but hidden
    // day stays null, and an absent day is unknown unless another source covers it.
    const sumValues = (m) => [...m.values()].reduce((a, n) => a + (n || 0), 0);

    /** A window's UTC day bounds as created_at text compares them: its first day, the day after its last, the window before's first. */
    function dayBounds(days, at) { return { from: daysOf(days, at)[0], until: dayOf(at + DAY), prevFrom: daysBefore(days, at)[0] }; }

    /** The days of the window before, oldest first, from the same as-of moment. */
    function daysBefore(days, at) { const out = []; const t = (at == null ? now() : at) - days * DAY; for (let i = days - 1; i >= 0; i--) out.push(dayOf(t - i * DAY)); return out; }

    // The old source: the navbar beacon per site and day, two windows back (this one, and the one before).
    async function beaconPageviews(days, at) {
        const t = at == null ? now() : at;
        const cur = daysOf(days, t), prev = daysBefore(days, t);
        // The two windows' bounds: a row from a later day is not this window's business, and it may not stand in
        // for the window before it either (a row from the future is evidence of nothing).
        const rows = await all('SELECT day, host, SUM(hits)::bigint AS n FROM frame_hits WHERE day >= ? AND day <= ? GROUP BY day, host', prev[0], cur[cur.length - 1]);
        if (!rows) return null;
        const window = new Set(cur);
        const bySite = new Map();
        for (const r of rows) {
            const site = siteForHost(r.host);
            if (!site) continue;
            let e = bySite.get(site.id);
            if (!e) { e = { daily: new Map(), total: 0, prev: 0, prevDaily: new Map() }; bySite.set(site.id, e); }
            const n = Number(r.n) || 0;
            if (window.has(r.day)) { e.total += n; e.daily.set(r.day, (e.daily.get(r.day) || 0) + n); }
            else { e.prev += n; e.prevDaily.set(r.day, (e.prevDaily.get(r.day) || 0) + n); }
        }
        return bySite;
    }

    // ── Tool page views: the same anonymous beacon, kept by the tool's own host (yt.openvibe.tools, …) ──
    async function toolPageviews(at) {
        const t = at == null ? now() : at;
        const since = dayOf(t - 13 * DAY);
        const until = dayOf(t);
        const rows = await all('SELECT day, host, SUM(hits)::bigint AS n FROM frame_hits WHERE day >= ? AND day <= ? GROUP BY day, host', since, until);
        if (!rows) return null;
        const catalog = toolsOf() || { tools: [] };
        const byHost = new Map();
        for (const t of Array.isArray(catalog.tools) ? catalog.tools : []) {
            const hosts = [t.hosts && t.hosts.canonical, t.hosts && t.hosts.short,
                ...((t.hosts && t.hosts.aliases) || []), ...((t.hosts && t.hosts.mirrors) || [])];
            for (const h of hosts) if (h) byHost.set(String(h).toLowerCase(), t);
        }
        const sevenFrom = dayOf(t - 6 * DAY);
        const prevFrom = dayOf(t - 13 * DAY);
        const byTool = new Map();
        for (const r of rows) {
            const tool = byHost.get(String(r.host).toLowerCase());
            if (!tool) continue;
            let e = byTool.get(tool.id);
            if (!e) { e = { tool, daily: new Map(), prevDaily: new Map() }; byTool.set(tool.id, e); }
            const n = Number(r.n) || 0;
            if (r.day >= sevenFrom) e.daily.set(r.day, (e.daily.get(r.day) || 0) + n);
            else if (r.day >= prevFrom) e.prevDaily.set(r.day, (e.prevDaily.get(r.day) || 0) + n);
        }
        return byTool;
    }

    // ── OpenVibe.Live counts its own page views (its own navbar and analytics): totals for the windows ──
    // ── Distinct visitors per site and day (frame/visitors.js): summed within each window, never joined across days or sites ──
    async function visitorsBySite(days, at) {
        const window = new Set(daysOf(days, at));
        const before = new Set(daysBefore(days, at));
        const since = [...before].sort()[0];
        const rows = await all(`SELECT day, host, visitors::bigint AS n FROM frame_visitor_days WHERE day >= ?
            UNION ALL SELECT day, host, COUNT(*)::bigint AS n FROM frame_visitors WHERE day >= ? GROUP BY day, host`, since, since);
        if (!rows) return null;
        const by = new Map();
        const covered = new Set();
        for (const r of rows) {
            if (!window.has(r.day) && !before.has(r.day)) continue;
            const site = siteForHost(r.host);
            if (!site || !published.has(site.id)) continue;
            covered.add(r.day);
            const entry = by.get(site.id) || { total: 0, prev: 0, daily: new Map() };
            const count = Number(r.n) || 0;
            if (window.has(r.day)) {
                entry.total += count;
                entry.daily.set(r.day, (entry.daily.get(r.day) || 0) + count);
            } else entry.prev += count;
            by.set(site.id, entry);
        }
        for (const entry of by.values()) {
            // A day without any published site's row can be a silent counter, not a zero.
            // Within an observed day, a site with no row really had no counted visitors.
            for (const d of window) if (!entry.daily.has(d)) entry.daily.set(d, covered.has(d) ? 0 : null);
            if (![...window].every((d) => covered.has(d))) entry.total = null;
            if (![...before].every((d) => covered.has(d))) entry.prev = null;
        }
        return by;
    }

    // Live's GET /internal/analytics-summary?days=N (OpenVibe.Live server/analytics/summary-cache.js) sums its daily
    // rollups from the UTC day of now - N days through today: N + 1 days. N is at most 90 (more reads as 90) and 0
    // reads as 7. With daily=1 the same computation lists each of those days' page views. So a window of D days is
    // asked as D - 1, and the series says which days Live counted. The page views are the labelled days of that
    // series. The people are the totals of an answer whose days are exactly this window. Live cannot answer
    // everything: a one-day window has no visitor total, a window past 90 days has nothing from Live, a series that
    // misses a labelled day (a clock or a cache on the day before) leaves that window out, and so does a Live
    // without the series. What is left out is unavailable, never another window's numbers under this one's label.
    async function livePageviews(days, at) {
        const token = selfToken('openvibe.live', ['live.analytics.read']);
        if (!token) return null;
        const window = daysOf(days, at);
        const before = daysBefore(days, at);
        const ask = async (span) => {
            if (span < 1 || span > 90) return null;
            const j = await getJson(`${live}/internal/analytics-summary?days=${span}&daily=1`, { Authorization: `Bearer ${token}` });
            if (!j || !j.summary || !Array.isArray(j.daily)) return null;
            const series = new Map();
            for (const p of j.daily) if (p && typeof p.day === 'string') series.set(p.day, num(p.pageviews));
            const listed = [...series.keys()].sort();
            return { summary: j.summary, series, first: listed[0], last: listed[listed.length - 1] };
        };
        const [cur, both] = await Promise.all([ask(days - 1), ask(2 * days - 1)]);
        // The sum of the labelled days, each from Live's own series; a day it did not list leaves the sum unknown.
        const over = (a, list) => (a && list.every((d) => a.series.get(d) != null) ? list.reduce((s, d) => s + a.series.get(d), 0) : null);
        const exact = !!cur && cur.first === window[0] && cur.last === window[window.length - 1];
        const out = {
            total: over(cur, window) ?? over(both, window),
            prev: over(both, before),
            visitors: exact ? num(cur.summary.total_unique_visitors) : null,
            people: exact ? num(cur.summary.total_unique_users) : null,
        };
        return Object.values(out).some((v) => v != null) ? out : null;
    }

    // ── Accounts and OpenCoins: Network's own tables ──
    async function accounts(days, at) {
        const real = 'COALESCE(is_anon, 0) = 0 AND COALESCE(is_banned, 0) = 0 AND COALESCE(is_test, 0) = 0';
        const t = at == null ? now() : at;
        const { from, until, prevFrom } = dayBounds(days, t);
        const total = await one(`SELECT COUNT(*) AS n FROM users WHERE ${real}`);
        if (total == null) return null;
        const rows = await all(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM users WHERE ${real} AND created_at >= ? AND created_at < ? GROUP BY 1`, from, until);
        const map = new Map((rows || []).map((r) => [r.day, Number(r.n) || 0]));
        const daily = daysOf(days, t).map((d) => ({ day: d, n: map.get(d) || 0 }));
        return {
            total, new: daily.reduce((a, d) => a + d.n, 0),
            prev: await one(`SELECT COUNT(*) AS n FROM users WHERE ${real} AND created_at >= ? AND created_at < ?`, prevFrom, from),
            daily,
        };
    }
    // ── Distinct signed-in people: Network's cross-site history, counts only. Guests are never in it; a person
    //    with history paused is not counted while paused. The same rows give a site's and a tool's "uses".
    async function useCounts() {
        const since = (d) => new Date(now() - d * DAY).toISOString().slice(0, 19).replace('T', ' ');
        const [s24, s7, sPrev, t24, t7, tPrev] = await Promise.all([
            all('SELECT service, COUNT(DISTINCT user_id) AS u FROM user_history WHERE service IS NOT NULL AND created_at >= ? GROUP BY service', since(1)),
            all('SELECT service, COUNT(DISTINCT user_id) AS u FROM user_history WHERE service IS NOT NULL AND created_at >= ? GROUP BY service', since(7)),
            all('SELECT service, COUNT(DISTINCT user_id) AS u FROM user_history WHERE service IS NOT NULL AND created_at >= ? AND created_at < ? GROUP BY service', since(14), since(7)),
            all("SELECT sub, COUNT(DISTINCT user_id) AS u FROM user_history WHERE service = 'tools' AND sub IS NOT NULL AND created_at >= ? GROUP BY sub", since(1)),
            all("SELECT sub, COUNT(DISTINCT user_id) AS u FROM user_history WHERE service = 'tools' AND sub IS NOT NULL AND created_at >= ? GROUP BY sub", since(7)),
            all("SELECT sub, COUNT(DISTINCT user_id) AS u FROM user_history WHERE service = 'tools' AND sub IS NOT NULL AND created_at >= ? AND created_at < ? GROUP BY sub", since(14), since(7)),
        ]);
        const sites = new Map();
        const tools = new Map();
        const add = (map, key, field, rows) => {
            for (const r of Array.isArray(rows) ? rows : []) {
                const id = String(r[key] || '').toLowerCase();
                if (!id) continue;
                const e = map.get(id) || {};
                e[field] = Math.max(0, Number(r.u) || 0);
                map.set(id, e);
            }
        };
        add(sites, 'service', 'u24', s24); add(sites, 'service', 'u7', s7); add(sites, 'service', 'uPrev', sPrev);
        add(tools, 'sub', 'u24', t24); add(tools, 'sub', 'u7', t7); add(tools, 'sub', 'uPrev', tPrev);
        return { sites, tools };
    }

    // The window's coins are the window's UTC days, the same days as its daily series: the tile, the series and the
    // comparison never disagree (a rolling 24 hours at noon would put yesterday's evening into "today").
    async function coins(days, at) {
        const t = at == null ? now() : at;
        const { from, until, prevFrom } = dayBounds(days, t);
        const earned = await one('SELECT COALESCE(SUM(delta), 0) AS n FROM coin_transactions WHERE delta > 0');
        if (earned == null) return null;
        const rows = await all("SELECT substr(created_at, 1, 10) AS day, COALESCE(SUM(delta), 0) AS n FROM coin_transactions WHERE delta > 0 AND created_at >= ? AND created_at < ? GROUP BY 1", from, until);
        const map = new Map((rows || []).map((r) => [r.day, Number(r.n) || 0]));
        return {
            earned,
            spent: await one('SELECT COALESCE(-SUM(delta), 0) AS n FROM coin_transactions WHERE delta < 0'),
            holders: await one('SELECT COUNT(*) AS n FROM wallets WHERE balance > 0'),
            transactions: await one('SELECT COUNT(*) AS n FROM coin_transactions'),
            earned_window: await one('SELECT COALESCE(SUM(delta), 0) AS n FROM coin_transactions WHERE delta > 0 AND created_at >= ? AND created_at < ?', from, until),
            earned_prev: await one('SELECT COALESCE(SUM(delta), 0) AS n FROM coin_transactions WHERE delta > 0 AND created_at >= ? AND created_at < ?', prevFrom, from),
            daily: daysOf(days, t).map((d) => ({ day: d, n: map.get(d) || 0 })),
        };
    }

    // ── Traffic per service over 24 hours (Prometheus), and the busiest pages by route template ──
    async function traffic() {
        const query = async (q, ms) => {
            const j = await getJson(`${prom}/api/v1/query?query=${encodeURIComponent(q)}`, null, ms);
            if (!j || j.status !== 'success') throw new Error('prometheus');
            return j.data.result.map((x) => ({ ...x.metric, value: Number(x.value[1]) }));
        };
        try {
            // 12-13: each query on its own. The 95th percentile over 24 hours takes ~6.5 s on production, past the 6 s
            // every query had, and one failure blanked them all: no site's requests, speed or errors, no busiest routes,
            // no total. It now has 20 s; the requests decide whether there is a traffic part, the rest add what answered.
            const settled = await Promise.allSettled([
                query('sum by (job) (increase(http_requests_total[24h]))'),
                query('sum by (job) (increase(http_requests_total{status_class="5xx"}[24h]))'),
                query('histogram_quantile(0.95, sum by (job, le) (rate(http_request_duration_seconds_bucket[24h])))', 20000),
                query('topk(60, sum by (job, route) (increase(http_requests_total{status_class=~"2xx|3xx"}[24h])))'),
            ]);
            if (settled[0].status !== 'fulfilled') throw new Error('prometheus');
            const [reqs, c5, p95, routes] = settled.map((x) => (x.status === 'fulfilled' ? x.value : []));
            const m5 = new Map(c5.map((x) => [x.job, x.value])); const mp = new Map(p95.map((x) => [x.job, x.value]));
            const byJob = new Map(reqs.filter((x) => x.value >= 1).map((x) => [x.job, {
                requests: Math.round(x.value), server_errors: Math.round(m5.get(x.job) || 0),
                p95_ms: Number.isFinite(mp.get(x.job)) ? Math.round(mp.get(x.job) * 1000) : null,
            }]));
            const top = routes.filter((x) => x.route && !PLUMBING.test(x.route) && x.value >= 1).sort((a, b) => b.value - a.value).slice(0, 15)
                .map((x) => ({ service: x.job, route: x.route, requests: Math.round(x.value) }));
            return { byJob, top };
        } catch { return null; }
    }

    // ── OpenVibe.Live's public home numbers ──
    async function liveNumbers() {
        const j = await getJson(`${live}/api/home/hero`);
        const s = j && j.stats;
        if (!s) return null;
        // A restarting Live may know one headline count and not another until Chat's totals arrive again.
        // Keep each previously observed value for at most 24 hours; an unknown reply never renews its age.
        const at = now();
        const seen = new Map();          // output field → observation time of the value it carries
        const pick = (k, field) => {
            const value = num(s[k]);
            if (value != null) {
                liveKnown.set(k, { value, at });
                seen.set(field, at);
                return value;             // a real zero is a new observation, not an unknown
            }
            const last = liveKnown.get(k);
            if (last && liveFresh(last.at, at)) { seen.set(field, last.at); return last.value; }
            liveKnown.delete(k);
            return null;
        };
        const out = {
            live_now: pick('liveNow', 'live_now'), watching: pick('viewersNow', 'watching'), streamers: pick('streamers', 'streamers'),
            streams: pick('liveSessions', 'streams'), accounts: pick('users', 'accounts'), visitors: pick('anons', 'visitors'),
            messages: pick('chatMessages', 'messages'), chatted_7d: pick('weeklyActive', 'chatted_7d'), vods: pick('vods', 'vods'),
            clips: pick('clips', 'clips'), hours_watched: pick('hoursWatched', 'hours_watched'), hours_archived: pick('streamHours', 'hours_archived'),
            ai_moments: pick('aiMemories', 'ai_moments'), pastes: pick('pastes', 'pastes'), follows: pick('follows', 'follows'),
        };
        liveSeen.set(out, seen);
        return out;
    }
    const liveFresh = (observed, at) => at >= observed && at - observed < LIVE_NUMBER_TTL_MS;
    // A cached or stale window is answered as it was computed, except a Live number past its observation's day: that
    // one reads as unknown (a dash) on every path, not only on the recompute. The cached object itself is not changed.
    function expireLive(data) {
        const seen = data && data.live && liveSeen.get(data.live);
        if (!seen) return data;
        const at = now();
        let live = null;
        for (const [field, observed] of seen) {
            if (liveFresh(observed, at) || data.live[field] == null) continue;
            if (!live) live = { ...data.live };
            live[field] = null;
        }
        if (!live) return data;
        liveSeen.set(live, seen);
        return { ...data, live };
    }

    async function compute(days) {
        // One as-of moment for the whole computation: the windows and their bounds are derived from it, so a
        // refresh that crosses UTC midnight cannot label the days it queried with the next window.
        const at = now();
        // The seven-day figures (opens_7d, opens_prev_7d) are the same whichever window is shown: they are read as a
        // 7-day window of their own, never cut from a shorter one (a one-day window has one day and one day before).
        const pvNow = pageviews(days, at);
        const livePvNow = livePageviews(days, at);
        const [pv, livePv, acc, coin, tr, liveN, tpv, uses, vis, pv7, livePv7] = await Promise.all([pvNow, livePvNow, accounts(days, at), coins(days, at), traffic(), liveNumbers(), toolPageviews(at), useCounts(), visitorsBySite(days, at),
            days === 7 ? pvNow : pageviews(7, at), days === 7 ? livePvNow : livePageviews(7, at)]);
        let services = null;
        try {
            const rows = statusRows().filter((r) => r.exposure && r.exposure.state === 'live');
            const known = rows.filter((r) => r.status !== 'unknown');
            if (known.length) services = { up: known.filter((r) => r.status === 'up').length, checked: known.length };
        } catch { services = null; }
        const window = daysOf(days, at);
        const prevWindow = daysBefore(days, at);
        const pageviewsGap = counterGap(window) || counterGap(prevWindow);
        const pageChange = (nowValue, beforeValue) => pageviewsGap ? null : pageCountChange(nowValue, beforeValue);
        const today = dayOf(at);
        const sevenFrom = dayOf(at - 6 * DAY);
        const prevFrom = dayOf(at - 13 * DAY);
        const prevSevenTo = dayOf(at - 7 * DAY);
        // The sum of the days in a range, as the page shows them. A day the source cannot say (null) makes the
        // whole range unknown: a total is never a sum that leaves out what it may not show. A day the rule hides
        // (one to four) is not in the sum either: the total is the sum of the rows the page shows, so the
        // difference between the two never says what the rule hides. A range of hidden days and nothing else is
        // unknown, never a measured zero.
        const sumDays = (map, from, to) => {
            if (!map) return null;
            let total = 0;
            let seen = false;
            let hidden = false;
            for (const [day, n] of map) if (day >= from && day <= to) {
                if (n == null) { hidden = true; continue; }   // covered but hidden: not in the sum
                const v = publish(n);
                if (v == null) { hidden = true; continue; }   // the rule hides that day: it is not in the sum
                total += v; seen = true;
            }
            if (!seen) return null;                         // nothing to show: unknown, never a measured zero
            return hidden && total === 0 ? null : total;       // only hidden days besides the zeros: unknown, not a zero
        };
        /** Does the browsers' counter know every one of these days of a site? */
        const covers = (e, days_, list) => !!e && e[days_].size > 0 && list.every((d) => e[days_].has(d));
        const useOfSite = (s) => (uses && uses.sites.get(s.service)) || (uses && uses.sites.get(s.id))
            || (s.id === 'media-hub' && uses && uses.sites.get('video')) || (s.id === 'stream' && uses && uses.sites.get('openre')) || null;
        const sites = openSites.map((s) => {
            const e = pv && pv.get(s.id);
            const isLive = s.id === 'live';
            // The counts as they are; what the page publishes is decided by one rule, for every source. Every site is
            // counted the same way, Live included: by the browser that opened the page. Live's own analytics counts
            // requests its server answered (12-27: thirty times the browsers' count, most of it programs and files), so
            // it stands in only for a window the browsers' counter does not cover day by day, and a window is never
            // compared with one the other counter answered.
            const sameNow = isLive && covers(e, 'daily', window.slice(0, -1));   // today may not have had a visit yet
            const sameBefore = isLive && covers(e, 'prevDaily', prevWindow);
            const liveNow = isLive && livePv && !sameNow ? livePv.total : null;
            const liveBefore = isLive && livePv && !sameNow ? livePv.prev : null;
            const ownTotal = e ? sumDays(e.daily, window[0], window[window.length - 1]) : null;
            const ownPrev = e ? sumDays(e.prevDaily, prevWindow[0], prevWindow[prevWindow.length - 1]) : null;
            const fullNow = !!(e && e.p1FullNow);
            const fullBefore = !!(e && e.p1FullBefore);
            // A partial new-source window never claims the whole summary: uncovered days are unknown, and for Live
            // the window stays its own analytics total. A fully covered all-hidden window remains unknown (null).
            // Live's own counters (the browsers' or the new source) answer a window only where they cover it day by
            // day; where they do not and Live's analytics cannot answer it (a year, a Live that is down), the window is
            // unknown, never the sum of the few days they did see under the window's label.
            const rawTotal = isLive ? (fullNow || sameNow ? ownTotal : liveNow) : ownTotal;
            const rawPrev = isLive ? (fullBefore ? ownPrev : (liveBefore != null ? liveBefore : (sameBefore ? ownPrev : null))) : ownPrev;
            const total = publish(rawTotal);
            const prev = publish(rawPrev);
            const opens24 = e ? publish(dayValue(e.daily, today)) : null;
            // The seven days and the seven before them, from the 7-day reading, by the same rule as the window: Live's
            // own week only where the browsers' counter does not cover the week day by day, and a full week is never
            // compared with a week the counter saw only part of.
            const e7 = pv7 && pv7.get(s.id);
            const live7 = isLive && livePv7 ? livePv7 : null;
            const same7Now = isLive && covers(e7, 'daily', daysOf(7, at).slice(0, -1));
            const same7Before = isLive && covers(e7, 'prevDaily', daysBefore(7, at));
            let opens7 = e7 ? sumDays(e7.daily, sevenFrom, today) : null;
            let opensPrev7 = e7 ? sumDays(e7.prevDaily, prevFrom, prevSevenTo) : null;
            if (isLive) {
                const liveWeek = live7 && !same7Now ? live7 : null;
                if (!same7Now && !(e7 && e7.p1FullNow)) opens7 = liveWeek && liveWeek.total != null ? publish(liveWeek.total) : null;
                if (!(e7 && e7.p1FullBefore)) opensPrev7 = liveWeek && liveWeek.prev != null ? publish(liveWeek.prev) : (same7Before ? opensPrev7 : null);
            }
            const use = useOfSite(s);
            const t = tr && tr.byJob.get(s.service);
            return {
                id: s.id, name: `OpenVibe.${s.name}`, short: s.name, host: s.host, url: `https://${s.host}/`, tagline: s.tagline || '',
                icon: ICON_ALIAS[s.icon] || s.icon,
                pageviews: total, pageviews_prev: prev, change_pct: pageChange(total, prev),
                ...(opens24 != null ? { opens_24h: opens24 } : {}),
                ...(opens7 != null ? { opens_7d: opens7 } : {}),
                ...(opensPrev7 != null ? { opens_prev_7d: opensPrev7 } : {}),
                ...(opens7 != null || opensPrev7 != null ? { growth_7d_pct: counterGap(daysOf(14, at)) ? null : pageCountChange(opens7, opensPrev7) } : {}),
                ...(use ? { uses_24h: use.u24, uses_7d: use.u7, uses_prev_7d: use.uPrev } : {}),
                daily: e ? window.map((d) => ({ day: d, n: d === '2026-12-26' ? null : publish(dayValue(e.daily, d)), ...(d === '2026-12-26' ? { gap: true } : {}) })) : null,
                ...(isLive && livePv ? { ...(sameNow ? {} : { unique_visitors: livePv.visitors }), signed_in_people: livePv.people } : {}),
                ...((!isLive || sameNow) && vis && vis.has(s.id) ? {
                    unique_visitors: vis.get(s.id).total,
                    visitors_prev: vis.get(s.id).prev,
                    visitors_daily: window.map((d) => ({ day: d, n: vis.get(s.id).daily.get(d) })),
                } : {}),
                ...(isLive && livePv ? { live_analytics: { visits: livePv.total, visitors: livePv.visitors,
                    signed_in_people: livePv.people, source: 'OpenVibe.Live own analytics' } } : {}),
                traffic_24h: t || null,
            };
        }).sort((a, b) => (b.pageviews || 0) - (a.pageviews || 0) || a.name.localeCompare(b.name));

        // Tools, one per tool host, in the same shape as a site: opens today and over seven days, the seven before
        // and the distinct signed-in people. A tool with no beacon row is left out, never shown with a zero.
        const sevenDays = daysOf(7, at);
        const catalog = toolsOf() || { tools: [] };
        const subOf = (t) => {
            const host = String((t.hosts && (t.hosts.canonical || t.hosts.short)) || '').split('.')[0].toLowerCase();
            return host || String(t.id || '').toLowerCase();
        };
        const tools = [];
        for (const [id, e] of tpv || new Map()) {
            const t = e.tool;
            const opens24 = publish(e.daily.get(today) || 0);
            const opens7 = sumDays(e.daily, sevenFrom, today);
            const opensPrev7 = sumDays(e.prevDaily, prevFrom, prevSevenTo);
            // The same daily counter as the sites: the outage day is a gap and no comparison spans it.
            const toolGap = counterGap(sevenDays) || counterGap(daysOf(14, at));
            const toolChange = toolGap ? null : pageCountChange(opens7, opensPrev7);
            const use = (uses && uses.tools.get(id)) || (uses && uses.tools.get(subOf(t))) || null;
            tools.push({
                id: t.id, name: t.name || t.id, short: t.id, host: (t.hosts && t.hosts.canonical) || null,
                url: t.url || (t.hosts && t.hosts.canonical ? `https://${t.hosts.canonical}/` : null),
                icon: t.icon || t.id, tagline: t.tagline || '',
                opens_24h: opens24, opens_7d: opens7, opens_prev_7d: opensPrev7,
                change_pct: toolChange, growth_7d_pct: toolChange,
                ...(use ? { uses_24h: use.u24, uses_7d: use.u7, uses_prev_7d: use.uPrev } : {}),
                daily: sevenDays.map((d) => (d === '2026-12-26' ? { day: d, n: null, gap: true } : { day: d, n: publish(e.daily.get(d) || 0) })),
            });
        }
        tools.sort((a, b) => (b.opens_7d || 0) - (a.opens_7d || 0) || String(a.name).localeCompare(String(b.name)));
        // Email (plan §AB.38; the owner: "email stuff should be on openvibe.report as well"): what the network sent, by kind
        // and by day, sent or failed. Counts only, never an address, a subject or a person.
        let email = null;
        try {
            // Sent = Resend accepted it and has reported no failure since; a later bounce, complaint, failure or
            // suppression moves it to failed, so each email counts once.
            const rows = await db.prepare(`SELECT email_type, CASE WHEN status = 'failed' OR COALESCE(outcome, '') IN ('bounced', 'complained', 'failed', 'suppressed') THEN 'failed' ELSE status END AS status,
                substr(created_at, 1, 10) AS day, count(*) AS n FROM email_delivery_log
                WHERE created_at >= ? GROUP BY 1, 2, 3`).all(`${window[0]} 00:00:00`);
            const kinds = new Map();
            const byDay = new Map(window.map((d) => [d, { day: d, sent: 0, failed: 0 }]));
            let sent = 0, failed = 0;
            for (const r of rows) {
                const n = Number(r.n) || 0, ok = r.status === 'sent';
                const label = emailKind(r.email_type);
                const k = kinds.get(label) || { kind: label, sent: 0, failed: 0 };
                if (ok) { k.sent += n; sent += n; } else { k.failed += n; failed += n; }
                kinds.set(label, k);
                const d = byDay.get(r.day);
                if (d) { if (ok) d.sent += n; else d.failed += n; }
            }
            email = { sent, failed, by_kind: [...kinds.values()].sort((a, b) => (b.sent + b.failed) - (a.sent + a.failed) || a.kind.localeCompare(b.kind)), daily: [...byDay.values()] };
        } catch { email = null; }
        // Network-wide page views per day: every site's own count, the P1 rollups where a service reports and the
        // navbar beacon for the rest, including Live. A day a site may not say is
        // not in the day's count either: the page shows what it may show, and nothing else.
        const daily = window.map((d) => {
            if (d === '2026-12-26') return { day: d, n: null, gap: true };
            const raw = [...(pv ? pv.values() : [])].map((e) => dayValue(e.daily, d));
            const shown = raw.map((v) => publish(v)).filter((v) => v != null);
            const hidden = raw.some((v) => v != null && publish(v) == null);
            // A day every site may not say is unknown, not a measured zero.
            if (!shown.length) return { day: d, n: null };
            const sum = shown.reduce((a, v) => a + v, 0);
            return { day: d, n: hidden && sum === 0 ? null : publish(sum) };
        });
        // The totals are the rows: the sum of what the page shows. A site that may not say its count is not in the
        // total either - otherwise the difference between the two would say the count the rule hides.
        const shownTotals = sites.map((s) => s.pageviews).filter((v) => v != null);
        const shownPrevTotals = sites.map((s) => s.pageviews_prev).filter((v) => v != null);
        const sumTotals = shownTotals.reduce((a, v) => a + v, 0);
        const sumPrevTotals = shownPrevTotals.reduce((a, v) => a + v, 0);
        // A total no site may say is unknown, never a measured zero.
        const pvTotal = shownTotals.length ? (sites.some((s) => s.pageviews == null) && sumTotals === 0 ? null : publish(sumTotals)) : null;
        // Live counted now and unknown before: the period before is unknown for the whole network too, not smaller by Live.
        const unpaired = sites.some((s) => s.id === 'live' && s.pageviews != null && s.pageviews_prev == null);
        const pvPrev = shownPrevTotals.length && !unpaired ? (sites.some((s) => s.pageviews_prev == null) && sumPrevTotals === 0 ? null : publish(sumPrevTotals)) : null;
        const sources = [];
        const from = new Set([...(pv ? pv.values() : [])].flatMap((e) => e.source));
        if (from.has('p1')) sources.push('the P1 rollups');
        if (from.has('beacon')) sources.push("the shared navbar's anonymous counter");
        if (livePv && !covers(pv && pv.get('live'), 'daily', window.slice(0, -1))) sources.push("OpenVibe.Live's own analytics");
        return {
            generated_at: new Date(now()).toISOString(), window_days: days,
            pageviews_gap: pageviewsGap,
            note: `Counts only, never about a person. Page views come from ${sources.join(', ')} (day and site); traffic is Prometheus by route template over 24 hours. A page-view count of one to four is hidden. December 26, 2026 has a known counter gap, so its chart point is blank and comparisons spanning it are withheld.`,
            totals: {
                pageviews: pv || livePv ? pvTotal : null, pageviews_prev: pv || livePv ? pvPrev : null, change_pct: pageChange(pvTotal, pvPrev),
                sites_open: sites.length, services, accounts: acc ? acc.total : null,
                requests_24h: tr ? [...tr.byJob.values()].reduce((a, x) => a + x.requests, 0) : null,
            },
            pageviews_daily: pv ? daily : null,
            accounts: acc, coins: coin, live: liveN,
            busiest_pages_24h: tr ? tr.top : null,
            sites,
            ...(tools.length ? { tools } : {}),
            ...(email ? { email } : {}),
        };
    }
    /**
     * The numbers for a window, held TTL_MS; one computation at a time. Readers never wait for a recompute once a window
     * has been answered (2026-11-19: Network's /api/v1/stats was 1.9 s on average and 9 s at p95, and Report's home and
     * /stats waited on it): a stale window answers its last numbers at once and is computed again behind them, swapped
     * in when ready. `refresh` (the warm-up, just before the numbers expire) does the same and answers the new ones.
     * Only a window never answered (the first read after boot) waits.
     */
    function collect(days, options) {
        return cachedWindow(days, options).then(expireLive);
    }
    function cachedWindow(days, { refresh = false } = {}) {
        const e = cache.get(days);
        const fresh = !!e && now() - e.at < TTL_MS;
        if (fresh && !refresh) return e.promise;
        if (e && e.next) return refresh ? e.next : e.promise;   // a recompute is under way: the last numbers meanwhile
        const next = compute(days);
        if (e && e.ok) {
            e.next = next;
            next.then(() => cache.set(days, { at: now(), promise: next, ok: true }), () => { e.next = null; });
            return refresh ? next : e.promise;
        }
        const entry = { at: now(), promise: next, ok: false };
        cache.set(days, entry);
        next.then(() => { entry.ok = true; }, () => { if (cache.get(days) === entry) cache.delete(days); });
        return next;
    }

    const router = express.Router();
    router.get('/api/v1/stats', async (req, res) => {
        try {
            const data = await collect(windowOf(req.query.days));
            res.set('Cache-Control', 'public, max-age=120').set('Access-Control-Allow-Origin', '*').json(data);
        } catch (err) { res.status(503).json({ error: 'stats are unavailable right now' }); }
    });
    router.get('/api/v1/stats/pageviews.csv', async (req, res) => {
        try {
            const data = await collect(windowOf(req.query.days));
            const lines = ['day,site,pageviews'];
            for (const s of data.sites) for (const d of s.daily || []) lines.push(`${d.day},${s.host},${d.n == null ? '' : d.n}`);
            res.set('Cache-Control', 'public, max-age=120').set('Access-Control-Allow-Origin', '*')
                .type('text/csv').set('Content-Disposition', `inline; filename="openvibe-pageviews-${data.window_days}d.csv"`).send(lines.join('\n') + '\n');
        } catch { res.status(503).type('text/plain').send('stats are unavailable right now\n'); }
    });
    router.get('/stats', async (req, res) => {
        const days = windowOf(req.query.days);
        let data = null;
        try { data = await collect(days); } catch { data = null; }
        const time = now();
        const ms = new Date(time).getTime();
        const elapsed = ms - Math.floor(ms / DAY) * DAY;
        // A cached HTML chart must also cross the 05:00 cutoff and midnight with its UTC day.
        const boundary = elapsed < CHART_PACE_START ? CHART_PACE_START : DAY;
        const maxAge = Number.isFinite(elapsed) ? Math.min(60, Math.max(0, Math.floor((boundary - elapsed) / 1000))) : 0;
        res.set('Cache-Control', 'public, max-age=' + maxAge).type('html')
            .send(render(data, days, { releaseId: release && release.release, now: time }));
    });
    return { router, collect, ttlMs: TTL_MS };
}

// ── Charts: server-drawn SVG; the UTC pace is only a view of the original series ──
function chartDays(points, time) {
    const ms = new Date(time).getTime();
    if (!Number.isFinite(ms)) return [];
    const today = Math.floor(ms / DAY) * DAY;
    const elapsed = ms - today;
    const byDay = new Map();
    for (const p of points || []) {
        if (!p || typeof p.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.day)) continue;
        const at = Date.parse(p.day + 'T00:00:00Z');
        const value = (typeof p.n === 'number' || (typeof p.n === 'string' && p.n.trim())) ? num(p.n) : null;
        if (!Number.isFinite(at) || dayOf(at) !== p.day || value == null || value < 0 || at > today) continue;
        const current = at === today;
        if (current && elapsed < CHART_PACE_START) continue;
        const plot = current ? value / (elapsed / DAY) : value;
        if (Number.isFinite(plot)) byDay.set(at, { day: p.day, at, value, plot, current });
    }
    return [...byDay.values()].sort((a, b) => a.at - b.at);
}
const todayPace = (p) => 'today so far ' + exact(p.value) + ', on pace for ' + exact(p.plot);
const coord = (n) => n.toFixed(2);

function sparkline(points, { w = 120, h = 32, now = Date.now() } = {}) {
    const days = chartDays(points, now);
    const today = days.find((p) => p.current);
    if (!today && !days.some((p) => p.value > 0)) return '<span class="os-spark os-spark--empty" aria-hidden="true"></span>';
    const max = Math.max(1, ...days.map((p) => p.plot));
    const first = days[0].at, span = days.at(-1).at - first;
    const x = (p) => coord(span ? 4 + (p.at - first) / span * (w - 8) : w / 2);
    const y = (p) => coord(h - 4 - (p.plot / max) * (h - 8));
    const xy = (p) => x(p) + ',' + y(p);
    const runs = [];
    let previous = null;
    for (const p of days) {
        if (p.current) break;
        if (!previous || p.at - previous.at !== DAY) runs.push([]);
        runs.at(-1).push(p);
        previous = p;
    }
    const solid = runs.map((run) => {
        if (run.length === 1) return '<circle class="os-spark-single" cx="' + x(run[0]) + '" cy="' + y(run[0]) + '" r="2"/>';
        const line = run.map(xy);
        return '<path class="os-spark-area" d="M' + x(run[0]) + ',' + h + ' L' + line.join(' L') + ' L' + x(run.at(-1)) + ',' + h + ' Z"/>'
            + '<polyline points="' + line.join(' ') + '"/>';
    }).join('');
    const label = today ? esc(todayPace(today)) : '';
    const dashed = today && previous?.at === today.at - DAY
        ? '<line x1="' + x(previous) + '" y1="' + y(previous) + '" x2="' + x(today) + '" y2="' + y(today) + '"/>' : '';
    const pace = today ? '<g class="os-spark-pace" data-day="' + today.day + '"><title>' + label + '</title>' + dashed
        + '<circle cx="' + x(today) + '" cy="' + y(today) + '" r="3.3"/></g>' : '';
    return '<svg class="os-spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none"'
        + (today ? ' role="img" aria-label="' + label + '"' : ' aria-hidden="true"') + '>' + solid + pace + '</svg>';
}

function bars(points, label, unit = '', { now = Date.now() } = {}) {
    const rows = (points || []).filter(Boolean);
    if (!rows.length) return '';
    const days = chartDays(rows, now);
    const today = days.find((p) => p.current);
    const actuals = rows.map((p) => ({ day: p.day, n: num(p.n) }));
    const total = actuals.reduce((sum, p) => sum + (p.n ?? 0), 0);
    const best = actuals.reduce((a, p) => p.n != null && (!a || p.n > a.n) ? p : a, null);
    const first = rows[0].day, last = rows.at(-1).day;
    const note = today ? todayPace(today) : '';
    const summary = label + ', ' + first + ' to ' + last + ': ' + exact(total) + ' in all'
        + (best ? ', the busiest day ' + best.day + ' with ' + exact(best.n) : '') + (note ? '; ' + note : '');
    // Keep the full raw table, including the part of today the graph can omit.
    const table = '<details class="os-table"><summary>Every day</summary><table><thead><tr><th>Day</th><th>' + esc(label)
        + '</th></tr></thead><tbody>' + rows.slice().reverse().map((p) => '<tr><td>' + esc(p.day) + '</td><td>' + exact(p.n) + '</td></tr>').join('')
        + '</tbody></table></details>';
    if (!days.length) return '<figure class="os-chart">' + table + '</figure>';
    const W = 720, H = 164, base = H - 2, max = Math.max(1, ...days.map((p) => p.plot));
    const plotFirst = days[0], plotLast = days.at(-1);
    const nDays = (plotLast.at - plotFirst.at) / DAY + 1;
    const step = W / nDays, bw = step - Math.min(nDays > 40 ? 1 : 2, step / 3);
    const height = (v) => v / max * (H - 10);
    const rects = days.map((p) => {
        const left = (p.at - plotFirst.at) / DAY * step + (step - bw) / 2;
        const box = (v) => ' x="' + coord(left) + '" y="' + coord(base - height(v)) + '" width="' + coord(bw)
            + '" height="' + coord(height(v)) + '" rx="' + coord(Math.min(3, bw / 2, height(v) / 2)) + '"';
        if (!p.current) return '<rect data-day="' + p.day + '"' + box(p.value) + '><title>' + p.day + ': ' + exact(p.value) + esc(unit) + '</title></rect>';
        const outline = p.plot > 0 ? '<rect class="os-bar-pace"' + box(p.plot) + '/>'
            : '<line class="os-bar-pace" x1="' + coord(left) + '" x2="' + coord(left + bw) + '" y1="' + base + '" y2="' + base + '"/>';
        return '<g class="os-bar-today" data-day="' + p.day + '"><title>' + esc(note) + '</title><rect class="os-bar-actual"'
            + box(p.value) + '/>' + outline + '</g>';
    }).join('');
    const axis = '<div class="os-axis"><span>' + plotFirst.day + '</span><span>'
        + (best ? 'busiest ' + esc(best.day) + ': ' + exact(best.n) : '') + '</span><span>' + plotLast.day + '</span></div>';
    return '<figure class="os-chart"><svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="img" aria-label="'
        + esc(summary) + '">' + rects + '</svg>' + axis + (note ? '<figcaption class="os-pace-note">' + esc(note) + '</figcaption>' : '') + table + '</figure>';
}

/** A site's mark, drawn on the server and styled by the inlined icon CSS: complete on the first paint, no spinning ring. */
// data-icon and data-ovi name it: the page's icon script re-draws every .ov-icon by its data-icon, and one without a
// name became the OpenVibe "V" on every site (the owner's /stats shot, 11-15).
const mark = (name, size, cls) => `<span class="ov-icon ${cls}" data-icon="${esc(name)}" data-ovi="${esc(name)}" data-fx="none" style="--ovi-size:${size}px">${icons.svg(name, size)}</span>`;
// A change of 1,000 % or more reads as a multiple ("▲ 109×", not "▲ 10773%": the owner's shot of /stats, 11-15).
const pillWords = (pct) => (pct >= 1000 ? `${Math.round(pct / 100 + 1)}×` : `${Math.abs(pct)}%`);
const pill = (pct, days) => (pct == null ? '' : `<span class="os-pill ${pct > 0 ? 'is-up' : pct < 0 ? 'is-down' : 'is-flat'}" title="${pct >= 1000 ? `${Math.round(pct / 100 + 1)} times the ${days} days before` : `Against the ${days} days before`}">${pct > 0 ? '▲' : pct < 0 ? '▼' : '–'} ${pillWords(pct)}</span>`);
const pagePill = (pct, before, current, gap, days) => gap ? '' : pct == null && current != null && before != null && before < 100
    ? '<span class="os-pill is-flat" title="The previous period had fewer than 100 page views">new</span>' : pill(pct, days);
const tile = (label, value, sub, extra = '') => `<div class="os-tile"><span class="os-tile-l">${esc(label)}</span><b class="os-tile-v">${value}</b>${sub ? `<span class="os-tile-s">${sub}</span>` : ''}${extra}</div>`;

function render(data, days, { releaseId, now = Date.now() } = {}) {
    const d = data || { totals: {}, sites: [] };
    const T = d.totals || {};
    const tabs = WINDOWS.filter((w) => PAGE_WINDOWS.includes(w) || w === days)
        .map((w) => `<a href="/stats${w === 30 ? '' : `?days=${w}`}"${w === days ? ' aria-current="page"' : ''}>${w === 1 ? 'Today' : `${w} days`}</a>`).join('');
    const siteRows = (d.sites || []).map((s) => {
        const t = s.traffic_24h;
        return `<li class="os-site">
<a class="os-site-head" href="${esc(s.url)}">${mark(s.icon, 34, 'os-site-icon')}<span class="os-site-name"><b><span class="os-pre">OpenVibe.</span>${esc(s.short || s.name)}</b><small>${esc(s.host)}</small></span></a>
<div class="os-site-main"><span class="os-site-n">${fmt(s.pageviews)}</span><span class="os-site-l">page views</span>${pagePill(s.change_pct, s.pageviews_prev, s.pageviews, d.pageviews_gap, days)}</div>
${s.daily ? sparkline(s.pageviews == null ? null : s.daily, { now }) : `<span class="os-site-own">${s.id === 'live' && s.pageviews != null ? 'counts its own visits' : 'no page counts in this window'}</span>`}
<dl class="os-site-meta">${s.unique_visitors != null ? `<div><dt>Visitors</dt><dd>${fmt(s.unique_visitors)}</dd></div>` : ''}${t ? `<div><dt>Requests, 24 h</dt><dd>${fmt(t.requests)}</dd></div><div><dt>Fast (p95)</dt><dd>${t.p95_ms != null ? `${exact(t.p95_ms)} ms` : '—'}</dd></div><div><dt>Errors</dt><dd>${t.requests ? `${((t.server_errors / t.requests) * 100).toFixed(t.server_errors && t.server_errors / t.requests < 0.001 ? 2 : 1)}%` : '—'}</dd></div>` : ''}</dl>
</li>`;
    }).join('');
    const L = d.live;
    // Live is in the totals without bars only when its own analytics stands in for a window the counter did not cover.
    const liveOwn = (d.sites || []).some((s) => s.id === 'live' && !s.daily && s.pageviews != null);
    const liveTiles = L ? [
        ['Live now', fmt(L.live_now)], ['Watching', fmt(L.watching)], ['Streamers', fmt(L.streamers)], ['Streams', fmt(L.streams)],
        ['Chatted, 7 days', fmt(L.chatted_7d)], ['Messages', fmt(L.messages)], ['Visitors', fmt(L.visitors)], ['Hours watched', fmt(L.hours_watched)],
        ['Recordings', fmt(L.vods)], ['Clips', fmt(L.clips)], ['Hours archived', fmt(L.hours_archived)], ['AI moments', fmt(L.ai_moments)],
    ].map(([l, v]) => `<div class="os-mini"><b>${v}</b><span>${esc(l)}</span></div>`).join('') : '';
    const C = d.coins;
    const A = d.accounts;
    const busy = (d.busiest_pages_24h || []).map((r) => `<tr><td><code>${esc(r.route)}</code></td><td>${esc(r.service)}</td><td>${exact(r.requests)}</td></tr>`).join('');
    const title = 'Open stats: every OpenVibe site\'s numbers';
    const desc = `Page views, people, streams, OpenCoins and traffic for every OpenVibe site over the last ${days} days, public and free to reuse as JSON or CSV.`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · OpenVibe.Network</title>
<meta name="description" content="${esc(desc)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="https://openvibe.network/stats${days === 30 ? '' : `?days=${days}`}">
<link rel="alternate" type="application/json" href="/api/v1/stats?days=${days}" title="These numbers as JSON">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:type" content="website"><meta property="og:image" content="${esc(shareCard)}"><meta property="og:image:alt" content="OpenVibe.Network: one account for every OpenVibe site">
${require('../boost').meta(releaseId)}
${require('openvibe-shared/app-icon').headTags({ site: 'network', iconBase: '/assets' })}
<meta name="color-scheme" content="dark light">
<script src="/shared/theme-loader.js" defer></script>
<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Dataset', name: 'Every OpenVibe site\'s numbers', description: desc, url: 'https://openvibe.network/stats', isAccessibleForFree: true, creator: { '@type': 'Organization', '@id': 'https://openvibe.network/#org', name: 'OpenVibe' }, distribution: [{ '@type': 'DataDownload', encodingFormat: 'application/json', contentUrl: 'https://openvibe.network/api/v1/stats' }, { '@type': 'DataDownload', encodingFormat: 'text/csv', contentUrl: 'https://openvibe.network/api/v1/stats/pageviews.csv' }] }).replace(/</g, '\\u003c')}</script>
<style>
*,*::before,*::after{box-sizing:border-box}
:root{--bg-primary:#0a0f1c;--bg-secondary:#101828;--bg-card:#0f1729;--border:#1f2d47;--accent:#3b82f6;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3;--up:#22c55e;--down:#f87171}
html,body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
a{color:var(--accent)}
${icons.CSS}
${CSS}
</style>
</head>
<body>
<div id="navbar-mount"></div>
${require('openvibe-shared/frame').noscriptNav({ name: 'OpenVibe.Network', links: [{ label: 'Open stats', href: '/stats' }, { label: 'Status', href: '/status' }] })}
<main class="os" id="main">
<header class="os-head">
<p class="os-kicker">Open stats</p>
<h1>Every OpenVibe site's numbers</h1>
<p class="os-lede">Public for everyone: page views, people, streams, OpenCoins and how fast each service answers. Counts only, never about a person. Updated every five minutes${d.generated_at ? ` · <time datetime="${esc(d.generated_at)}" data-ov-time="day">${esc(d.generated_at.slice(0, 16).replace('T', ' '))} UTC</time>` : ''}.</p>
<nav class="os-tabs" aria-label="Time range">${tabs}</nav>
<p class="os-data"><a href="/api/v1/stats?days=${days}">JSON</a> · <a href="/api/v1/stats/pageviews.csv?days=${days}">CSV</a> · <a href="/status">Service status</a></p>
</header>
${data ? '' : '<p class="os-lede">The numbers are being gathered. Try again in a minute.</p>'}
<section class="os-tiles" aria-label="Across the network">
${tile(`Page views, ${days} days`, fmt(T.pageviews), pagePill(T.change_pct, T.pageviews_prev, T.pageviews, d.pageviews_gap, days), sparkline(d.pageviews_daily, { w: 160, h: 36, now }))}
${tile('Accounts', fmt(T.accounts), A ? `+${exact(A.new)} in ${days} days ${pill(change(A.new, A.prev), days)}` : '')}
${L ? tile('Live right now', fmt(L.live_now), `${fmt(L.watching)} watching`) : ''}
${C ? tile('OpenCoins earned', fmt(C.earned), `+${fmt(C.earned_window)} in ${days} days ${pill(change(C.earned_window, C.earned_prev), days)}`) : ''}
${T.services ? tile('Services up', `${exact(T.services.up)}<small> of ${exact(T.services.checked)}</small>`, '<a href="/status">Status</a>') : ''}
${T.requests_24h != null ? tile('Requests, 24 h', fmt(T.requests_24h), `${exact(T.sites_open)} sites`) : ''}
</section>
${d.pageviews_daily ? `<section class="os-sec" aria-labelledby="h-pv"><h2 id="h-pv">Page views a day</h2><p class="os-fine">Every site, from the shared navbar's counter or the new rollups. A page-view count of one to four is hidden. ${liveOwn ? 'OpenVibe.Live counts its own visits and is in the totals above, not in these bars.' : 'Sites without page counts are absent from both the total and chart.'}</p>${bars(d.pageviews_daily, 'Page views', '', { now })}</section>` : ''}
<section class="os-sec" aria-labelledby="h-sites"><h2 id="h-sites">Every site</h2><p class="os-fine">Most visited first, over the last ${days} days. Requests, speed (95% of answers were at least this fast) and server errors are over the last 24 hours.</p>
<ul class="os-sites">${siteRows}</ul></section>
${L ? `<section class="os-sec" aria-labelledby="h-live"><h2 id="h-live">${mark('live', 28, 'os-h-icon')}OpenVibe.Live</h2><div class="os-minis">${liveTiles}</div><p class="os-fine"><a href="https://openvibe.live/">openvibe.live</a> has these over time on its home page: tap any number there.</p></section>` : ''}
${A ? `<section class="os-sec" aria-labelledby="h-acc"><h2 id="h-acc">New accounts a day</h2>${bars(A.daily, 'New accounts', '', { now })}</section>` : ''}
${C ? `<section class="os-sec" aria-labelledby="h-coins"><h2 id="h-coins">OpenCoins</h2><p class="os-fine">The coin people earn across every OpenVibe site, for watching, chatting and using the tools.</p><div class="os-minis">${[['Earned', fmt(C.earned)], ['Spent', fmt(C.spent)], ['Wallets holding coins', fmt(C.holders)], ['Transactions', fmt(C.transactions)]].map(([l, v]) => `<div class="os-mini"><b>${v}</b><span>${esc(l)}</span></div>`).join('')}</div>${bars(C.daily, 'OpenCoins earned', '', { now })}</section>` : ''}
${busy ? `<section class="os-sec" aria-labelledby="h-busy"><h2 id="h-busy">Busiest routes, 24 hours</h2><p class="os-fine">Pages and API routes, by their template (never a real address), with plumbing left out.</p><div class="os-scroll"><table class="os-busy"><thead><tr><th>Route</th><th>Service</th><th>Requests</th></tr></thead><tbody>${busy}</tbody></table></div></section>` : ''}
<section class="os-sec os-how" aria-labelledby="h-how"><h2 id="h-how">How these are counted</h2><p class="os-fine">${esc(d.note || '')} Accounts leave out guests and banned accounts. Nothing here names or follows anyone. Dashed marks estimate today's total from the count so far in the UTC day, shown from 05:00 UTC. Tables and downloads always give actual counts. Reuse anything: <a href="/api/v1/stats?days=${days}"><code>/api/v1/stats</code></a> answers the same numbers as JSON, open to every site and agent.</p></section>
</main>
${require('openvibe-shared/footer').ssr({ service: 'network', variant: 'compact' })}
<script src="/shared/navbar.js" defer></script>
<script src="/js/account-safety.js" defer></script>
${require('../boost').SCRIPT}
<script>document.addEventListener('DOMContentLoaded',function(){try{if(window.OpenVibeNavbar)OpenVibeNavbar.init({service:'network',apiBase:location.origin,links:${JSON.stringify(pageLinks.NETWORK)}});}catch(e){}});</script>
</body>
</html>`;
}

const CSS = `
.os{max-width:1180px;margin:0 auto;padding:28px 20px 56px}
.os-head{margin-bottom:22px}
.os-kicker{margin:0 0 6px;font-size:.78rem;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:var(--accent)}
.os h1{margin:0 0 8px;font-size:clamp(1.6rem,4vw,2.3rem);letter-spacing:-.02em}
.os-lede{margin:0 0 14px;max-width:760px;color:var(--text-secondary);line-height:1.55}
.os-tabs{display:inline-flex;gap:4px;padding:4px;border-radius:999px;background:var(--bg-secondary);border:1px solid var(--border)}
.os-tabs a{padding:7px 14px;border-radius:999px;color:var(--text-secondary);text-decoration:none;font-size:.86rem;font-weight:700}
.os-tabs a[aria-current]{background:var(--accent-strong,var(--accent));color:var(--on-accent-strong,#fff)}
.os-data{margin:12px 0 0;font-size:.84rem;color:var(--text-muted)}
.os-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:22px 0 8px}
@media (min-width:601px) and (max-width:1100px){.os-tiles{grid-template-columns:repeat(3,minmax(0,1fr))}}
.os-tile{position:relative;display:flex;flex-direction:column;gap:4px;padding:16px 16px 14px;border-radius:16px;background:linear-gradient(160deg,color-mix(in srgb,var(--accent) 10%,transparent),transparent 70%),var(--bg-card);border:1px solid var(--border);min-height:112px}
.os-tile-l{font-size:.76rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--text-muted)}
.os-tile-v{font-size:1.9rem;font-weight:850;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.os-tile-v small{font-size:.9rem;color:var(--text-muted);font-weight:700}
.os-tile-s{font-size:.82rem;color:var(--text-secondary);display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.os-tile .os-spark{position:absolute;right:12px;bottom:12px;width:44%;height:34px;opacity:.9}
.os-pill{display:inline-flex;align-items:center;gap:3px;padding:1px 8px;border-radius:999px;font-size:.74rem;font-weight:800;white-space:nowrap}
.os-pill.is-up{color:var(--success-text,var(--up));background:color-mix(in srgb,var(--up) 14%,transparent)}
.os-pill.is-down{color:var(--error-text,var(--down));background:color-mix(in srgb,var(--down) 14%,transparent)}
.os-pill.is-flat{color:var(--text-muted);background:color-mix(in srgb,var(--text-muted) 14%,transparent)}
.os-spark{display:block;width:100%;height:32px;color:var(--accent);overflow:visible}
.os-spark polyline{fill:none;stroke:currentColor;stroke-width:2;vector-effect:non-scaling-stroke;stroke-linejoin:round}
.os-spark-area{fill:currentColor;opacity:.14}
.os-spark-single{fill:currentColor}
.os-spark-pace line,.os-spark-pace circle{stroke:currentColor;stroke-width:2;vector-effect:non-scaling-stroke}
.os-spark-pace line{stroke-dasharray:4 3}
.os-spark-pace circle{fill:var(--bg-card)}
.os-spark--empty{display:block;height:32px;border-bottom:1px dashed var(--border)}
.os-sec{margin-top:34px}
.os-sec h2{display:flex;align-items:center;gap:10px;margin:0 0 6px;font-size:1.25rem}
.os-h-icon{display:inline-flex}
.os-fine{margin:0 0 14px;font-size:.86rem;color:var(--text-muted);line-height:1.5;max-width:820px}
.os-sites{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:12px}
.os-site{display:flex;flex-direction:column;gap:10px;padding:14px;border-radius:16px;background:var(--bg-card);border:1px solid var(--border)}
.os-site-head{display:flex;align-items:center;gap:10px;color:inherit;text-decoration:none;min-width:0}
.os-site-head:hover b{text-decoration:underline}
.os-site-icon{flex:none;display:inline-flex}
.os-site-name{display:flex;flex-direction:column;min-width:0}
.os-site-name b{font-size:.98rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.os-site-name small{font-size:.78rem;color:var(--text-muted)}
.os-site-main{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.os-site-n{font-size:1.45rem;font-weight:850;font-variant-numeric:tabular-nums}
.os-site-l{font-size:.8rem;color:var(--text-muted)}
.os-site-own{font-size:.78rem;color:var(--text-muted);height:32px;display:flex;align-items:center}
.os-site-meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(58px,1fr));gap:8px;margin:0;padding-top:10px;border-top:1px solid var(--border)}
.os-site-meta div{min-width:0}
.os-site-meta dt{font-size:.75rem;color:var(--text-muted);white-space:normal}
.os-site-meta dd{margin:2px 0 0;font-size:.88rem;font-weight:700;font-variant-numeric:tabular-nums}
.os-minis{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px;margin-bottom:14px}
.os-mini{display:flex;flex-direction:column;gap:2px;padding:12px 14px;border-radius:14px;background:var(--bg-card);border:1px solid var(--border)}
.os-mini b{font-size:1.25rem;font-variant-numeric:tabular-nums}
.os-mini span{font-size:.78rem;color:var(--text-muted)}
.os-chart{margin:0;padding:14px;border-radius:16px;background:var(--bg-card);border:1px solid var(--border)}
.os-chart svg{display:block;width:100%;height:clamp(110px,22vw,170px)}
.os-axis{display:flex;justify-content:space-between;gap:10px;margin-top:6px;font-size:.74rem;color:var(--text-muted);font-variant-numeric:tabular-nums}
.os-axis span:nth-child(2){text-align:center}
.os-chart rect{fill:var(--accent)}
.os-chart rect:hover{fill:color-mix(in srgb,var(--accent) 70%,#fff)}
.os-chart .os-bar-pace,.os-chart .os-bar-pace:hover{fill:none;stroke:var(--accent);stroke-width:1.5;stroke-dasharray:4 3;vector-effect:non-scaling-stroke}
.os-pace-note{margin-top:6px;color:var(--text-secondary);font-size:.82rem;font-variant-numeric:tabular-nums}
.os-table{margin-top:8px;font-size:.84rem}
.os-table summary{cursor:pointer;color:var(--text-secondary)}
.os-table table,.os-busy{width:100%;border-collapse:collapse;margin-top:8px;font-variant-numeric:tabular-nums}
.os-table td,.os-table th,.os-busy td,.os-busy th{padding:6px 10px;border-bottom:1px solid var(--border);text-align:left}
.os-table td:last-child,.os-busy td:last-child,.os-busy th:last-child{text-align:right}
.os-scroll{overflow-x:auto;border-radius:14px;border:1px solid var(--border);background:var(--bg-card)}
.os-busy code{font-size:.82rem;overflow-wrap:anywhere}
.os-busy th{font-size:.76rem;color:var(--text-muted);text-transform:uppercase;letter-spacing:.04em}
.os-how{padding-top:6px;border-top:1px solid var(--border)}
@media (max-width:600px){.os{padding:20px 16px 44px}.os-tiles{grid-template-columns:repeat(2,minmax(0,1fr))}.os-tile{min-height:104px;padding:14px 12px 12px}.os-tile-v{font-size:1.5rem}.os-tile .os-spark{position:static;width:100%;margin-top:4px}
/* Phones: two sites to a row, each its views, change, line and two facts (37 full cards made a 10,000 px page). */
.os-sites{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.os-pre{display:none}.os-site{padding:10px;gap:6px;border-radius:14px}.os-site-name small,.os-site-l{display:none}.os-site-name b{font-size:.86rem}.os-site-n{font-size:1.15rem}.os-site-meta{grid-template-columns:1fr 1fr;padding-top:6px}.os-site-meta dt{font-size:.75rem}.os-site-meta dd{font-size:.8rem}.os-site-own{height:26px;font-size:.7rem}.os-site .os-spark{height:26px}.os-axis span:nth-child(2){display:none}}
`;

module.exports = { createOpenStats, render, sparkline, bars, windowOf, pill };
