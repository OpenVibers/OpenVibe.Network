'use strict';
// W3-RIGHTS-02, the export build under calls at the same moment: the last part's request, a second part arriving at
// once, the sweep. One build commits and one notification goes out; a build that lost the race never overwrites the
// archive the winner wrote; a part Network gave a receipt for is in the archive, never dropped by a build that read
// the parts before it landed. Synthetic rows only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getDb } = require('../server/db/database');
const accounts = require('../server/identity/account-data');
const zip = require('../server/utils/zip');
const { newUserSubjectId } = require('../server/identity/subjects');

(async () => {
    const db = await getDb();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-export-once-'));
    let n = 0;
    const mk = async () => db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING *').get(`once_${++n}`, 'x', newUserSubjectId());
    const start = async (u, expected) => {
        const id = (await accounts.startExport(db, u)).body.export_id;
        await db.prepare('UPDATE account_exports SET expected = ? WHERE id = ?').run(JSON.stringify(expected), id);
        return id;
    };
    const part = (u, service, text) => ({ subject: u.subject_id, files: [{ name: `${service}.json`, content: [{ text }] }], truncated: [] });
    const archive = (id) => {
        const files = zip.read(fs.readFileSync(path.join(dir, `${id}.zip`)));
        return { files, readme: files['README.txt'].toString() };
    };
    // The same database, with the first statement matching `re` held back until `gate` settles: a slow connection.
    const slowOn = (re, gate) => {
        let held = false;
        return new Proxy(db, {
            get(t, k) {
                if (k === 'prepare') {
                    return (sql) => {
                        const st = t.prepare(sql);
                        if (held || !re.test(sql)) return st;
                        held = true;
                        const wrap = (m) => async (...a) => { const r = await st[m](...a); await gate(); return r; };
                        return { ...st, all: wrap('all'), get: wrap('get'), run: st.run.bind(st) };
                    };
                }
                const v = t[k];
                return typeof v === 'function' ? v.bind(t) : v;
            },
        });
    };

    // ── Two builds at the same moment (two services' last parts at once): one commits, one notification. ──
    {
        const u = await mk();
        const id = await start(u, ['reviews', 'events']);
        await accounts.receivePart(db, id, 'reviews', part(u, 'reviews', 'r1'));
        await accounts.receivePart(db, id, 'events', part(u, 'events', 'e1'));
        const told = [];
        const notify = (userId, msg) => told.push(msg.title);
        const built = await Promise.all([accounts.maybeBuild(db, id, { dir, notify }), accounts.maybeBuild(db, id, { dir, notify })]);
        assert.deepEqual(built.filter(Boolean).length, 1, `one build commits: ${built}`);
        assert.equal(told.length, 1, 'the person is told once');
        assert.match(archive(id).readme, /^reviews: COMPLETE, 1 file\(s\)$/m);
    }

    // ── A build that read the export before the other committed and its parts after: it must not overwrite. ──
    {
        const u = await mk();
        const id = await start(u, ['reviews']);
        await accounts.receivePart(db, id, 'reviews', part(u, 'reviews', 'kept'));
        let first;
        const slow = slowOn(/FROM account_export_parts WHERE export_id = \?/, () => first);
        const late = accounts.maybeBuild(slow, id, { dir });
        first = accounts.maybeBuild(db, id, { dir });
        const [a, b] = await Promise.all([first, late]);
        assert.equal(a, true, 'the first build commits');
        assert.equal(b, false, 'the late build does not');
        const { files, readme } = archive(id);
        assert.match(readme, /^reviews: COMPLETE, 1 file\(s\)$/m, `the archive still holds the part:\n${readme}`);
        assert.equal(JSON.parse(files['reviews/reviews.json'].toString())[0].text, 'kept');
        const row = await db.prepare('SELECT status, services FROM account_exports WHERE id = ?').get(id);
        assert.equal(row.status, 'ready');
        assert.equal(JSON.parse(row.services).find((s) => s.service === 'reviews').files, 1, 'the page counts the files the archive holds');
        assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no half-written file is left');
    }

    // ── A part that lands while a build runs: the receipt means it is in the archive (the route builds after it). ──
    {
        const u = await mk();
        const id = await start(u, ['reviews']);
        await accounts.receivePart(db, id, 'reviews', part(u, 'reviews', 'r1'));
        const [, receipt] = await Promise.all([
            accounts.maybeBuild(db, id, { dir }),
            accounts.receivePart(db, id, 'events', part(u, 'events', 'during')).catch((e) => e),
        ]);
        await accounts.maybeBuild(db, id, { dir });   // what POST …/parts does after the receipt
        const { files } = archive(id);
        if (receipt instanceof Error) assert.equal(receipt.code, 'export.closed');
        else assert.ok('events/events.json' in files, 'a part with a receipt is in the archive');
    }

    // ── A part whose check ran before the build committed and whose write came after: refused, not dropped. ──
    {
        const u = await mk();
        const id = await start(u, ['reviews']);
        await accounts.receivePart(db, id, 'reviews', part(u, 'reviews', 'r1'));
        let build;
        const slow = slowOn(/SELECT \* FROM account_exports WHERE id = \?/, () => build);
        const sent = accounts.receivePart(slow, id, 'events', part(u, 'events', 'retry')).then((r) => r, (e) => e);
        build = accounts.maybeBuild(db, id, { dir });
        assert.equal(await build, true);
        const receipt = await sent;
        await accounts.maybeBuild(db, id, { dir });
        const { files } = archive(id);
        if (receipt instanceof Error) assert.equal(receipt.code, 'export.closed', String(receipt));
        else assert.ok('events/events.json' in files, `a receipt was given (${JSON.stringify(receipt)}) for a part the archive does not hold`);
        const left = await db.prepare('SELECT body FROM account_export_parts WHERE export_id = ? AND body IS NOT NULL').all(id);
        assert.deepEqual(left, [], 'no part body is kept after the build');
    }

    fs.rmSync(dir, { recursive: true, force: true });
    console.log('account-export-build-once: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
