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
function stamp(html) {
    if (typeof html !== 'string' || !html.includes('/shared/')) return html;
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

module.exports = { rev, stamp, middleware };
