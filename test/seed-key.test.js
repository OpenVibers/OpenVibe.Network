'use strict';
// The seeded test database (test/helpers/pg-preload.mjs) is a snapshot named after what the boot seed depends on. A key
// that misses a change would run every test on old boot data; one that moves with every edit would rebuild it each time.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { seedKey, reach } = require('./helpers/seed-key');
const { getDb, initDb } = require('../server/db/database');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-key-'));
const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true }); fs.writeFileSync(path.join(tmp, file), text); };

(async () => {
    // Every module seedDb() names is in the key, and the pages and routes are not.
    const files = new Set([...reach(path.join(ROOT, 'server', 'db', 'database.js')).keys()].map((f) => path.relative(ROOT, f)));
    const source = fs.readFileSync(path.join(ROOT, 'server', 'db', 'database.js'), 'utf8');
    const named = [...source.slice(source.indexOf('async function seedDb(')).matchAll(/require\('\.\.\/([^']+)'\)/g)].map((m) => `server/${m[1]}.js`);
    assert(named.length >= 13, `seedDb() requires its modules by name (${named.length})`);
    for (const f of named) assert(files.has(f), `${f} is in the key`);
    assert(!files.has('server/index.js'), 'the server itself is not');

    // A small tree: a seeded module, a lazily required one, a data file, the lockfile and the environment move it.
    write('package-lock.json', '{}');
    write('server/db/database.js', "async function seedDb(db) { await require('../identity/principals').ensureSchema(db); }\n");
    write('server/identity/principals.js', "exports.ensureSchema = () => { const { rows } = require('./rows'); return require('./grants.json') && rows; };\n");
    write('server/identity/rows.js', 'exports.rows = [1];\n');
    write('server/identity/grants.json', '{"a":1}');
    write('server/pages/home.js', "exports.page = 'home';\n");
    const env = { NODE_ENV: 'test' };
    let last = seedKey({ root: tmp, env });
    assert.strictEqual(seedKey({ root: tmp, env }), last, 'the same tree has the same key');
    write('server/pages/home.js', "exports.page = 'changed';\n");
    assert.strictEqual(seedKey({ root: tmp, env }), last, 'a page the seed does not use keeps it');
    for (const [file, text] of [['server/identity/rows.js', 'exports.rows = [1, 2];\n'], ['server/identity/grants.json', '{"a":2}'], ['package-lock.json', '{"v":2}']]) {
        write(file, text);
        const next = seedKey({ root: tmp, env });
        assert.notStrictEqual(next, last, `${file} changes it`);
        last = next;
    }
    assert.notStrictEqual(seedKey({ root: tmp, env: { ...env, BOOTSTRAP_PROFILE: 'local-dev' } }), last, 'the bootstrap profile changes it');

    // The database a test gets holds the boot data, and a server started in the test does not seed it again.
    const db = getDb();
    const n = await db.prepare(`SELECT (SELECT COUNT(*) FROM oauth_clients) AS clients, (SELECT COUNT(*) FROM themes WHERE is_builtin = 1) AS themes,
                                       (SELECT COUNT(*) FROM site_settings) AS settings`).get();
    assert(Number(n.clients) > 40 && Number(n.themes) > 20 && Number(n.settings) > 10, JSON.stringify(n));
    await db.prepare("DELETE FROM site_settings WHERE key = 'email_daily_cap'").run();
    assert.strictEqual(await initDb(), db);
    assert.strictEqual((await db.prepare("SELECT COUNT(*) AS n FROM site_settings WHERE key = 'email_daily_cap'").get()).n, 0, 'the seed did not run again');
    assert.strictEqual(typeof db.getSetting, 'function', 'the handle helpers are attached');
    console.log('seed key: ok');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.exit(); });
