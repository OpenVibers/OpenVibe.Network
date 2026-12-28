'use strict';
// Operator alerts: a page counts as sent only once a notify call for it succeeds. An alert whose every notify call
// failed is paged again on the next relay (critical and warning alike); one that reached the operator is not paged
// again until its reminder; a failed reminder is tried again on the next relay.
//   node --import ./test/helpers/pg-preload.mjs test/operator-alerts-retry.test.js
const assert = require('assert');
const crypto = require('crypto');
const { getDb } = require('../server/db/database');
const alerts = require('../server/operator/alerts');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    const env = { OWNER_SUBJECT: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA', OPERATOR_ALERT_SUBJECTS: '' };
    await db.prepare("INSERT INTO users (id, username, password_hash, role, subject_id) VALUES (1, 'boss', 'x', 'admin', ?)").run(env.OWNER_SUBJECT);

    const alert = (name, severity) => ({ fingerprint: crypto.createHash('sha256').update(name).digest('hex').slice(0, 16), name, severity, summary: `${name} summary`, started_at: '2026-12-24T05:00:00Z' });
    const set = [alert('OpenVibeBackupMissed', 'critical'), alert('OpenVibeDiskFilling', 'warning'), alert('JustInfo', 'info')];
    const sent = [];
    const works = async (uid, n) => { sent.push({ uid, title: n.title }); return { id: `n${sent.length}` }; };
    const fails = async () => { throw new Error('database unavailable'); };
    const warn = console.warn; console.warn = () => {};
    const t0 = Date.now();
    const relay = (notify, at) => alerts.receive(db, { source: 'prometheus', alerts: set }, { notify, now: at, env });
    try {
        // Every notify call fails: nothing reached the operator.
        let out = await relay(fails, t0);
        assert.deepStrictEqual([out.opened, out.notified], [3, 0]);
        let rows = await db.prepare("SELECT name, notified_at FROM operator_alerts WHERE source = 'prometheus' ORDER BY name").all();
        assert.ok(rows.every((r) => r.notified_at == null), `no alert counts as paged: ${JSON.stringify(rows)}`);

        // Two minutes later the relay pages both again (the info alert stays listed only).
        out = await relay(works, t0 + 120000);
        assert.deepStrictEqual([out.opened, out.reminded, out.notified], [2, 0, 2], JSON.stringify(out));
        assert.deepStrictEqual(sent.map((s) => s.title).sort(), ['Backup missed', 'Disk filling'], 'opened again, not "Still failing"');

        // Paged: the next relay is quiet.
        sent.length = 0;
        out = await relay(works, t0 + 240000);
        assert.deepStrictEqual([out.opened, out.reminded, out.notified, sent.length], [0, 0, 0, 0]);

        // A day on, the critical reminder fails: it is tried again on the next relay, once.
        const day = t0 + 240000 + alerts.REMIND_MS;
        out = await relay(fails, day);
        assert.deepStrictEqual([out.reminded, out.notified], [1, 0]);
        out = await relay(works, day + 120000);
        assert.deepStrictEqual([out.reminded, out.notified], [1, 1]);
        assert.deepStrictEqual(sent.map((s) => s.title), ['Still failing: Backup missed']);
        out = await relay(works, day + 240000);
        assert.deepStrictEqual([out.opened, out.reminded, out.notified], [0, 0, 0]);
        const paged = await db.prepare("SELECT notices FROM operator_alerts WHERE name = 'OpenVibeBackupMissed'").get();
        assert.strictEqual(JSON.parse(paged.notices).length, 2, 'the episode keeps both notices for its revisions');

        // Two relays at once while the first is still paging: the operator is paged once.
        sent.length = 0;
        const slow = async (uid, n) => { await new Promise((r) => setTimeout(r, 200)); return works(uid, n); };
        const pair = [alert('OpenVibeRelayPair', 'critical')];
        const both = await Promise.all([0, 50].map((d) => new Promise((r) => setTimeout(r, d))
            .then(() => alerts.receive(db, { source: 'prometheus', alerts: pair }, { notify: slow, now: Date.now(), env }))));
        assert.deepStrictEqual(both.map((o) => o.notified), [1, 0], JSON.stringify(both));
        assert.deepStrictEqual(sent.map((s) => s.title), ['Relay pair']);

        // A database error in one operator's call: the others are still paged, and the page counts as sent.
        sent.length = 0;
        await db.prepare("INSERT INTO users (id, username, password_hash, role, subject_id) VALUES (2, 'deputy', 'x', 'user', ?)").run('usr_01JAB2C3D4E5F6G7H8J9K0MNPB');
        const two = { ...env, OPERATOR_ALERT_SUBJECTS: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB' };
        const broken = async (uid, n) => { if (uid === 1) await db.prepare('SELECT * FROM ov_no_such_table').all(); return works(uid, n); };
        const one = [alert('OpenVibeHalfPaged', 'warning')];
        out = await alerts.receive(db, { source: 'prometheus', alerts: one }, { notify: broken, now: Date.now(), env: two });
        assert.deepStrictEqual([out.opened, out.notified], [1, 1], JSON.stringify(out));
        assert.deepStrictEqual(sent.map((s) => s.uid), [2]);
        assert.ok((await db.prepare("SELECT notified_at FROM operator_alerts WHERE name = 'OpenVibeHalfPaged'").get()).notified_at != null);
        out = await alerts.receive(db, { source: 'prometheus', alerts: one }, { notify: works, now: Date.now() + 120000, env: two });
        assert.deepStrictEqual([out.opened, out.notified], [0, 0], 'a page that reached one operator is not sent again');
    } finally {
        console.warn = warn;
    }
    console.log('operator alerts retry: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
