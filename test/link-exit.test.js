'use strict';
// The OpenVibe exit (owner-asks cloud-browsers-0101): another person's desk on a machine that does not lend its own
// connection goes out only through an official machine lent to everybody and listed as an exit, or waits; never the
// home's line. Each person has a daily allowance on it, the exit a daily limit, and every refusal is tested.
const assert = require('assert/strict');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const principals = require('../server/registry/link-principals');
const egress = require('../server/link/egress');
const exits = require('../server/link/exit');
const accounts = require('../server/identity/account-data');

(async () => {
    const db = await getDb();
    const mkUser = async (name) => db.prepare('INSERT INTO users(username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING *').get(name, 'x', `usr_${ids.ulid()}`);
    const person = await mkUser('exitperson'), home = await mkUser('exithome'), staff = await mkUser('exitstaff');
    const pair = async (subject) => {
        const p = await principals.createPairing(db, 'bot', { owner: { kind: 'user', subject }, ref: `dev_${ids.ulid()}` });
        return (await principals.redeem(db, { pairing: p.pairing_id, code: p.code, name: 'Machine' })).principal;
    };
    const exitNode = await pair(staff.subject_id), spare = await pair(staff.subject_id), mine = await pair(person.subject_id);
    const exitMachine = `dev_${ids.ulid()}`, spareMachine = `dev_${ids.ulid()}`;
    const now = Date.parse('2027-01-01T12:00:00Z');
    const beat = (node, at = now) => db.prepare(`INSERT INTO link_egress_devices(node_id, relay_url, checked_at) VALUES (?, ?, ?)
        ON CONFLICT(node_id) DO UPDATE SET relay_url = EXCLUDED.relay_url, checked_at = EXCLUDED.checked_at`).run(node, `wss://egress--${node.slice(-6).toLowerCase()}.openvibe.link/__ov_egress`, at);
    await beat(exitNode.id);
    // Bot, the authority: whose jobs may use each machine's connection, and which machines are official.
    const bot = { lends: 'everyone', official: true, down: false,
        list: async (subject) => { if (bot.down) throw new Error('bot down'); assert.equal(subject, staff.subject_id);
            return { machines: [{ id: exitMachine, node_id: exitNode.id, network_for: bot.lends }, { id: spareMachine, node_id: spare.id, network_for: 'owner' }] }; },
        officialIds: async () => (bot.official ? new Set([exitMachine, spareMachine]) : new Set()) };
    const set = (key, value) => db.prepare('UPDATE site_settings SET value = ? WHERE key = ?').run(String(value), key);

    // ── Off by default: the seeded settings, and an exit-only desk waits with one sentence, never the desk's own line ──
    assert.deepEqual(await exits.exitSettings(db), { on: false, nodes: [], person_daily_bytes: 2_000_000_000, exit_daily_bytes: 20_000_000_000 });
    assert.equal((await egress.selectRoute(db, person.subject_id, now)).mode, 'direct', 'a desk that is not exit-only keeps today\'s route');
    const route = (extra = {}) => egress.selectRoute(db, person.subject_id, now, { exitOnly: true, bot, ...extra });
    let r = await route();
    assert.equal(r.mode, 'wait');
    assert.equal(r.wait_reason, exits.WAIT_EXIT);
    assert.equal(r.device, undefined);
    await set('link_exit_nodes', exitNode.id);
    assert.equal((await route()).mode, 'wait', 'listed but the switch is off: waits');
    await set('link_exit_enabled', 'true');
    await set('link_exit_nodes', '');
    assert.equal((await route()).mode, 'wait', 'the switch on but no exit listed: waits');
    await set('link_exit_nodes', `${exitNode.id}, not-a-node`);

    // ── On: the listed, official machine lent to everybody carries the desk ──
    r = await route();
    assert.deepEqual([r.mode, r.device, r.device_name, r.exit, r.exit_only], ['link', exitNode.id, 'OpenVibe exit', true, true]);
    bot.lends = 'owner';
    assert.equal((await route()).mode, 'wait', 'a machine whose owner kept "only mine" is never an exit');
    bot.lends = 'everyone'; bot.official = false;
    assert.equal((await route()).mode, 'wait', 'a machine that is not official is never an exit');
    bot.official = true; bot.down = true;
    assert.equal((await route()).mode, 'wait', 'Bot not answering: no exit');
    assert.equal((await route({ bot: null })).mode, 'wait', 'no Bot at all: no exit');
    bot.down = false;
    await set('link_exit_nodes', spare.id);
    await beat(spare.id);
    assert.equal((await route()).mode, 'wait', 'listing a machine lent only to its owner does not make it an exit');
    await set('link_exit_nodes', exitNode.id);
    await beat(exitNode.id, now - 46_000);
    assert.equal((await route()).mode, 'wait', 'an exit that is offline: waits');
    await beat(exitNode.id);
    await db.prepare('UPDATE platform_node_principals SET status = ? WHERE id = ?').run('draining', exitNode.id);
    assert.equal((await route()).mode, 'wait', 'an exit that is no longer active: waits');
    await db.prepare('UPDATE platform_node_principals SET status = ? WHERE id = ?').run('active', exitNode.id);

    // ── Excluded sites and site rules never go out through the desk host ──
    await db.prepare(`INSERT INTO link_egress_settings(owner_subject, egress_via_link, excluded_sites, site_routes) VALUES (?, true, ?::jsonb, ?::jsonb)`)
        .run(person.subject_id, JSON.stringify(['bank.example']), JSON.stringify([{ site: 'work.example', via: mine.id }]));
    r = await route();
    assert.equal(r.mode, 'link');
    assert.deepEqual(r.excluded_sites, [], 'excluded sites go through the exit, not direct');
    assert.deepEqual(r.routes.map((x) => [x.site, x.mode]), [['work.example', 'wait']], 'a rule whose machine is away waits instead of going direct');
    await beat(mine.id);
    r = await route();
    assert.deepEqual([r.mode, r.device], ['link', mine.id], 'the person\'s own machine still serves first');
    assert.deepEqual(r.routes.map((x) => [x.site, x.mode]), [['work.example', 'link'], ['bank.example', 'wait']], 'an excluded site waits when the exit is not the route');
    await beat(mine.id, 0);

    // ── The desk host decides exit-only, and the mark stays on the session ──
    const keyBytes = crypto.randomBytes(32);
    const mkSession = async (desk) => {
        const id = `ses_${ids.ulid()}`;
        await db.prepare(`INSERT INTO link_egress_sessions(session_id, owner_subject, machine, desk, node_id, credential_hash, expires_at)
            VALUES (?, ?, ?, ?, NULL, ?, ?)`).run(id, person.subject_id, `dev_${ids.ulid()}`, desk, 'x'.repeat(64), now + 3_600_000);
        return id;
    };
    const session = await mkSession('desk-exit');
    const homeHost = { owner: home.subject_id, lends: false };
    let plan = await egress.settleDesk(db, session, keyBytes, now, { host: homeHost, bot });
    assert.deepEqual([plan.mode, plan.device], ['link', exitNode.id]);
    const row = () => db.prepare('SELECT exit_only, node_id FROM link_egress_sessions WHERE session_id = ?').get(session);
    assert.deepEqual(await row(), { exit_only: true, node_id: exitNode.id });
    plan = await egress.settleDesk(db, session, keyBytes, now, { bot });
    assert.equal(plan.device, exitNode.id, 'a settle without the host (a settings save) keeps the session exit-only');
    const lending = await egress.settleDesk(db, await mkSession('desk-lends'), keyBytes, now, { host: { owner: home.subject_id, lends: true }, bot });
    assert.equal(lending.mode, 'direct', 'a host lent to everybody carries the desk itself, as today');
    const ownHost = await egress.settleDesk(db, await mkSession('desk-own'), keyBytes, now, { host: { owner: person.subject_id, lends: false }, bot });
    assert.equal(ownHost.mode, 'direct', 'the host owner\'s own desk uses their own line, as today');
    const credential = (await egress.settleDesk(db, session, keyBytes, now, { host: homeHost, bot })).credential;

    // ── open(): the exit is accepted for that session only, rechecked each time ──
    const req = { session_id: session, credential, link_id: exitNode.id };
    const opened = await egress.open(db, req, now, { bot });
    assert.deepEqual([opened.exit, opened.node_id, opened.egress_via_link, opened.daily_bytes_left], [true, exitNode.id, true, 2_000_000_000]);
    assert.deepEqual(opened.site_routes, [{ site: 'work.example', via: mine.id }], 'the person\'s own site rules never go through the exit');
    const refuses = async (code, why) => assert.rejects(egress.open(db, req, now, { bot }), { code: `egress.${code}` }, why);
    await set('link_exit_enabled', 'false');
    await refuses('owner_mismatch', 'the switch off: someone else\'s machine again');
    await set('link_exit_enabled', 'true');
    await set('link_exit_nodes', spare.id);
    await refuses('owner_mismatch', 'no longer listed');
    await set('link_exit_nodes', exitNode.id);
    bot.lends = 'owner';
    await refuses('exit_unavailable', 'its owner took the connection back');
    bot.lends = 'everyone'; bot.official = false;
    await refuses('exit_unavailable', 'no longer official');
    bot.official = true;
    await assert.rejects(egress.open(db, req, now, {}), { code: 'egress.exit_unavailable' }, 'no Bot to ask: refused');
    await db.prepare('UPDATE link_egress_sessions SET exit_only = false WHERE session_id = ?').run(session);
    await refuses('owner_mismatch', 'a session that is not exit-only never uses someone else\'s machine');
    await db.prepare('UPDATE link_egress_sessions SET exit_only = true WHERE session_id = ?').run(session);
    const routeSession = `ses_${ids.ulid()}`, routeCredential = crypto.randomBytes(32).toString('base64url');
    await db.prepare('INSERT INTO link_egress_route_sessions(session_id, parent_session, node_id, credential_hash, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(routeSession, session, exitNode.id, crypto.createHash('sha256').update(routeCredential).digest('hex'), now + 60_000);
    await assert.rejects(egress.open(db, { session_id: routeSession, credential: routeCredential, link_id: exitNode.id }, now, { bot }), { code: 'egress.owner_mismatch' }, 'a route session never uses an exit');
    await assert.rejects(egress.open(db, { ...req, link_id: spare.id }, now, { bot }), { code: 'egress.refused' }, 'only the exit the session was settled to');

    // ── Counted as it flows: reservations against the person's day and the exit's day ──
    const stream = { id: 'stream-0001', host: 'example.org', port: 443 };
    await assert.rejects(exits.reserve(db, spare.id, { session_id: session, bytes: 10, stream }, now, { bot }), { code: 'egress.not_an_exit' });
    for (const bytes of [0, -1, 1.5, '10', 67_108_865]) await assert.rejects(exits.reserve(db, exitNode.id, { session_id: session, bytes, stream }, now, { bot }), { code: 'egress.invalid_bytes' });
    await assert.rejects(exits.reserve(db, exitNode.id, { session_id: `ses_${ids.ulid()}`, bytes: 10, stream }, now, { bot }), { code: 'egress.refused' });
    const other = await mkSession('desk-other');
    await assert.rejects(exits.reserve(db, exitNode.id, { session_id: other, bytes: 10, stream }, now, { bot }), { code: 'egress.refused' }, 'a session not settled to this exit');
    // Bot is asked at every reservation, as at open(): an exit whose owner took its connection back carries no more
    // bytes of a stream it already opened, and nothing is counted or logged.
    const logged = () => db.prepare('SELECT COUNT(*) FROM link_exit_log WHERE session_id = ?').pluck().get(session).then(Number);
    bot.lends = 'owner';
    await assert.rejects(exits.reserve(db, exitNode.id, { session_id: session, bytes: 10, stream }, now, { bot }), { code: 'egress.exit_unavailable' }, 'its owner took the connection back');
    bot.lends = 'everyone'; bot.official = false;
    await assert.rejects(exits.reserve(db, exitNode.id, { session_id: session, bytes: 10, stream }, now, { bot }), { code: 'egress.exit_unavailable' }, 'no longer official');
    bot.official = true; bot.down = true;
    await assert.rejects(exits.reserve(db, exitNode.id, { session_id: session, bytes: 10, stream }, now, { bot }), { code: 'egress.exit_unavailable' }, 'Bot not answering');
    bot.down = false;
    await assert.rejects(exits.reserve(db, exitNode.id, { session_id: session, bytes: 10, stream }, now), { code: 'egress.exit_unavailable' }, 'no Bot to ask');
    assert.equal(await db.prepare("SELECT COUNT(*) FROM link_exit_usage WHERE scope = 'person' AND holder = ?").pluck().get(person.subject_id).then(Number), 0, 'a refused reservation counts nothing');
    assert.equal(await logged(), 0, 'and logs nothing');
    await set('link_exit_person_daily_bytes', 1000);
    await set('link_exit_daily_bytes', 1500);
    assert.deepEqual(await exits.reserve(db, exitNode.id, { session_id: session, bytes: 600, stream }, now, { bot }), { granted: 600, person_bytes_left: 400, exit_bytes_left: 900 });
    await assert.rejects(exits.reserve(db, exitNode.id, { session_id: session, bytes: 401, stream }, now, { bot }), { code: 'egress.daily_cap' });
    const usage = (scope, holder) => db.prepare('SELECT bytes FROM link_exit_usage WHERE scope = ? AND holder = ?').pluck().get(scope, holder);
    assert.deepEqual([Number(await usage('person', person.subject_id)), Number(await usage('exit', exitNode.id))], [600, 600], 'a refused reservation counts nothing');
    await exits.reserve(db, exitNode.id, { session_id: session, bytes: 400, stream }, now, { bot });
    await refuses('daily_cap', 'the day is used: the next stream is refused');
    assert.equal((await route()).wait_reason, exits.WAIT_CAP, 'and the desk waits with the reason');
    await db.prepare('UPDATE link_egress_sessions SET expires_at = ? WHERE session_id = ?').run(now + 90_000_000, session);
    await beat(exitNode.id, now + 86_400_000);
    assert.equal((await egress.open(db, req, now + 86_400_000, { bot })).daily_bytes_left, 1000, 'the next UTC day starts again');
    await set('link_exit_person_daily_bytes', 10_000);
    await db.prepare("UPDATE link_exit_usage SET bytes = 1500 WHERE scope = 'exit'").run();
    await refuses('exit_full', 'the exit\'s day is used');
    await assert.rejects(exits.reserve(db, exitNode.id, { session_id: session, bytes: 1, stream }, now, { bot }), { code: 'egress.exit_full' });
    assert.equal((await route()).mode, 'wait', 'a full exit is not offered');
    await db.prepare('UPDATE link_egress_sessions SET ended = true WHERE session_id = ?').run(session);
    await assert.rejects(exits.reserve(db, exitNode.id, { session_id: session, bytes: 1, stream }, now, { bot }), { code: 'egress.refused' }, 'an ended session reserves nothing');

    // ── The person's counts are in their export and go with the account; the exit's total names nobody ──
    const part = await accounts.networkPart(db, person.id);
    const file = part.files.find((f) => f.name === 'browsing_exit.json');
    assert.deepEqual(file.content.map((x) => [x.scope, x.holder, Number(x.bytes)]), [['person', person.subject_id, 1000]]);
    const claims = { auth_time: Math.floor(Date.now() / 1000) };
    const scheduled = await accounts.scheduleDeletion(db, person, claims, 'exitperson');
    const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(scheduled.body.deletion_id);
    await accounts.erase(db, work, { now: Date.parse(work.delete_after) + 1 });
    assert.equal(await usage('person', person.subject_id), undefined, 'erased with the account');
    assert.equal(Number(await usage('exit', exitNode.id)), 1500);
    console.log('link-exit: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
