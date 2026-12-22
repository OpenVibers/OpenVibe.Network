'use strict';
// The seeded test database (test/helpers/pg-preload.mjs) is a snapshot named after what the boot seed depends on. A key
// that misses a change would run every test on old boot data; one that moves with every edit would rebuild it each time.
// It runs the preload in four more test processes, one after another (each a PGlite of its own).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { seedKey, reach, ENTRIES } = require('./helpers/seed-key');
const { getDb, initDb } = require('../server/db/database');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-key-'));
const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true }); fs.writeFileSync(path.join(tmp, file), text); };

(async () => {
    // Every module seedDb() names is in the key, and the pages and routes are not.
    const files = new Set([...reach(ENTRIES.map((f) => path.join(ROOT, f))).keys()].map((f) => path.relative(ROOT, f)));
    const source = fs.readFileSync(path.join(ROOT, 'server', 'db', 'database.js'), 'utf8');
    const named = [...source.slice(source.indexOf('async function seedDb(')).matchAll(/require\('\.\.\/([^']+)'\)/g)].map((m) => `server/${m[1]}.js`);
    assert(named.length >= 13, `seedDb() requires its modules by name (${named.length})`);
    for (const f of named) assert(files.has(f), `${f} is in the key`);
    assert(!files.has('server/index.js'), 'the server itself is not');
    // So is the preload's own seed hook: it sets where generated ids start before seedDb() runs, and the snapshot keeps it.
    assert(files.has('test/helpers/pg-preload.mjs'), 'the preload that seeds the snapshot is in the key');
    assert(/setval\(\?::regclass, \d+\)/.test(fs.readFileSync(path.join(ROOT, 'test', 'helpers', 'pg-preload.mjs'), 'utf8')), 'the identity start is set in the preload');

    // A small tree: a seeded module, a lazily required one, a data file, the lockfile and the environment move it.
    write('package-lock.json', '{}');
    write('server/db/database.js', "async function seedDb(db) { await require('../identity/principals').ensureSchema(db); }\n");
    write('server/identity/principals.js', "exports.ensureSchema = () => { const { rows } = require('./rows'); return require('./grants.json') && rows; };\n");
    write('server/identity/rows.js', 'exports.rows = [1];\n');
    write('server/identity/grants.json', '{"a":1}');
    write('server/pages/home.js', "exports.page = 'home';\n");
    write('test/helpers/pg-preload.mjs', "import x from './stubs.mjs';\nconst seed = async (db) => { await db.query('SELECT setval(1, 100000)'); await require('../../server/db/database.js').seedDb(db); };\n");
    write('test/helpers/stubs.mjs', 'export default 1;\n');
    write('test/helpers/other.test.js', "exports.test = 'a';\n");
    const env = { NODE_ENV: 'test' };
    let last = seedKey({ root: tmp, env });
    assert.strictEqual(seedKey({ root: tmp, env }), last, 'the same tree has the same key');
    write('server/pages/home.js', "exports.page = 'changed';\n");
    assert.strictEqual(seedKey({ root: tmp, env }), last, 'a page the seed does not use keeps it');
    write('test/helpers/other.test.js', "exports.test = 'b';\n");
    assert.strictEqual(seedKey({ root: tmp, env }), last, 'a test the seed does not use keeps it');
    for (const [file, text] of [['server/identity/rows.js', 'exports.rows = [1, 2];\n'], ['server/identity/grants.json', '{"a":2}'], ['package-lock.json', '{"v":2}'],
        // The seed hook in the preload: ids starting at 200000 instead of 100000 is another snapshot, and so is what it imports.
        ['test/helpers/pg-preload.mjs', "import x from './stubs.mjs';\nconst seed = async (db) => { await db.query('SELECT setval(1, 200000)'); await require('../../server/db/database.js').seedDb(db); };\n"],
        ['test/helpers/stubs.mjs', 'export default 2;\n']]) {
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

    // The snapshot is named after the profile the seed sees, which server/config.js resolves when it loads `.env`: a
    // profile from `.env` or from the environment is the same snapshot, and a different one is never loaded in its
    // place, built first or second. Each run is a test process of its own (the preload) on a snapshot folder of its own;
    // 'live' has its localhost callbacks exactly when seedDb() ran outside a hosted production profile.
    const snapshots = path.join(tmp, 'snapshots');
    const withEnv = path.join(tmp, 'with-env');
    const bare = path.join(tmp, 'bare');
    for (const dir of [snapshots, withEnv, bare]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(withEnv, '.env'), 'NODE_ENV=production\nBOOTSTRAP_PROFILE=hosted\n');
    const database = path.join(ROOT, 'server', 'db', 'database.js');
    const child = `require(${JSON.stringify(database)}).getDb().prepare("SELECT redirect_uris FROM oauth_clients WHERE client_id = 'live'").get()
        .then((r) => { console.log('LOCAL ' + String(r.redirect_uris).includes('http://localhost:3000/auth/callback')); process.exit(0); })
        .catch((e) => { console.error(e); process.exit(1); });`;
    const base = { ...process.env, NETWORK_TEST_STORE: 'pglite', OV_TEST_SNAPSHOT: '1', OV_TEST_SNAPSHOT_DIR: snapshots };
    for (const k of ['NODE_ENV', 'BOOTSTRAP_PROFILE', 'NODE_OPTIONS']) delete base[k];
    const run = (cwd, env = {}) => {
        const r = spawnSync(process.execPath, ['--import', require('url').pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href, '-e', child],
            { cwd, env: { ...base, ...env }, encoding: 'utf8', timeout: 180000 });
        const m = /^LOCAL (true|false)$/m.exec(r.stdout || '');
        assert(m, `the test process ran (${r.status}): ${String(r.stderr).slice(-2000)}`);
        return { local: m[1] === 'true', snapshots: fs.readdirSync(snapshots).filter((f) => f.endsWith('.pgdata')).length };
    };
    const hosted = { NODE_ENV: 'production', BOOTSTRAP_PROFILE: 'hosted' };
    assert.deepStrictEqual(run(bare, hosted), { local: false, snapshots: 1 }, 'a hosted profile from the environment, cold');
    assert.deepStrictEqual(run(withEnv), { local: false, snapshots: 1 }, 'the same profile from .env loads the same snapshot');
    assert.deepStrictEqual(run(bare), { local: true, snapshots: 2 }, 'no profile builds its own, not the hosted one');
    assert.deepStrictEqual(run(withEnv, { BOOTSTRAP_PROFILE: 'local-dev' }), { local: true, snapshots: 3 }, 'the environment wins over .env, in the key as in the seed');
    assert.deepStrictEqual(run(withEnv), { local: false, snapshots: 3 }, '.env\'s hosted profile again, warm');
    console.log('seed key: ok');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.exit(); });
