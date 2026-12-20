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

// ── Child-boot PGlite template (S1218-1900-NET PR4; review rounds 12-18) ──────
// A child server boot pays full PGlite init + every migration (~9-14 s with the
// seed). The template caches SCHEMA ONLY: the builder runs the migrations on a
// fresh data dir and closes it cleanly; no server ever boots on it, so no seed
// values (default admin, issuer, internal URLs -- all caller-dependent) are
// baked in. Every child boot seeds fresh with its own env, exactly as an
// untemplated boot does; only the migrate step is skipped. Guarantees:
//  - Publish: builders build in a UNIQUE temp dir and publish by atomic rename
//    only after the migrate+close completes; a failed build discards its temp
//    and falls back to a fresh boot. The lock never gets broken or renamed --
//    it only elects a polite builder; anyone else polls briefly for the
//    publish, then builds isolated (wasted work at worst, never shared state).
//  - Identity: sha256 over migrations/ + server/ + package-lock.json + this
//    file (the builder recipe), so any schema/code/dependency change rebuilds.
//  - A cached boot that fails retries once from fresh data, if there is time left.
// OV_TEST_TEMPLATE=0 turns the whole thing off; any template failure falls back.
function templateKey() {
    const h = crypto.createHash('sha256');
    try { h.update(fs.readFileSync(path.join(ROOT, 'package-lock.json'))); } catch { /* no lockfile */ }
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
async function ensureChildTemplate(buildChild, bootDeadline = Infinity) {
    if (/^(0|false|off|no)$/i.test(String(process.env.OV_TEST_TEMPLATE || '').trim())) return null;
    try {
        const root = path.join(os.tmpdir(), `ov-net-child-template-${templateKey()}`);
        const dataDir = path.join(root, 'pglite');
        const ready = path.join(root, 'ready');
        const published = () => fs.existsSync(ready) && fs.existsSync(dataDir);
        if (published()) return dataDir;
        const lock = `${root}.lock`;
        const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`;
        let elected = false;
        // Election, with one prompt re-election: if the builder fails it releases the lock
        // without publishing, and a waiter that only polled the pid would idle out its whole
        // wait. A vanished lock (or a dead holder) breaks the wait at once and the waiters
        // race to re-elect; a second failure falls through to the isolated build below, as
        // before. The lock is never removed or renamed by anyone but its holder (token check
        // in the finally below). Both rounds share main's short election window
        // and the overall boot deadline.
        const deadline = Math.min(bootDeadline, performance.now() + 8000);
        for (let round = 0; round < 2 && !elected; round++) {
            try { fs.writeFileSync(lock, token, { flag: 'wx' }); elected = true; }
            catch (e) { if (e.code !== 'EEXIST') throw e; }
            if (elected) break;
            while (performance.now() < deadline && !published()) {
                let holderPid = 0;
                try { holderPid = parseInt(fs.readFileSync(lock, 'utf8'), 10) || 0; }
                catch { break; }   // lock released: the builder failed (or just published) -- re-elect now, do not idle
                if (holderPid && holderPid !== process.pid) {
                    try { process.kill(holderPid, 0); } catch { break; }
                }
                const left = deadline - performance.now();
                if (left > 0) await new Promise(r => setTimeout(r, Math.min(100, Math.ceil(left))));
            }
            if (published()) return dataDir;
        }
        const tmpRoot = `${root}.build.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
        try {
            const tmpData = path.join(tmpRoot, 'pglite');
            if (performance.now() >= bootDeadline) return null;
            fs.mkdirSync(tmpData, { recursive: true });
            await buildChild(tmpData);
            if (performance.now() >= bootDeadline) {
                fs.rmSync(tmpRoot, { recursive: true, force: true });
                return null;
            }
            fs.writeFileSync(path.join(tmpRoot, 'ready'), '1');
            try { fs.renameSync(tmpRoot, root); return dataDir; }
            catch {
                // Lost the publish race: the winner's canonical dir stands.
                try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
                return published() ? dataDir : null;
            }
        } catch {
            try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* */ }
            return null;
        } finally {
            if (elected) { try { if (fs.readFileSync(lock, 'utf8') === token) fs.rmSync(lock, { force: true }); } catch { /* already gone */ } }
        }
    } catch { return null; }
}

/** Schema-only template builder: migrate a fresh dir-backed PGlite and close it (no server ever boots on it, so nothing caller-dependent is seeded in). */
async function buildChildTemplate(dataDir) {
    const { createDb } = require('openvibe-sdk/db');
    const db = createDb({ pglite: dataDir, service: 'network-test-template' });
    try { await db.migrate({ dir: path.join(ROOT, 'migrations') }); }
    finally { await db.close(); }
}

