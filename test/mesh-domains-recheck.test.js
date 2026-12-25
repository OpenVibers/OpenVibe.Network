'use strict';
// Plan 167: the daily check of verified mesh domains. Off with the switch; each verified domain is looked up once a
// day; a record gone starts a count and a record back clears it; a failed lookup is not "gone"; a record gone for the
// set number of days ends the proof and frees the domain; two passes at once look a row up once; an owner's check, a
// removal or a change while a lookup waits wins; rows from before this change start their count at the first miss.
//   ov test test/mesh-domains-recheck.test.js
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const m = require('../server/link/mesh-domains');

const tick = () => new Promise((r) => setImmediate(r));

(async () => {
    const db = getDb();
    const DAY = m.DAY_MS;

    // The setting and the switch.
    assert.strictEqual(m.lapseDaysOf({}), 7, '7 days when unset');
    assert.strictEqual(m.lapseDaysOf({ NETWORK_MESH_DOMAIN_LAPSE_DAYS: '3' }), 3);
    for (const bad of ['0', '91', '2.5', '-1', 'abc', '7d']) assert.strictEqual(m.lapseDaysOf({ NETWORK_MESH_DOMAIN_LAPSE_DAYS: bad }), 7, `7 for ${bad}`);
    const timers = [];
    assert.strictEqual(m.startRecheck(db, timers, { env: {} }), false, 'off: the daily check does not start');
    assert.strictEqual(timers.length, 0, 'and sets no timer');
    assert.strictEqual(m.startRecheck(db, timers, { env: { NETWORK_MESH_DOMAINS: '1' } }), true, 'on: it starts');
    assert.strictEqual(timers.length, 2);
    for (const t of timers) { clearTimeout(t); clearInterval(t); }

    const people = [];
    for (const name of ['ada', 'bo']) {
        const subject = `usr_${ids.ulid()}`;
        const username = `T167r${name}${Date.now().toString(36)}`;
        await db.prepare("INSERT INTO users (username, password_hash, display_name, subject_id, role) VALUES (?, 'x', ?, ?, 'user')").run(username, username, subject);
        people.push(await db.prepare('SELECT * FROM users WHERE subject_id = ?').get(subject));
    }
    const [adaS, boS] = people.map((p) => p.subject_id);

    // The DNS this test answers, a lookup that waits until released, and one that fails.
    const zone = new Map();
    let lookups = 0;
    let fail = false;
    let hold = null;
    const resolver = {
        async resolveTxt(name) {
            lookups++;
            if (hold) await hold.promise;
            if (fail) throw Object.assign(new Error('servfail'), { code: 'ESERVFAIL' });
            if (!zone.has(name)) throw Object.assign(new Error('none'), { code: 'ENOTFOUND' });
            return zone.get(name).map((v) => [v]);
        },
    };
    const holdNext = () => { let release; hold = { promise: new Promise((r) => { release = r; }) }; return () => { hold = null; release(); }; };
    const rowOf = (id) => db.prepare('SELECT * FROM mesh_domains WHERE id = ?').get(id);
    const valueOf = (row) => `${m.VALUE_PREFIX}${row.token}`;
    const recheck = (now, extra = {}) => m.recheck(db, { resolver, now, lapseDays: 7, ...extra });

    const t0 = Date.parse('2026-12-01T09:00:00Z');
    const ada = (await m.add(db, adaS, 'home.ada-recheck.dev')).row;
    const name = '_openvibe.home.ada-recheck.dev';
    zone.set(name, [valueOf(ada)]);
    assert.strictEqual((await m.verify(db, adaS, ada.id, { resolver, now: t0 })).status, 'verified');

    // Not due within the day: no lookup.
    lookups = 0;
    assert.deepStrictEqual(await recheck(t0 + 3600_000), { checked: 0, present: 0, missing: 0, lapsed: 0, failed: 0 }, 'a row checked today waits');
    assert.strictEqual(lookups, 0);

    // A day on, the record is there.
    assert.strictEqual((await recheck(t0 + DAY)).present, 1, 'the record is there');
    assert.strictEqual((await rowOf(ada.id)).checked_at, new Date(t0 + DAY).toISOString());

    // Gone: the count starts, the proof stands, and the person can see since when.
    zone.delete(name);
    const day2 = t0 + 2 * DAY;
    assert.strictEqual((await recheck(day2)).missing, 1);
    let row = await rowOf(ada.id);
    assert.strictEqual(row.status, 'verified', 'one missing day does not end the proof');
    assert.strictEqual(row.record_missing_since, new Date(day2).toISOString());
    assert.strictEqual(m.present(row).record_gone_since, new Date(day2).toISOString(), 'the answer shows since when');
    assert.match(row.note, /is gone; put it back within 7 days/);

    // A failed lookup is not "gone": the count keeps its start, the proof stands.
    fail = true;
    assert.strictEqual((await recheck(t0 + 3 * DAY)).failed, 1, 'a failed lookup is counted as failed');
    fail = false;
    row = await rowOf(ada.id);
    assert.strictEqual(row.status, 'verified');
    assert.strictEqual(row.record_missing_since, new Date(day2).toISOString(), 'and moves nothing');
    assert.match(row.note, /failed \(ESERVFAIL\); nothing changed/);
    // Even a failure on the day the count would end ends nothing.
    fail = true;
    assert.strictEqual((await recheck(t0 + 10 * DAY)).lapsed, 0, 'a failure is never a lapse');
    fail = false;
    assert.strictEqual((await rowOf(ada.id)).status, 'verified');

    // Back: the count clears.
    zone.set(name, [valueOf(ada)]);
    assert.strictEqual((await recheck(t0 + 11 * DAY)).present, 1);
    assert.strictEqual((await rowOf(ada.id)).record_missing_since, null, 'the record back clears the count');
    assert.strictEqual((await rowOf(ada.id)).note, null);

    // Gone again: six days on it stands, the seventh ends it.
    zone.delete(name);
    const gone = t0 + 12 * DAY;
    await recheck(gone);
    assert.strictEqual((await recheck(gone + 6 * DAY)).lapsed, 0, 'six days gone: the proof stands');
    assert.strictEqual((await rowOf(ada.id)).status, 'verified');
    assert.deepStrictEqual(await recheck(gone + 7 * DAY), { checked: 1, present: 0, missing: 0, lapsed: 1, failed: 0 }, 'seven days gone: it ends');
    row = await rowOf(ada.id);
    assert.strictEqual(row.status, 'lapsed');
    assert.strictEqual(row.verified_at, null);
    assert.strictEqual(row.record_missing_since, null);
    assert.match(row.note, /gone for 7 days, so the proof ended/);
    const audit = await db.prepare("SELECT * FROM audit_log WHERE action = 'mesh_domain_lapsed' AND user_id = ?").all(people[0].id);
    assert.strictEqual(audit.length, 1, 'the end is written to the audit log');
    assert.deepStrictEqual(JSON.parse(audit[0].details).domain, 'home.ada-recheck.dev');
    assert.strictEqual((await recheck(gone + 9 * DAY)).checked, 0, 'a lapsed row is not checked again');

    // The domain is free: Bo proves it; Ada proves it again only after Bo's record is gone.
    const bo = (await m.add(db, boS, 'home.ada-recheck.dev')).row;
    zone.set(name, [valueOf(bo)]);
    assert.strictEqual((await m.verify(db, boS, bo.id, { resolver, now: gone + 9 * DAY })).status, 'verified', 'someone else can prove a lapsed domain');

    // The owner's own check on a verified row with the record there clears a count the daily check started.
    zone.delete(name);
    await recheck(gone + 10 * DAY);
    assert.ok((await rowOf(bo.id)).record_missing_since, 'the count started');
    zone.set(name, [valueOf(bo)]);
    assert.strictEqual((await m.verify(db, boS, bo.id, { resolver, now: gone + 10 * DAY + 60_000 })).record_missing_since, null, "the owner's check clears it too");

    // Two passes at once (two instances), both started before either claimed the row: one lookup.
    const t1 = gone + 12 * DAY;
    zone.delete(name);
    lookups = 0;
    let release = holdNext();
    const both = Promise.all([recheck(t1), recheck(t1)]);
    while (!lookups) await tick();
    for (let i = 0; i < 50; i++) await tick();
    release();
    const passes = await both;
    assert.deepStrictEqual(passes.map((p) => p.checked).sort(), [0, 1], 'one pass checks the row, the other finds it taken');
    assert.strictEqual(passes[0].missing + passes[1].missing, 1);
    assert.strictEqual(lookups, 1, 'one lookup');

    // Changed while it waited: the owner's check found the record while the daily lookup was out; the late "gone" is dropped.
    await db.prepare('UPDATE mesh_domains SET record_missing_since = NULL WHERE id = ?').run(bo.id);
    const t2 = t1 + DAY;
    lookups = 0;
    release = holdNext();
    const late = recheck(t2);
    while (!lookups) await tick();
    hold = null;  // the owner's lookup does not wait
    zone.set(name, [valueOf(bo)]);
    await m.verify(db, boS, bo.id, { resolver: { resolveTxt: async () => [[valueOf(bo)]] }, now: t2 + m.CHECK_EVERY_MS + 1000 });
    zone.delete(name);
    release();
    assert.strictEqual((await late).missing, 0, "a late answer does not count against the owner's newer check");
    assert.strictEqual((await rowOf(bo.id)).record_missing_since, null);

    // Removed while it waited: nothing is written and nothing fails.
    const t3 = t2 + 2 * DAY;
    lookups = 0;
    release = holdNext();
    const gonePass = recheck(t3);
    while (!lookups) await tick();
    await m.remove(db, boS, bo.id);
    release();
    assert.deepStrictEqual(await gonePass, { checked: 1, present: 0, missing: 0, lapsed: 0, failed: 0 }, 'a removed row is left alone');
    assert.strictEqual(await rowOf(bo.id), undefined);

    // Born before this change: a verified row never checked, proved long ago, with no count, is checked first and its
    // count starts at that check; it does not end at once.
    const oldId = `mdom_${ids.ulid()}`;
    await db.prepare("INSERT INTO mesh_domains (id, subject, domain, token, status, verified_at) VALUES (?, ?, 'old.ada-recheck.dev', ?, 'verified', '2026-01-01T00:00:00.000Z')")
        .run(oldId, adaS, 'f'.repeat(40));
    const t4 = t3 + DAY;
    assert.strictEqual((await recheck(t4, { limit: 1 })).missing, 1, 'the never-checked row goes first');
    row = await rowOf(oldId);
    assert.strictEqual(row.status, 'verified', 'an old row does not lapse on its first miss');
    assert.strictEqual(row.record_missing_since, new Date(t4).toISOString());

    console.log('mesh-domains-recheck: off with the switch, daily lookup, count on gone, failure is not gone, lapse after 7 days, domain freed, passes at once, changes while waiting, old rows passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
