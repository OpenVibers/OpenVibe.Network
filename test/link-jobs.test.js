'use strict';
// Jobs on all your machines (plan 286, the Link strip's Jobs). What this proves:
//   - GET /api/v1/machines/jobs lists the jobs of every machine of the person, newest first, each with its machine;
//     a machine whose jobs Bot could not give is named in `unread` (never shown as one with no jobs, a plain 404 too),
//     one that is no longer theirs (Bot's bot.device_not_found) is left out, another person's are never there, and a failed machine list is an error;
//   - only the person's own session reads it, and "jobs" is never taken for a machine id;
//   - openvibe.link/jobs lands on the hub as ?jobs=1 (it survives the sign-in round trip), the strip links it, the vhost
//     lets it through and llms.txt names it;
//   - the hub's box draws each job with its machine, says when a machine could not be read, speaks only for the machines
//     it read when more were not asked about, and an older read's late answer never draws over a newer one.
//   node test/link-jobs.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { ids, serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const machines = require('../server/registry/machines');
const { createLinkRoutes, llmsTxt } = require('../server/link/routes');
const strip = require('../server/link/strip');
const { page } = require('./helpers/machines-page');

const flush = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const job = (n) => `job_01J8Z3V9Q6N1X2Y3Z4A5B6C${String(n).padStart(3, '0')}`;

