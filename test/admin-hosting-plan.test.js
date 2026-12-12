'use strict';
// The admin panel's Hosting tab, live (the owner, 2026-12-12: "Remove and/or rewrite this page based on latest info and
// make it dynamically detect specs … and consider the shared nodes"): GET /api/admin/hosting-plan is admin only and
// measures production on the machine it runs on (CPU, load, memory, disks, PostgreSQL, the openvibe services, GPUs) and
// says what needs a look; the page adds the shared nodes from /api/v1/machines. No hand-written snapshot is left.
//   node test/admin-hosting-plan.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { measure, LIVE, HISTORY } = require('../server/admin/hosting-plan');

const GB = 1e9;
const fakeOs = (load) => ({
    cpus: () => Array.from({ length: 12 }, () => ({ model: 'AMD Ryzen 5 5600X 6-Core Processor' })), loadavg: () => load,
    totalmem: () => 64 * GB, freemem: () => 40 * GB, hostname: () => 'ov-hil1', type: () => 'Linux', release: () => '6.8.0', uptime: () => 3 * 86400,
});
const fakeFs = (freeRoot) => ({
    readFileSync: (p) => { if (p === '/proc/meminfo') return 'MemTotal:       65536000 kB\nMemFree:  1000 kB\nMemAvailable:   41943040 kB\n'; throw new Error('no'); },
    statfsSync: (m) => {
        if (m === '/') return { type: 1, bsize: 4096, blocks: (1000 * GB) / 4096, bavail: (freeRoot * GB) / 4096 };
        if (m === '/var/lib/postgresql') return { type: 1, bsize: 4096, blocks: (1000 * GB) / 4096, bavail: (freeRoot * GB) / 4096 };   // the same filesystem: once
        throw new Error('ENOENT');
    },
});
const fakeExec = (bin, args, opts, cb) => {
    if (bin === 'systemctl') return cb(null, 'openvibe-live.service loaded active running OpenVibe.Live\nopenvibe-network.service loaded active running OpenVibe.Network\nsomething-else.service loaded active running X\n');
    if (bin === 'nvidia-smi') return cb(null, 'NVIDIA RTX 4000 Ada Generation, 20475, 37\n');
    return cb(new Error('no'));
};
const fakeDb = (allowed) => ({ prepare: (sql) => ({ get: async () => {
    if (/FROM pg_database/.test(sql)) { if (!allowed) throw new Error('permission denied'); return { n: 41, bytes: String(212 * GB) }; }
    return { bytes: String(3 * GB) };
} }) });

(async () => {
    // A calm machine.
    let m = await measure({ os: fakeOs([1.1, 1.5, 1.2]), fs: fakeFs(400), execFile: fakeExec, db: fakeDb(true), now: () => new Date('2026-12-12T12:00:00Z') });
    assert.strictEqual(m.host, 'ov-hil1');
    assert.deepStrictEqual(m.cpu, { model: 'AMD Ryzen 5 5600X 6-Core Processor', threads: 12, load: [1.1, 1.5, 1.2] });
    assert.deepStrictEqual([m.memory.total, m.memory.available], [65536000 * 1024, 41943040 * 1024], '/proc/meminfo, MemAvailable');
    assert.strictEqual(m.disks.length, 1, 'the same filesystem once');
    assert.deepStrictEqual([m.disks[0].label, Math.round(m.disks[0].free / GB)], ['System', 400]);
    assert.deepStrictEqual(m.postgres, { bytes: 212 * GB, databases: 41, scope: 'all' });
    assert.deepStrictEqual(m.services, ['openvibe-live', 'openvibe-network'], 'only the openvibe units');
    assert.deepStrictEqual(m.gpus, [{ name: 'NVIDIA RTX 4000 Ada Generation', vram_mb: 20475, busy_pct: 37 }]);
    assert.deepStrictEqual(m.looks, [], 'nothing needs a look');
    assert.strictEqual(m.measured_at, '2026-12-12T12:00:00.000Z');

    // A busy one with a low disk, no right to size the other databases, no GPU, no systemd.
    m = await measure({ os: fakeOs([20, 14, 9]), fs: fakeFs(4), execFile: (b, a, o, cb) => cb(new Error('no')), db: fakeDb(false) });
    assert.deepStrictEqual(m.looks.map((l) => [l.what, l.level]), [['cpu', 'warn'], ['disk', 'bad']]);
    assert.match(m.looks[0].text, /load 14 over 5 minutes on 12 threads/);
    assert.match(m.looks[1].text, /4 GB free \(Media stops recording under 5 GB\)/);
    assert.deepStrictEqual(m.postgres, { bytes: 3 * GB, databases: 1, scope: 'network' }, 'its own database when it may not size the rest');
    assert.deepStrictEqual([m.services, m.gpus], [[], []]);

    // No hand-written snapshot: the live price links and the history stay.
    assert.ok(LIVE.database.some(([, u]) => u === 'https://openvibe.host/catalog?kind=database'));
    assert.ok(HISTORY.some((h) => h.at === '2026-11-18'));
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'admin', 'hosting-plan.js'), 'utf8');
    assert.ok(!/4 vCPU', note|load 6\.6 on 4 cores/.test(src), 'the 11-17 facts are not served as today');

    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(index, /app\.use\('\/api\/admin\/hosting-plan', requireAuth, requireAdmin, require\('\.\/admin\/hosting-plan'\)\.router\(\{ db \}\)\)/, 'admin only');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
    assert.ok(html.includes("showTab('hosting',this)") && html.includes('id="sec-hosting"') && html.includes('/js/admin/hosting.js'), 'the tab, its section and its script');
    const boot = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'boot.js'), 'utf8');
    assert.match(boot, /hosting: loadHosting/);
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'hosting.js'), 'utf8');
    assert.match(page, /api\('\/api\/v1\/machines'\)/, 'the shared nodes, from the machines hub');
    assert.match(page, /setTimeout\([^]*30000\)/, 'measured again while the tab is open');
    console.log('admin-hosting-plan: production measured live (CPU, load, memory, disks, PostgreSQL, services, GPUs, what needs a look) and the shared nodes on the page');
})().catch((e) => { console.error(e); process.exit(1); });