/**
 * Copies the child-boot schema template to `destDir` (a directory the caller owns), for tests
 * that spawn server/index.js themselves and still need the raw child handle (e.g. to SIGTERM it).
 * Resolves true when the copy landed; false means the caller boots on a fresh directory, exactly
 * as it did before templates existed. The copy is schema-only: the spawned server seeds fresh
 * with its own env, as an untemplated boot does.
 */
async function copyChildTemplate(destDir) {
    try {
        const tmpl = await ensureChildTemplate(buildChildTemplate);
        if (!tmpl) return false;
        fs.mkdirSync(path.dirname(destDir), { recursive: true });
        const tmp = `${destDir}.copy-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
        try {
            fs.cpSync(tmpl, tmp, { recursive: true });
            fs.rmSync(destDir, { recursive: true, force: true });
            fs.renameSync(tmp, destDir);
        } catch (e) {
            try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
            throw e;
        }
        return true;
    } catch { return false; }
}

function freePort(avoid) {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const { port } = s.address();
            if (port !== avoid) return s.close(() => resolve(port));
            // Keep the reused port bound while the OS assigns another.
            freePort().then(fresh => s.close(() => resolve(fresh)), err => s.close(() => reject(err)));
        });
    });
}

const CHILD_CLOSE_WAIT_MS = 3000;
const CHILD_NOT_CLOSED = 'OV_TEST_CHILD_NOT_CLOSED';

function childLifetime(proc) {
    let failure = null;
    let exited = null;
    let closed = false;
    proc.on('error', error => { failure = error; });
    proc.once('exit', (code, sig) => { exited = { code, sig }; });
    const done = new Promise(resolve => proc.once('close', (code, sig) => {
        exited ||= { code, sig };
        closed = true;
        resolve(true);
    }));
    async function waitForClose() {
        if (closed) return true;
        let timer;
        try {
            return await Promise.race([done, new Promise(resolve => {
                timer = setTimeout(() => resolve(false), CHILD_CLOSE_WAIT_MS);
            })]);
        } finally { clearTimeout(timer); }
    }
    function problem() {
        if (failure) return failure.message;
        if (exited) return JSON.stringify(exited);
        return null;
    }
    function signal(name) {
        try { proc.kill(name); } catch { /* still require close before cleanup */ }
    }
    async function terminate(graceful) {
        if (closed) return true;
        if (graceful && !exited && !failure) {
            signal('SIGTERM');
            if (await waitForClose()) return true;
        }
        if (!exited && !closed) signal('SIGKILL');
        return waitForClose();
    }
    return { problem, terminate };
}

async function bootServer({ env = {}, child = false, timeoutMs = 60000 } = {}) {
    if (child && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw new RangeError('child timeoutMs must be positive and finite');
    const started = child ? performance.now() : 0;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-boot-'));
    const dump = routeDumpEnv(dir);
    // Match server/config.js's interpretation of a caller-supplied PORT.
    const fixedPort = env.PORT == null ? null : (parseInt(env.PORT, 10) || 4000);
    const ports = port => ({ PORT: String(port), OV_NETWORK_INTERNAL_URL: `http://127.0.0.1:${port}` });
    const baseEnv = {
        NODE_ENV: 'test', HOST: '127.0.0.1', PGLITE_DIR: path.join(dir, 'pglite'),
        AVATAR_PATH: path.join(dir, 'avatars'),
        JWT_PRIVATE_KEY: path.join(dir, 'none.pem'), JWT_PUBLIC_KEY: path.join(dir, 'none.pub.pem'),
        BOOTSTRAP_PROFILE: 'local-dev',
        OV_LIVE_INTERNAL_URL: 'http://127.0.0.1:9', OV_TOOLS_INTERNAL_URL: 'http://127.0.0.1:9',
        OV_GAMES_INTERNAL_URL: 'http://127.0.0.1:9', OV_MEDIA_INTERNAL_URL: 'http://127.0.0.1:9', OV_CHAT_INTERNAL_URL: 'http://127.0.0.1:9',
        OV_AI_INTERNAL_URL: 'http://127.0.0.1:9', OV_MAIL_INTERNAL_URL: 'http://127.0.0.1:9',
    };

    if (child) {
        // Template preparation, primary boot and fallback all draw from one startup budget.
        const deadline = started + timeoutMs;
        const timeLeft = () => deadline - performance.now();
        const timedOut = (out = '') => Object.assign(new Error(`server did not answer within ${timeoutMs} ms:\n${out}`), { code: 'OV_TEST_BOOT_TIMEOUT' });
        let previousPort;
        const bootOnce = async () => {
            if (timeLeft() <= 0) throw timedOut();
            const port = fixedPort ?? await freePort(previousPort);
            if (timeLeft() <= 0) throw timedOut();
            previousPort = port;
            const childEnv = { PATH: process.env.PATH, HOME: dir, ...baseEnv, ...ports(port), ...dump, ...env };
            const launch = ['-r', dump.NODE_OPTIONS.replace('--require ', ''), '-r', path.join(__dirname, 'boot-child-listen.js'), path.join(ROOT, 'server', 'index.js')];
            const proc = spawn(process.execPath, launch, { cwd: dir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
            let out = '';
            let listening = false;
            proc.on('message', (m) => { if (m?.type === 'network-test-listening' && m.port === port) listening = true; });
            proc.stdout.on('data', (d) => { out += d; });
            proc.stderr.on('data', (d) => { out += d; });
            const lifetime = childLifetime(proc);
            const base = `http://127.0.0.1:${port}`;
            try {
                for (;;) {
                    const problem = lifetime.problem();
                    if (problem) throw new Error(`server exited early (${problem}):\n${out}`);
                    const remaining = timeLeft();
                    if (remaining <= 0) throw timedOut(out);
                    if (listening) {
                        try {
                            const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(Math.ceil(Math.min(remaining, 1000))) });
                            if (r.ok && !lifetime.problem() && timeLeft() > 0) break;
                        } catch { /* listening, but not healthy yet */ }
                    }
                    await new Promise(r => setTimeout(r, Math.max(0, Math.min(timeLeft(), 100))));
                }
            } catch (error) {
                // Sending SIGKILL is not an exit fence. Keep the directory and port
                // untouched until the child has actually closed, or fail this boot.
                if (!await lifetime.terminate(false)) {
                    const unclosed = new Error(`${error.message}\nserver did not close; not retrying`, { cause: error });
                    unclosed.code = CHILD_NOT_CLOSED;
                    throw unclosed;
                }
                // Close has drained stderr; only a bind failure earns a retry without a template.
                if (!listening && /\bEADDRINUSE\b/.test(out)) error.code = 'EADDRINUSE';
                throw error;
            }
            return {
                base, port, dir, logs: () => out,
                stop: async () => {
                    if (!await lifetime.terminate(true)) throw new Error('test server did not close');
                    // The child has closed: remove this boot's own scratch dir (its PGlite
                    // data). A stop that throws above leaves the directory untouched.
                    fs.rmSync(dir, { recursive: true, force: true });
                },
            };
        };
        // Only prepare and remove the PGlite directory owned by this helper.
        const ownsDb = !env.PGLITE_DIR && !env.DATABASE_URL;
        try {
            let fromTemplate = false;
            if (ownsDb) {
                let templateTimer;
                let tmpl;
                try {
                    tmpl = await Promise.race([
                        ensureChildTemplate(buildChildTemplate, deadline),
                        new Promise((_, reject) => { templateTimer = setTimeout(() => reject(timedOut()), Math.max(1, Math.ceil(timeLeft()))); }),
                    ]);
                } finally { clearTimeout(templateTimer); }
                if (tmpl) {
                    try { fs.cpSync(tmpl, baseEnv.PGLITE_DIR, { recursive: true }); fromTemplate = true; }
                    catch { fs.rmSync(baseEnv.PGLITE_DIR, { recursive: true, force: true }); }
                }
            }
            try { return await bootOnce(); }
            catch (error) {
                const collision = fixedPort === null && error.code === 'EADDRINUSE';
                if (error.code === CHILD_NOT_CLOSED || timeLeft() <= 0 || !ownsDb || (!fromTemplate && !collision)) throw error;
                // A closed failed child cannot still write here. Clear only our PGlite
                // data before starting the one fallback with the remaining budget.
                fs.rmSync(baseEnv.PGLITE_DIR, { recursive: true, force: true });
                return await bootOnce();
            }
        } catch (error) {
            // Only a terminal failure may remove scratch, and only with no child still using it.
            if (error.code !== CHILD_NOT_CLOSED) {
                try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep the boot error */ }
            }
            throw error;
        }
    }

    // In-process: the route-dump + no-egress preload, then env, then the server module.
    require(dump.NODE_OPTIONS.replace('--require ', ''));
    Object.assign(process.env, baseEnv, ports(fixedPort ?? await freePort()), dump, env);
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

module.exports = { bootServer, freePort, ROOT, copyChildTemplate };
