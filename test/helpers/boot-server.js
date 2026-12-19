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
const { performance } = require('node:perf_hooks');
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
//    it only elects a polite builder; anyone else waits up to 60 s for the
//    publish (as openvibe-sdk's snapshot wait does), then builds isolated
//    (wasted work at worst, never shared state).
//  - Identity: sha256 over migrations/ + server/ + package-lock.json + this
//    file (the builder recipe), so any schema/code/dependency change rebuilds.
//  - A cached boot that fails retries once from a fresh dir.
// OV_TEST_TEMPLATE=0 turns the whole thing off; any template failure falls back.
const CHILD_TEMPLATE_WAIT_MS = 60000;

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
async function ensureChildTemplate(buildChild, limit = Infinity) {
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
        // in the finally below) -- it only elects a polite builder. The wait itself matches
        // openvibe-sdk's test-DB snapshot wait (60 s): a schema build is ~9-14 s unloaded and
        // longer than 8 s with test files in parallel, so a short poll only made every waiter
        // rebuild the same migrations concurrently.
        const deadline = Math.min(limit, performance.now() + CHILD_TEMPLATE_WAIT_MS);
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
            if (performance.now() >= limit) return null;
            const tmpData = path.join(tmpRoot, 'pglite');
            fs.mkdirSync(tmpData, { recursive: true });
            await buildChild(tmpData);
            // A timed-out caller can boot fresh, but never remove this builder's open DB or
            // release its lock on its behalf. This function cleans its own temp dir on settlement.
            if (performance.now() >= limit) {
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

// The migration itself may finish after this caller stops waiting. Its own
// cleanup above is still responsible for its lock and files.
async function childTemplateBefore(deadline) {
    const left = deadline - performance.now();
    if (left <= 0) return null;
    let timer;
    try {
        const expired = new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.ceil(left)); });
        return await Promise.race([expired, ensureChildTemplate(buildChildTemplate, deadline)]);
    } finally { clearTimeout(timer); }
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

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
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
        // Share the first readiness window with template work. Reserve one full fresh window
        // and a close fence between attempts. Each failed child still gets its final close fence,
        // so default async startup + cleanup is at most two 60 s windows and two 3 s fences.
        const cachedDeadline = started + timeoutMs;
        const freshLimit = cachedDeadline + CHILD_CLOSE_WAIT_MS + timeoutMs;
        const timeoutError = (out) => new Error('server did not answer within ' + timeoutMs + ' ms:\n' + out);
        const bootOnce = async (deadline) => {
            if (performance.now() >= deadline) throw timeoutError('');
            const childEnv = { PATH: process.env.PATH, HOME: dir, ...baseEnv, ...dump, ...env };
            const proc = spawn(process.execPath, ['-r', dump.NODE_OPTIONS.replace('--require ', ''), path.join(ROOT, 'server', 'index.js')], { cwd: dir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            proc.stdout.on('data', (d) => { out += d; });
            proc.stderr.on('data', (d) => { out += d; });
            const lifetime = childLifetime(proc);
            const base = `http://127.0.0.1:${port}`;
            try {
                for (;;) {
                    const problem = lifetime.problem();
                    if (problem) throw new Error(`server exited early (${problem}):\n${out}`);
                    const remaining = deadline - performance.now();
                    if (remaining <= 0) throw timeoutError(out);
                    try {
                        const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(Math.min(Math.ceil(remaining), 1000)) });
                        if (r.ok && !lifetime.problem() && performance.now() < deadline) break;
                    } catch { /* not listening yet */ }
                    const left = deadline - performance.now();
                    if (left > 0) await new Promise(r => setTimeout(r, Math.min(Math.ceil(left), 100)));
                }
            } catch (error) {
                // Sending SIGKILL is not an exit fence. Keep the directory and port
                // untouched until the child has actually closed, or fail this boot.
                if (!await lifetime.terminate(false)) {
                    const unclosed = new Error(`${error.message}\nserver did not close; not retrying`, { cause: error });
                    unclosed.code = CHILD_NOT_CLOSED;
                    throw unclosed;
                }
                throw error;
            }
            return {
                base, port, dir, logs: () => out,
                stop: async () => {
                    if (!await lifetime.terminate(true)) throw new Error('test server did not close');
                },
            };
        };
        // Only prepare and remove the PGlite directory owned by this helper.
        const ownsDb = !env.PGLITE_DIR && !env.DATABASE_URL;
        const templateDeadline = Math.min(cachedDeadline, started + CHILD_TEMPLATE_WAIT_MS);
        const tmpl = ownsDb ? await childTemplateBefore(templateDeadline) : null;
        if (tmpl && performance.now() < cachedDeadline) {
            try {
                fs.cpSync(tmpl, baseEnv.PGLITE_DIR, { recursive: true });
                return await bootOnce(cachedDeadline);
            } catch (error) {
                if (error.code === CHILD_NOT_CLOSED) throw error;
                // A failed copy or a closed failed child cannot still write here.
                fs.rmSync(baseEnv.PGLITE_DIR, { recursive: true, force: true });
            }
        }
        return bootOnce(Math.min(freshLimit, performance.now() + timeoutMs));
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

module.exports = { bootServer, freePort, ROOT, copyChildTemplate };
