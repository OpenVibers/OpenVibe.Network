'use strict';
// Crawl files for the public front door, mounted before express.static.
const cache = require('openvibe-shared/cache-policy');
const express = require('express');
const fs = require('fs');
const path = require('path');
const seo = require('openvibe-shared/seo');
const { LISTED } = require('../frame/sites');

const HOST = 'https://openvibe.network';
// This is read once at boot if there is no release manifest.
const FALLBACK_LASTMOD = fs.statSync(path.join(__dirname, '../home/render.js')).mtime.toISOString();

// Public HTML routes; sign-in, account and admin pages are omitted, and so is /status: a live page that changes every
// poll and says noindex, nofollow (status/routes.js), so listing it only spent crawl on a page engines skip.
const PAGES = [
    { path: '/', changefreq: 'daily', priority: 1.0 },
    { path: '/updates', changefreq: 'daily', priority: 0.8 },
    { path: '/stats', changefreq: 'daily', priority: 0.7 },
    { path: '/ai', changefreq: 'daily', priority: 0.6 },
    { path: '/sites', changefreq: 'weekly', priority: 0.8 },
    { path: '/agents', changefreq: 'weekly', priority: 0.9 },
    // The term registry as an indexable page (plan-link-graph-1218 piece 7; the page itself is #1525).
    { path: '/glossary', changefreq: 'weekly', priority: 0.6 },
    // 12-15 (the owner: "anything not offered to search engines is offered"): indexed and linked from the home, in no sitemap.
    { path: '/how-it-works', changefreq: 'monthly', priority: 0.7 },
    { path: '/bot', changefreq: 'monthly', priority: 0.4 },
    { path: '/terms', changefreq: 'yearly', priority: 0.3 },
    { path: '/privacy', changefreq: 'yearly', priority: 0.3 },
    { path: '/dmca', changefreq: 'yearly', priority: 0.2 },
];

function robotsTxt() {
    return seo.robotsTxt({ sitemaps: [`${HOST}/sitemap.xml`] }) + `# Agent manifest: ${HOST}/.well-known/agent.json\n`;
}

// Verified leaf sitemap URLs for sites whose own /sitemap.xml is a sitemap index. This is a dated snapshot
// (LEAF_SITEMAPS_VERIFIED): a growing site such as Wiki emits more pages-N.xml shards over time, so refresh this
// list when a site adds shards. A sitemap index may only point at leaf sitemaps, never another index.
const LEAF_SITEMAPS_VERIFIED = '2026-12-17';
const LEAF_SITEMAPS = {
    'openvibe.blog': ['/sitemaps/posts.xml', '/sitemaps/blogs.xml'],
    'openvibe.coupons': ['/sitemaps/pages.xml', '/sitemaps/merchants.xml', '/sitemaps/coupons.xml'],
    'openvibe.deals': ['/sitemap-pages.xml', '/sitemap-0.xml'],
    'openvibe.news': ['/sitemaps/pages.xml', '/sitemaps/stories.xml', '/sitemaps/topics.xml', '/sitemaps/briefs.xml'],
    'openvibe.reviews': ['/sitemaps/pages.xml', '/sitemaps/entities-1.xml'],
    'openvibe.trade': ['/sitemaps/pages.xml', '/sitemaps/instruments.xml', '/sitemaps/people.xml', '/sitemaps/games.xml'],
    'openvibe.wiki': ['/sitemaps/spaces.xml', '/sitemaps/pages-1.xml'],
};
/** A host's leaf sitemap URLs: the verified children when /sitemap.xml is an index, else /sitemap.xml itself. */
function leafSitemapUrls(host) {
    return (LEAF_SITEMAPS[host] || ['/sitemap.xml']).map((path) => `https://${host}${path}`);
}

/** The network's own verified leaf sitemaps: pages plus each existing profile shard (never its own /sitemap.xml,
 *  which becomes a sitemap index when profiles span multiple shards). */
async function networkLeafSitemaps(db) {
    const maps = [{ loc: `${HOST}/sitemap-pages.xml` }];
    if (db) {
        const parts = await profileShards(db);
        for (const row of parts) maps.push({ loc: `${HOST}/sitemap-people-${row.part}.xml` });
    }
    return maps;
}

// This is a cross-site sitemap directory for crawlers and agents, not a Google sitemap submission: Google
// index rules require each sitemap index to stay within one site, so each site's own sitemap is submitted
// under its verified Search Console property (its own robots.txt names it). Keep this out of robots.txt.
/** The hosts the cross-site directory lists: every open site. scripts/indexing-inventory.js audits the same list. */
const directoryHosts = (list = LISTED) => list.filter((site) => site.status === 'open').map((site) => site.host);
async function sitemapIndexXml({ db = null } = {}) {
    const maps = [];
    for (const host of directoryHosts()) {
        if (host === 'openvibe.network') maps.push(...await networkLeafSitemaps(db));
        else for (const loc of leafSitemapUrls(host)) maps.push({ loc });
    }
    return seo.sitemapIndexXml(maps);
}

