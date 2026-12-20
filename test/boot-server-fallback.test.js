'use strict';

// The template helper must wait for a failed child to close before touching its
// database or reusing its port. Controlled fake exits model that ordering
// without relying on how fast this host reaps a SIGKILLed process.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const childProcess = require('node:child_process');
const sdk = require('openvibe-sdk/db');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-boot-fallback-test-'));
const marker = 'test-schema';
const UNREADY_BOOT_MS = 40;
const original = { spawn: childProcess.spawn, createDb: sdk.createDb, fetch: global.fetch, timeout: global.setTimeout, createServer: net.createServer, performance: global.performance };
const saved = Object.fromEntries(['TMPDIR', 'TEMP', 'TMP', 'OV_TEST_TEMPLATE'].map(key => [key, process.env[key]]));
Object.assign(process.env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp, OV_TEST_TEMPLATE: '1' });
let closedTemplates = 0;
let holdBuilder;
sdk.createDb = ({ pglite }) => ({
    async migrate() {
        if (holdBuilder) await holdBuilder;
        fs.writeFileSync(path.join(pglite, marker), 'fixture');
    },
    async close() { closedTemplates++; },
});

let scenario;
net.createServer = () => {
    const server = new EventEmitter();
    const port = scenario.ports.shift();
    if (scenario.spawns) assert.equal(scenario.firstClosed, true, 'allocate a retry port only after close');
    assert.ok(port, 'the fixture allows only its explicit port allocations');
    server.listen = (_port, _host, ready) => ready();
    server.address = () => ({ port });
    server.close = ready => ready();
    return server;
};
childProcess.spawn = (_exe, args, { cwd, env, stdio }) => {
    const first = scenario.spawns++ === 0;
    const preload = args[1];
    scenario.boots.push({ port: Number(env.PORT), internal: env.OV_NETWORK_INTERNAL_URL });
    assert.equal(args[0], '-r');
    assert.ok(fs.statSync(cwd).isDirectory(), 'each spawn starts in the helper scratch directory');
    assert.ok(fs.statSync(preload).isFile(), 'each spawn has a real preload file');
    assert.equal(path.dirname(preload), cwd);
    assert.equal(args[2], '-r');
    assert.equal(path.basename(args[3]), 'boot-child-listen.js');
    assert.equal(stdio[3], 'ipc', 'readiness is bound to this child');
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    if (first) {
        scenario.cwd = cwd;
        scenario.preload = preload;
        scenario.data = env.PGLITE_DIR;
        if (scenario.mode === 'external') {
            assert.equal(scenario.data, scenario.external);
            assert.equal(fs.existsSync(path.join(scenario.data, marker)), false);
        } else if (scenario.mode === 'pg') {
            assert.equal(env.DATABASE_URL, scenario.external);
            assert.equal(fs.existsSync(path.join(scenario.data, marker)), false);
        } else assert.equal(fs.existsSync(path.join(scenario.data, marker)), !scenario.noTemplate);
        if (scenario.early) process.nextTick(() => {
            if (scenario.collision) {
                // Another channel event/port is not proof this child bound its requested socket.
                proc.emit('message', { type: 'network-test-listening', port: 9999 });
                proc.stderr.write('bind EADDRINUSE on the first port');
                proc.emit('exit', 1, null);
            } else proc.emit('error', new Error('fixture spawn refusal'));
            original.timeout(() => {
                scenario.firstClosed = true;
                if (scenario.mode === 'budget') scenario.elapsedOffset = 600;
                proc.emit('close', scenario.collision ? 1 : -1, null);
            }, 120);
        });
    } else {
        assert.equal(scenario.firstClosed, true, 'do not spawn retry before prior close');
        assert.equal(cwd, scenario.cwd, 'fallback uses the same scratch directory');
        assert.equal(preload, scenario.preload, 'fallback uses the same preload');
        if (scenario.collision) assert.notEqual(scenario.boots[0].port, scenario.boots[1].port, 'retry must not use the occupied port');
        assert.equal(env.PGLITE_DIR, scenario.data);
        assert.equal(fs.existsSync(path.join(scenario.data, marker)), false, 'retry starts from a clean owned directory');
        process.nextTick(() => proc.emit('message', { type: 'network-test-listening', port: Number(env.PORT) }));
    }
    proc.kill = signal => {
        scenario.signals.push(signal);
        if (first && scenario.mode === 'stuck') return true;
        if (first && scenario.early) return false; // no running process to signal
        process.nextTick(() => proc.emit('exit', null, signal));
        original.timeout(() => {
            if (first) {
                if (scenario.mode !== 'external' && scenario.mode !== 'pg') {
                    try {
                        assert.equal(fs.existsSync(path.join(scenario.data, marker)), true, 'do not remove the live child directory');
                    } catch (error) { scenario.cleanupError = error; }
                }
                scenario.firstClosed = true;
            }
            proc.emit('close', null, signal);
        }, first ? 60 : 1);
        return true;
    };
    if (first && ['stuck', 'external', 'pg'].includes(scenario.mode)) scenario.elapsedOffset = UNREADY_BOOT_MS;
    return proc;
};
global.fetch = async url => {
    scenario.health.push(url);
    if (scenario.mode === 'budget') scenario.elapsedOffset += 600; // a successful health reply arrived beyond the shared deadline
    if (scenario.spawns === 1 && scenario.collision) return { ok: true }; // a different fixture listener on that port
    return { ok: scenario.spawns > 1 };
};
const { bootServer } = require('./helpers/boot-server');

