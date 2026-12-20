'use strict';

// Execute the ordinary helper with a virtual clock, tmp filesystem, child and health probe.
// No child server, database, browser, or network is started. The preload factory is a stub.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = readFileSync(path.join(__dirname, 'helpers/boot-server.js'), 'utf8');
const template = '/virtual/tmp/ov-net-child-template-' + 'a'.repeat(16);
const childDir = '/virtual/tmp/owned-child';
const dbDir = childDir + '/pglite';

function harness({ warm = false, foreign = false, releaseAt, buildDelay = 0, plans = [] } = {}) {
    let now = 0, nextId = 0, nonce = 0;
    const jobs = new Map();
    const events = [];
    const children = [];
    const paths = new Map();
    if (warm) { paths.set(template + '/ready', 'ready'); paths.set(template + '/pglite', 'schema'); }
    if (foreign) paths.set(template + '.lock', '999:1:owner');
    const missing = () => Object.assign(new Error('not found'), { code: 'ENOENT' });
    function later(fn, ms) {
        const id = ++nextId;
        jobs.set(id, { id, at: now + ms, fn });
        return id;
    }
    const sleep = ms => new Promise(resolve => later(resolve, ms));
    if (foreign && releaseAt !== undefined) later(() => paths.delete(template + '.lock'), releaseAt);
    const record = (kind, detail) => events.push({ kind, detail, at: now });
    const fs = {
        existsSync: p => paths.has(p),
        readFileSync(p) { if (p.startsWith('/checkout/')) return Buffer.from('source'); if (!paths.has(p)) throw missing(); return paths.get(p); },
        readdirSync: () => [],
        mkdtempSync(p) { assert.equal(p, '/virtual/tmp/ov-boot-'); return childDir; },
        mkdirSync(p) { paths.set(p, 'dir'); },
        writeFileSync(p, value, options) {
            if (options?.flag === 'wx' && paths.has(p)) throw Object.assign(new Error('lock held'), { code: 'EEXIST' });
            paths.set(p, value);
        },
        cpSync(_src, dest) { paths.set(dest, 'cached'); record('copy', dest); },
        rmSync(p) {
            record('remove', p);
            for (const k of [...paths.keys()]) if (k === p || k.startsWith(p + '/')) paths.delete(k);
        },
        renameSync(from, to) {
            record('publish', to);
            for (const [k, v] of [...paths]) if (k === from || k.startsWith(from + '/')) {
                paths.delete(k); paths.set(to + k.slice(from.length), v);
            }
        },
    };
    let nextPort = 9000;
    const net = { createServer: () => {
        const port = nextPort++;
        return {
            once() {},
            listen(_port, _host, done) { done(); },
            address: () => ({ port }),
            close(done) { done(); },
        };
    } };
    const crypto = {
        createHash: () => ({ update() { return this; }, digest: () => 'a'.repeat(64) }),
        randomBytes: n => Buffer.from(String(++nonce).padStart(n, '0')),
    };
    function spawn(_node, _args, { env }) {
        const plan = plans[children.length] || {};
        const child = new EventEmitter();
        const started = now;
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        later(() => child.emit('message', { type: 'network-test-listening', port: Number(env.PORT) }), 0);
        if (plan.exitAfter !== undefined) later(() => {
            child.emit('exit', 1, null);
            later(() => { record('close', 'exit'); child.emit('close', 1, null); }, plan.closeDelay || 0);
        }, plan.exitAfter);
        child.kill = signal => {
            record('signal', signal);
            if (plan.closeDelay !== Infinity) later(() => {
                child.emit('exit', null, signal);
                record('close', signal);
                child.emit('close', null, signal);
            }, plan.closeDelay || 0);
            return true;
        };
        children.push({ plan, started, data: env.PGLITE_DIR });
        record('spawn', env.PGLITE_DIR);
        return child;
    }
    const modules = {
        fs, net, path,
        os: { tmpdir: () => '/virtual/tmp' },
        crypto,
        child_process: { spawn },
        '../security-crawl': { routeDumpEnv: () => ({ NODE_OPTIONS: '--require /virtual/unused.cjs' }) },
        'openvibe-sdk/db': { createDb: () => ({
            async migrate() { record('build', null); await sleep(buildDelay); },
            async close() { record('build-close', null); },
        }) },
    };
    const module = { exports: {} };
    vm.runInNewContext(source, {
        module, __filename: '/checkout/test/helpers/boot-server.js', __dirname: '/checkout/test/helpers',
        require: key => {
            assert.ok(Object.hasOwn(modules, key), 'only ordinary stub modules may be reached: ' + key);
            return modules[key];
        },
        Date: { now: () => now }, performance: { now: () => now },
        Buffer, setTimeout: later, clearTimeout: id => jobs.delete(id),
        process: { env: {}, execPath: '/virtual/node', pid: 45, kill(pid, signal) { assert.equal(pid, 999); assert.equal(signal, 0); } },
        AbortSignal: { timeout: ms => ms },
        async fetch(_url, { signal }) {
            const { plan, started } = children.at(-1);
            assert.ok(signal >= 1 && signal <= 1000, 'probes stay bounded');
            if (plan.onProbe) return plan.onProbe(now, started, signal, sleep);
            return { ok: Number.isFinite(plan.readyAfter) && now - started >= plan.readyAfter };
        },
    });
    async function drive(promise) {
        let result;
        promise.then(value => { result = { value }; }, error => { result = { error }; });
        for (let step = 0; step < 10000; step++) {
            // Resolve nested probe/lifetime continuations before advancing the virtual clock.
            for (let turn = 0; turn < 24; turn++) await Promise.resolve();
            if (result) { if (result.error) throw result.error; return result.value; }
            const next = [...jobs.values()].sort((a, b) => a.at - b.at || a.id - b.id)[0];
            assert.ok(next, 'unsettled fixture has no work scheduled');
            jobs.delete(next.id);
            now = next.at;
            next.fn();
        }
        throw new Error('too many virtual ticks');
    }
    return { boot: opts => module.exports.bootServer({ child: true, ...opts }), drive, sleep, events, children, paths, now: () => now };
}

