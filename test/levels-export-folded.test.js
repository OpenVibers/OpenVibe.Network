'use strict';
// W3-RIGHTS-03: the person's own export holds the Levels history still kept under accounts folded into theirs.
// Erasure deletes experience_events and person_levels for the root and every direct or nested folded account, so the
// export must show the same rows. A real export is built (startExport → maybeBuild → the ZIP) and its experience.json
// must hold exactly the known records: the root's, a direct fold's and a nested fold's, each once under the account
// that earned it. Nothing from an unrelated active person, or from another person's folded account, gets in.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getDb } = require('../server/db/database');
const accounts = require('../server/identity/account-data');
const levels = require('../server/levels/store');
const zip = require('../server/utils/zip');
const { newUserSubjectId } = require('../server/identity/subjects');

(async () => {
    const db = await getDb();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-levels-export-'));
    let n = 0;
    const mk = async (name) => db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING *').get(`${name}_${++n}`, 'x', newUserSubjectId());
    const fold = (from, into) => db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(into.id, from.id);
    const earn = (u, key, amount) => levels.award(db, 'quest', { subject: u.subject_id, reason: 'quest.completed', amount, idempotency_key: key });
    const exportOf = async (u) => {
        const started = await accounts.startExport(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(u.id));
        const id = started.body.export_id;
        assert.ok(await accounts.maybeBuild(db, id, { dir, force: true }), 'the export is built');
        const { file } = await accounts.exportFile(db, u, id, { dir });
        return JSON.parse(zip.read(fs.readFileSync(file))['network/experience.json'].toString());
    };

    // Ana earned on three accounts before two of them were folded into the first: one direct, one nested.
    const ana = await mk('ana'); const anaOld = await mk('ana_old'); const anaOlder = await mk('ana_older');
    await earn(ana, 'exp-ana-1', 30);
    await earn(anaOld, 'exp-old-1', 20);
    await earn(anaOld, 'exp-old-2', 5);
    await earn(anaOlder, 'exp-older-1', 7);
    await fold(anaOld, ana);
    await fold(anaOlder, anaOld);
    // After the fold an award to the old subject goes to Ana herself (the owner fence), never to the old account.
    await earn(anaOld, 'exp-after-fold', 4);
    await assert.rejects(() => earn(anaOld, 'exp-after-fold', 4), (e) => e.code === 'levels.duplicate', 'a repeat award is refused');
    // An unrelated active person, and another person with a folded account of their own.
    const eve = await mk('eve'); await earn(eve, 'exp-eve-1', 11);
    const zed = await mk('zed'); const zedOld = await mk('zed_old');
    await earn(zedOld, 'exp-zed-old-1', 13);
    await fold(zedOld, zed);

    // Every award has its own amount, so a record is known by (account, amount). The idempotency key stays out of the
    // archive, as before (the export's secret-column rule).
    const known = (events) => events.map((e) => `${Number(e.user_id)}:${Number(e.amount)}:${e.service}:${e.reason}`).sort();
    const got = await exportOf(ana);
    assert.deepEqual(known(got.events), [`${ana.id}:30`, `${ana.id}:4`, `${anaOld.id}:20`, `${anaOld.id}:5`, `${anaOlder.id}:7`].map((k) => `${k}:quest:quest.completed`).sort(),
        'exactly the known records of the account and its direct and nested folds, each under the account that earned it');
    assert.ok(got.events.every((e) => !('idempotency_key' in e)), 'idempotency keys stay out of the archive');
    assert.equal(got.totals.truncated, false);
    const totals = new Map(got.totals.rows.map((t) => [Number(t.user_id), Number(t.xp)]));
    assert.deepEqual([...totals.keys()].sort((a, b) => a - b), [ana.id, anaOld.id, anaOlder.id].map(Number).sort((a, b) => a - b), 'one total per account, no other person');
    assert.deepEqual([totals.get(Number(ana.id)), totals.get(Number(anaOld.id)), totals.get(Number(anaOlder.id))], [34, 25, 7], 'each total matches its own events');
    const sum = got.events.reduce((s, e) => s + Number(e.amount), 0);
    assert.equal(sum, [...totals.values()].reduce((s, x) => s + x, 0), 'nothing counted twice');
    assert.equal((await levels.person(db, ana.id)).xp, 34, 'the live total is still the account\'s own; the export changes nothing');
    for (const id of [eve.id, zed.id, zedOld.id]) assert.ok(!got.events.some((e) => Number(e.user_id) === Number(id)) && !totals.has(Number(id)), 'no row of another person');

    // The unrelated person's export is untouched: only their own record.
    const eves = await exportOf(eve);
    assert.deepEqual(known(eves.events), [`${eve.id}:11:quest:quest.completed`]);
    assert.deepEqual(eves.totals.rows.map((t) => [Number(t.user_id), Number(t.xp)]), [[Number(eve.id), 11]]);
    // The other person sees their own folded record and nothing of Ana's.
    const zeds = await exportOf(zed);
    assert.deepEqual(known(zeds.events), [`${zedOld.id}:13:quest:quest.completed`]);

    // Erasure deletes the same set the export showed: afterwards no Levels row remains for any of Ana's accounts.
    const due = Date.now();
    await accounts.scheduleDeletion(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(ana.id), { auth_time: Math.floor(due / 1000) }, ana.username, { now: due });
    assert.equal((await accounts.sweep(db, { dir, now: due + 31 * 86400000 })).deleted, 1);
    for (const t of ['experience_events', 'person_levels']) {
        assert.equal(Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id IN (?, ?, ?)`).get(ana.id, anaOld.id, anaOlder.id)).n), 0, `${t} erased with every fold`);
    }
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM experience_events WHERE user_id = ?').get(eve.id)).n), 1, 'the unrelated person keeps theirs');

    console.log('levels export: the root, direct and nested folds exactly, nobody else, once each, erased together');
    await globalThis.__ovNetworkTestDbClose?.();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
