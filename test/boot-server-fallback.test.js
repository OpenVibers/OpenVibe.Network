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
const original = { spawn: childProcess.spawn, createDb: sdk.createDb, fetch: global.fetch, timeout: global.setTimeout, createServer: net.createServer };
const saved = Object.fromEntries(['TMPDIR', 'TEMP', 'TMP', 'OV_TEST_TEMPLATE'].map(key => [key, process.env[key]]));
Object.assign(process.env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp, OV_TEST_TEMPLATE: '1' });
let closedTemplates = 0;
sdk.createDb = ({ pglite }) => ({
    async migrate() { fs.writeFileSync(path.join(pglite, marker), 'fixture'); },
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
childProcess.spawn = (_exe, args, { cwd, env }) => {
    const first = scenario.spawns++ === 0;
    const preload = args[1];
    scenario.boots.push({ port: Number(env.PORT), internal: env.OV_NETWORK_INTERNAL_URL });
    assert.equal(args[0], '-r');
    assert.ok(fs.statSync(cwd).isDirectory(), 'each spawn starts in the helper scratch directory');
    assert.ok(fs.statSync(preload).isFile(), 'each spawn has a real preload file');
    assert.equal(path.dirname(preload), cwd);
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
        } else assert.equal(fs.existsSync(path.join(scenario.data, marker)), true);
        if (scenario.mode === 'spawn-error' || scenario.mode === 'addr-in-use') process.nextTick(() => {
            if (scenario.mode === 'spawn-error') proc.emit('error', new Error('fixture spawn refusal'));
            else {
                proc.stderr.write('bind EADDRINUSE on the first port');
                proc.emit('exit', 1, null);
            }
            original.timeout(() => {
                scenario.firstClosed = true;
                proc.emit('close', scenario.mode === 'spawn-error' ? -1 : 1, null);
            }, 120);
        });
    } else {
        assert.equal(scenario.firstClosed, true, 'do not spawn retry before prior close');
        assert.equal(cwd, scenario.cwd, 'fallback uses the same scratch directory');
        assert.equal(preload, scenario.preload, 'fallback uses the same preload');
        if (scenario.mode === 'addr-in-use') {
            assert.notEqual(scenario.boots[0].port, scenario.boots[1].port, 'retry must not use the occupied port');
        }
        assert.equal(env.PGLITE_DIR, scenario.data);
        assert.equal(fs.existsSync(path.join(scenario.data, marker)), false, 'retry starts from a clean owned directory');
    }
    proc.kill = signal => {
        scenario.signals.push(signal);
        if (first && scenario.mode === 'stuck') return true;
        if (first && (scenario.mode === 'spawn-error' || scenario.mode === 'addr-in-use')) return false; // no running process to signal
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
    return proc;
};
global.fetch = async url => {
    scenario.health.push(url);
    return { ok: scenario.spawns > 1 && scenario.mode !== 'terminal' };
};
const { bootServer } = require('./helpers/boot-server');

function newScenario(mode, ports = [24301, 24302]) {
    scenario = { mode, ports, boots: [], health: [], spawns: 0, signals: [], firstClosed: false };
}

(async () => {
    // The OS may offer the failed port again after it briefly becomes free; keep looking.
    newScenario('addr-in-use', [24301, 24301, 24302]);
    const replaced = await bootServer({ child: true, timeoutMs: 40 });
    assert.equal(replaced.port, 24302);
    assert.equal(replaced.base, 'http://127.0.0.1:24302');
    assert.deepEqual(scenario.boots, [
        { port: 24301, internal: 'http://127.0.0.1:24301' },
        { port: 24302, internal: 'http://127.0.0.1:24302' },
    ]);
    assert.equal(scenario.health.at(-1), replaced.base + '/api/health');
    await replaced.stop();

    for (const mode of ['timeout', 'spawn-error']) {
        newScenario(mode);
        const child = await bootServer({ child: true, timeoutMs: 40 });
        await child.stop();
        assert.equal(fs.existsSync(scenario.cwd), false, 'a successful stop cleans its scratch');
        assert.ifError(scenario.cleanupError);
        assert.equal(scenario.spawns, 2, 'one cached attempt, one fresh retry');
        assert.equal(scenario.signals.at(-1), 'SIGTERM', 'normal stop remains graceful');
    }
    newScenario('timeout', []);
    const fixed = await bootServer({ child: true, timeoutMs: 40, env: { PORT: '24305' } });
    assert.equal(fixed.port, 24305);
    assert.equal(fixed.base, 'http://127.0.0.1:24305');
    assert.deepEqual(scenario.boots, Array(2).fill({ port: 24305, internal: fixed.base }), 'caller port stays fixed');
    assert.equal(scenario.health.at(-1), fixed.base + '/api/health');
    await fixed.stop();

    newScenario('timeout');
    const custom = await bootServer({ child: true, timeoutMs: 40, env: { OV_NETWORK_INTERNAL_URL: 'http://127.0.0.1:7' } });
    assert.equal(custom.port, 24302);
    assert.deepEqual(scenario.boots, [
        { port: 24301, internal: 'http://127.0.0.1:7' },
        { port: 24302, internal: 'http://127.0.0.1:7' },
    ], 'explicit service URL is not replaced by the new port');
    await custom.stop();

    newScenario('terminal');
    await assert.rejects(bootServer({ child: true, timeoutMs: 40 }), /did not answer/);
    assert.equal(scenario.spawns, 2, 'a terminal fallback failure is not retried again');
    assert.equal(fs.existsSync(scenario.cwd), false, 'only a terminal failure cleans the shared scratch');
    assert.equal(closedTemplates, 1, 'subsequent fixture reused the closed template');

    newScenario('stuck');
    // Accelerate only the bounded shutdown wait so this negative control is fast.
    global.setTimeout = (fn, ms, ...args) => original.timeout(fn, ms === 3000 ? 20 : ms, ...args);
    await assert.rejects(bootServer({ child: true, timeoutMs: 40 }), e => e.code === 'OV_TEST_CHILD_NOT_CLOSED');
    assert.deepEqual(scenario.signals, ['SIGKILL']);
    assert.equal(scenario.spawns, 1, 'a child that does not close cannot be followed by another');
    assert.equal(fs.existsSync(path.join(scenario.data, marker)), true, 'unclosed child retains its directory');
    assert.equal(fs.existsSync(scenario.preload), true, 'unclosed child retains its preload too');
    global.setTimeout = original.timeout;

    newScenario('external');
    scenario.external = path.join(tmp, 'caller-owned-db');
    fs.mkdirSync(scenario.external);
    fs.writeFileSync(path.join(scenario.external, 'keep'), 'caller owns this');
    await assert.rejects(bootServer({ child: true, env: { PGLITE_DIR: scenario.external }, timeoutMs: 40 }), /did not answer/);
    assert.equal(scenario.spawns, 1, 'caller-owned database does not use the template or retry');
    assert.equal(fs.readFileSync(path.join(scenario.external, 'keep'), 'utf8'), 'caller owns this');
    assert.equal(fs.existsSync(scenario.cwd), false);

    newScenario('pg');
    scenario.external = 'postgresql://127.0.0.1:9/fixture'; // synthetic spawn: no database connection
    await assert.rejects(bootServer({ child: true, env: { DATABASE_URL: scenario.external }, timeoutMs: 40 }), /did not answer/);
    assert.equal(scenario.spawns, 1, 'external PostgreSQL never enters the template fallback');
    assert.equal(fs.existsSync(scenario.cwd), false);
    console.log('boot-server fallback: waits for close, takes a fresh port, preserves overrides and retry cwd/preload, cleans terminal scratch, preserves caller-owned data');
})().then(() => process.exitCode = 0).catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
    net.createServer = original.createServer;
    childProcess.spawn = original.spawn;
    sdk.createDb = original.createDb;
    global.fetch = original.fetch;
    global.setTimeout = original.timeout;
    for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
});
