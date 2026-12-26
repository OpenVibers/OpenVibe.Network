'use strict';
// Plan 167: a name for a paired machine under a verified domain (<machine>.<domain>), stored as a proposal only.
// Mounted only behind the domains' switch; the machine must be the person's own (Bot, asked as the person); a Bot
// that fails saves nothing; the domain must be theirs and verified right before the write; one name per machine and
// one machine per name; a proposal stands only while the domain is proven and the machine is paired; removing the
// domain removes its names; export carries them and erasure removes them.
//   node test/run.js mesh-names
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const domains = require('../server/link/mesh-domains');
const n = require('../server/link/mesh-names');
const accountData = require('../server/identity/account-data');

const machineId = () => `dev_${ids.ulid()}`;

(async () => {
    const db = getDb();

    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(index, /if \(require\('\.\/link\/mesh-domains'\)\.isEnabled\(\)\) \{\n(?:\s+.*\n){1,4}\s+app\.use\('\/api\/v1\/mesh\/names'/,
        'the names are mounted only when the domains switch is on');
    assert.strictEqual(domains.isEnabled({}), false, 'and that switch is off by default');

    // A machine's name as one DNS label.
    // The same rule as Link's mesh preview (internal/mesh Label), so the preview and the stored name agree.
    assert.strictEqual(n.labelFrom("Ada's NAS"), 'ada-s-nas');
    assert.strictEqual(n.labelFrom("  Ada's MacBook.local "), 'ada-s-macbook');
    assert.strictEqual(n.labelFrom('Café Box'), 'caf-box');
    // Go lower-cases İ to i (unicode.ToLower 0x130 is 0x69); JavaScript's toLowerCase gives i and a combining dot.
    assert.strictEqual(n.labelFrom('İstanbul NAS'), 'istanbul-nas', 'İ is i, as in Link\'s Label');
    assert.strictEqual(n.labelFrom('\u212Aitchen'), 'kitchen', 'the Kelvin sign is k, as in Go');
    assert.strictEqual(n.labelFrom('🙂'), '');
    assert.strictEqual(n.labelFrom('x'.repeat(70)).length, 63);

    const people = [];
    for (const name of ['ada', 'bo', 'cy']) {
        const subject = `usr_${ids.ulid()}`;
        const username = `T167n${name}${Date.now().toString(36)}`;
        await db.prepare("INSERT INTO users (username, password_hash, display_name, subject_id, role) VALUES (?, 'x', ?, ?, 'user')").run(username, username, subject);
        people.push(await db.prepare('SELECT * FROM users WHERE subject_id = ?').get(subject));
    }
    const [ada, bo, cy] = people;

    // Bot, as the person: each person's machines. down = every call fails; gate = get() waits until released.
    const fleet = new Map(people.map((p) => [p.subject_id, []]));
    const bot = {
        down: false, gate: null, gets: 0, lie: null,
        async get(subject, id) {
            this.gets++;
            if (this.gate) await this.gate;
            if (this.down) throw Object.assign(new Error('Bot did not answer'), { status: 503, code: 'registry.bot_unavailable' });
            if (this.lie) return { machine: { id: this.lie, name: 'other' } };
            const m = (fleet.get(subject) || []).find((x) => x.id === id);
            if (!m) throw Object.assign(new Error('no such machine'), { status: 404, code: 'registry.machine_not_found' });
            return { machine: m };
        },
        async list(subject) {
            if (this.down) throw Object.assign(new Error('Bot did not answer'), { status: 503, code: 'registry.bot_unavailable' });
            return { machines: fleet.get(subject) || [] };
        },
    };
    const nas = { id: machineId(), name: "Ada's NAS" };
    const laptop = { id: machineId(), name: 'Laptop' };
    const desk = { id: machineId(), name: 'Desk' };
    const pi = { id: machineId(), name: 'Pi' };
    fleet.get(ada.subject_id).push(nas, laptop, desk, pi);
    const boBox = { id: machineId(), name: 'Box' };
    fleet.get(bo.subject_id).push(boBox);

    // Ada's verified domain and a pending one; Bo's verified domain.
    const verified = async (subject, domain) => {
        const row = (await domains.add(db, subject, domain)).row;
        await db.prepare("UPDATE mesh_domains SET status = 'verified', verified_at = ov_now() WHERE id = ?").run(row.id);
        return row;
    };
    const home = await verified(ada.subject_id, 'home.ada-vibe.dev');
    const pending = (await domains.add(db, ada.subject_id, 'later.ada-vibe.dev')).row;
    const boHome = await verified(bo.subject_id, 'bo-vibe.dev');

    const app = express();
    app.locals.db = db;
    const requireAuth = (req, res, next) => {
        const who = req.headers['x-test-user'];
        if (!who) return res.status(401).json({ error: 'sign in' });
        req.user = who === 'guest' ? { id: 0, is_anon: true } : people.find((p) => String(p.id) === who);
        next();
    };
    app.use('/api/v1/mesh/names', n.router(requireAuth, { bot }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1/mesh/names`;
    const call = async (who, method, url = '', body) => {
        const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(who ? { 'x-test-user': String(who.id ?? who) } : {}) },
            body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: res.status === 204 ? null : await res.json(), cache: res.headers.get('cache-control') };
    };
    const countOf = async (subject) => Number((await db.prepare('SELECT count(*) AS n FROM mesh_names WHERE subject = ?').get(subject)).n);
    const audits = async (user, action) => Number((await db.prepare('SELECT count(*) AS n FROM audit_log WHERE user_id = ? AND action = ?').get(user.id, action)).n);

    try {
        assert.strictEqual((await call(null, 'GET')).status, 401, 'signed-in only');
        assert.strictEqual((await call('guest', 'PUT', `/${nas.id}`, { domain_id: home.id })).status, 403, 'guests propose nothing');

        // The machine must be hers, and Bot must say so.
        const before = bot.gets;
        assert.strictEqual((await call(ada, 'PUT', '/not-a-machine', { domain_id: home.id })).status, 404);
        assert.strictEqual(bot.gets, before, 'a malformed id never reaches Bot');
        assert.strictEqual((await call(ada, 'PUT', `/${boBox.id}`, { domain_id: home.id })).status, 404, "Bo's machine is not hers");
        bot.down = true;
        let r = await call(ada, 'PUT', `/${nas.id}`, { domain_id: home.id });
        bot.down = false;
        assert.strictEqual(r.status, 503, 'a Bot that does not answer is not a yes');
        assert.match(r.body.detail, /nothing was saved/);
        bot.lie = laptop.id;
        assert.strictEqual((await call(ada, 'PUT', `/${nas.id}`, { domain_id: home.id })).status, 503, 'an answer about another machine is not a yes');
        bot.lie = null;
        assert.strictEqual(await countOf(ada.subject_id), 0, 'nothing was saved');

        // The domain must be hers and proven.
        assert.strictEqual((await call(ada, 'PUT', `/${nas.id}`, { domain_id: boHome.id })).status, 404, "Bo's domain is not hers");
        assert.strictEqual((await call(ada, 'PUT', `/${nas.id}`, {})).status, 404, 'a domain is needed');
        r = await call(ada, 'PUT', `/${nas.id}`, { domain_id: pending.id });
        assert.strictEqual(r.status, 409, 'a domain not yet proven names nothing');
        assert.match(r.body.detail, /not proven/);

        // The proposal: stored, standing, never published.
        r = await call(ada, 'PUT', `/${nas.id}`, { domain_id: home.id });
        assert.strictEqual(r.status, 201);
        assert.match(r.cache, /private/);
        assert.strictEqual(r.body.name.name, 'ada-s-nas.home.ada-vibe.dev', 'the label comes from the machine\'s name');
        assert.strictEqual(r.body.name.standing, true);
        assert.strictEqual(r.body.name.published, false, 'nothing is published');
        assert.strictEqual(await audits(ada, 'mesh_name_propose'), 1);
        // The same again: the same row, nothing written twice.
        r = await call(ada, 'PUT', `/${nas.id}`, { domain_id: home.id });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.created, false);
        assert.strictEqual(r.body.name.standing, true);
        assert.strictEqual(await audits(ada, 'mesh_name_propose'), 1, 'a repeat is not audited again');
        assert.strictEqual(await audits(ada, 'mesh_name_change'), 0, 'and changes nothing');

        // A label she types; labels DNS cannot hold are refused.
        for (const bad of ['-nas', 'nas-', 'n_as', 'xn--nas', 'a'.repeat(64), '*', 'nas.box']) {
            assert.strictEqual((await call(ada, 'PUT', `/${nas.id}`, { domain_id: home.id, label: bad })).status, 422, `refuses ${bad}`);
        }
        r = await call(ada, 'PUT', `/${nas.id}`, { domain_id: home.id, label: 'NAS' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.name.name, 'nas.home.ada-vibe.dev');
        assert.strictEqual(await audits(ada, 'mesh_name_change'), 1);
        assert.strictEqual(await countOf(ada.subject_id), 1, 'one name per machine');

        // One machine per name under a domain, also for two requests at once.
        r = await call(ada, 'PUT', `/${laptop.id}`, { domain_id: home.id, label: 'nas' });
        assert.strictEqual(r.status, 409);
        assert.match(r.body.detail, /nas\.home\.ada-vibe\.dev already names another of your machines/, 'the answer says which name is taken');
        const both = await Promise.all([laptop, desk].map((m) => call(ada, 'PUT', `/${m.id}`, { domain_id: home.id, label: 'box' })));
        assert.deepStrictEqual(both.map((x) => x.status).sort(), [201, 409], 'two at once: one gets the name');
        assert.strictEqual(Number((await db.prepare("SELECT count(*) AS n FROM mesh_names WHERE domain_id = ? AND label = 'box'").get(home.id)).n), 1);

        // Nobody sees or touches another person's names.
        assert.deepStrictEqual((await call(bo, 'GET')).body.names, []);
        assert.strictEqual((await call(bo, 'DELETE', `/${nas.id}`)).status, 404);
        assert.strictEqual(await countOf(ada.subject_id), 2);

        // Whether each still stands: Bot down is "not known", never "yes"; a machine gone or a proof lost is "no".
        let names = (await call(ada, 'GET')).body.names;
        assert.ok(names.every((x) => x.standing === true && x.published === false));
        bot.down = true;
        names = (await call(ada, 'GET')).body.names;
        bot.down = false;
        assert.ok(names.every((x) => x.standing === null), 'Bot down: not known');
        const kept = fleet.get(ada.subject_id).splice(0, 1);
        names = (await call(ada, 'GET')).body.names;
        assert.strictEqual(names.find((x) => x.machine_id === nas.id).standing, false, 'an unpaired machine\'s name does not stand');
        assert.match(names.find((x) => x.machine_id === nas.id).why, /no longer paired/);
        fleet.get(ada.subject_id).unshift(...kept);
        await db.prepare("UPDATE mesh_domains SET status = 'pending', verified_at = NULL WHERE id = ?").run(home.id);
        names = (await call(ada, 'GET')).body.names;
        assert.ok(names.every((x) => x.standing === false && /not proven/.test(x.why)), 'a lost proof: none stand');
        await db.prepare("UPDATE mesh_domains SET status = 'verified', verified_at = ov_now() WHERE id = ?").run(home.id);

        // Changed while Bot answered: the proof is lost, or the domain removed, before the write.
        for (const change of [
            () => db.prepare("UPDATE mesh_domains SET status = 'pending', verified_at = NULL WHERE id = ?").run(home.id),
            () => db.prepare("UPDATE mesh_domains SET status = 'lapsed', verified_at = NULL WHERE id = ?").run(home.id),
        ]) {
            let release;
            bot.gate = new Promise((resolve) => { release = resolve; });
            const asked = bot.gets;
            const late = call(ada, 'PUT', `/${pi.id}`, { domain_id: home.id });
            while (bot.gets === asked) await new Promise((resolve) => setImmediate(resolve));
            await change();
            bot.gate = null;
            release();
            assert.strictEqual((await late).status, 409, 'a proof lost while Bot answered saves nothing');
            await db.prepare("UPDATE mesh_domains SET status = 'verified', verified_at = ov_now() WHERE id = ?").run(home.id);
        }
        assert.strictEqual((await rowOfPi()), undefined, 'the Pi has no name');

        // Withdraw one.
        assert.strictEqual((await call(ada, 'DELETE', `/${nas.id}`)).status, 204);
        assert.strictEqual((await call(ada, 'DELETE', `/${nas.id}`)).status, 404, 'withdrawn once');
        assert.strictEqual(await audits(ada, 'mesh_name_withdraw'), 1);

        // Two requests at once on one name (seen on PostgreSQL, 12-23): another request deletes or changes the row
        // between a read and the write. `meanwhile` lands the other request right after the statement `at` matches:
        // on PostgreSQL on a connection of its own (it ends, or waits on a lock this request holds); PGlite is one
        // connection, so there it runs in this request's transaction, which is what READ COMMITTED shows it.
        {
            const subject = `usr_${ids.ulid()}`;
            const username = `T167ndee${Date.now().toString(36)}`;
            await db.prepare("INSERT INTO users (username, password_hash, display_name, subject_id, role) VALUES (?, 'x', ?, ?, 'user')").run(username, username, subject);
            const dee = await db.prepare('SELECT * FROM users WHERE subject_id = ?').get(subject);
            people.push(dee);
            const box = { id: machineId(), name: 'Box' };
            fleet.set(subject, [box]);
            const one = await verified(subject, 'one.dee-vibe.dev');
            const two = await verified(subject, 'two.dee-vibe.dev');
            const pg = db.store !== 'pglite';
            const realPrepare = db.prepare;
            let pending = null;   // the other request, on PostgreSQL perhaps still waiting for this one's lock
            const meanwhile = (at, when, other) => {
                db.prepare = (text) => {
                    const st = realPrepare(text);
                    if (!at.test(text)) return st;
                    db.prepare = realPrepare;
                    const land = async () => {
                        if (!pg) return await other();
                        const done = db.detached(other);
                        pending = done.catch(() => null);
                        for (;;) {
                            if (await Promise.race([done.then(() => true), new Promise((resolve) => setImmediate(() => resolve(false)))])) return;
                            const waits = await db.detached(() => realPrepare("SELECT count(*) AS n FROM pg_stat_activity WHERE usename = current_user AND wait_event_type = 'Lock'").get());
                            if (Number(waits.n)) return;
                        }
                    };
                    const wrap = (fn) => async (...args) => {
                        if (when === 'before') await land();
                        const out = await fn(...args);
                        if (when === 'after') await land();
                        return out;
                    };
                    return { ...st, get: wrap(st.get.bind(st)), run: wrap(st.run.bind(st)), all: wrap(st.all.bind(st)) };
                };
            };
            const labels = async () => (await db.prepare('SELECT domain_id, label FROM mesh_names WHERE subject = ?').all(subject));
            const lastAudit = async (action) => {
                const row = await db.prepare('SELECT details FROM audit_log WHERE user_id = ? AND action = ? ORDER BY id DESC LIMIT 1').get(dee.id, action);
                return row ? JSON.parse(row.details) : null;
            };
            const readOfRow = /^SELECT \* FROM mesh_names WHERE subject = \? AND machine_id = \?/;
            try {
                // Moving the name to another domain while the old domain is removed: the move is kept, never a 500.
                assert.strictEqual((await call(dee, 'PUT', `/${box.id}`, { domain_id: one.id, label: 'box' })).status, 201);
                meanwhile(readOfRow, 'after', () => domains.remove(db, subject, one.id));
                r = await call(dee, 'PUT', `/${box.id}`, { domain_id: two.id, label: 'box' });
                await pending;
                assert.ok([200, 201].includes(r.status), `the move answers what it saved, not ${r.status} ${JSON.stringify(r.body)}`);
                assert.strictEqual(r.body.name.name, 'box.two.dee-vibe.dev');
                assert.deepStrictEqual(await labels(), [{ domain_id: two.id, label: 'box' }], 'the name stands under the domain it was moved to');

                // The same proposal sent again (a retry) while it is withdrawn: the retry answers the name it saved.
                meanwhile(readOfRow, 'after', () => n.withdraw(db, subject, box.id));
                r = await call(dee, 'PUT', `/${box.id}`, { domain_id: two.id, label: 'box' });
                await pending;
                assert.ok([200, 201].includes(r.status), `a retry beside a withdraw answers what it saved, not ${r.status} ${JSON.stringify(r.body)}`);
                assert.strictEqual(r.body.name.name, 'box.two.dee-vibe.dev');
                if (!(await labels()).length) await call(dee, 'PUT', `/${box.id}`, { domain_id: two.id, label: 'box' });

                // A change while the same name is withdrawn in another tab: the change answers and is audited.
                meanwhile(readOfRow, 'after', () => n.withdraw(db, subject, box.id));
                r = await call(dee, 'PUT', `/${box.id}`, { domain_id: two.id, label: 'nas' });
                await pending;
                assert.ok([200, 201].includes(r.status), `a change beside a withdraw answers what it saved, not ${r.status} ${JSON.stringify(r.body)}`);
                assert.strictEqual(r.body.name.label, 'nas');
                const told = await lastAudit(r.status === 201 ? 'mesh_name_propose' : 'mesh_name_change');
                assert.strictEqual(told && told.label, 'nas', 'and the change is in the audit');
                if (!(await labels()).length) await call(dee, 'PUT', `/${box.id}`, { domain_id: two.id, label: 'nas' });

                // A withdraw whose delete comes after a change committed: the audit names the label it removed.
                meanwhile(/^DELETE FROM mesh_names WHERE subject = \? AND machine_id = \?/, 'before',
                    () => n.propose(db, bot, subject, box.id, { domain_id: two.id, label: 'pc' }));
                assert.strictEqual((await call(dee, 'DELETE', `/${box.id}`)).status, 204);
                assert.deepStrictEqual(await labels(), [], 'withdrawn');
                assert.strictEqual((await lastAudit('mesh_name_withdraw')).label, 'pc', 'the withdraw audits the name it removed');
            } finally { db.prepare = realPrepare; }
        }
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    async function rowOfPi() { return await db.prepare('SELECT * FROM mesh_names WHERE machine_id = ?').get(pi.id); }

    // An account closed while Bot answered writes nothing.
    {
        fleet.get(cy.subject_id).push({ id: machineId(), name: 'Cy box' });
        const cyHome = await verified(cy.subject_id, 'cy-vibe.dev');
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const held = { ...bot, gate, get: bot.get, gets: 0 };
        const late = n.propose(db, held, cy.subject_id, fleet.get(cy.subject_id)[0].id, { domain_id: cyHome.id }).then(() => null, (err) => err);
        while (!held.gets) await new Promise((resolve) => setImmediate(resolve));
        await db.prepare("UPDATE users SET is_banned = 1, ban_reason = 'test' WHERE id = ?").run(cy.id);
        held.gate = null;
        release();
        const err = await late;
        assert.ok(err && err.status === 403, 'a banned account names nothing');
        assert.strictEqual(await countOf(cy.subject_id), 0);
    }

    // Removing the domain removes the names under it.
    {
        const tmp = await verified(bo.subject_id, 'gone.bo-vibe.dev');
        await n.propose(db, bot, bo.subject_id, boBox.id, { domain_id: tmp.id });
        assert.strictEqual(await countOf(bo.subject_id), 1);
        await domains.remove(db, bo.subject_id, tmp.id);
        assert.strictEqual(await countOf(bo.subject_id), 0, 'the domain\'s names went with it');
        await n.propose(db, bot, bo.subject_id, boBox.id, { domain_id: boHome.id });
    }

    // Export carries the names; erasure removes them and leaves other people's.
    const part = await accountData.networkPart(db, ada.id);
    const file = part.files.find((f) => f.name === 'mesh_names.json');
    assert.ok(file, 'the export carries the names');
    assert.deepStrictEqual(file.content.map((x) => x.label).sort(), ['box']);
    const delId = `del_${ids.ulid()}`;
    await db.prepare(`INSERT INTO account_deletions (id, user_id, subject, status, requested_at, delete_after) VALUES (?, ?, ?, 'scheduled', ?, ?)`)
        .run(delId, ada.id, ada.subject_id, '2026-10-30T12:00:00.000Z', '2026-11-29T12:00:00.000Z');
    const erased = await accountData.erase(db, await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(delId), { now: Date.parse('2026-11-29T12:00:00Z') });
    assert.strictEqual(erased && erased.mesh_names, 1, 'the erasure sweeps the names and counts them in its record');
    assert.strictEqual(await countOf(ada.subject_id), 0, 'erased with the person');
    assert.strictEqual(await countOf(bo.subject_id), 1, "another person's name stays");

    console.log('mesh-names: behind the switch, own machine via Bot, Bot down saves nothing, proven domain checked before the write, one name each, standing, cascade, export and erasure passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
