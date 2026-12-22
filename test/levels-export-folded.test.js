'use strict';
// W3-RIGHTS-03: the person's own export holds the Levels history still kept under accounts folded into theirs.
// Erasure deletes experience_events and person_levels for the root and every direct or nested folded account, so the
// export must show the same rows. A real export is built (startExport → maybeBuild → the ZIP) and its experience.json
// must hold exactly the known records: the root's, a direct fold's and a nested fold's, each once under the account
// that earned it. Nothing from an unrelated active person, or from another person's folded account, gets in.
// root-direct-nested-cap-and-snapshot: the root keeps every row its export held before the fold (its own row limit),
// the folded history is bounded on its own and a cut is reported, and the totals and events are one snapshot.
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
    const archiveOf = async (u) => {
        const started = await accounts.startExport(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(u.id));
        const id = started.body.export_id;
        assert.ok(await accounts.maybeBuild(db, id, { dir, force: true }), 'the export is built');
        const { file } = await accounts.exportFile(db, u, id, { dir });
        return zip.read(fs.readFileSync(file));
    };
    const exportOf = async (u) => JSON.parse((await archiveOf(u))['network/experience.json'].toString());
    // A fresh export of the same person (the once-a-day limit is for people, not for this test).
    const again = async (u) => {
        await db.prepare('DELETE FROM account_exports WHERE user_id = ?').run(u.id);
        const files = await archiveOf(u);
        return { ev: JSON.parse(files['network/experience.json'].toString()), readme: files['README.txt'].toString() };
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

    // root-direct-nested-cap-and-snapshot. The export keeps 5000 rows of a table. Folding in another account must never
    // cost the root any of the history its export held in full before the fold, even when the folded history is newer;
    // the folded history has its own bound, and a cut there is reported, so the archive stays bounded and complete.
    const LIMIT = 5000;
    const ivy = await mk('ivy'); const ivyOld = await mk('ivy_old'); const ivyOlder = await mk('ivy_older');
    const bulk = (u, from, count, tag) => db.prepare(`INSERT INTO experience_events(user_id, service, reason, amount, idempotency_key, earned_at)
        SELECT ?, 'quest', 'quest.completed', 1, ?::text || g::text, TIMESTAMPTZ '2026-01-01' + g * INTERVAL '1 second' FROM generate_series(?::int, ?::int) g`).run(u.id, `${tag}-`, from, from + count - 1);
    const total = (u, xp) => db.prepare('INSERT INTO person_levels(user_id, xp, level) VALUES (?, ?, 1) ON CONFLICT (user_id) DO UPDATE SET xp = EXCLUDED.xp').run(u.id, xp);
    await bulk(ivy, 1, LIMIT, 'ivy'); await total(ivy, LIMIT);
    const before = await again(ivy);
    assert.equal(before.ev.events.length, LIMIT, 'before the fold the root\'s whole history is in its export');
    assert.ok(!/experience\.json/.test(before.readme), 'and it is not cut');
    const rootIds = new Set(before.ev.events.map((e) => Number(e.id)));
    // Newer history on a direct fold and a nested fold: more than one limit's worth between them.
    await bulk(ivyOld, LIMIT + 1, 3000, 'ivy-old'); await total(ivyOld, 3000);
    await bulk(ivyOlder, LIMIT + 3001, 2500, 'ivy-older'); await total(ivyOlder, 2500);
    await fold(ivyOld, ivy); await fold(ivyOlder, ivyOld);
    const after = await again(ivy);
    const kept = after.ev.events.filter((e) => Number(e.user_id) === Number(ivy.id));
    assert.equal(kept.length, LIMIT, 'after the fold the root still has all of its rows');
    assert.ok(kept.every((e) => rootIds.has(Number(e.id))) && rootIds.size === kept.length, 'the very same rows');
    const foldedRows = after.ev.events.filter((e) => Number(e.user_id) !== Number(ivy.id));
    assert.equal(foldedRows.length, LIMIT, 'the folded history is bounded on its own');
    assert.ok(foldedRows.every((e) => [Number(ivyOld.id), Number(ivyOlder.id)].includes(Number(e.user_id))), 'only Ivy\'s own folds');
    assert.equal(new Set(after.ev.events.map((e) => Number(e.id))).size, after.ev.events.length, 'no row twice');
    assert.ok(after.ev.events.length <= 2 * LIMIT, 'the archive stays bounded');
    assert.match(after.readme, /cut at the service's row limit: [^\n]*experience\.json/, 'the cut in the folded history is reported');
    assert.deepEqual(after.ev.totals.rows.map((t) => [Number(t.user_id), Number(t.xp)]).sort((a, b) => a[0] - b[0]),
        [[Number(ivy.id), LIMIT], [Number(ivyOld.id), 3000], [Number(ivyOlder.id), 2500]].sort((a, b) => a[0] - b[0]), 'every total of the root and its folds');
    assert.equal(after.ev.totals.truncated, false);

    // Snapshot: the totals and the events come from one moment. An award that commits while the export reads (here
    // right after the events are read) shows in both or in neither, never in the totals alone.
    const kim = await mk('kim'); const kimOld = await mk('kim_old');
    await earn(kim, 'exp-kim-1', 9); await earn(kimOld, 'exp-kim-old-1', 6); await fold(kimOld, kim);
    const prepare = db.prepare;
    let late = null;
    db.prepare = function (text) {
        const st = prepare.call(this, text);
        if (late || !/FROM experience_events WHERE/.test(text) || !/LIMIT/.test(text)) return st;
        const all = st.all.bind(st);
        st.all = async (...args) => {
            const rows = await all(...args);
            if (!late) {
                // Inside a transaction the award commits after it (as a concurrent one would be invisible to it);
                // outside one it commits right here, between the export's statements.
                late = db.detached(() => earn(kim, 'exp-kim-late', 2));
                if (!db.inTransaction()) await late;
            }
            return rows;
        };
        return st;
    };
    let snap;
    try { snap = (await again(kim)).ev; }
    finally { db.prepare = prepare; }
    await late;
    const sumOf = (id) => snap.events.filter((e) => Number(e.user_id) === Number(id)).reduce((s, e) => s + Number(e.amount), 0);
    for (const t of snap.totals.rows) assert.equal(Number(t.xp), sumOf(t.user_id), 'each total matches the events it was read with');
    assert.equal((await levels.person(db, kim.id)).xp, 11, 'the late award landed');

    // Erasure deletes the same set the export showed: afterwards no Levels row remains for any of Ana's accounts.
    const due = Date.now();
    await accounts.scheduleDeletion(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(ana.id), { auth_time: Math.floor(due / 1000) }, ana.username, { now: due });
    assert.equal((await accounts.sweep(db, { dir, now: due + 31 * 86400000 })).deleted, 1);
    for (const t of ['experience_events', 'person_levels']) {
        assert.equal(Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id IN (?, ?, ?)`).get(ana.id, anaOld.id, anaOlder.id)).n), 0, `${t} erased with every fold`);
    }
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM experience_events WHERE user_id = ?').get(eve.id)).n), 1, 'the unrelated person keeps theirs');

    console.log('levels export: the root, direct and nested folds exactly, nobody else, once each, the root never cut by its folds, one snapshot, erased together');
    await globalThis.__ovNetworkTestDbClose?.();
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
