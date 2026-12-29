'use strict';
/**
 * The content hash of an openvibe-shared browser file, and the pages' links to those files stamped with it.
 *
 * /shared/<file> answers a ?v= equal to the file's content hash as immutable for a year, and anything else for a few
 * minutes (server/index.js serveShared). Network's own pages linked the files bare (/shared/showcase.css,
 * /shared/theme-loader.js, navbar.js…), so every visit asked again every five minutes (12-05). The pages are stamped
 * where they are built: once at boot for the files served raw, at serve time for the rendered home.
 */
const crypto = require('crypto');
const fs = require('fs');
const sharedFiles = require('openvibe-shared/files');

const revs = new Map();

// Shared 4.575 adds a virtual season stylesheet and a small same-origin first-paint script.
// The season hash is different from a physical file hash: freshly ask Shared for today's
// answer when a page is served, including public HTML cached at boot. Older pins do nothing.
function firstPaintUrls() {
    try {
        if (!sharedFiles.isBrowserFile('theme-first.js')) return null;
        const season = require('openvibe-shared/theme-season');
        const serve = require('openvibe-shared/serve');
        return [serve.url(season.NAME), serve.url('theme-first.js')];
    } catch { return null; }
}

function paintHead(html, urls) {
    if (!/<head\b[^>]*>/i.test(html)) return html;
    const season = /(<link\b[^>]*\bhref=")\/shared\/theme-season\.css(?:\?v=[^"]*)?(")/i;
    const first = /(<script\b[^>]*\bsrc=")\/shared\/theme-first\.js(?:\?v=[^"]*)?(")/i;
    // The themed page's own loader, navbar, or existing look-boot marker is its opt-in.
    // A fixed-colour embed, print document, or access-only response has none of these.
    if (!html.includes('<!--ov:look-boot-->') &&
        !/<script\b[^>]*\bsrc="\/shared\/(?:theme-loader|navbar)\.js(?:\?[^"]*)?"/i.test(html) &&
        !season.test(html) && !first.test(html)) return html;
    const pair = urls();
    if (!pair || !/^\/shared\/theme-season\.css\?v=[a-f0-9]{12}$/.test(pair[0]) ||
        !/^\/shared\/theme-first\.js\?v=[a-f0-9]{12}$/.test(pair[1])) return html;
    // Shell pages already have their first-paint head on the new pin. Refresh its dated
    // address without inserting another pair. Likewise, raw pages are stamped again at send.
    if (season.test(html) && first.test(html)) html = html.replace(season, (_, a, b) => a + pair[0] + b).replace(first, (_, a, b) => a + pair[1] + b);
    else {
        // A transitional page with just one line gets the complete pair in the right order.
        html = html.replace(/<link\b[^>]*\bhref="\/shared\/theme-season\.css(?:\?[^"]*)?"[^>]*>/i, '')
            .replace(/<script\b[^>]*\bsrc="\/shared\/theme-first\.js(?:\?[^"]*)?"[^>]*><\/script>/i, '');
        const tags = `<link rel="stylesheet" href="${pair[0]}">\n<script src="${pair[1]}"></script>\n`;
        html = html.replace(/<head\b[^>]*>(?:\s*<meta\s+charset=[^>]*>)?/i, (head) => head + '\n' + tags);
    }
    // A server-rendered themed page may have used Shared's old inline look-boot directly.
    // It is the same first-paint code as the external script on this pin; don't run it twice.
    try { html = html.replace(require('openvibe-shared/look-boot').tag(), ''); } catch { /* old pin */ }
    return html;
}

/** The file's 12-character content hash, or null for a name that is not a shared browser file. */
function rev(name) {
    if (revs.has(name)) return revs.get(name);
    let r = null;
    try {
        if (sharedFiles.isBrowserFile(name)) r = crypto.createHash('sha256').update(fs.readFileSync(sharedFiles.path(name))).digest('hex').slice(0, 12);
    } catch { r = null; }
    revs.set(name, r);
    return r;
}

/** Every src/href to /shared/<file> without a query gets ?v=<its hash>; others (a query already, an unknown file) stay. */
function stamp(html, { firstPaintUrls: urls = firstPaintUrls } = {}) {
    if (typeof html !== 'string') return html;
    html = paintHead(html, urls);
    if (!html.includes('/shared/')) return html;
    return html.replace(/\b(src|href)="\/shared\/([A-Za-z0-9._\/-]+\.(?:js|css|mjs|svg|woff2|png|webp))"/g, (all, attr, name) => {
        const r = rev(name);
        return r ? `${attr}="/shared/${name}?v=${r}"` : all;
    });
}

/** Express middleware: every HTML string a response sends is stamped, whoever rendered it. */
function middleware() {
    return (req, res, next) => {
        const send = res.send.bind(res);
        res.send = (body) => {
            if (typeof body === 'string' && body.includes('/shared/') && /html/i.test(String(res.get('Content-Type') || 'text/html'))) body = stamp(body);
            return send(body);
        };
        next();
    };
}

module.exports = { rev, stamp, middleware, firstPaintUrls };
