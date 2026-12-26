'use strict';
/**
 * Network's favicon, touch icon, manifest and share card as members of the one OpenVibe brand family (plan 149).
 *
 * Every one is the file openvibe-shared ships at Network's pinned release, at an address that carries its content
 * revision, so no CDN or browser keeps an old mark. Network used to keep its own copies (public/assets/logo-*.png,
 * logo.svg, favicon.svg, public/manifest.webmanifest, an inline data: favicon in every page), last refreshed from
 * Shared 4.66.0: they had drifted from the mark every other site shows.
 *
 *   files()          { favicon, touch, manifest, card }: the addresses the pages name
 *   apply(html)      a page's <!--ov:brand--> marker becomes those three head tags, and a bare share card URL gets
 *                    its revision (server/look-boot.js runs it on every page)
 *   mount(app)       the old addresses (/manifest.webmanifest, /assets/logo-192.png…) answer Shared's bytes too,
 *                    for installed apps, FedCM and the sites that still link them
 *   appIcon(base, size)  the absolute address of Shared's maskable app icon at its revision (FedCM's branding and
 *                    the picture of an account without one: a browser may draw them in a circle, and the maskable
 *                    tile keeps the whole mark inside it)
 *   check(family)    compares Network's files with a /brand/family.json from OpenVibe.Design: the same revision
 *                    for each file both name, or the names that differ (scripts/brand-family-check.js)
 *   LEGACY           old address -> the /shared file that answers it
 */
const path = require('path');
const appIcon = require('openvibe-shared/app-icon');
const appIcons = require('openvibe-shared/app-icons');
const serve = require('openvibe-shared/serve');
const social = require('openvibe-shared/social');

const SITE = 'network';
const ORIGIN = 'https://openvibe.network';
const FAMILY_URL = 'https://openvibe.design/brand/family.json';
const MARK = '<!--ov:brand-->';
const BARE_CARD = `"${ORIGIN}/shared/social/${SITE}.jpg"`;

const revOf = (url) => (url ? new URL(url, ORIGIN).searchParams.get('v') : null);
const sharedName = (url) => new URL(url, ORIGIN).pathname.replace(/^\/shared/, '');

function files() {
    return {
        favicon: appIcon.faviconUrl(SITE),
        touch: appIcons.url(SITE, 192),
        manifest: serve.manifestUrl(SITE),
        card: social.url(SITE, `${ORIGIN}/shared`),
    };
}

function head() {
    const f = files();
    return [
        `<link rel="icon" type="image/svg+xml" data-ov-icon="${SITE}" href="${f.favicon}">`,
        `<link rel="apple-touch-icon" href="${f.touch}">`,
        `<link rel="manifest" href="${f.manifest}">`,
    ].join('\n');
}

function apply(html) {
    if (typeof html !== 'string') return html;
    if (html.includes(MARK)) html = html.replace(MARK, head);
    if (html.includes(BARE_CARD)) html = html.split(BARE_CARD).join(`"${files().card}"`);
    return html;
}

const LEGACY = {
    '/manifest.webmanifest': sharedName(serve.manifestUrl(SITE)),
    '/assets/favicon.svg': sharedName(appIcon.faviconUrl(SITE)),
    // The mark on its tile, as favicon.svg was; Shared ships no 72 px icon, so the old 72 px address gets the 192.
    '/assets/logo.svg': sharedName(appIcon.faviconUrl(SITE)),
    '/assets/logo-72.png': sharedName(appIcons.url(SITE, 192)),
    '/assets/logo-192.png': sharedName(appIcons.url(SITE, 192)),
    '/assets/logo-512.png': sharedName(appIcons.url(SITE, 512)),
    '/assets/logo-maskable-192.png': sharedName(appIcons.url(SITE, 192, { maskable: true })),
    '/assets/logo-maskable-512.png': sharedName(appIcons.url(SITE, 512, { maskable: true })),
};

/** Ahead of express.static: the old addresses get Shared's current bytes, with its short (not immutable) cache. */
function mount(app) {
    const handler = serve.handler();
    app.get(Object.keys(LEGACY), (req, res, next) => {
        req.url = LEGACY[req.path];
        handler(req, res, next);
    });
}

/** `${base}/shared/icons/<variant>-maskable-<size>.png?v=<rev>`; the old address (which still answers) if Shared has none. */
function maskableIcon(base, size) {
    const b = String(base || ORIGIN).replace(/\/$/, '');
    return b + (appIcons.url(SITE, size, { maskable: true }) || `/assets/logo-maskable-${size === 512 ? 512 : 192}.png`);
}

/** The files the family names that Network serves from the same openvibe-shared release, by the family's names. */
function ours() {
    return {
        'openvibe-app-icon-512.png': appIcons.url(SITE, 512),
        'ov-brand.woff2': serve.url('ov-brand.woff2'),
    };
}

function check(family) {
    if (!family || family.family !== 'openvibe-brand' || !Array.isArray(family.files)) throw new Error('not an OpenVibe brand family (family.json)');
    const listed = new Map(family.files.map((f) => [f.name, f]));
    const checked = Object.entries(ours()).map(([name, url]) => {
        const entry = listed.get(name);
        const rev = revOf(url);
        return { name, ours: rev, listed: entry ? entry.rev : null, ok: Boolean(entry) && entry.rev === rev };
    });
    return { version: family.version, shared: family.shared, ok: checked.every((c) => c.ok), checked };
}

/** Old copies still in public/assets that the legacy routes would shadow: none, once they are gone. */
function localCopies(publicDir = path.join(__dirname, '..', 'public')) {
    const fs = require('fs');
    return Object.keys(LEGACY).filter((p) => fs.existsSync(path.join(publicDir, p)));
}

module.exports = { MARK, FAMILY_URL, LEGACY, files, head, apply, mount, appIcon: maskableIcon, ours, check, localCopies };
