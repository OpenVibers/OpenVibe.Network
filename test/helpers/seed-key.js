'use strict';
/**
 * What the seeded test snapshot (test/helpers/pg-preload.mjs) depends on, as one hash: the boot seed
 * (server/db/database.js seedDb) and the preload's own seed hook (the identity start it sets before seeding), every file
 * under server/ and test/helpers/ they reach through a relative require or import, the locked dependencies (themes,
 * contracts) and the two variables seedDb reads, as the seed sees them. Changing any of them builds a new snapshot, and
 * changing a page or a route does not.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
// The files that write the snapshot: the server's boot seed, and the preload that runs it after its own setup.
const ENTRIES = [path.join('server', 'db', 'database.js'), path.join('test', 'helpers', 'pg-preload.mjs')];
const REQUIRE = /(?:require|import)\(\s*(['"`])(\.{1,2}\/[^'"`]+)\1\s*\)|\bfrom\s*(['"])(\.{1,2}\/[^'"]+)\3/g;

/** The file a relative require names, or null (a missing optional file is the seed's own business). */
function resolve(from, request) {
    const base = path.resolve(path.dirname(from), request);
    for (const file of [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')]) {
        if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
    return null;
}

/** The `entries` and everything they require or import by a relative path, lazily or not, sorted. */
function reach(...entries) {
    const seen = new Map();
    const queue = entries.flat().filter((file) => fs.existsSync(file));
    while (queue.length) {
        const file = queue.pop();
        if (seen.has(file)) continue;
        const source = fs.readFileSync(file, 'utf8');
        seen.set(file, source);
        if (!/\.[cm]?js$/.test(file)) continue;
        for (const m of source.matchAll(REQUIRE)) {
            const next = resolve(file, m[2] || m[4]);
            if (next && !seen.has(next)) queue.push(next);
        }
    }
    return new Map([...seen].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * The profile seedDb() will see. server/config.js loads `.env` (dotenv) into the environment when it is first required,
 * and seedDb() runs after it: a key read before that would name a `.env` profile's seed after the bare environment's.
 * So the configuration is loaded first, exactly as the seed's own require of it does; a variable set in the
 * environment still wins over `.env`, as it does for the seed.
 */
function effectiveProfile(root = ROOT) {
    const config = path.join(root, 'server', 'config.js');
    if (fs.existsSync(config)) require(config);
    return { NODE_ENV: process.env.NODE_ENV, BOOTSTRAP_PROFILE: process.env.BOOTSTRAP_PROFILE };
}

function seedKey({ root = ROOT, env } = {}) {
    const profile = env || effectiveProfile(root);
    const hash = crypto.createHash('sha256');
    for (const [file, source] of reach(ENTRIES.map((f) => path.join(root, f)))) hash.update(`${path.relative(root, file)}\0${source}\0`);
    hash.update(fs.readFileSync(path.join(root, 'package-lock.json')));
    hash.update(`\0${profile.NODE_ENV || ''}\0${profile.BOOTSTRAP_PROFILE || ''}`);
    return hash.digest('hex');
}

module.exports = { seedKey, reach, effectiveProfile, ENTRIES };
