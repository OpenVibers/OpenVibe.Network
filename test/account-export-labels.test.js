'use strict';
// W3-RIGHTS-02: the self-download and the README give each service one of separate words: missing (it did not answer),
// cut (it named files cut at its limit), complete (it sent its list and named none), or neither (a part without a
// list says nothing either way and is never called complete). Real exports are built (startExport → receivePart →
// maybeBuild → the ZIP); the README, the export@1 services and the /my lines are read from them. Synthetic contents.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validate } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const accounts = require('../server/identity/account-data');
const zip = require('../server/utils/zip');
const { newUserSubjectId } = require('../server/identity/subjects');
const { exportStatusLines } = require('../public/js/my/export-status');

(async () => {
    const db = await getDb();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-export-labels-'));
    let n = 0;
    const mk = async (name) => db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING *').get(`${name}_${++n}`, 'x', newUserSubjectId());
    // One export of `u` that expects `expected`, with the given parts; → { readme, view, notice, files }.
    const build = async (u, expected, parts) => {
        await db.prepare('DELETE FROM account_exports WHERE user_id = ?').run(u.id);
        const id = (await accounts.startExport(db, u)).body.export_id;
        await db.prepare('UPDATE account_exports SET expected = ? WHERE id = ?').run(JSON.stringify(expected), id);
        for (const [service, body] of Object.entries(parts)) await accounts.receivePart(db, id, service, { subject: u.subject_id, ...body });
        const notices = [];
        assert.ok(await accounts.maybeBuild(db, id, { dir, force: true, notify: (_, msg) => notices.push(msg.message) }), 'the export is built');
        const { file, row } = await accounts.exportFile(db, u, id, { dir });
        const view = await accounts.exportView(db, row);
        const v = validate('network.account-export@1', view);
        assert.ok(v.valid, JSON.stringify(v.errors));
        const files = zip.read(fs.readFileSync(file));
        return { readme: files['README.txt'].toString(), view, notice: notices[0], files, status: row.status };
    };
    const svc = (view, name) => view.services.find((s) => s.service === name);

    // ── One of each: chat cut a file, events sent everything, reviews never answered. ──
    const ana = await mk('ana');
    const mixed = await build(ana, ['chat', 'events', 'reviews'], {
        chat: { files: [{ name: 'messages.json', content: [{ text: 'synthetic' }] }, { name: 'rooms.json', content: [] }], truncated: ['messages.json', 'messages.json'] },
        events: { files: [{ name: 'events.json', content: [] }], truncated: [] },
    });
    assert.equal(mixed.status, 'partial', 'a missing service still makes it partial (status unchanged)');
    assert.deepEqual(svc(mixed.view, 'chat').truncated, ['messages.json'], 'the cut file, once');
    assert.deepEqual(svc(mixed.view, 'events').truncated, [], 'complete is an empty list');
    assert.deepEqual(svc(mixed.view, 'reviews'), { service: 'reviews', status: 'missing' }, 'a missing service carries no list');
    assert.deepEqual(svc(mixed.view, 'network').truncated, [], "Network's own part reports its list");
    assert.match(mixed.readme, /^chat: CUT, 2 file\(s\); cut at the service's row limit: messages\.json$/m);
    assert.match(mixed.readme, /^events: COMPLETE, 1 file\(s\)$/m);
    assert.match(mixed.readme, /^network: COMPLETE, \d+ file\(s\)$/m);
    assert.match(mixed.readme, /^reviews: MISSING \(it did not answer/m);
    assert.match(mixed.readme, /^Missing services: reviews\. /m, 'the missing service is named on its own');
    assert.match(mixed.readme, /^Cut files: chat cut some files/m, 'the cut service is named on its own');
    assert.ok(!/Complete:|none said/.test(mixed.readme), 'never called complete');
    assert.ok(!/^Cut files:.*reviews/m.test(mixed.readme) && !/^Missing services:.*chat/m.test(mixed.readme), 'missing is not cut, cut is not missing');
    assert.match(mixed.notice, /did not answer in time/);
    assert.match(mixed.notice, /cut at a limit/);
    const lines = exportStatusLines(mixed.view.services);
    assert.equal(lines.length, 2, lines.join(' | '));
    assert.match(lines[0], /^Missing: reviews did not answer in time/);
    assert.equal(lines[1], 'Cut at a limit, so these files are not whole: chat (messages.json).');

    // ── Every service sent all of its files. ──
    const whole = await build(ana, ['chat', 'events'], {
        chat: { files: [{ name: 'messages.json', content: [] }], truncated: [] },
        events: { files: [{ name: 'events.json', content: [] }], truncated: [] },
    });
    assert.equal(whole.status, 'ready');
    assert.match(whole.readme, /^Complete: every service sent all of its files\.$/m);
    assert.ok(!/MISSING|CUT|Cut files|Missing services/.test(whole.readme));
    assert.deepEqual(exportStatusLines(whole.view.services), ['Complete: every service sent all of its files.']);
    assert.equal(whole.notice, 'Download it from your account page within 7 days.', 'a whole export keeps its message');

    // ── A part without a list says neither: it is not called complete, nor cut. ──
    const silent = await build(ana, ['chat', 'events'], {
        chat: { files: [{ name: 'messages.json', content: [] }] },
        events: { files: [{ name: 'events.json', content: [] }], truncated: [] },
    });
    assert.equal(silent.status, 'ready');
    assert.equal('truncated' in svc(silent.view, 'chat'), false, 'no list stays no list, never an empty one');
    assert.match(silent.readme, /^chat: 1 file\(s\); it does not say whether any file was cut$/m);
    assert.match(silent.readme, /^Every service answered, and none said a file was cut\.$/m);
    assert.ok(!/Complete:/.test(silent.readme));
    assert.deepEqual(exportStatusLines(silent.view.services), ['Every service answered, and none said a file was cut.']);

    // ── Nobody answered: only missing, no cut and no complete. ──
    const none = await build(ana, ['chat'], {});
    assert.match(none.readme, /^chat: MISSING/m);
    assert.ok(!/Cut files|Complete:/.test(none.readme));
    const noneLines = exportStatusLines(none.view.services);
    assert.equal(noneLines.length, 1);
    assert.match(noneLines[0], /^Missing: chat /);

    // ── Network's own files cut at its row limit: more blocks and mutes than one file holds. Network is not complete. ──
    const many = await mk('many');
    for (const table of ['user_blocks', 'user_mutes']) {
        const [a, b] = table === 'user_blocks' ? ['blocker_subject', 'blocked_subject'] : ['muter_subject', 'muted_subject'];
        await db.prepare(`INSERT INTO ${table} (${a}, ${b}) SELECT ?, 'usr_' || lpad(g::text, 26, '0') FROM generate_series(1, 5001) g`).run(many.subject_id);
    }
    // Main's Today streams file (today_event_states, #1592) is one of Network's limited reads too: a cut there is named.
    await db.prepare(`INSERT INTO today_event_states (today_event_id, owner_subject, seq, status) SELECT 'te_' || g, ?, 1, 'scheduled' FROM generate_series(1, 5001) g`).run(many.subject_id);
    const own = await build(many, ['chat'], { chat: { files: [{ name: 'messages.json', content: [] }], truncated: [] } });
    assert.equal(JSON.parse(own.files['network/blocks.json'].toString()).length, 5000, 'the file holds the first 5000 rows');
    assert.equal(JSON.parse(own.files['network/today_streams.json'].toString()).length, 5000, 'the Today streams file holds the first 5000 rows');
    assert.deepEqual(svc(own.view, 'network').truncated, ['blocks.json', 'mutes.json', 'today_streams.json'], "Network names its own cut files");
    assert.match(own.readme, /^network: CUT, \d+ file\(s\); cut at the service's row limit: blocks\.json, mutes\.json, today_streams\.json$/m);
    assert.match(own.readme, /^Cut files: network cut some files/m);
    assert.ok(!/Complete:|network: COMPLETE|none said/.test(own.readme), 'a cut Network is never called complete');
    assert.match(own.notice, /cut at a limit/);
    assert.deepEqual(exportStatusLines(own.view.services), ['Cut at a limit, so these files are not whole: network (blocks.json, mutes.json, today_streams.json).']);

    // An older export (built before services[].truncated) still reads without a claim either way.
    assert.deepEqual(exportStatusLines([{ service: 'chat', status: 'received', files: 1, bytes: 2 }]), ['Every service answered, and none said a file was cut.']);
    assert.deepEqual(exportStatusLines(undefined), [], 'no services, no claim');

    // The page loads the wording before profile.js uses it.
    const html = fs.readFileSync(path.join(__dirname, '..', 'public/my.html'), 'utf8');
    assert.ok(html.indexOf('/js/my/export-status.js') > 0 && html.indexOf('/js/my/export-status.js') < html.indexOf('/js/my/profile.js'), 'export-status.js loads before profile.js');
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'public/js/my/profile.js'), 'utf8'), /exportStatusLines\(latest\.services\)/);

    fs.rmSync(dir, { recursive: true, force: true });
    console.log('account-export-labels: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
