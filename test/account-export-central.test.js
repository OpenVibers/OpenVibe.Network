'use strict';
// W3-RIGHTS-02, the central assembly: Reviews and Events build their parts with openvibe-sdk/account-data (the pinned
// SDK) and readers shaped like theirs (read cap + 1 rows, keep cap, mark the file truncated). Network receives the
// parts and builds the archive. The README must name each cut Reviews/Events file on that service's line, never a
// file that held exactly the cap, and name a service that never answered as MISSING on its own line: a cut file is
// not a missing service and a missing service is not a cut file. Synthetic rows only, with another person's rows
// mixed in that must never reach the archive.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAccountData } = require('openvibe-sdk/account-data');
const { getDb } = require('../server/db/database');
const accounts = require('../server/identity/account-data');
const zip = require('../server/utils/zip');
const { newUserSubjectId } = require('../server/identity/subjects');

const CAP = 3;

(async () => {
    const db = await getDb();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-export-central-'));
    await db.exec(`CREATE TABLE synthetic_service_rows (
        id SERIAL PRIMARY KEY, service TEXT NOT NULL, file TEXT NOT NULL, subject TEXT NOT NULL, at TIMESTAMPTZ NOT NULL, text TEXT NOT NULL)`);
    let n = 0;
    const mk = async (name) => db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING *').get(`${name}_${++n}`, 'x', newUserSubjectId());
    // `count` rows of one file for one person, all at the same instant (the tie key keeps the order stable).
    const put = async (service, file, subject, count, tag) => {
        for (let i = 0; i < count; i++) {
            await db.prepare('INSERT INTO synthetic_service_rows (service, file, subject, at, text) VALUES (?, ?, ?, ?, ?)')
                .run(service, file, subject, '2026-12-01T00:00:00Z', `${tag}-${i}`);
        }
    };
    // A reader shaped like the services' own: one query per file, cap + 1 rows, cap kept, the file marked when cut;
    // no rows, no file.
    const reader = (service, names) => async (q, subject, { rowLimit }) => {
        const out = [];
        for (const name of names) {
            const rows = await q.many(`SELECT id, text FROM synthetic_service_rows WHERE service = $1 AND file = $2 AND subject = $3
                ORDER BY at DESC, id DESC LIMIT ${rowLimit + 1}`, [service, name, subject]);
            if (rows.length) out.push({ name, content: rows.slice(0, rowLimit), truncated: rows.length > rowLimit });
        }
        return out;
    };
    const REVIEWS = ['reviews.json', 'corrections.json', 'aliases.json'];
    const EVENTS = ['events.json', 'events-replay.json', 'agent-tasks.json'];
    const sdkPart = (service, names, subject) => createAccountData({ db, service, tables: [], extraExport: reader(service, names), rowLimit: CAP }).exportPart(subject);

    // One export of `u` that expects `expected`; `answering` services send their SDK part. → { readme, files, status }.
    const build = async (u, expected, answering) => {
        await db.prepare('DELETE FROM account_exports WHERE user_id = ?').run(u.id);
        const id = (await accounts.startExport(db, u)).body.export_id;
        await db.prepare('UPDATE account_exports SET expected = ? WHERE id = ?').run(JSON.stringify(expected), id);
        for (const service of answering) {
            const part = await sdkPart(service, service === 'reviews' ? REVIEWS : EVENTS, u.subject_id);
            await accounts.receivePart(db, id, service, part);
        }
        assert.ok(await accounts.maybeBuild(db, id, { dir, force: true }), 'the export is built');
        const { file, row } = await accounts.exportFile(db, u, id, { dir });
        const files = zip.read(fs.readFileSync(file));
        return { id, readme: files['README.txt'].toString(), files, status: row.status };
    };
    // Another person's export left pending with both parts in: its rows sit in account_export_parts beside the
    // export being built, so only Network's own scoping keeps them out (the reader above filters by subject anyway).
    const pendingWithParts = async (u) => {
        await db.prepare('DELETE FROM account_exports WHERE user_id = ?').run(u.id);
        const id = (await accounts.startExport(db, u)).body.export_id;
        await db.prepare('UPDATE account_exports SET expected = ? WHERE id = ?').run(JSON.stringify(['reviews', 'events']), id);
        for (const service of ['reviews', 'events']) await accounts.receivePart(db, id, service, await sdkPart(service, service === 'reviews' ? REVIEWS : EVENTS, u.subject_id));
        return id;
    };
    const refused = async (p, code) => {
        const e = await p.then(() => null, (err) => err);
        assert.ok(e, `refused with ${code}`);
        assert.equal(e.code, code);
    };
    // The README line of one service, and the files it names as cut there (none when it names none).
    const lineOf = (readme, service) => {
        const found = readme.split('\n').filter((l) => l.startsWith(`${service}: `));
        assert.equal(found.length, 1, `one README line for ${service}:\n${readme}`);
        return found[0];
    };
    const cutOn = (line) => {
        const m = line.match(/cut at the service's row limit: ([^()]+?)(?: \(|$)/);
        return m ? m[1].split(', ').sort() : [];
    };
    const rowsIn = (files, name) => JSON.parse(files[name].toString());

    const ana = await mk('ana');
    const bo = await mk('bo');
    // Ana: reviews.json one above the cap, corrections.json exactly at it, no aliases; events.json exactly at the cap,
    // events-replay.json and agent-tasks.json one above it. Bo has rows in every file, more than the cap.
    await put('reviews', 'reviews.json', ana.subject_id, CAP + 1, 'ana-review');
    await put('reviews', 'corrections.json', ana.subject_id, CAP, 'ana-correction');
    await put('events', 'events.json', ana.subject_id, CAP, 'ana-event');
    await put('events', 'events-replay.json', ana.subject_id, CAP + 1, 'ana-replay');
    await put('events', 'agent-tasks.json', ana.subject_id, CAP + 1, 'ana-task');
    for (const [service, names] of [['reviews', REVIEWS], ['events', EVENTS]]) for (const name of names) await put(service, name, bo.subject_id, CAP + 2, 'bo-secret');

    // Bo's own export is gathering while Ana's are built: his parts are in the table with their bodies.
    await pendingWithParts(bo);

    // ── Reviews answered with a cut file; Events never answered. ──
    const a = await build(ana, ['reviews', 'events'], ['reviews']);
    // Bo cannot download Ana's archive.
    await refused(accounts.exportFile(db, bo, a.id, { dir }), 'export.not_found');
    assert.equal(a.status, 'partial', 'a missing service keeps the export partial');
    const aReviews = lineOf(a.readme, 'reviews');
    assert.deepEqual(cutOn(aReviews), ['reviews.json'], 'the cut Reviews file is named, the one at exactly the cap is not');
    assert.ok(!/MISSING/.test(aReviews), 'a cut service is not called missing');
    const aEvents = lineOf(a.readme, 'events');
    assert.match(aEvents, /^events: MISSING/, 'the silent service is named missing');
    assert.deepEqual(cutOn(aEvents), [], 'a missing service names no cut file');
    assert.equal(rowsIn(a.files, 'reviews/reviews.json').length, CAP, 'a cut file holds the cap');
    assert.equal(rowsIn(a.files, 'reviews/corrections.json').length, CAP, 'a file at exactly the cap is whole');
    assert.ok(!('reviews/aliases.json' in a.files), 'no rows, no file');
    assert.deepEqual(rowsIn(a.files, 'reviews/reviews.json').map((r) => r.text), ['ana-review-3', 'ana-review-2', 'ana-review-1'], 'equal times keep a stable newest-first order');
    assert.ok(!Object.keys(a.files).some((f) => f.startsWith('events/')), 'nothing is made up for the missing service');

    // ── Events answered with two cut files; Reviews never answered. ──
    const b = await build(ana, ['reviews', 'events'], ['events']);
    assert.equal(b.status, 'partial');
    const bEvents = lineOf(b.readme, 'events');
    assert.deepEqual(cutOn(bEvents), ['agent-tasks.json', 'events-replay.json'], 'each cut Events file is named, events.json at the cap is not');
    assert.ok(!/MISSING/.test(bEvents));
    const bReviews = lineOf(b.readme, 'reviews');
    assert.match(bReviews, /^reviews: MISSING/);
    assert.deepEqual(cutOn(bReviews), []);
    assert.equal(rowsIn(b.files, 'events/events.json').length, CAP);

    // ── Both answered: Network's assembly keeps each service's cut files on its own line, and nothing is missing. ──
    const c = await build(ana, ['reviews', 'events'], ['reviews', 'events']);
    assert.equal(c.status, 'ready', 'every service answered: ready, as before');
    assert.ok(!/MISSING/.test(c.readme));
    assert.deepEqual(cutOn(lineOf(c.readme, 'reviews')), ['reviews.json']);
    assert.deepEqual(cutOn(lineOf(c.readme, 'events')), ['agent-tasks.json', 'events-replay.json']);

    // A part about Bo sent into Ana's open export is refused: a service's answer for the wrong person never lands.
    {
        await db.prepare('DELETE FROM account_exports WHERE user_id = ?').run(ana.id);
        const open = (await accounts.startExport(db, ana)).body.export_id;
        await refused(accounts.receivePart(db, open, 'events', await sdkPart('events', EVENTS, bo.subject_id)), 'export.wrong_subject');
        assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM account_export_parts WHERE export_id = ?').get(open)).n, 0, 'nothing of it is kept');
    }

    // ── Bo's own export: every one of his files is one above the cap; Ana's rows never appear, though her own
    // export is gathering with both parts in. ──
    await pendingWithParts(ana);
    const d = await build(bo, ['reviews', 'events'], ['reviews', 'events']);
    await refused(accounts.exportFile(db, ana, d.id, { dir }), 'export.not_found');
    assert.deepEqual(cutOn(lineOf(d.readme, 'reviews')), [...REVIEWS].sort());
    assert.deepEqual(cutOn(lineOf(d.readme, 'events')), [...EVENTS].sort());

    for (const archive of [a, b, c]) {
        const all = Object.values(archive.files).map((buf) => buf.toString()).join('\n');
        assert.ok(!all.includes('bo-secret'), "another person's rows never reach the archive");
    }
    assert.ok(!Object.values(d.files).map((buf) => buf.toString()).join('\n').includes('ana-'), "nor Ana's in Bo's");

    fs.rmSync(dir, { recursive: true, force: true });
    console.log('account-export-central: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
