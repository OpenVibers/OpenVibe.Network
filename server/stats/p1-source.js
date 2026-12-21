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
 * What it answers: per site, the page views of the window and of the window before it, and one point per day.
 * The counts are as they are: this is the reader, and it never decides what may be published. The page is the
 * publisher, and it hides the small ones - one rule for every source, so the page never shows a hidden count
 * beside a published one.
 *
 * A site the P1 store does not count in a window has no number for it: null, never a zero. The store says
 * which days it counted and the caller fills the other days from the old source, so a day the store only just
 * started counting never erases the history before it.
 *
 * The fallback is not here. When the P1 store is not on this deployment, or has nothing for the window, this
 * answers null and the caller keeps the old source for what P1 does not cover.
 */
const { siteForHost } = require('../frame/sites');

const DAY = 86400000;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayOfRow = (v) => (v instanceof Date ? dayOf(v.getTime()) : String(v).slice(0, 10));

function createP1Source({ db, now = () => Date.now(), scope = null }) {
    const all = async (sql, ...p) => { try { return await db.prepare(sql).all(...p); } catch { return null; } };
    // The sites this deployment approved for the P1 store: a rollup for a site outside the scope is not this
    // page's business, whatever the site catalog says. Nothing configured, nothing counted.
    const approved = new Set();
    for (const host of scope || []) {
        const site = siteForHost(String(host));
        if (site) approved.add(site.id);
    }

    /** The window's days, oldest first, and the days of the window before it. */
    function windows(days, at) {
        const t = at == null ? now() : at;
        const cur = [];
        for (let i = days - 1; i >= 0; i--) cur.push(dayOf(t - i * DAY));
        const prev = [];
        for (let i = 2 * days - 1; i >= days; i--) prev.push(dayOf(t - i * DAY));
        return { cur, prev };
    }

    /**
     * The page views per site, or null when the P1 store is not here or has nothing for the window (the caller
     * then keeps the old source). Only the sites the P1 store counts now are in the answer.
     */
    async function pageviews(days, at) {
        const { cur, prev } = windows(days, at);
        const curSet = new Set(cur);
        // Only the window: a row dated later is not this window's business, and it may not claim the window before.
        const rows = await all(`SELECT day, site, page_views::bigint AS n FROM analytics_p1_rollups
            WHERE day BETWEEN ?::date AND ?::date AND hour = -1 AND NOT bot ORDER BY day, site`, prev[0], cur[cur.length - 1]);
        if (!rows || !rows.length) return null;         // no P1 store here, or nothing in the window
        const raw = new Map();                          // site id -> { cur: Map<day, n>, prev: Map<day, n> }
        for (const r of rows) {
            const site = siteForHost(r.site);
            if (!site) continue;                        // not one of our sites
            if (!approved.has(site.id)) continue;      // not one of the sites this deployment approved
            const day = dayOfRow(r.day);
            const n = Number(r.n) || 0;
            let e = raw.get(site.id);
            if (!e) { e = { cur: new Map(), prev: new Map() }; raw.set(site.id, e); }
            if (curSet.has(day)) e.cur.set(day, (e.cur.get(day) || 0) + n);
            else e.prev.set(day, (e.prev.get(day) || 0) + n);
        }
        const sum = (m) => [...m.values()].reduce((a, n) => a + n, 0);
        const out = new Map();
        for (const [id, e] of raw) {
            // The windows are independent: a site the store counted only in the window before still has that
            // window's number - the store does not un-count it because it has no row for the days now.
            if (!e.cur.size && !e.prev.size) continue;
            // The days the store counted, and only those: a day it has no row for is the old source's to answer.
            out.set(id, {
                total: e.cur.size ? sum(e.cur) : null,
                prev: e.prev.size ? sum(e.prev) : null,
                daily: e.cur,
                prevDaily: e.prev,
            });
        }
        if (!out.size) return null;                     // rows, but not one of them a site we count now
        return out;
    }

    return { pageviews };
}

module.exports = { createP1Source };