function newScenario(mode, ports = [24301, 24302], noTemplate = false) {
    const collision = mode === 'addr-in-use';
    const early = collision || mode === 'spawn-error' || mode === 'budget';
    scenario = { mode, ports, collision, early, noTemplate, boots: [], health: [], spawns: 0, signals: [], firstClosed: false, elapsedOffset: 0 };
}

// The fake child controls when these cases spend their budget. Host scheduler, filesystem and fake
// port preparation are not the conditions under test here. Leave real timers and bootServer alone.
async function withFixtureClock(fn) {
    global.performance = { now: () => scenario.elapsedOffset };
    try { return await fn(); }
    finally { global.performance = original.performance; }
}

(async () => {
    // The OS may offer the failed port again after it briefly becomes free; keep looking.
    // Check both a cached boot and fresh owned scratch when the cache is disabled or its copy fails.
    for (const cache of ['cached', 'disabled', 'unavailable']) {
        process.env.OV_TEST_TEMPLATE = cache === 'disabled' ? '0' : '1';
        const copy = fs.cpSync;
        if (cache === 'unavailable') fs.cpSync = () => { throw new Error('fixture cannot copy cached data'); };
        try {
            newScenario('addr-in-use', [24301, 24301, 24302], cache !== 'cached');
            const replaced = await bootServer({ child: true, timeoutMs: 1500 });
            assert.equal(replaced.port, 24302);
            assert.equal(replaced.base, 'http://127.0.0.1:24302');
            assert.deepEqual(scenario.boots, [
                { port: 24301, internal: 'http://127.0.0.1:24301' },
                { port: 24302, internal: 'http://127.0.0.1:24302' },
            ]);
            assert.deepEqual(scenario.health, [replaced.base + '/api/health'], 'never probe another listener before the child binds');
            await replaced.stop();
            assert.equal(fs.existsSync(scenario.cwd), false);
        } finally { fs.cpSync = copy; }
    }
    newScenario('spawn-error');
    const child = await bootServer({ child: true, timeoutMs: 1500 });
    await child.stop();
    assert.equal(fs.existsSync(scenario.cwd), false, 'a successful stop cleans its scratch');
    assert.ifError(scenario.cleanupError);
    assert.equal(scenario.spawns, 2, 'one cached attempt, one fresh retry');
    assert.equal(scenario.signals.at(-1), 'SIGTERM', 'normal stop remains graceful');

    newScenario('spawn-error', []);
    const fixed = await bootServer({ child: true, timeoutMs: 1500, env: { PORT: '24305' } });
    assert.equal(fixed.port, 24305);
    assert.equal(fixed.base, 'http://127.0.0.1:24305');
    assert.deepEqual(scenario.boots, Array(2).fill({ port: 24305, internal: fixed.base }), 'caller port stays fixed');
    assert.equal(scenario.health.at(-1), fixed.base + '/api/health');
    await fixed.stop();

    newScenario('spawn-error');
    const custom = await bootServer({ child: true, timeoutMs: 1500, env: { OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:7' } });
    assert.equal(custom.port, 24302);
    assert.deepEqual(scenario.boots, [
        { port: 24301, internal: 'http://127.0.0.1:7' },
        { port: 24302, internal: 'http://127.0.0.1:7' },
    ], 'explicit service URL is not replaced by the new port');
    await custom.stop();

    newScenario('budget');
    await withFixtureClock(() =>
        assert.rejects(bootServer({ child: true, timeoutMs: 1000 }), /did not answer within 1000 ms/));
    assert.equal(scenario.spawns, 2, 'no third attempt, and the second did not get a fresh budget');
    assert.equal(scenario.health.length, 1, 'a late 200 after the child binds is still too late');
    assert.equal(fs.existsSync(scenario.cwd), false, 'terminal failure cleans the shared scratch');
    assert.equal(closedTemplates, 1, 'subsequent fixtures reused the closed template');

    newScenario('stuck');
    // Hold the startup clock through template lookup and port selection. The spawn
    // fixture spends this budget only once the child exists and can refuse to close.
    global.performance = { now: () => scenario.elapsedOffset };
    global.setTimeout = (fn, ms, ...args) => original.timeout(fn, ms === 3000 ? 20 : ms, ...args);
    try {
        await assert.rejects(bootServer({ child: true, timeoutMs: UNREADY_BOOT_MS }), e => e.code === 'OV_TEST_CHILD_NOT_CLOSED');
    } finally {
        global.performance = original.performance;
        global.setTimeout = original.timeout;
    }
    assert.deepEqual(scenario.signals, ['SIGKILL']);
    assert.equal(scenario.spawns, 1, 'a child that does not close cannot be followed by another');
    assert.equal(fs.existsSync(path.join(scenario.data, marker)), true, 'unclosed child retains its directory');
    assert.equal(fs.existsSync(scenario.preload), true, 'unclosed child retains its preload too');

    newScenario('external');
    scenario.external = path.join(tmp, 'caller-owned-db');
    fs.mkdirSync(scenario.external);
    fs.writeFileSync(path.join(scenario.external, 'keep'), 'caller owns this');
    await withFixtureClock(() => assert.rejects(
        bootServer({ child: true, env: { PGLITE_DIR: scenario.external }, timeoutMs: UNREADY_BOOT_MS }), /did not answer/));
    assert.equal(scenario.spawns, 1, 'caller-owned database does not use the template or retry');
    assert.equal(fs.readFileSync(path.join(scenario.external, 'keep'), 'utf8'), 'caller owns this');
    assert.equal(fs.existsSync(scenario.cwd), false);

    newScenario('pg');
    scenario.external = 'postgresql://127.0.0.1:9/fixture'; // synthetic spawn: no database connection
    await withFixtureClock(() => assert.rejects(
        bootServer({ child: true, env: { DATABASE_URL: scenario.external }, timeoutMs: UNREADY_BOOT_MS }), /did not answer/));
    assert.equal(scenario.spawns, 1, 'external PostgreSQL never enters the template fallback');
    assert.equal(fs.existsSync(scenario.cwd), false);
    const cold = path.join(tmp, 'cold');
    fs.mkdirSync(cold);
    Object.assign(process.env, { TMPDIR: cold, TEMP: cold, TMP: cold });
    newScenario('slow-builder');
    let releaseBuilder;
    holdBuilder = new Promise(resolve => { releaseBuilder = resolve; });
    try {
        await assert.rejects(bootServer({ child: true, timeoutMs: 120 }), /did not answer within 120 ms/);
        assert.equal(scenario.spawns, 0, 'template setup has the same deadline as boot');
    } finally { releaseBuilder(); }
    for (let attempts = 0; attempts < 50 && fs.readdirSync(cold).length; attempts++) await new Promise(resolve => original.timeout(resolve, 10));
    assert.deepEqual(fs.readdirSync(cold), [], 'expired builder finishes closing and erases only its own scratch');
    console.log('boot-server fallback: child-owned readiness, fresh cached and uncached retries, one deadline, and scoped cleanup');
})().then(() => process.exitCode = 0).catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
    net.createServer = original.createServer;
    childProcess.spawn = original.spawn;
    sdk.createDb = original.createDb;
    global.fetch = original.fetch;
    global.setTimeout = original.timeout;
    global.performance = original.performance;
    for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
});