(async () => {
    // Run alone (node test/link-jobs.test.js), the test opens its own migrated database, as test/run.js does for it.
    if (!globalThis.__ovNetworkTestDb) await import(require('url').pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href);
    const db = getDb();
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const mk = async (name) => {
        const id = (await db.prepare('INSERT INTO users (username, email, password_hash, subject_id) VALUES (?, ?, ?, ?) RETURNING id')
            .run(name, `${name}@example.test`, 'x', `usr_${ids.ulid()}`)).lastInsertRowid;
        return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    };
    const [ana, bob, cy] = [await mk('jobsana'), await mk('jobsbob'), await mk('jobscy')];

    // ── The fake Bot: each person's machines, and each machine's jobs (or its failure) ──
    const oldBot = `dev_${ids.ulid()}`, studio = `dev_${ids.ulid()}`, garage = `dev_${ids.ulid()}`, gone = `dev_${ids.ulid()}`, flaky = `dev_${ids.ulid()}`, bobs = `dev_${ids.ulid()}`;
    const owned = new Map([
        [ana.subject_id, [{ id: studio, name: 'Studio PC', online: true }, { id: garage, name: 'Garage', online: false }, { id: gone, name: 'Sold laptop' }, { id: flaky, name: 'Old box' }, { id: oldBot, name: 'Attic' }, { id: 'not-a-machine' }]],
        [bob.subject_id, [{ id: bobs, name: 'Bob box', online: true }]],
        [cy.subject_id, Array.from({ length: 22 }, () => ({ id: `dev_${ids.ulid()}`, name: 'Rack' }))],
    ]);
    const jobsOf = new Map([
        [studio, { days: 30, others: 2, jobs: [
            { id: job(1), class: 'cpu.small', state: 'failed', created_at: ago(10), finished_at: ago(9), wall_ms: 4200, exit_code: 2, exit_reason: 'nonzero', subject: 'user:usr_someone', provider: 'self' },
            { id: 'not-a-job', state: 'succeeded' },
        ] }],
        [garage, { days: 30, others: 1, jobs: [
            { id: job(2), class: 'code', state: 'succeeded', created_at: ago(2), wall_ms: 61000 },
            { id: job(3), class: 'code', state: 'running', created_at: ago(30) },
        ] }],
        [bobs, { days: 30, others: 0, jobs: [{ id: job(9), class: 'code', state: 'succeeded', created_at: ago(1) }] }],
    ]);
    const calls = [];
    let listDown = false;
    const botServer = http.createServer((req, res) => {
        const subject = req.headers['x-ov-subject'];
        calls.push([req.method, req.url, subject]);
        const answer = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
        const mine = owned.get(subject) || [];
        if (req.url === '/api/v1/machines') return listDown ? answer(503, { code: 'bot.unavailable' }) : answer(200, { machines: mine });
        const m = /^\/api\/v1\/machines\/([^/]+)\/jobs$/.exec(req.url);
        if (m) {
            const id = decodeURIComponent(m[1]);
            if (!mine.some((x) => x.id === id) || id === gone) return answer(404, { code: 'bot.device_not_found' });
            if (id === flaky) return answer(500, { code: 'bot.failed' });
            if (id === oldBot) return answer(404, { code: 'bot.not_found' });   // a route this Bot does not have
            return answer(200, { machine_id: id, ...(jobsOf.get(id) || { days: 30, others: 0, jobs: [] }) });
        }
        return answer(404, { code: 'bot.not_found' });
    });
    await new Promise((r) => botServer.listen(0, '127.0.0.1', r));
    const bot = machines.createBotClient({ baseUrl: `http://127.0.0.1:${botServer.address().port}`, privateKey: keys.privateKey, issuer: config.jwt.issuer });

    const authRoutes = require('../server/auth/routes');
    const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), authRoutes.signToken);
    const app = express();
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/v1/machines', machines.routers({ bot, requireAuth, publicKey: keys.publicKey, issuer: config.jwt.issuer }).hub);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = async (p, bearer) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
        return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json().catch(() => ({})) };
    };
    const session = (u) => authRoutes.signToken(u, keys.privateKey, config);

    try {
        // ── Every machine's jobs, newest first, each with its machine ──
        const r = await get('/api/v1/machines/jobs', session(ana));
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.cache, 'private, no-store');
        assert.deepStrictEqual(r.body.jobs.map((j) => [j.id, j.state, j.machine_id]), [[job(2), 'succeeded', garage], [job(1), 'failed', studio], [job(3), 'running', garage]], 'all of them, newest first');
        assert.deepStrictEqual(r.body.jobs[1], { id: job(1), state: 'failed', class: 'cpu.small', created_at: jobsOf.get(studio).jobs[0].created_at, finished_at: jobsOf.get(studio).jobs[0].finished_at, wall_ms: 4200, exit_code: 2, exit_reason: 'nonzero', machine_id: studio }, 'only what Bot promised');
        assert.deepStrictEqual(r.body.machines, [{ id: studio, name: 'Studio PC', online: true, others: 2 }, { id: garage, name: 'Garage', online: false, others: 1 }]);
        assert.deepStrictEqual(r.body.unread, [{ id: flaky, name: 'Old box' }, { id: oldBot, name: 'Attic' }], 'a machine Bot could not answer for is named, not shown as empty');
        assert.ok(!JSON.stringify(r.body).includes(gone), 'a machine that is no longer theirs is left out');
        assert.ok(!JSON.stringify(r.body).includes('usr_someone') && !JSON.stringify(r.body).includes(job(9)), 'nobody else\u2019s');
        assert.deepStrictEqual([r.body.days, r.body.more], [30, 0]);
        assert.ok(calls.filter((c) => c[1].endsWith('/jobs')).every((c) => c[2] === ana.subject_id), 'asked of Bot as the person');
        assert.ok(!calls.some((c) => c[1].includes('not-a-machine')), 'an id that is not a machine id never reaches Bot');

        const b = await get('/api/v1/machines/jobs', session(bob));
        assert.deepStrictEqual(b.body.jobs.map((j) => [j.id, j.machine_id]), [[job(9), bobs]], 'Bob sees only his own');

        // More machines than one read asks about: the first 20, and how many more.
        calls.length = 0;
        const c = await get('/api/v1/machines/jobs', session(cy));
        assert.deepStrictEqual([c.status, c.body.machines.length, c.body.more], [200, 20, 2]);
        assert.strictEqual(calls.filter((x) => x[1].endsWith('/jobs')).length, 20);

        // ── An error is an error: a machine list Bot could not give is not "no jobs" ──
        listDown = true;
        const down = await get('/api/v1/machines/jobs', session(ana));
        listDown = false;
        assert.strictEqual(down.status, 503, JSON.stringify(down.body));
        assert.ok(!('jobs' in down.body));

        // ── The person's own session only; nobody signed in is refused ──
        const runToken = serviceAuth.signServiceToken({
            iss: config.jwt.issuer, sub: 'svc:codes', actor_type: 'service', aud: ['openvibe.network'], cap: ['network.machines.read'], on_behalf_of: ana.subject_id,
            iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, jti: `tok_${ids.ulid()}`,
        }, keys.privateKey);
        assert.strictEqual((await get('/api/v1/machines/jobs', runToken)).status, 403, 'a token acting for the person does not read them');
        assert.strictEqual((await get('/api/v1/machines/jobs')).status, 401);
        // One machine's tab reads through the same shaping.
        const one = await get(`/api/v1/machines/${studio}/jobs`, session(ana));
        assert.deepStrictEqual([one.status, one.body.jobs.map((j) => j.id), one.body.others], [200, [job(1)], 2]);
    } finally {
        server.close();
        botServer.close();
    }

    // ── openvibe.link/jobs, the strip, the vhost and llms.txt ──
    const link = express();
    link.use(createLinkRoutes({ releaseId: 'rel_test', releaseApi: { latest: async () => ({ version: 'v1.0.0', installUrl: 'https://example.test/install.sh' }) } }));
    link.use((req, res) => res.status(404).type('text/plain').send(`network ${req.path}`));
    const ls = http.createServer(link).listen(0);
    await new Promise((r) => ls.once('listening', r));
    const call = (p, host) => new Promise((resolve, reject) => {
        http.request({ host: '127.0.0.1', port: ls.address().port, path: p, headers: { host } }, (res) => {
            let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        }).on('error', reject).end();
    });
    try {
        const jobsUrl = await call('/jobs', 'openvibe.link');
        assert.deepStrictEqual([jobsUrl.status, jobsUrl.headers.location, jobsUrl.headers['cache-control']], [302, 'https://openvibe.link/machines?jobs=1', 'no-store']);
        const hub = await call('/machines?jobs=1', 'openvibe.link');
        assert.strictEqual(hub.headers.location, `/auth/login?silent=1&next=${encodeURIComponent('/machines?jobs=1')}`, 'the intent survives the sign-in round trip');
        assert.strictEqual((await call('/jobs', 'openvibe.network')).body, 'network /jobs', 'only on Link\u2019s host');
        const home = await call('/', 'openvibe.link');
        assert.ok(/<a class="lk-strip-a" href="\/jobs" title="Your jobs">/.test(home.body), 'the strip links Jobs');
        assert.ok(strip.linkStrip('machines', { absolute: true }).includes('href="https://openvibe.link/jobs"'), 'and on another host, its full address');
    } finally { ls.close(); }
    const vhost = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'nginx', 'parked-domains.conf'), 'utf8');
    assert.ok(/location ~ \^\/\(\|install\|[^\n]*\|jobs\|[^\n]*\)\$ \{/.test(vhost), 'the openvibe.link vhost lets /jobs through');
    assert.ok(llmsTxt().includes('(https://openvibe.link/jobs)'));

    // ── The hub's box ──
    const listed = [{ id: 'dev_S', kind: 'onboard', online: true, name: 'Studio PC', roles: [], running: [] }, { id: 'dev_G', kind: 'onboard', online: false, name: 'Garage', roles: [], running: [] }];
    let jobsAnswer = () => ({ days: 30, jobs: [
        { id: job(2), state: 'succeeded', class: 'code', created_at: ago(2), wall_ms: 61000, machine_id: 'dev_G' },
        { id: job(1), state: 'failed', class: 'cpu.small', created_at: ago(10), wall_ms: 4200, exit_code: 2, machine_id: 'dev_S' },
    ], machines: [{ id: 'dev_S', name: 'Studio PC', others: 2 }, { id: 'dev_G', name: 'Garage', others: 1 }], unread: [{ id: 'dev_O', name: 'Old box' }], more: 0 });
    const answers = (m, url) => (url === '/api/v1/machines' ? { machines: listed } : url === '/api/v1/machines/jobs' ? jobsAnswer() : null);
    const p = page({ answers, jobs: true, search: '?jobs=1' });
    const box = p.ids['mc-jobs-all'];
    let scrolled = 0;
    box.scrollIntoView = () => { scrolled++; };
    await p.sandbox.loadMachines();
    await flush();
    assert.strictEqual(box.hidden, false, 'the box shows once read');
    const rows = box.all((n) => n.tagName === 'LI');
    assert.deepStrictEqual(rows.map((n) => n.className), ['mc-job is-succeeded', 'mc-job is-failed']);
    assert.match(rows[1].textContent, /^FailedStudio PC · cpu\.small · 10 min ago · 4 s · exit 2$/, 'how it went, then where');
    assert.match(rows[0].textContent, /^DoneGarage · code/);
    assert.ok(box.textContent.includes('The jobs on Old box could not be read just now.'), 'a machine that could not be read is named');
    assert.ok(box.textContent.includes('3 jobs for other people ran on your machines'));
    assert.ok(!box.textContent.includes('No jobs'), 'never "no jobs" beside an unread machine');
    assert.strictEqual(scrolled, 1, '/jobs goes to the box');
    await p.sandbox.loadMachines();
    await flush();
    assert.strictEqual(scrolled, 1, 'once: a later read leaves the reader where they are');

    // An older read's late answer draws nothing over a newer one (Refresh twice, the first answer last).
    const late = [];
    jobsAnswer = () => new Promise((resolve) => late.push(resolve));
    const refresh = box.all((n) => n.tagName === 'BUTTON')[0];
    refresh.click();
    refresh.click();
    await flush();
    assert.strictEqual(late.length, 2);
    late[1]({ days: 30, jobs: [], machines: [{ id: 'dev_S', name: 'Studio PC', others: 0 }], unread: [], more: 0 });
    await flush();
    late[0]({ days: 30, jobs: [{ id: job(7), state: 'running', class: 'code', created_at: ago(1), machine_id: 'dev_S' }], machines: [], unread: [], more: 0 });
    await flush();
    assert.ok(box.textContent.includes('No jobs of yours ran on your machines in the last 30 days.'), 'the newer answer stands');
    assert.ok(!box.textContent.includes('Running'));

    // more-machines-no-global-empty: 22 machines, the first 20 read and empty, 2 not asked about. The box speaks only for
    // the 20 it read and names the 2 it did not: never "no jobs ran on your machines".
    jobsAnswer = () => ({ days: 30, jobs: [], machines: Array.from({ length: 20 }, (_, i) => ({ id: `dev_R${i}`, name: 'Rack', others: i === 0 ? 1 : 0 })), unread: [], more: 2 });
    refresh.click();
    await flush();
    assert.ok(!box.textContent.includes('ran on your machines'), 'no claim about all the machines when 2 were not read');
    assert.ok(box.textContent.includes('No jobs of yours ran on the 20 machines in this list in the last 30 days.'), 'the empty line speaks for the machines read');
    assert.ok(box.textContent.includes('1 job for other people ran on the 20 machines in this list'), 'and so does the count of other people\u2019s');
    assert.ok(box.textContent.includes('2 more machines were not read: open their cards for their jobs.'), 'the ones not read are counted');

    // A read that failed says so, and is not "no jobs".
    jobsAnswer = () => Object.assign(new Error('Bot answered 503'), { status: 503 });
    refresh.click();
    await flush();
    assert.ok(box.textContent.includes('Your jobs could not be read just now.') && !box.textContent.includes('No jobs'));

    // No machines: no box.
    listed.length = 0;
    await p.sandbox.loadMachines();
    await flush();
    assert.strictEqual(box.hidden, true);

    // Without ?jobs=1 the page stays where it is.
    const q = page({ answers: (m, url) => (url === '/api/v1/machines' ? { machines: [{ id: 'dev_S', kind: 'onboard', online: true, name: 'Studio PC', roles: [], running: [] }] } : url === '/api/v1/machines/jobs' ? { days: 30, jobs: [], machines: [], unread: [] } : null), jobs: true });
    let moved = 0;
    q.ids['mc-jobs-all'].scrollIntoView = () => { moved++; };
    await q.sandbox.loadMachines();
    await flush();
    assert.deepStrictEqual([q.ids['mc-jobs-all'].hidden, moved], [false, 0]);

    // The box is on the hub's page, and its style uses theme tokens.
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'my.html'), 'utf8');
    assert.ok(html.indexOf('id="mc-list"') < html.indexOf('id="mc-jobs-all"') && html.indexOf('id="mc-jobs-all"') < html.indexOf('id="mc-access"'));
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'my.css'), 'utf8');
    const ours = css.slice(css.indexOf('/* Jobs on all your machines'), css.indexOf('}', css.indexOf('@media (pointer:coarse){ .mc-jobs-top')) + 3);
    assert.ok(ours.includes('.mc-jobs-top .btn { min-height: 44px; }') && !/#[0-9a-f]{3,6}\b/i.test(ours), '44 px under a finger, theme tokens only');

    console.log('link-jobs: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
