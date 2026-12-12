'use strict';
/**
 * The admin panel's Hosting tab, live (the owner, 2026-12-12, over the old page: "Remove and/or rewrite this page based on
 * latest info and make it dynamically detect specs … and consider the shared nodes"). The page was the 11-17 plan's
 * snapshot (an OpenStack instance in Hillsboro, 4 vCPU, 7–10 GB of disk free); production moved to bare metal the next
 * day, as that plan recommended, and the snapshot went stale. Nothing here is written by hand any more:
 *
 *   GET /api/admin/hosting-plan (admin only) → { production, live, history }
 *     production   measured now on the machine this Network runs on, which every site, PostgreSQL, Valkey, Media and
 *                  streaming share: its CPU and load, memory, disks, uptime, PostgreSQL's size, the openvibe services
 *                  running, any GPU, and what of it needs a look ("busy", "disk low") with the reason
 *     live         where today's prices are (openvibe.host reads the providers' own catalogs daily)
 *     history      what the plan decided and when it was done
 *
 * The shared nodes come to the page from /api/v1/machines (Bot's registry through Network's hub, as the person): the
 * admin's own machines, with the specs their Link reported and whether they are online now.
 * Readings are cached for ten seconds, so a refreshing page costs the host nothing.
 */
const express = require('express');
const nodeOs = require('os');
const nodeFs = require('fs');
const { execFile } = require('child_process');

const LIVE = {
    compute: [['Dedicated servers', 'https://openvibe.host/catalog?kind=dedicated'], ['Cloud instances', 'https://openvibe.host/catalog?kind=cloud']],
    database: [['Managed databases', 'https://openvibe.host/catalog?kind=database']],
};
const HISTORY = [
    { at: '2026-11-17', text: 'The plan: leave the 4 vCPU OpenStack instance in Hillsboro (load 6.6, 7–10 GB of disk free, Media stopping recordings to save disk) for bare metal in the same region.' },
    { at: '2026-11-18', text: 'Done: production on its own bare-metal server in Hillsboro, the same region and addresses; the old instance deleted 11-20.' },
];
// What needs a look, and why (Media refuses to record under 5 GB free; a deploy round takes about 5 GB).
const DISK_LOW_GB = 15;
const MEM_LOW = 0.1;

/** A command's output, or '' when it is missing, refused or slow (never an error for the page). */
function run(execFileImpl, bin, args, timeout = 4000) {
    return new Promise((resolve) => {
        try { execFileImpl(bin, args, { timeout, maxBuffer: 1 << 20 }, (err, out) => resolve(err ? '' : String(out || ''))); } catch { resolve(''); }
    });
}

/** Memory in bytes: total and available (/proc/meminfo's MemAvailable: what a new program can still get). */
function memoryOf(fs, os) {
    try {
        const t = fs.readFileSync('/proc/meminfo', 'utf8');
        const kb = (k) => { const m = new RegExp(`^${k}:\\s+(\\d+) kB`, 'm').exec(t); return m ? Number(m[1]) * 1024 : null; };
        const total = kb('MemTotal'); const available = kb('MemAvailable');
        if (total) return { total, available: available != null ? available : os.freemem() };
    } catch { /* not Linux */ }
    return { total: os.totalmem(), available: os.freemem() };
}

/** The disks that matter: the root, and PostgreSQL's and the data's own when they are other filesystems. */
function disksOf(fs) {
    const out = []; const seen = new Set();
    for (const [mount, label] of [['/', 'System'], ['/var/lib/postgresql', 'PostgreSQL'], ['/srv', 'Data'], ['/opt', 'Apps']]) {
        try {
            const st = fs.statfsSync(mount);
            const total = Number(st.blocks) * Number(st.bsize);
            const free = Number(st.bavail) * Number(st.bsize);
            const key = `${st.type}:${st.blocks}:${st.bsize}`;
            if (!total || seen.has(key)) continue;
            seen.add(key);
            out.push({ mount, label, total, free });
        } catch { /* not here */ }
    }
    return out;
}

async function postgresOf(db) {
    if (!db) return null;
    try {
        const r = await db.prepare('SELECT count(*)::int AS n, sum(pg_database_size(datname))::bigint AS bytes FROM pg_database WHERE datallowconn AND NOT datistemplate').get();
        if (r && r.bytes != null) return { bytes: Number(r.bytes), databases: Number(r.n) || null, scope: 'all' };
    } catch { /* not allowed to size the others */ }
    try {
        const r = await db.prepare('SELECT pg_database_size(current_database())::bigint AS bytes').get();
        if (r && r.bytes != null) return { bytes: Number(r.bytes), databases: 1, scope: 'network' };
    } catch { /* PGlite, or no rights */ }
    return null;
}

/**
 * Production, as measured now. deps (tests): os, fs, execFile, db, now.
 */
async function measure({ os = nodeOs, fs = nodeFs, execFile: execFileImpl = execFile, db = null, now = () => new Date() } = {}) {
    const cpus = os.cpus() || [];
    const model = String((cpus[0] && cpus[0].model) || '').replace(/\s+/g, ' ').replace(/\((R|TM)\)/g, '').trim() || null;
    const threads = cpus.length || null;
    const load = (os.loadavg() || []).map((x) => Math.round(Number(x) * 100) / 100);
    const memory = memoryOf(fs, os);
    const disks = disksOf(fs);
    const [units, smi, postgres] = await Promise.all([
        run(execFileImpl, 'systemctl', ['list-units', '--type=service', '--state=running', '--no-legend', '--plain', 'openvibe-*']),
        run(execFileImpl, 'nvidia-smi', ['--query-gpu=name,memory.total,utilization.gpu', '--format=csv,noheader,nounits'], 3000),
        postgresOf(db),
    ]);
    const services = units.split('\n').map((l) => (/^(openvibe-[a-z0-9@._-]+)\.service\s/.exec(l.trim()) || [])[1]).filter(Boolean).sort();
    const gpus = smi.split('\n').map((l) => l.split(',').map((x) => x.trim())).filter((p) => p.length >= 2 && p[0])
        .map(([name, mib, util]) => ({ name, vram_mb: Number(mib) || null, busy_pct: util === '' || util == null ? null : Number(util) }));
    // What needs a look, said plainly.
    const looks = [];
    if (threads && load[1] > threads) looks.push({ what: 'cpu', level: 'warn', text: `More work than cores: load ${load[1]} over 5 minutes on ${threads} threads.` });
    if (memory.total && memory.available / memory.total < MEM_LOW) looks.push({ what: 'memory', level: 'warn', text: `Memory nearly full: ${Math.round((memory.available / 1e9) * 10) / 10} GB available.` });
    for (const d of disks) if (d.free / 1e9 < DISK_LOW_GB) looks.push({ what: 'disk', level: d.free / 1e9 < 5 ? 'bad' : 'warn', text: `${d.label} disk low: ${Math.round(d.free / 1e9)} GB free (Media stops recording under 5 GB).` });
    return {
        host: os.hostname(), platform: `${os.type()} ${os.release()}`, uptime_s: Math.round(os.uptime()),
        cpu: { model, threads, load },
        memory, disks, postgres, services, gpus, looks,
        measured_at: now().toISOString(),
    };
}

function router(deps = {}) {
    const r = express.Router();
    let cached = null;
    r.get('/', async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        if (!cached || Date.now() - cached.at > 10_000) cached = { at: Date.now(), production: await measure(deps).catch(() => null) };
        res.json({ production: cached.production, live: LIVE, history: HISTORY });
    });
    return r;
}

module.exports = { measure, router, LIVE, HISTORY };
