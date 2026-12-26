'use strict';
// Plan 167: proof that a person holds a domain for a private network on it. Off by default; a one-time value per
// person and domain; the TXT record at _openvibe.<domain> is checked; one account holds a verified domain at a time;
// a lost record takes the proof away; nobody sees or touches another person's row; export leaves the value out and
// erasure removes the rows; checks and adds at once keep these rules.
//   ov test test/mesh-domains.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const m = require('../server/link/mesh-domains');
const accountData = require('../server/identity/account-data');

(async () => {
    const db = getDb();

    // Off by default; off means the route is not mounted.
    assert.strictEqual(m.isEnabled({}), false, 'off when unset');
    assert.strictEqual(m.isEnabled({ NETWORK_MESH_DOMAINS: 'no' }), false, 'off when no');
    assert.strictEqual(m.isEnabled({ NETWORK_MESH_DOMAINS: '1' }), true, 'on when 1');
    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(index, /if \(require\('\.\/link\/mesh-domains'\)\.isEnabled\(\)\) \{\n\s+app\.use\('\/api\/v1\/mesh\/domains'/,
        'the route is mounted only when the switch is on');

    // Domains someone can own, and the ones no one can prove.
    assert.strictEqual(m.normalizeDomain(' Home.Ada-Example.NET. '), 'home.ada-example.net');
    for (const bad of ['', 'net', 'nas.local', 'box.lan', 'printer.home', 'x.internal', '1.168.192.in-addr.arpa', 'a.test', 'example.com',
        'home.example.org', 'openvibe.network', 'me.openvibe.link', 'tool.openvibe.tools', '192.168.1.4', 'https://ada.dev', 'ada.dev:443',
        'bad_label.dev', 'box.lan..', 'nas.home..', 'example.com..', 'x.openvibe.video..', '1.168.192.in-addr.arpa..',
        `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.dev`]) {
        assert.throws(() => m.normalizeDomain(bad), (e) => e instanceof m.MeshDomainError && e.status === 400, `refuses ${JSON.stringify(bad)}`);
    }

    // Three people and a guest.
    const people = [];
    for (const name of ['ada', 'bo', 'cy']) {
        const subject = `usr_${ids.ulid()}`;
        const username = `T167${name}${Date.now().toString(36)}`;
        await db.prepare("INSERT INTO users (username, password_hash, display_name, subject_id, role) VALUES (?, 'x', ?, ?, 'user')").run(username, username, subject);
        people.push(await db.prepare('SELECT * FROM users WHERE subject_id = ?').get(subject));
    }
    const [ada, bo, cy] = people;

    // The DNS this test answers: name -> TXT values (chunked, the way resolveTxt returns them).
    const zone = new Map();
    let lookups = 0;
    let failNext = false;
    const resolver = {
        async resolveTxt(name) {
            lookups++;
            if (failNext) { failNext = false; throw Object.assign(new Error('servfail'), { code: 'ESERVFAIL' }); }
            if (!zone.has(name)) throw Object.assign(new Error('none'), { code: 'ENOTFOUND' });
            return zone.get(name).map((v) => [v.slice(0, 20), v.slice(20)]);
        },
    };
    const app = express();
    app.locals.db = db;
    const requireAuth = (req, res, next) => {
        const who = req.headers['x-test-user'];
        if (!who) return res.status(401).json({ error: 'sign in' });
        req.user = who === 'guest' ? { id: 0, is_anon: true } : people.find((p) => String(p.id) === who);
        next();
    };
    app.use('/api/v1/mesh/domains', m.router(requireAuth, { resolver }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1/mesh/domains`;
    const call = async (who, method, url = '', body) => {
        const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(who ? { 'x-test-user': String(who.id ?? who) } : {}) },
            body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: res.status === 204 ? null : await res.json(), cache: res.headers.get('cache-control') };
    };
    // Each check is ten seconds after the last one.
    const age = async (id) => db.prepare('UPDATE mesh_domains SET checked_at = ? WHERE id = ?').run(new Date(Date.now() - 60_000).toISOString(), id);

    try {
        assert.strictEqual((await call(null, 'GET')).status, 401, 'signed-in only');
        assert.strictEqual((await call('guest', 'POST', '', { domain: 'guest.dev' })).status, 403, 'guests add nothing');
        const refused = await call(ada, 'POST', '', { domain: 'nas.local' });
        assert.strictEqual(refused.status, 400);
        assert.match(refused.body.detail, /private network/);

        // A one-time value for _openvibe.<domain>, shown to its owner; nothing turned on.
        const added = await call(ada, 'POST', '', { domain: 'Home.Ada-Vibe.dev' });
        assert.strictEqual(added.status, 201);
        assert.match(added.cache, /private/);
        const a = added.body.domain;
        assert.strictEqual(a.domain, 'home.ada-vibe.dev');
        assert.strictEqual(a.status, 'pending');
        assert.strictEqual(a.in_use, false, 'nothing uses the domain');
        assert.strictEqual(a.record.type, 'TXT');
        assert.strictEqual(a.record.name, '_openvibe.home.ada-vibe.dev');
        assert.match(a.record.value, /^openvibe-verify=[0-9a-f]{40}$/);
        const again = await call(ada, 'POST', '', { domain: 'home.ada-vibe.dev' });
        assert.strictEqual(again.status, 200, 'the same domain again answers the row already there');
        assert.strictEqual(again.body.domain.record.value, a.record.value, 'with the same value');
        const b = (await call(bo, 'POST', '', { domain: 'home.ada-vibe.dev' })).body.domain;
        assert.notStrictEqual(b.record.value, a.record.value, 'each person gets their own value');

        // Nobody sees or touches another person's row.
        assert.deepStrictEqual((await call(bo, 'GET')).body.domains.map((d) => d.id), [b.id]);
        assert.strictEqual((await call(cy, 'POST', `/${a.id}/verify`)).status, 404);
        assert.strictEqual((await call(cy, 'DELETE', `/${a.id}`)).status, 404);
        assert.strictEqual((await call(ada, 'POST', '/nope/verify')).status, 404);

        // No record yet, then the wrong one, then a failed lookup that changes nothing.
        let r = await call(ada, 'POST', `/${a.id}/verify`);
        assert.strictEqual(r.body.domain.status, 'pending');
        assert.match(r.body.domain.note, /no TXT record at _openvibe\.home\.ada-vibe\.dev yet/);
        assert.strictEqual((await call(ada, 'POST', `/${a.id}/verify`)).status, 429, 'one check every few seconds');
        zone.set('_openvibe.home.ada-vibe.dev', ['v=spf1 -all']);
        await age(a.id);
        r = await call(ada, 'POST', `/${a.id}/verify`);
        assert.match(r.body.domain.note, /has TXT records, but not this value/);

        // The record is published: verified and stored, still not in use.
        zone.set('_openvibe.home.ada-vibe.dev', ['v=spf1 -all', a.record.value]);
        await age(a.id);
        failNext = true;
        r = await call(ada, 'POST', `/${a.id}/verify`);
        assert.strictEqual(r.status, 502, 'a failed lookup is said');
        assert.strictEqual((await db.prepare('SELECT status FROM mesh_domains WHERE id = ?').get(a.id)).status, 'pending', 'and changes nothing');
        await age(a.id);
        r = await call(ada, 'POST', `/${a.id}/verify`);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.domain.status, 'verified');
        assert.ok(r.body.domain.verified_at);
        assert.strictEqual(r.body.domain.in_use, false);

        // Bo publishes his value beside Ada's: a conflict, nothing moves.
        zone.set('_openvibe.home.ada-vibe.dev', [a.record.value, b.record.value]);
        r = await call(bo, 'POST', `/${b.id}/verify`);
        assert.strictEqual(r.status, 409);
        assert.strictEqual((await db.prepare('SELECT status FROM mesh_domains WHERE id = ?').get(a.id)).status, 'verified', "Ada's proof stands");
        // Ada's record is gone and Bo's is there: the domain changed hands.
        zone.set('_openvibe.home.ada-vibe.dev', [b.record.value]);
        await age(b.id);
        r = await call(bo, 'POST', `/${b.id}/verify`);
        assert.strictEqual(r.body.domain.status, 'verified');
        const adaNow = (await call(ada, 'GET')).body.domains[0];
        assert.strictEqual(adaNow.status, 'pending', "Ada's proof ended");
        assert.strictEqual(adaNow.verified_at, null);
        assert.match(adaNow.note, /another account proved/);
        // A check that no longer finds the record takes the proof away.
        zone.delete('_openvibe.home.ada-vibe.dev');
        await age(b.id);
        r = await call(bo, 'POST', `/${b.id}/verify`);
        assert.strictEqual(r.body.domain.status, 'pending');
        assert.strictEqual(r.body.domain.verified_at, null);

        // A limit per person.
        for (let i = 0; i < m.MAX_PER_PERSON; i++) assert.strictEqual((await call(cy, 'POST', '', { domain: `n${i}.cy-vibe.dev` })).status, 201);
        assert.strictEqual((await call(cy, 'POST', '', { domain: 'one-more.cy-vibe.dev' })).status, 409);

        // Removing one.
        assert.strictEqual((await call(cy, 'DELETE', `/${(await call(cy, 'GET')).body.domains[0].id}`)).status, 204);
        assert.strictEqual((await call(cy, 'GET')).body.domains.length, m.MAX_PER_PERSON - 1);
        assert.ok(lookups >= 7, 'the checks went through the resolver');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }

    // Checks and adds at the same moment, with a DNS answer this test holds until it lets it go.
    const [deeS, eveS] = [`usr_${ids.ulid()}`, `usr_${ids.ulid()}`];
    for (const [name, subject] of [['dee', deeS], ['eve', eveS]]) {
        const username = `T167${name}${Date.now().toString(36)}`;
        await db.prepare("INSERT INTO users (username, password_hash, display_name, subject_id, role) VALUES (?, 'x', ?, ?, 'user')").run(username, username, subject);
    }
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    const held = (values) => {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        let asked = 0;
        return { resolver: { async resolveTxt() { asked++; await gate; return values.map((v) => [v]); } }, release: () => release(), asked: () => asked };
    };
    const dz = new Map();
    const live = { async resolveTxt(name) { return (dz.get(name) || []).map((v) => [v]); } };
    const statusOf = async (id) => (await db.prepare('SELECT status FROM mesh_domains WHERE id = ?').get(id)).status;
    {
        // A slow lookup that went out before another account's proof does not take the domain back from it.
        const d = (await m.add(db, deeS, 'race.dee-vibe.dev')).row;
        const e = (await m.add(db, eveS, 'race.dee-vibe.dev')).row;
        const eValue = `${m.VALUE_PREFIX}${e.token}`;
        const t0 = Date.now();
        const slow = held([`${m.VALUE_PREFIX}${d.token}`]);  // what the record showed when Dee's lookup went out
        const deeCheck = m.verify(db, deeS, d.id, { resolver: slow.resolver, now: t0 }).then((row) => ({ row }), (err) => ({ err }));
        while (!slow.asked()) await tick();
        dz.set('_openvibe.race.dee-vibe.dev', [eValue]);       // the record changed hands, and Eve proves it
        assert.strictEqual((await m.verify(db, eveS, e.id, { resolver: live, now: t0 + 1000 })).status, 'verified');
        slow.release();
        const out = await deeCheck;
        assert.strictEqual(await statusOf(e.id), 'verified', "an answer older than Eve's proof leaves her proof standing");
        assert.strictEqual(await statusOf(d.id), 'pending', 'and does not verify Dee');
        assert.ok(out.err instanceof m.MeshDomainError && out.err.status === 409, 'Dee is told to check again');

        // Two checks of one row at once: one lookup, the other is told to wait.
        await age(e.id);
        const twice = held([eValue]);
        const first = m.verify(db, eveS, e.id, { resolver: twice.resolver }).then(() => 200, (err) => err.status);
        while (!twice.asked()) await tick();
        let second = null;
        const secondP = m.verify(db, eveS, e.id, { resolver: twice.resolver }).then(() => 200, (err) => err.status).then((s) => { second = s; return s; });
        while (second === null && twice.asked() < 2) await tick();
        twice.release();
        assert.deepStrictEqual([await first, await secondP], [200, 429], 'the second check at once is told to wait');
        assert.strictEqual(twice.asked(), 1, 'and makes no lookup');

        // Adds at once stay within the limit.
        await Promise.all(Array.from({ length: m.MAX_PER_PERSON + 5 }, (_, i) => m.add(db, deeS, `n${i}.dee-many.dev`).catch((err) => err.status)));
        const { n } = await db.prepare('SELECT count(*) AS n FROM mesh_domains WHERE subject = ?').get(deeS);
        assert.strictEqual(Number(n), m.MAX_PER_PERSON, `adds at once stop at ${m.MAX_PER_PERSON}`);
    }

    // A request that passed sign-in, then waited while the account was erased, folded away or banned, writes nothing.
    {
        const made = [];
        for (const name of ['fay', 'gil', 'hal']) {
            const subject = `usr_${ids.ulid()}`;
            const username = `T167${name}${Date.now().toString(36)}`;
            await db.prepare("INSERT INTO users (username, password_hash, display_name, subject_id, role) VALUES (?, 'x', ?, ?, 'user')").run(username, username, subject);
            made.push(await db.prepare('SELECT * FROM users WHERE subject_id = ?').get(subject));
        }
        const [fay, gil, hal] = made;
        const countOf = async (subject) => Number((await db.prepare('SELECT count(*) AS n FROM mesh_domains WHERE subject = ?').get(subject)).n);
        // Fay's add waits on her account while her erasure commits; it must not leave a domain behind for the tombstone.
        const fayDel = `del_${ids.ulid()}`;
        await db.prepare(`INSERT INTO account_deletions (id, user_id, subject, status, requested_at, delete_after) VALUES (?, ?, ?, 'scheduled', ?, ?)`)
            .run(fayDel, fay.id, fay.subject_id, '2026-10-30T12:00:00.000Z', '2026-11-29T12:00:00.000Z');
        assert.ok(await accountData.erase(db, await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(fayDel), { now: Date.parse('2026-11-29T12:00:00Z') }));
        const late = await m.add(db, fay.subject_id, 'late.fay-vibe.dev').then(() => null, (err) => err);
        assert.ok(late instanceof m.MeshDomainError && late.status === 403, 'an add after the erasure is refused');
        assert.strictEqual(await countOf(fay.subject_id), 0, 'and the erased person holds no domain');

        // Gil's check is out when his account is folded into Hal's; Hal's check is out when he is banned.
        for (const [who, change] of [
            [gil, () => db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(hal.id, gil.id)],
            [hal, () => db.prepare("UPDATE users SET is_banned = 1, ban_reason = 'test' WHERE id = ?").run(hal.id)],
        ]) {
            const row = (await m.add(db, who.subject_id, `${who.username.toLowerCase()}.vibe-late.dev`)).row;
            const slow = held([`${m.VALUE_PREFIX}${row.token}`]);
            const check = m.verify(db, who.subject_id, row.id, { resolver: slow.resolver }).then(() => null, (err) => err);
            while (!slow.asked()) await tick();
            await change();
            slow.release();
            const err = await check;
            assert.ok(err instanceof m.MeshDomainError && err.status === 403, `a check that comes back after the account changed is refused (${who.username})`);
            assert.strictEqual(await statusOf(row.id), 'pending', 'and proves nothing');
        }
    }

    // Export carries the domain and its state, never the value; erasure removes the rows.
    const part = await accountData.networkPart(db, ada.id);
    const file = part.files.find((f) => f.name === 'mesh_domains.json');
    assert.ok(file, 'the export carries the domains');
    assert.deepStrictEqual(file.content.map((d) => d.domain), ['home.ada-vibe.dev']);
    assert.ok(!('token' in file.content[0]), 'the value is left out of the export');
    const delId = `del_${ids.ulid()}`;
    await db.prepare(`INSERT INTO account_deletions (id, user_id, subject, status, requested_at, delete_after) VALUES (?, ?, ?, 'scheduled', ?, ?)`)
        .run(delId, ada.id, ada.subject_id, '2026-10-30T12:00:00.000Z', '2026-11-29T12:00:00.000Z');
    assert.ok(await accountData.erase(db, await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(delId), { now: Date.parse('2026-11-29T12:00:00Z') }));
    assert.strictEqual((await db.prepare('SELECT count(*) AS n FROM mesh_domains WHERE subject = ?').get(ada.subject_id)).n, 0, 'erased with the person');
    assert.strictEqual((await db.prepare('SELECT count(*) AS n FROM mesh_domains WHERE subject = ?').get(bo.subject_id)).n, 1, "another person's row stays");

    console.log('mesh-domains: off by default, domain rules, one-time TXT value, verify/lose/hand over, owner-only, export without the value and erasure passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
