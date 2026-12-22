'use strict';
/**
 * What the boot seed (server/db/database.js seedDb) depends on, as one hash: that file and every file under server/ it
 * can reach through require(), the locked dependencies (themes, contracts) and the two variables it reads. The seeded
 * test snapshot (test/helpers/pg-preload.mjs) is named after it, so changing any of them builds a new one, and changing
 * a page or a route does not.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const REQUIRE = /require\(\s*(['"`])(\.{1,2}\/[^'"`]+)\1\s*\)/g;

/** The file a relative require names, or null (a missing optional file is the seed's own business). */
function resolve(from, request) {
    const base = path.resolve(path.dirname(from), request);
    for (const file of [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')]) {
        if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
    return null;
}

/** `entry` and everything it requires by a relative path, lazily or not, sorted. */
function reach(entry) {
    const seen = new Map();
    const queue = [entry];
    while (queue.length) {
        const file = queue.pop();
        if (seen.has(file)) continue;
        const source = fs.readFileSync(file, 'utf8');
        seen.set(file, source);
        if (!file.endsWith('.js')) continue;
        for (const [, , request] of source.matchAll(REQUIRE)) {
            const next = resolve(file, request);
            if (next && !seen.has(next)) queue.push(next);
        }
    }
    return new Map([...seen].sort(([a], [b]) => (a < b ? -1 : 1)));
}

function seedKey({ root = ROOT, env = process.env } = {}) {
    const hash = crypto.createHash('sha256');
    for (const [file, source] of reach(path.join(root, 'server', 'db', 'database.js'))) hash.update(`${path.relative(root, file)}\0${source}\0`);
    hash.update(fs.readFileSync(path.join(root, 'package-lock.json')));
    hash.update(`\0${env.NODE_ENV || ''}\0${env.BOOTSTRAP_PROFILE || ''}`);
    return hash.digest('hex');
}

module.exports = { seedKey, reach };
