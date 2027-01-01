'use strict';
// The OpenVibe exit's abuse log (owner-asks cloud-browsers-0101 §2): every byte a shared exit carries is named by a
// stream row (session, person, site host and port, start, end, bytes), kept 30 days, read only by staff who handle
// abuse, in the person's export and erased with the account unless a complaint holds it; and Bot's read of a desk's
// plan (OpenVibe.Bot #973), for that session, machine and desk only, with no credential or relay address.
const assert = require('assert/strict');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const principals = require('../server/registry/link-principals');
const machines = require('../server/registry/machines');
const principalsMod = require('../server/identity/principals');
const egress = require('../server/link/egress');
const exits = require('../server/link/exit');
const accounts = require('../server/identity/account-data');
const exitLogPage = require('../server/privacy/exit-log');

(async () => {
    const db = await getDb();
    const mkUser = async (name, role = 'user') => db.prepare('INSERT INTO users(username, password_hash, subject_id, role) VALUES (?, ?, ?, ?) RETURNING *').get(name, 'x', `usr_${ids.ulid()}`, role);
    const person = await mkUser('logperson'), home = await mkUser('loghome'), lender = await mkUser('loglender');
    const owner = await mkUser('logowner', 'admin'), admin = await mkUser('logadmin', 'admin'), mod = await mkUser('logmod', 'global_mod');
    process.env.OWNER_SUBJECT = owner.subject_id;
    const pair = async (subject) => {
        const p = await principals.createPairing(db, 'bot', { owner: { kind: 'user', subject }, ref: `dev_${ids.ulid()}` });
        return (await principals.redeem(db, { pairing: p.pairing_id, code: p.code, name: 'Machine' })).principal;
    };
    const exitNode = await pair(lender.subject_id), homeNode = await pair(home.subject_id);
    const exitMachine = `dev_${ids.ulid()}`, homeMachine = `dev_${ids.ulid()}`;
    const now = Date.parse('2027-01-01T12:00:00Z');
    await db.prepare('INSERT INTO link_egress_devices(node_id, relay_url, checked_at) VALUES (?, ?, ?)').run(exitNode.id, 'wss://egress--exit.openvibe.link/__ov_egress', now);
    // Bot, the authority on each machine's node and on whose jobs may use its connection.
    const bot = { homeLends: 'owner', homeMachine,
        list: async (subject) => ({ machines: subject === lender.subject_id ? [{ id: exitMachine, node_id: exitNode.id, network_for: 'everyone' }]
            : subject === home.subject_id ? [{ id: bot.homeMachine, node_id: homeNode.id, network_for: bot.homeLends }] : [] }),
        officialIds: async () => new Set([exitMachine]) };
    machines.createBotClient = () => bot;
    exits.botFor = () => bot;
    const set = (key, value) => db.prepare('UPDATE site_settings SET value = ? WHERE key = ?').run(String(value), key);
    await set('link_exit_enabled', 'true');
    await set('link_exit_nodes', exitNode.id);
    const keyBytes = crypto.randomBytes(32);
    const config = { jwt: { issuer: 'https://openvibe.network' }, services: { bot: { internalUrl: 'http://bot.invalid' } }, secrets: { key: keyBytes.toString('hex') } };
    const locals = { db, config, privateKey: 'unused' };
    const mkSession = async (desk, machine = homeMachine) => {
        const id = `ses_${ids.ulid()}`;
        await db.prepare(`INSERT INTO link_egress_sessions(session_id, owner_subject, machine, desk, node_id, credential_hash, expires_at)
            VALUES (?, ?, ?, ?, NULL, ?, ?)`).run(id, person.subject_id, machine, desk, 'x'.repeat(64), now + 3_600_000);
        return id;
    };

    // ── Bot's read of a desk's plan ──
    const session = await mkSession('desk-log');
    const plan = (q, s = session, t = now) => egress.deskPlan(locals, s, q, t);
    const unknown = async (q, s, why) => assert.rejects(plan(q, s), { code: 'egress.desk_unknown' }, why);
    await unknown({ machine: homeMachine, desk: 'desk-other' }, session, 'another desk');
    await unknown({ machine: `dev_${ids.ulid()}`, desk: 'desk-log' }, session, 'another machine');
    await unknown({ machine: homeMachine, desk: 'desk-log' }, `ses_${ids.ulid()}`, 'no such session');
    await unknown({ machine: [homeMachine], desk: 'desk-log' }, session, 'a machine that is not one string');
    await unknown({ desk: 'desk-log' }, session, 'no machine');
    let p = await plan({ machine: homeMachine, desk: 'desk-log' });
    assert.deepEqual(p, { session_id: session, machine: homeMachine, desk: 'desk-log', exit_only: true, mode: 'link', exit: true, routes: [] },
        'before the desk host has read its plan: exit-only, through the exit, nothing else in the answer');
    assert.ok(!JSON.stringify(p).includes('credential') && !JSON.stringify(p).includes('wss:'), 'no credential and no relay address');
    // The desk host reads its own plan: its node is kept, and Bot's read asks Bot about that node from then on.
    const nodeRow = (id) => db.prepare('SELECT * FROM platform_node_principals WHERE id = ?').get(id);
    const hostRead = async () => egress.settleDesk(db, session, keyBytes, now, { host: (await egress.cloudHost(bot, await nodeRow(homeNode.id))).host, bot });
    const hostPlan = await hostRead();
    assert.equal(hostPlan.device, exitNode.id);
    assert.equal(await db.prepare('SELECT host_node FROM link_egress_sessions WHERE session_id = ?').pluck().get(session), homeNode.id);
    p = await plan({ machine: homeMachine, desk: 'desk-log' });
    assert.deepEqual([p.exit_only, p.mode, p.exit], [true, 'link', true]);
    assert.equal((await hostRead()).credential, hostPlan.credential,
        'Bot\'s read settles the same assignment: the host\'s credential is unchanged');
    bot.homeLends = 'everyone';
    p = await plan({ machine: homeMachine, desk: 'desk-log' });
    assert.deepEqual([p.exit_only, p.mode, p.exit], [false, 'direct', false], 'a host that lends its own line: not through an exit, so Bot refuses it');
    bot.homeLends = 'owner';
    bot.homeMachine = `dev_${ids.ulid()}`;
    await unknown({ machine: homeMachine, desk: 'desk-log' }, session, 'the host\'s node is another machine now: refused');
    bot.homeMachine = homeMachine;
    // Run moves the session to another desk while Bot is asked about the host: the stale read settles nothing.
    const listHost = bot.list;
    bot.list = async (subject) => { bot.list = listHost; await db.prepare("UPDATE link_egress_sessions SET desk = 'desk-moved' WHERE session_id = ?").run(session); return listHost(subject); };
    const before = await db.prepare('SELECT node_id, credential_hash, assign_gen FROM link_egress_sessions WHERE session_id = ?').get(session);
    await db.prepare('UPDATE link_egress_sessions SET exit_only = false WHERE session_id = ?').run(session);
    await unknown({ machine: homeMachine, desk: 'desk-log' }, session, 'the session moved while Bot was asked');
    assert.deepEqual(await db.prepare('SELECT node_id, credential_hash, assign_gen FROM link_egress_sessions WHERE session_id = ?').get(session), before, 'and nothing was settled');
    assert.equal(await db.prepare('SELECT exit_only FROM link_egress_sessions WHERE session_id = ?').pluck().get(session), false);
    await db.prepare("UPDATE link_egress_sessions SET desk = 'desk-log' WHERE session_id = ?").run(session);
    await set('link_exit_enabled', 'false');
    p = await plan({ machine: homeMachine, desk: 'desk-log' });
    assert.deepEqual([p.exit_only, p.mode, p.exit], [true, 'wait', false], 'no exit: the plan waits, never the host\'s line');
    await set('link_exit_enabled', 'true');
    await plan({ machine: homeMachine, desk: 'desk-log' });
    // Only svc:bot, through the route.
    {
        const realGuard = principalsMod.guard;
        const internal = express.Router();
        principalsMod.guard = () => (req, res, next) => next();   // the capability check has its own suites
        try { egress.mount({ internal, now: () => now }); } finally { principalsMod.guard = realGuard; }
        const app = express();
        Object.assign(app.locals, locals);
        let sub = 'svc:run';
        app.use('/internal', (req, res, next) => { req.principal = { sub }; next(); }, internal);
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const url = `http://127.0.0.1:${server.address().port}/internal/egress/desk-plans/${session}?machine=${homeMachine}&desk=desk-log`;
        try {
            let res = await fetch(url);
            assert.equal(res.status, 403, 'Run may not read it');
            assert.equal((await res.json()).code, 'egress.bot_required');
            sub = 'svc:bot';
            res = await fetch(url);
            assert.equal(res.status, 200);
            assert.equal(res.headers.get('cache-control'), 'no-store');
            assert.equal((await res.json()).exit, true);
            res = await fetch(url.replace('desk=desk-log', 'desk=desk-nope'));
            assert.equal(res.status, 404);

            // Run moves a desk whose host had read its plan to another machine: the old host's node and mark go with
            // the move, so Bot's read for the new machine is the strict plan (before the review: desk_unknown for good).
            const moving = await mkSession('desk-move');
            await egress.settleDesk(db, moving, keyBytes, now, { host: (await egress.cloudHost(bot, await nodeRow(homeNode.id))).host, bot });
            const marks = () => db.prepare('SELECT machine, host_node, exit_only FROM link_egress_sessions WHERE session_id = ?').get(moving);
            assert.deepEqual(await marks(), { machine: homeMachine, host_node: homeNode.id, exit_only: true });
            sub = 'svc:run';
            const put = (body) => fetch(`http://127.0.0.1:${server.address().port}/internal/egress/sessions/${moving}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ owner: person.subject_id, desk: 'desk-move', credential: 'A'.repeat(43), expires_at: now + 3_600_000, ...body }) });
            assert.equal((await put({ machine: homeMachine })).status, 200);
            assert.deepEqual(await marks(), { machine: homeMachine, host_node: homeNode.id, exit_only: true }, 'a retry of the live registration keeps its host');
            const newMachine = `dev_${ids.ulid()}`;
            assert.equal((await put({ machine: newMachine })).status, 200);
            assert.deepEqual(await marks(), { machine: newMachine, host_node: null, exit_only: false }, 'a move starts as a first registration');
            sub = 'svc:bot';
            assert.deepEqual(await plan({ machine: newMachine, desk: 'desk-move' }, moving),
                { session_id: moving, machine: newMachine, desk: 'desk-move', exit_only: true, mode: 'link', exit: true, routes: [] },
                'Bot\'s read for the new machine: the strict plan, so its lease can go ahead and the new host read its own');
            await unknown({ machine: homeMachine, desk: 'desk-move' }, moving, 'never the old machine again');
            await db.prepare('UPDATE link_egress_sessions SET ended = true WHERE session_id = ?').run(moving);
        } finally { server.close(); }
    }

    // ── Every reservation names its stream; the log row moves with the counters or not at all ──
    const stream = { id: 'stream-a1', host: 'Shop.Example.', port: 443 };
    const reserve = (body, t = now, node = exitNode.id) => exits.reserve(db, node, { session_id: session, bytes: 100, stream, ...body }, t, { bot });
    for (const bad of [undefined, {}, { ...stream, id: 'short' }, { ...stream, id: 12345678 }, { ...stream, host: 'bad host' }, { ...stream, host: '' },
        { ...stream, port: 22 }, { ...stream, port: 8080 }, { ...stream, port: '443' }, { ...stream, host: 'a'.repeat(254) }]) {
        await assert.rejects(reserve({ stream: bad }), { code: 'egress.invalid_stream' }, JSON.stringify(bad));
    }
    const logRow = (s = 'stream-a1') => db.prepare('SELECT * FROM link_exit_log WHERE session_id = ? AND stream_id = ?').get(session, s);
    assert.equal(await logRow(), undefined, 'a refused reservation logs nothing');
    await reserve({});
    await reserve({}, now + 5000);
    let row = await logRow();
    assert.deepEqual([row.owner_subject, row.exit_node, row.site_host, Number(row.site_port), Number(row.started_at), Number(row.last_at), row.ended_at, Number(row.bytes)],
        [person.subject_id, exitNode.id, 'shop.example', 443, now, now + 5000, null, 200]);
    await assert.rejects(reserve({ stream: { ...stream, host: 'other.example' } }), { code: 'egress.stream_mismatch' }, 'a stream does not change its site');
    await assert.rejects(reserve({ stream: { ...stream, port: 80 } }), { code: 'egress.stream_mismatch' });
    const personBytes = () => db.prepare("SELECT bytes FROM link_exit_usage WHERE scope = 'person' AND holder = ?").pluck().get(person.subject_id);
    assert.equal(Number(await personBytes()), 200, 'a mismatched stream reserves nothing');
    await set('link_exit_person_daily_bytes', 250);
    await assert.rejects(reserve({}), { code: 'egress.daily_cap' });
    assert.equal(Number((await logRow()).bytes), 200, 'bytes over the cap are not logged as sent');
    await set('link_exit_person_daily_bytes', 2_000_000_000);
    await reserve({ stream: { id: 'stream-ip', host: '93.184.215.14', port: 80 } });

    // ── The exit says when a stream closed ──
    await assert.rejects(exits.endStream(db, homeNode.id, { session_id: session, stream_id: 'stream-a1' }, now + 9000), { code: 'egress.stream_unknown' }, 'only the exit that carried it');
    await assert.rejects(exits.endStream(db, exitNode.id, { session_id: session, stream_id: 'stream-zz' }, now + 9000), { code: 'egress.stream_unknown' });
    await assert.rejects(exits.endStream(db, exitNode.id, { session_id: 'nope', stream_id: 'stream-a1' }, now + 9000), { code: 'egress.invalid_stream' });
    await exits.endStream(db, exitNode.id, { session_id: session, stream_id: 'stream-a1' }, now + 9000);
    assert.equal(Number((await logRow()).ended_at), now + 9000);
    await assert.rejects(exits.endStream(db, exitNode.id, { session_id: session, stream_id: 'stream-a1' }, now + 9500), { code: 'egress.stream_unknown' }, 'ended once');
    await assert.rejects(reserve({}, now + 10_000), { code: 'egress.stream_mismatch' }, 'an ended stream reserves nothing more');

    // ── Staff who handle abuse read it; nobody else ──
    let viewer = person;
    const app = express();
    app.locals.db = db;
    let clock = now + 60_000;
    app.use('/log', (req, res, next) => { req.user = viewer; next(); }, exits.staffRouter({ now: () => clock }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/log`;
    const get = async (q) => { const res = await fetch(`${base}/?${new URLSearchParams(q)}`); return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') }; };
    const post = async (path, body) => { const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
    const audits = (action) => db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?').pluck().get(action).then(Number);
    try {
        for (const who of [person, mod, admin, { ...owner, is_anon: 1 }, { ...owner, role: 'user' }, null]) {
            viewer = who;
            const r = await get({ site: 'shop.example' });
            assert.equal(r.status, 403, `${who ? who.username + ' ' + who.role : 'nobody'} may not read the log`);
            assert.equal(r.cache, 'no-store');
            assert.equal((await post('/hold', { session_id: session, complaint: 'TierHive ticket 1' })).status, 403);
        }
        assert.equal(await audits('exit_log_read'), 0, 'a refused read is not a read');
        viewer = owner;
        assert.equal((await get({})).status, 422, 'never the whole log at once');
        assert.equal((await get({ at: String(now) })).status, 422, 'a time alone is not enough');
        for (const q of [{ site: 'bad host' }, { person: 'someone' }, { session: 'x' }, { site: 'shop.example', at: 'noon' }, { site: 'shop.example', at: String(now), exit: 'x' }]) {
            assert.equal((await get(q)).status, 422, JSON.stringify(q));
        }
        let r = await get({ site: 'Shop.Example' });
        assert.equal(r.status, 200);
        assert.deepEqual(r.body.streams.map((s) => [s.session_id, s.owner_subject, s.site_host, s.site_port, s.started_at, s.ended_at, s.bytes]),
            [[session, person.subject_id, 'shop.example', 443, now, now + 9000, 200]], 'a complaint names a site: one session, one person');
        r = await get({ site: 'shop.example', at: String(now + 3_600_000), exit: exitNode.id });
        assert.deepEqual(r.body.streams, [], 'a time far from the stream finds nothing');
        r = await get({ site: 'shop.example', at: String(now + 600_000), exit: exitNode.id });
        assert.equal(r.body.streams.length, 1, 'within 15 minutes of the stream');
        assert.equal((await get({ person: person.subject_id })).body.streams.length, 2);
        assert.equal(await audits('exit_log_read'), 4, 'each read is audited');
        const audited = await db.prepare("SELECT details FROM audit_log WHERE action = 'exit_log_read' ORDER BY id DESC LIMIT 1").pluck().get();
        assert.ok(!audited.includes('shop.example') && audited.includes(person.subject_id), 'the audit keeps what was asked, not what was found');

        // ── 30 days after the last bytes, unless a complaint holds it ──
        assert.equal((await post('/hold', { session_id: session, complaint: 'x' })).status, 422, 'a hold names its complaint');
        assert.equal((await post('/hold', { session_id: `ses_${ids.ulid()}`, complaint: 'TierHive ticket 1' })).status, 404);
        assert.deepEqual((await post('/hold', { session_id: session, complaint: 'TierHive ticket 1' })).body, { session_id: session, streams: 2, held: true });
        assert.equal(await audits('exit_log_hold'), 1);
        const other = await mkSession('desk-log-2');
        await egress.settleDesk(db, other, keyBytes, now, { host: { owner: home.subject_id, lends: false }, bot });
        await exits.reserve(db, exitNode.id, { session_id: other, bytes: 10, stream: { id: 'stream-b1', host: 'news.example', port: 443 } }, now, { bot });
        await exits.reserve(db, exitNode.id, { session_id: other, bytes: 10, stream: { id: 'stream-b2', host: 'news.example', port: 443 } }, now, { bot });
        await db.prepare("UPDATE link_exit_log SET last_at = ? WHERE stream_id = 'stream-b2'").run(now + exits.KEEP_MS - 1000);   // its last bytes later
        const count = (s) => db.prepare('SELECT COUNT(*) FROM link_exit_log WHERE session_id = ?').pluck().get(s).then(Number);
        clock = now + exits.KEEP_MS + 1;
        assert.equal((await get({ session: other })).body.streams.map((s) => s.stream_id).join(), 'stream-b2', '30 days after its last bytes a stream is gone');
        assert.equal(await count(session), 2, 'the held session stays');
        await exits.prune(db, now + 2 * exits.KEEP_MS);
        assert.equal(await count(session), 2, 'however long the complaint takes');
        assert.equal(await count(other), 0);
        await exits.reserve(db, exitNode.id, { session_id: other, bytes: 10, stream: { id: 'stream-b3', host: 'news.example', port: 443 } }, now, { bot });
        assert.deepEqual((await post('/release', { session_id: session })).body, { session_id: session, streams: 2, held: false });
        assert.equal((await post('/release', { session_id: session })).status, 404, 'nothing left to release');
        await post('/hold', { session_id: session, complaint: 'TierHive ticket 2' });
    } finally { server.close(); }

    // ── In the export, without staff's note; erased with the account unless a complaint holds it ──
    // An account folded into theirs: its rows are in the export as erasure deletes them.
    const folded = await mkUser('logfolded');
    await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(person.id, folded.id);
    await db.prepare(`INSERT INTO link_exit_log(session_id, stream_id, owner_subject, exit_node, site_host, site_port, started_at, last_at, bytes)
        VALUES (?, 'stream-f1', ?, ?, 'old.example', 443, ?, ?, 5)`).run(`ses_${ids.ulid()}`, folded.subject_id, exitNode.id, now, now);
    await db.prepare("INSERT INTO link_exit_usage(day, scope, holder, bytes) VALUES (?, 'person', ?, 5)").run(new Date(now).toISOString().slice(0, 10), folded.subject_id);
    const part = await accounts.networkPart(db, person.id);
    const file = part.files.find((f) => f.name === 'browsing_exit_log.json');
    assert.deepEqual(file.content.map((x) => x.stream_id).sort(), ['stream-a1', 'stream-b3', 'stream-f1', 'stream-ip']);
    assert.equal(Number(await db.prepare("SELECT COUNT(*) FROM link_exit_log WHERE owner_subject = ? AND held_at IS NOT NULL").pluck().get(person.subject_id)), 2, 'two of them are held');
    assert.ok(file.content.every((x) => !('held_for' in x) && !('held_at' in x)), 'neither the complaint\'s words nor that a complaint holds a row are in the export');
    assert.deepEqual(part.files.find((f) => f.name === 'browsing_exit.json').content.map((x) => x.holder).sort(), [person.subject_id, folded.subject_id].sort(),
        'the folded account\'s bytes too');
    const scheduled = await accounts.scheduleDeletion(db, person, { auth_time: Math.floor(Date.now() / 1000) }, 'logperson');
    const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(scheduled.body.deletion_id);
    await accounts.erase(db, work, { now: Date.parse(work.delete_after) + 1 });
    const left = await db.prepare('SELECT stream_id FROM link_exit_log WHERE owner_subject = ? ORDER BY stream_id').pluck().all(person.subject_id);
    assert.deepEqual(left, ['stream-a1', 'stream-ip'], 'erased with the account, except the streams a complaint holds');
    assert.equal(await db.prepare('SELECT COUNT(*) FROM link_exit_log WHERE owner_subject = ?').pluck().get(folded.subject_id).then(Number), 0, 'and the folded account\'s');

    // ── The privacy page says so ──
    const legal = require('openvibe-shared/legal');
    const page = String(legal.page('privacy', { id: 'network', service: 'network', host: 'openvibe.network', name: 'OpenVibe.Network', profile: 'account' }));
    const out = exitLogPage.insert(page);
    const at = out.indexOf(`<th scope="row">${exitLogPage.WHAT}</th>`);
    assert.ok(at > out.indexOf('How long we keep things') && at < out.indexOf('<th scope="row">Your account</th>'), 'a row of How long we keep things, before Your account');
    for (const words of ['the session, your account, the site’s name and port', '30 days', 'Only staff who handle abuse', 'data download', 'unless a complaint holds it']) assert.ok(exitLogPage.HOW.includes(words), words);
    assert.equal(exitLogPage.insert(out), out, 'added once');
    const terms = String(legal.page('terms', { id: 'network', service: 'network', host: 'openvibe.network', name: 'OpenVibe.Network', profile: 'account' }));
    assert.equal(exitLogPage.insert(terms), terms, 'other pages are unchanged');
    console.log('link-exit-log: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