(async () => {
    {
        const h = harness({ buildDelay: 14000 });
        await assert.rejects(h.drive(h.boot({ timeoutMs: 10000 })), { code: 'OV_TEST_BOOT_TIMEOUT' });
        assert.equal(h.children.length, 0, 'template preparation cannot grant a new startup budget');
        assert.equal(h.now(), 10000);
        await h.drive(h.sleep(4000));
        assert.ok(h.events.some(e => e.kind === 'build-close' && e.at === 14000), 'late schema builder closes its own DB');
        assert.ok(!h.events.some(e => e.kind === 'publish'), 'late template is not published');
        assert.ok(!h.paths.has(template + '.lock'), 'the elected builder releases only its own lock');
        assert.ok(![...h.paths.keys()].some(p => p.includes('.build.')), 'late builder removes only its private temporary files');
    }
    {
        const h = harness({ foreign: true });
        await assert.rejects(h.drive(h.boot({ timeoutMs: 200 })), { code: 'OV_TEST_BOOT_TIMEOUT' });
        assert.equal(h.children.length, 0, 'contention shares the same startup deadline');
        assert.equal(h.now(), 200);
        assert.equal(h.paths.get(template + '.lock'), '999:1:owner', 'another builder keeps its lock');
        assert.ok(!h.events.some(e => e.kind === 'build'), 'no isolated template work after expiry');
    }
    {
        const h = harness({ foreign: true, releaseAt: 150, plans: [{ readyAfter: 100 }] });
        await h.drive(h.boot({ timeoutMs: 1500 }));
        assert.deepEqual(h.children.map(c => c.started), [200], 'release wakes a waiter before the election window expires');
        assert.ok(h.events.some(e => e.kind === 'publish'), 'the next elected builder publishes its closed snapshot');
    }
    {
        const h = harness({ warm: true, plans: [
            { closeDelay: 750, onProbe: async (now, start, signal, sleep) => {
                if (now - start < 4500) return { ok: false };
                await sleep(signal);
                return { ok: true };
            } },
        ] });
        await assert.rejects(h.drive(h.boot({ timeoutMs: 5000 })), { code: 'OV_TEST_BOOT_TIMEOUT' });
        assert.deepEqual(h.children.map(c => c.started), [0], 'deadline-edge success is not accepted and no later attempt begins');
        const trace = h.events.map(e => e.kind + ':' + e.detail);
        assert.ok(trace.indexOf('close:SIGKILL') < trace.indexOf('remove:' + childDir), 'do not delete owned scratch before the child really closes');
        assert.equal(h.now(), 5750);
    }
    {
        const h = harness({ warm: true, plans: [{ exitAfter: 1000, closeDelay: 700 }, { readyAfter: 500 }] });
        await h.drive(h.boot({ timeoutMs: 5000 }));
        assert.deepEqual(h.children.map(c => c.started), [0, 1700], 'an early failed child closes before the one allowed retry');
        const trace = h.events.map(e => e.kind + ':' + e.detail);
        assert.ok(trace.indexOf('close:exit') < trace.indexOf('remove:' + dbDir), 'only then is the old cached DB cleared');
        assert.equal(h.now(), 2200);
    }
    {
        const h = harness({ warm: true, plans: [{ exitAfter: 0, closeDelay: 50 }, { closeDelay: 2900 }] });
        await assert.rejects(h.drive(h.boot({ timeoutMs: 200 })), { code: 'OV_TEST_BOOT_TIMEOUT' });
        assert.deepEqual(h.children.map(c => c.started), [0, 100]);
        assert.equal(h.now(), 3100, 'both attempts share 200 ms of startup, plus the final close fence');
    }
    {
        const h = harness({ warm: true, plans: [{ closeDelay: Infinity }] });
        await assert.rejects(h.drive(h.boot({ timeoutMs: 200 })), { code: 'OV_TEST_CHILD_NOT_CLOSED' });
        assert.equal(h.children.length, 1, 'never start a replacement for an owned child without a close event');
        assert.ok(h.paths.has(dbDir), 'keep its still-owned data directory');
        assert.equal(h.now(), 3200, 'failure does not wait beyond the close fence');
    }
    {
        const h = harness({ warm: true, plans: [{ readyAfter: 100 }] });
        await h.drive(h.boot({ timeoutMs: 200, env: { PGLITE_DIR: '/caller/db' } }));
        assert.deepEqual(h.children, [{ plan: { readyAfter: 100 }, started: 0, data: '/caller/db' }]);
        assert.ok(h.events.every(e => !['copy', 'remove', 'build'].includes(e.kind)), 'caller-owned data is only passed through');
    }
    console.log('boot-server-deadline: template contention and re-election, failure cleanup, one deadline and isolated retry passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