// Route order is by immutable id, never by name. A rename cannot move later profiles between shards.
const SHARD_SIZE = 40_000;
const PUBLIC_PROFILE = `COALESCE(is_banned, 0) = 0 AND COALESCE(is_anon, 0) = 0 AND COALESCE(is_test, 0) = 0
    AND profile_public = 1 AND merged_into IS NULL AND deleted_at IS NULL
    AND (btrim(COALESCE(public_page_bio, '')) <> '' OR jsonb_array_length(CASE
        WHEN jsonb_typeof(public_page_links) = 'array' THEN public_page_links ELSE '[]'::jsonb END) > 0)`;
function profileUrls(profiles) {
    return profiles.map((username) => ({ loc: `${HOST}/@${encodeURIComponent(username.toLowerCase())}`, changefreq: 'weekly', priority: 0.5 }));
}
function sitemapXml({ release = null, profiles = [] } = {}) {
    const lastmod = release?.full()?.released_at || FALLBACK_LASTMOD;
    const day = String(lastmod).slice(0, 10);
    return seo.sitemapXml([
        ...PAGES.map((page) => ({ loc: `${HOST}${page.path}`, lastmod: day, changefreq: page.changefreq, priority: page.priority })),
        // A site release date is not an account's modification time. Omit an inaccurate lastmod.
        ...profileUrls(profiles),
    ]);
}

async function profileShards(db) {
    // One partial-index seek per non-empty range instead of a full scan, GROUP BY or OFFSET.
    return await db.prepare(`WITH RECURSIVE shards(part) AS (
        (SELECT id / ${SHARD_SIZE} FROM users WHERE ${PUBLIC_PROFILE} ORDER BY id LIMIT 1)
        UNION ALL
        SELECT more.part FROM shards s CROSS JOIN LATERAL (
            SELECT id / ${SHARD_SIZE} AS part FROM users WHERE ${PUBLIC_PROFILE}
            AND id >= (s.part + 1) * ${SHARD_SIZE} ORDER BY id LIMIT 1
        ) more
    ) SELECT part FROM shards LIMIT 50000`).all();
}

function createSeoRoutes({ release = null, db = null } = {}) {
    const r = express.Router();
    const robots = robotsTxt();
    r.get('/robots.txt', (_req, res) => {
        res.set('Content-Type', 'text/plain; charset=utf-8').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(robots);
    });
    const xml = (res, body) => res.type('application/xml').set('Cache-Control', 'no-store').send(body);
    const pages = sitemapXml({ release });
    r.get('/sitemap-pages.xml', (_req, res) => xml(res, pages));
    r.get('/sitemap-index.xml', async (_req, res, next) => {
        try { return xml(res, await sitemapIndexXml({ db })); } catch (err) { next(err); }
    });
    async function shard(part) {
        const first = part * SHARD_SIZE;
        const rows = await db.prepare(`SELECT username FROM users WHERE ${PUBLIC_PROFILE}
            AND id >= ? AND id < ? ORDER BY id LIMIT ${SHARD_SIZE}`).all(first, first + SHARD_SIZE);
        return rows.map(row => row.username);
    }
    r.get('/sitemap-people-:part.xml', async (req, res, next) => {
        try {
            if (!db || !/^(0|[1-9][0-9]{0,9})$/.test(req.params.part)) return next();
            return xml(res, seo.sitemapXml(profileUrls(await shard(Number(req.params.part)))));
        } catch (err) { next(err); }
    });
    r.get('/sitemap.xml', async (_req, res, next) => {
        try {
            if (!db) return xml(res, pages);
            const parts = await profileShards(db);
            if (!parts.length) return xml(res, pages);
            if (parts.length === 1) return xml(res, sitemapXml({ release, profiles: await shard(Number(parts[0].part)) }));
            if (parts.length === 50000) throw new Error('Profile sitemap needs an additional index');
            return xml(res, seo.sitemapIndexXml([
                { loc: HOST + '/sitemap-pages.xml' },
                ...parts.map(row => ({ loc: `${HOST}/sitemap-people-${row.part}.xml` })),
            ]));
        } catch (err) { next(err); }
    });
    return r;
}

module.exports = { createSeoRoutes, robotsTxt, sitemapXml, sitemapIndexXml, directoryHosts, leafSitemapUrls, LEAF_SITEMAPS, LEAF_SITEMAPS_VERIFIED, PAGES, HOST };
