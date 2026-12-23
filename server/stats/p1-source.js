'use strict';
/**
 * The /stats page's new source: the P1 rollups, counted the same way for every site
 * (plan-analytics-1219.md, P1: "/stats counts every site the same way from it (Live included), with the old
 * sources as a fallback"; module 3 of the same plan).
 *
 * What it reads: the published daily rollups of the P1 store (analytics_p1_rollups, hour = -1), the people's rows
 * only (bots are counted apart), and the page views among them (a page request that answered 2xx or 304). A host
 * that is not an OpenVibe site is left out; a site's own host and its subdomains are one site.
 *
 * Only the exact hostnames the deployment approved for the P1 store are read: approving one subdomain does not
 * publish other hosts of the same site. Each host's count is suppressed by the same rule the public summary uses
 * before hosts are grouped into a site, so the grouped page cannot reveal a host count the summary hides.
 *
 * What it answers: per site, the page views of the window and of the window before it, and one point per day.
 * The counts are visible host sums; hidden host days are carried as hidden (covered, no number); an absent day is
 * uncovered by this source and the caller fills it from the old source or leaves it unknown.
 */
const { siteForHost } = require('../frame/sites');

const DAY = 86400000;
const publish = (n) => (n === 0 || n >= 5 ? n : null);

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayOfRow = (v) => (v instanceof Date ? dayOf(v.getTime()) : String(v).slice(0, 10));

function createP1Source({ db, now = () => Date.now(), scope = null }) {
    const all = async (sql, ...p) => { try { return await db.prepare(sql).all(...p); } catch { return null; } };
    // The exact hostnames this deployment approved for the P1 store. Nothing configured, nothing counted.
    const approved = new Set([...(scope || [])].map((host) => String(host || '').toLowerCase()).filter(Boolean));

    /** The window's days, oldest first, and the days of the window before it. */
    function windows(days, at) {
        const t = at == null ? now() : at;
        const cur = [];
        for (let i = days - 1; i >= 0; i--) cur.push(dayOf(t - i * DAY));
        const prev = [];
        for (let i = 2 * days - 1; i >= days; i--) prev.push(dayOf(t - i * DAY));
        return { cur, prev };
    }

    function sum(map) {
        let total = 0;
        for (const n of map.values()) total += n;
        return total;
    }

    function finish(cells) {
        const map = new Map();
        const hidden = new Set();
        const covered = new Set();
        for (const [day, cell] of cells) {
            covered.add(day);
            if (cell.shown && !(cell.hidden && cell.sum === 0)) map.set(day, cell.sum);
            else hidden.add(day);
        }
        return { map, hidden, covered };
    }

    /**
     * The page views per site, or null when the P1 store is not here or has nothing for the window (the caller
     * then keeps the old source). Only the exact approved hostnames are read and suppressed per host first.
     */
    async function pageviews(days, at) {
        const { cur, prev } = windows(days, at);
        const curSet = new Set(cur);
        // Only the window: a row dated later is not this window's business, and it may not claim the window before.
        const rows = await all(`SELECT day, site, page_views::bigint AS n FROM analytics_p1_rollups
            WHERE day BETWEEN ?::date AND ?::date AND hour = -1 AND NOT bot ORDER BY day, site`, prev[0], cur[cur.length - 1]);
        if (!rows || !rows.length) return null;         // no P1 store here, or nothing in the window
        const raw = new Map();                          // site id -> { cur/day -> cell, prev/day -> cell }
        for (const r of rows) {
            const host = String(r.site || '').toLowerCase();
            if (!approved.has(host)) continue;          // exact hostname approval, not its site id
            const site = siteForHost(host);
            if (!site) continue;                        // not one of our sites
            const day = dayOfRow(r.day);
            const n = publish(Number(r.n) || 0);
            let e = raw.get(site.id);
            if (!e) { e = { cur: new Map(), prev: new Map() }; raw.set(site.id, e); }
            const target = curSet.has(day) ? e.cur : e.prev;
            let cell = target.get(day);
            if (!cell) { cell = { sum: 0, shown: false, hidden: false }; target.set(day, cell); }
            if (n == null) cell.hidden = true;
            else { cell.shown = true; cell.sum += n; }
        }
        const out = new Map();
        for (const [id, e] of raw) {
            const now = finish(e.cur);
            const before = finish(e.prev);
            if (!now.covered.size && !before.covered.size) continue;
            out.set(id, {
                total: now.map.size ? sum(now.map) : null,
                prev: before.map.size ? sum(before.map) : null,
                daily: now.map,
                prevDaily: before.map,
                hiddenNow: now.hidden,
                hiddenBefore: before.hidden,
                coveredNow: now.covered,
                coveredBefore: before.covered,
            });
        }
        if (!out.size) return null;                     // rows, but not one of the approved hosts or sites
        return out;
    }

    return { pageviews };
}

module.exports = { createP1Source };
