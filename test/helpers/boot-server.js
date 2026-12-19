'use strict';
// Boots the real server (server/index.js) for route-level tests. Two modes:
//   bootServer()               IN THIS PROCESS (the Media pattern, ADR-035): it uses the same process
//                              database the preload opened (test/helpers/pg-preload.mjs), so a test can
//                              seed rows and call the routes against one database. A route dump is
//                              written by a preload that patches express's listen; a net guard keeps
//                              every client on loopback. Callers end with process.exit(0).
//   bootServer({ child: true }) a CHILD process with its own PGlite directory (PGLITE_DIR), for a
//                              standalone server whose database nobody else needs (a second, bare boot).
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { routeDumpEnv } = require('../security-crawl');

const ROOT = path.join(__dirname, '..', '..');
const crypto = require('crypto');

// ── Child-boot PGlite template (S1218-1900-NET PR4; review fixes 12-18) ───────
// A child server boot pays full PGlite init + every migration + the bcrypt
// seeding (~9-14 s). The first child boot on a box builds a template data dir
// once (under an ownership-safe file lock) and later boots copy it (~0.1 s) and
// boot from the already-migrated, already-seeded state (~6 s). Correctness
// guards, per review:
//  - Parity: a seeded template is only reused when the caller's effective
//    seed-relevant env (ADMIN_*, BOOTSTRAP_PROFILE, NODE_ENV, OWNER_*,
//    NETWORK_USERNAME_*) exactly equals the builder's -- otherwise the boot is
//    fresh, so per-test admin/policy settings always apply to their own seed.
//  - Publish only after the builder child exits CLEANLY (code 0, no SIGKILL);
//    a cached boot that fails retries once from a fresh dir.
//  - Cache identity includes package-lock.json and this file (the builder
//    recipe), on top of migrations/ + server/.
//  - Lock recovery is ownership-safe: a breaker renames the stale lock aside
//    (exactly one breaker wins the rename) and an owner only removes its own
//    token. Any template failure falls back to a fresh boot; OV_TEST_TEMPLATE=0
//    turns the whole thing off.
const SEED_ENV_EXACT = ['ADMIN_USERNAME', 'ADMIN_PASSWORD', 'BOOTSTRAP_PROFILE', 'NODE_ENV', 'OWNER_USERNAME', 'OWNER_SUBJECT'];
function seedFingerprint(envLike) {
    const keys = Object.keys(envLike).filter((k) => SEED_ENV_EXACT.includes(k) || k.startsWith('NETWORK_USERNAME_')).sort();
    return keys.map((k) => `${k}=${envLike[k]}`).join('\n');
}
function templateKey(fingerprint) {
    const h = crypto.createHash('sha256');
    h.update(fingerprint);
    h.update('\n--lock--\n');
    try { h.update(fs.readFileSync(path.join(ROOT, 'package-lock.json'))); } catch { /* no lockfile: recipe still hashed below */ }
    h.update('\n--builder--\n');
    try { h.update(fs.readFileSync(__filename)); } catch { /* */ }
    const walk = (dir) => {
        for (const name of fs.readdirSync(dir).sort()) {
            const p = path.join(dir, name);
            const st = fs.statSync(p);
            if (st.isDirectory()) walk(p);
            else if (/\.(js|sql|json)$/.test(name)) { h.update(path.relative(ROOT, p)); h.update(fs.readFileSync(p)); }
        }
    };
    walk(path.join(ROOT, 'migrations'));
    walk(path.join(ROOT, 'server'));
    return h.digest('hex').slice(0, 16);
}
async function ensureChildTemplate(buildChild, fingerprint) {
    if (/^(0|false|off|no)$/i.test(String(process.env.OV_TEST_TEMPLATE || '').trim())) return null;
    try {
        const root = path.join(os.tmpdir(), `ov-net-child-template-${templateKey(fingerprint)}`);
        const dataDir = path.join(root, 'pglite');
        const ready = path.join(root, 'ready');
        if (fs.existsSync(ready) && fs.existsSync(dataDir)) return dataDir;
        const lock = `${root}.lock`;
        const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`;
        const deadline = Date.now() + 120000;
        let owned = false;
        while (!owned) {
            try { fs.writeFileSync(lock, token, { flag: 'wx' }); owned = true; break; }
            catch (e) {
                if (e.code !== 'EEXIST') throw e;
                if (fs.existsSync(ready) && fs.existsSync(dataDir)) return dataDir;
                let holder = '';
                try { holder = fs.readFileSync(lock, 'utf8'); } catch { continue; }
                const pid = parseInt(holder, 10) || 0;
                let alive = true;
                if (pid && pid !== process.pid) { try { process.kill(pid, 0); } catch { alive = false; } }
                let stale = false;
                try { stale = Date.now() - fs.statSync(lock).mtimeMs > 120000; } catch { stale = true; }
                if (!alive || stale) {
                    const trash = `${lock}.stale.${token}`;
                    try { fs.renameSync(lock, trash); fs.rmSync(trash, { force: true }); } catch { /* another breaker won */ }
                    continue;
                }
                if (Date.now() > deadline) return null;
                await new Promise(r => setTimeout(r, 100));
            }
        }
        try {
            if (fs.existsSync(ready) && fs.existsSync(dataDir)) return dataDir;
            fs.rmSync(root, { recursive: true, force: true });
            fs.mkdirSync(root, { recursive: true });
            await buildChild(dataDir);
            fs.writeFileSync(ready, fingerprint);
            return dataDir;
        } catch {
            try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* */ }
            return null;
        } finally {
            try { if (fs.readFileSync(lock, 'utf8') === token) fs.rmSync(lock, { force: true }); } catch { /* already gone */ }
        }
    } catch { return null; }
}

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}

async function bootServer({ env = {}, child = false, timeoutMs = 60000 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-boot-'));
    const port = await freePort();
    const dump = routeDumpEnv(dir);
    const baseEnv = {
        NODE_ENV: 'test', PORT: String(port), HOST: '127.0.0.1', PGLITE_DIR: path.join(dir, 'pglite'),
        AVATAR_PATH: path.join(dir, 'avatars'),
        JWT_PRIVATE_KEY: path.join(dir, 'none.pem'), JWT_PUBLIC_KEY: path.join(dir, 'none.pub.pem'),
        BOOTSTRAP_PROFILE: 'local-dev',
        OV_NETWORK_INTERNAL_URL: `http://127.0.0.1:${port}`,
        OV_LIVE_INTERNAL_URL: 'http://127.0.0.1:9', OV_TOOLS_INTERNAL_URL: 'http://127.0.0.1:9',
        OV_GAMES_INTERNAL_URL: 'http://127.0.0.1:9', OV_MEDIA_INTERNAL_URL: 'http://127.0.0.1:9', OV_CHAT_INTERNAL_URL: 'http://127.0.0.1:9',
        OV_AI_INTERNAL_URL: 'http://127.0.0.1:9', OV_MAIL_INTERNAL_URL: 'http://127.0.0.1:9',
    };

    if (child) {
        const bootOnce = async () => {
            const childEnv = { PATH: process.env.PATH, HOME: dir, ...baseEnv, ...dump, ...env };
            const proc = spawn(process.execPath, ['-r', dump.NODE_OPTIONS.replace('--require ', ''), path.join(ROOT, 'server', 'index.js')], { cwd: dir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            proc.stdout.on('data', (d) => { out += d; });
            proc.stderr.on('data', (d) => { out += d; });
            let exited = null;
            proc.on('exit', (code, sig) => { exited = { code, sig }; });
            const base = `http://127.0.0.1:${port}`;
            const t0 = Date.now();
            for (;;) {
                if (exited) throw new Error(`server exited early (${JSON.stringify(exited)}):\n${out}`);
                try { const r = await fetch(`${base}/api/health`); if (r.ok) break; } catch { /* not listening yet */ }
                if (Date.now() - t0 > timeoutMs) { proc.kill('SIGKILL'); throw new Error(`server did not answer within ${timeoutMs} ms:\n${out}`); }
                await new Promise(r => setTimeout(r, 100));
            }
            return {
                base, port, dir, logs: () => out,
                stop: () => new Promise((resolve) => {
                    if (exited) return resolve();
                    proc.once('exit', () => resolve());
                    proc.kill('SIGTERM');
                    setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* */ } }, 3000).unref();
                }),
            };
        };
        const builderFingerprint = seedFingerprint(baseEnv);
        const callerFingerprint = seedFingerprint({ ...baseEnv, ...env });
        let tmpl = null;
        if (callerFingerprint === builderFingerprint) {
            tmpl = await ensureChildTemplate(async (dataDir) => {
                const bPort = await freePort();
                const bEnv = { PATH: process.env.PATH, HOME: dir, ...baseEnv, PORT: String(bPort), PGLITE_DIR: dataDir, ...dump, OV_NETWORK_INTERNAL_URL: `http://127.0.0.1:${bPort}` };
                const proc = spawn(process.execPath, ['-r', dump.NODE_OPTIONS.replace('--require ', ''), path.join(ROOT, 'server', 'index.js')], { cwd: dir, env: bEnv, stdio: ['ignore', 'pipe', 'pipe'] });
                let out = '';
                proc.stdout.on('data', (d) => { out += d; });
                proc.stderr.on('data', (d) => { out += d; });
                let exitInfo = null;
                proc.on('exit', (code, sig) => { exitInfo = { code, sig }; });
                const t0 = Date.now();
                for (;;) {
                    if (exitInfo) throw new Error(`template boot exited early: ${out}`);
                    try { const r = await fetch(`http://127.0.0.1:${bPort}/api/health`); if (r.ok) break; } catch { /* not yet */ }
                    if (Date.now() - t0 > 90000) { proc.kill('SIGKILL'); throw new Error(`template boot timed out: ${out}`); }
                    await new Promise(r => setTimeout(r, 100));
                }
                proc.kill('SIGTERM');
                await new Promise((resolve) => {
                    const killTimer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* */ } }, 10000);
                    proc.once('exit', () => { clearTimeout(killTimer); resolve(); });
                });
                if (!exitInfo || exitInfo.code !== 0) throw new Error(`template boot did not stop cleanly (${JSON.stringify(exitInfo)})`);
            }, builderFingerprint);
        }
        if (tmpl) {
            try {
                fs.cpSync(tmpl, baseEnv.PGLITE_DIR, { recursive: true });
                try { return await bootOnce(); }
                catch (e) {
                    try { fs.rmSync(baseEnv.PGLITE_DIR, { recursive: true, force: true }); } catch { /* */ }
                    return await bootOnce();
                }
            } catch { try { fs.rmSync(baseEnv.PGLITE_DIR, { recursive: true, force: true }); } catch { /* */ } return bootOnce(); }
        }
        return bootOnce();
    }

    // In-process: the route-dump + no-egress preload, then env, then the server module.
    require(dump.NODE_OPTIONS.replace('--require ', ''));
    Object.assign(process.env, baseEnv, dump, env);
    // The preload (test/helpers/pg-preload.mjs) loads server/config.js before a test's environment exists.
    // Refresh that same object in place — every module holds this reference — so the booted server reads
    // the test's env (ports, keys, ADMIN_USERNAME), not the runner's.
    const configPath = require.resolve(path.join(ROOT, 'server', 'config.js'));
    const config = require(configPath);
    delete require.cache[configPath];
    Object.assign(config, require(configPath));
    let out = '';
    for (const stream of [process.stdout, process.stderr]) {
        const write = stream.write.bind(stream);
        stream.write = (chunk, ...rest) => { out += String(chunk); return write(chunk, ...rest); };
    }
    const t0 = Date.now();
    const { app, server } = await require(path.join(ROOT, 'server', 'index.js')).ready;
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    if (Date.now() - t0 > timeoutMs) throw new Error(`server did not answer within ${timeoutMs} ms:\n${out}`);
    return {
        base: `http://127.0.0.1:${server.address().port}`, port: server.address().port, dir, app, server,
        logs: () => out,
        stop: () => new Promise((resolve) => { server.close(() => resolve()); }),
    };
}

module.exports = { bootServer, freePort, ROOT };
