'use strict';
const assert = require('assert/strict');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const principals = require('../server/registry/link-principals');
const egress = require('../server/link/egress');

(async () => {
    const db = getDb();
    const owner = `usr_${ids.ulid()}`, other = `usr_${ids.ulid()}`;
    await db.prepare("INSERT INTO users(id, username, password_hash, subject_id) VALUES (9211, 'egressone', 'x', ?), (9212, 'egresstwo', 'x', ?)").run(owner, other);
    const pair = async subject => {
        const p = await principals.createPairing(db, 'bot', { owner: { kind: 'user', subject }, ref: `dev_${ids.ulid()}` });
        return (await principals.redeem(db, { pairing: p.pairing_id, code: p.code, name: 'Home computer' })).principal;
    };
    const own = await pair(owner), foreign = await pair(other);
    const machineId = `dev_${ids.ulid()}`;
    const bot = { list: async subject => { assert.equal(subject, owner); return { machines: [{ id: machineId, node_id: own.id }] }; } };
    assert.equal(await egress.cloudMachine(bot, { ...own, pairing_ref: 'worker:someone', paired_by_service: 'bot' }), machineId);
    await assert.rejects(egress.cloudMachine({ list: async () => ({ machines: [{ id: machineId, node_id: foreign.id }] }) }, own), { code: 'egress.node_unavailable' });
    const now = Date.now();
    const defaults = await egress.settings(db, owner);
    assert.deepEqual(defaults, { egress_via_link: true, offline_choice: 'openvibe', monthly_bytes: 20_000_000_000, excluded_sites: [], site_routes: [] });
    assert.equal((await egress.selectRoute(db, owner, now)).mode, 'direct', 'offline defaults to OpenVibe');
    await db.prepare("INSERT INTO link_egress_settings(owner_subject, offline_choice) VALUES (?, 'wait')").run(owner);
    assert.equal((await egress.selectRoute(db, owner, now)).mode, 'wait');
    await db.prepare('INSERT INTO link_egress_devices(node_id, relay_url, checked_at) VALUES (?, ?, ?)')
        .run(own.id, 'wss://egress--mine.openvibe.link/__ov_egress', now);
    assert.equal((await egress.selectRoute(db, owner, now)).device, own.id);
    assert.equal((await egress.selectRoute(db, other, now)).mode, 'direct', 'another account never gets my online device');
    const session = `ses_${ids.ulid()}`, credential = crypto.randomBytes(32).toString('base64url');
    const hash = crypto.createHash('sha256').update(credential).digest('hex');
    await db.prepare(`INSERT INTO link_egress_sessions(session_id,owner_subject,machine,desk,node_id,credential_hash,expires_at)
        VALUES (?,?,'machine','desk-test',?,?,?)`).run(session, owner, own.id, hash, now + 60000);
    const request = { session_id: session, credential, node_id: own.id };
    assert.equal((await egress.open(db, request, now)).node_id, own.id);
    // Credential stability across desk refreshes (Link#257 FIX 1): an unchanged
    // session+node derives the same credential every refresh, so healthy exit
    // tunnels are not closed by rotation; a node or session change rotates.
    const egrConfig = { secrets: { key: crypto.randomBytes(32).toString('base64') } };
    const derived1 = egress.egressCredential(egrConfig, 'main', session, own.id);
    const derived2 = egress.egressCredential(egrConfig, 'main', session, own.id);
    assert.strictEqual(derived1, derived2, 'unchanged session+node derive the same credential');
    assert.match(derived1, /^[A-Za-z0-9_-]{43}$/, 'derived credential has the egress token shape');
    assert.notStrictEqual(egress.egressCredential(egrConfig, 'main', session, foreign.id), derived1, 'a node change rotates the credential');
    assert.notStrictEqual(egress.egressCredential(egrConfig, 'route', session, own.id), derived1, 'route credentials differ from main credentials');
    assert.strictEqual(egress.egressCredential({}, 'main', session, own.id), null, 'no key configured: no derivation (caller mints)');
    const derivedSession = `ses_${ids.ulid()}`;
    await db.prepare(`INSERT INTO link_egress_sessions(session_id,owner_subject,machine,desk,node_id,credential_hash,expires_at)
        VALUES (?,?,'machine','desk-derived',?,?,?)`).run(derivedSession, owner, own.id, crypto.createHash('sha256').update(derived1).digest('hex'), now + 60000);
    assert.equal((await egress.open(db, { session_id: derivedSession, credential: derived1, node_id: own.id }, now)).node_id, own.id, 'a derived credential opens its session, and only its own');
    // 12-13: Link's exit sends its id as link_id (internal/egress/client.go); every session was refused until this read it.
    const { node_id: _n, ...asLinkSends } = request;
    assert.equal((await egress.open(db, { ...asLinkSends, link_id: own.id }, now)).node_id, own.id, 'link_id is the exit, as Link sends it');
    await assert.rejects(egress.open(db, { ...asLinkSends, link_id: foreign.id }, now), { code: 'egress.refused' });
    await assert.rejects(egress.open(db, { ...request, credential: crypto.randomBytes(32).toString('base64url') }, now), { code: 'egress.refused' });
    await assert.rejects(egress.open(db, { ...request, node_id: foreign.id }, now), { code: 'egress.refused' });
    await db.prepare('UPDATE link_egress_sessions SET node_id = ? WHERE session_id = ?').run(foreign.id, session);
    await assert.rejects(egress.open(db, { ...request, node_id: foreign.id }, now), { code: 'egress.owner_mismatch' }, 'session owner must equal current device owner');
    await db.prepare('UPDATE link_egress_sessions SET node_id = ? WHERE session_id = ?').run(own.id, session);
    // Ownership is read on each open, rather than trusting the prior successful open.
    await db.prepare('UPDATE platform_node_principals SET owner_subject = ? WHERE id = ?').run(other, own.id);
    await assert.rejects(egress.open(db, request, now), { code: 'egress.owner_mismatch' });
    await db.prepare('UPDATE platform_node_principals SET owner_subject = ? WHERE id = ?').run(owner, own.id);
    await db.prepare('UPDATE link_egress_settings SET egress_via_link = false WHERE owner_subject = ?').run(owner);
    assert.equal((await egress.selectRoute(db, owner, now)).mode, 'direct');
    await assert.rejects(egress.open(db, request, now), { code: 'egress.disabled' }, 'opt-out stops even an existing credential');
    await db.prepare('UPDATE link_egress_settings SET egress_via_link = true, monthly_bytes = 0 WHERE owner_subject = ?').run(owner);
    await assert.rejects(egress.open(db, request, now), { code: 'egress.disabled' });
    await db.prepare('UPDATE link_egress_settings SET monthly_bytes = 20 WHERE owner_subject = ?').run(owner);
    await assert.rejects(egress.open(db, request, now + 60001), { code: 'egress.refused' });
    await db.prepare('UPDATE link_egress_sessions SET ended = true WHERE session_id = ?').run(session);
    await assert.rejects(egress.open(db, request, now), { code: 'egress.refused' });
    assert.deepEqual(egress.validateSettings({ ...defaults, excluded_sites: ['Example.com', 'example.com'] }).excluded_sites, ['example.com']);
    for (const site of ['*.com', 'https://example.com', '127.0.0.1', 'example.com;DIRECT']) assert.throws(() => egress.validateSettings({ ...defaults, excluded_sites: [site] }));
    // 12-19 (the owner: sites that should use your own address, or one machine of yours): site rules
    assert.deepEqual(egress.validateSettings({ ...defaults, site_routes: [{ site: 'MyBank.com', via: 'home' }, { site: 'work.example.com', via: own.id }, { site: 'mybank.com', via: own.id }] }).site_routes,
        [{ site: 'mybank.com', via: own.id }, { site: 'work.example.com', via: own.id }], 'one rule per site, the last one wins');
    assert.throws(() => egress.validateSettings({ ...defaults, excluded_sites: ['shop.example'], site_routes: [{ site: 'shop.example', via: 'home' }] }), { code: 'egress.site_in_both' });
    for (const bad of [{ site: 'x.example', via: 'someone' }, { site: 'x.example', via: 'dev_123' }, { site: '*.example', via: 'home' }, { site: 'x.example' }])
        assert.throws(() => egress.validateSettings({ ...defaults, site_routes: [bad] }), { code: 'egress.invalid_route' });
    await db.prepare("UPDATE link_egress_settings SET egress_via_link = false, monthly_bytes = 20, offline_choice = 'openvibe', site_routes = ?::jsonb WHERE owner_subject = ?")
        .run(JSON.stringify([{ site: 'mybank.com', via: 'home' }, { site: 'work.example.com', via: foreign.id }]), owner);
    const ruled = await egress.selectRoute(db, owner, now);
    assert.equal(ruled.mode, 'direct', 'the switch is off: everything else goes direct');
    assert.deepEqual(ruled.routes.map(r => [r.site, r.mode, r.device || null]), [['mybank.com', 'link', own.id], ['work.example.com', 'direct', null]],
        'a home rule goes through the online machine even with the switch off; a machine that is not online (or not yours) follows the offline choice');
    // a route session (another machine for one desk) opens like the desk's own, follows its parent, and refuses a stranger
    await db.prepare('UPDATE link_egress_sessions SET ended = false, expires_at = ? WHERE session_id = ?').run(now + 60000, session);
    const routeSession = `ses_${ids.ulid()}`, routeCredential = crypto.randomBytes(32).toString('base64url');
    await db.prepare('INSERT INTO link_egress_route_sessions(session_id, parent_session, node_id, credential_hash, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(routeSession, session, own.id, crypto.createHash('sha256').update(routeCredential).digest('hex'), now + 60000);
    const routeRequest = { session_id: routeSession, credential: routeCredential, node_id: own.id };
    assert.equal((await egress.open(db, routeRequest, now)).node_id, own.id, 'a site rule opens while the switch is off');
    await assert.rejects(egress.open(db, { ...routeRequest, credential: crypto.randomBytes(32).toString('base64url') }, now), { code: 'egress.refused' });
    await assert.rejects(egress.open(db, { ...routeRequest, node_id: foreign.id }, now), { code: 'egress.refused' });
    await assert.rejects(egress.open(db, request, now), { code: 'egress.disabled' }, 'the desk session itself still follows the switch');
    await db.prepare('UPDATE link_egress_sessions SET ended = true WHERE session_id = ?').run(session);
    await assert.rejects(egress.open(db, routeRequest, now), { code: 'egress.refused' }, 'ending the desk ends its route sessions');
    console.log('link egress: default, offline choices, owner mismatch on every open, opt-out, expiry, stop, settings and site rules passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
