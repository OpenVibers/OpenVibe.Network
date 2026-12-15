'use strict';
// Crawl files for the public front door, mounted before express.static.
const cache = require('openvibe-shared/cache-policy');
const express = require('express');
const fs = require('fs');
const path = require('path');
const seo = require('openvibe-shared/seo');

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
    return seo.robotsTxt({ sitemaps: [`${HOST}/sitemap.xml`] }) + `# Agent manifest: ${HOST}/.well-known/agent.json\n`;
}

function sitemapXml({ release = null, profiles = [] } = {}) {
    const lastmod = release?.full()?.released_at || FALLBACK_LASTMOD;
    const day = String(lastmod).slice(0, 10);
    return seo.sitemapXml([
        ...PAGES.map((page) => ({ loc: `${HOST}${page.path}`, lastmod: day, changefreq: page.changefreq, priority: page.priority })),
        ...profiles.map((username) => ({ loc: `https://openvibe.network/@${encodeURIComponent(username)}`, lastmod: day, changefreq: 'weekly', priority: 0.5 })),
    ]);
}

function createSeoRoutes({ release = null, db = null } = {}) {
    const r = express.Router();
    const robots = robotsTxt();
    r.get('/robots.txt', (_req, res) => {
        res.set('Content-Type', 'text/plain; charset=utf-8').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(robots);
    });
    r.get('/sitemap.xml', async (_req, res, next) => {
        try {
            const profiles = db ? await db.prepare(`SELECT username FROM users WHERE COALESCE(is_banned, 0) = 0 AND COALESCE(is_anon, 0) = 0 AND COALESCE(profile_public, 1) = 1 AND merged_into IS NULL AND deleted_at IS NULL AND (COALESCE(public_page_bio, '') <> '' OR public_page_links <> '[]'::jsonb)`).all() : [];
            const sitemap = sitemapXml({ release, profiles: profiles.map((row) => row.username) });
            res.set('Content-Type', 'application/xml; charset=utf-8').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(sitemap);
        } catch (err) { next(err); }
    });
    return r;
}

module.exports = { createSeoRoutes, robotsTxt, sitemapXml, PAGES, HOST };
