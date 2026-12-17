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
    { path: '/sites', changefreq: 'weekly', priority: 0.8 },
    // 12-15 (the owner: "anything not offered to search engines is offered"): indexed and linked from the home, in no sitemap.
    { path: '/how-it-works', changefreq: 'monthly', priority: 0.7 },
    { path: '/bot', changefreq: 'monthly', priority: 0.4 },
    { path: '/terms', changefreq: 'yearly', priority: 0.3 },
    { path: '/privacy', changefreq: 'yearly', priority: 0.3 },
    { path: '/dmca', changefreq: 'yearly', priority: 0.2 },
];

function robotsTxt() {
    return seo.robotsTxt({ sitemaps: [`${HOST}/sitemap.xml`, `${HOST}/sitemap-index.xml`] }) + `# Agent manifest: ${HOST}/.well-known/agent.json\n`;
}

/** Every open OpenVibe site's sitemap, one index from the verified network property (plan-seo §3). */
const SITE_SITEMAPS = LISTED.filter((site) => site.status === 'open').map((site) => ({ loc: `https://${site.host}/sitemap.xml` }));
function sitemapIndexXml() {
    return seo.sitemapIndexXml(SITE_SITEMAPS);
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

function createSeoRoutes({ release = null, db = null } = {}) {
    const r = express.Router();
    const robots = robotsTxt();
    r.get('/robots.txt', (_req, res) => {
        res.set('Content-Type', 'text/plain; charset=utf-8').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(robots);
    });
    const xml = (res, body) => res.type('application/xml').set('Cache-Control', 'no-store').send(body);
    const pages = sitemapXml({ release });
    r.get('/sitemap-pages.xml', (_req, res) => xml(res, pages));
    r.get('/sitemap-index.xml', (_req, res) => xml(res, sitemapIndexXml()));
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
            // One partial-index seek per non-empty range instead of a full scan, GROUP BY or OFFSET.
            const parts = await db.prepare(`WITH RECURSIVE shards(part) AS (
                (SELECT id / ${SHARD_SIZE} FROM users WHERE ${PUBLIC_PROFILE} ORDER BY id LIMIT 1)
                UNION ALL
                SELECT more.part FROM shards s CROSS JOIN LATERAL (
                    SELECT id / ${SHARD_SIZE} AS part FROM users WHERE ${PUBLIC_PROFILE}
                    AND id >= (s.part + 1) * ${SHARD_SIZE} ORDER BY id LIMIT 1
                ) more
            ) SELECT part FROM shards LIMIT 50000`).all();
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

module.exports = { createSeoRoutes, robotsTxt, sitemapXml, sitemapIndexXml, SITE_SITEMAPS, PAGES, HOST };
