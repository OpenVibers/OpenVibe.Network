'use strict';
// Which email limit applies (plan new 332; server/notifications/email-limits.js): Network's three daily email limits
// are read one way, by the senders and by Setup. A saved 0 or a word falls back to the default, so Setup names the
// limit that applies, not just the saved number; for one person the lower of the person and total limits wins; the
// notification queue holds mail at exactly the limit Setup shows; GET /api/admin/setup carries the limits read only and
// changes no setting; the Setup page draws them; the Settings tab gives each its own name.
//   node test/email-limits.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');

const OWNER = 'usr_01KKT9AC60KM7CRTB3WN1Z8P56';
process.env.OWNER_SUBJECT = OWNER;
const ROOT = path.join(__dirname, '..');

(async () => {
    if (!globalThis.__ovNetworkTestDb) await import('./helpers/pg-preload.mjs');
    const { getDb } = require('../server/db/database');
    const limits = require('../server/notifications/email-limits');
    const { NotificationService } = require('../server/notifications/notification-service');
    const { createSetupRoutes } = require('../server/admin/setup');
    const db = getDb();
    const set = db.prepare("INSERT INTO site_settings (key, value, type) VALUES (?, ?, 'number') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    const unset = db.prepare('DELETE FROM site_settings WHERE key = ?');
    const by = (d, key) => d.limits.find((l) => l.key === key);

    // ── The reading: saved, unset, and a saved value that does not count ──
    assert.strictEqual(limits.applies('45', 30), 45);
    assert.strictEqual(limits.applies(null, 30), 30, 'nothing saved: the default');
    assert.strictEqual(limits.applies('0', 30), 30, 'a saved 0 is the default, not "no email"');
    assert.strictEqual(limits.applies('lots', 2000), 2000, 'a word is the default');
    assert.deepStrictEqual(['45', null, '', '0', 'lots'].map(limits.sourceOf), ['saved', 'unset', 'unset', 'ignored', 'ignored']);

    // The boot seed: 30 a person, 2,000 in total, 6 address checks, all saved.
    let d = await limits.describeLimits(db);
    assert.deepStrictEqual(d.limits.map((l) => [l.key, l.applies, l.source]),
        [['email_user_daily_cap', 30, 'saved'], ['email_daily_cap', 2000, 'saved'], ['email_verify_user_daily_cap', 6, 'saved']]);
    assert.strictEqual(d.per_person, 30, 'for one person the lower limit wins');
    assert.strictEqual(d.sent_24h, 0);

    // Saved 0 per person and 3 in total: the person limit is the default 30, yet one person gets at most 3.
    await set.run('email_user_daily_cap', '0');
    await set.run('email_daily_cap', '3');
    await unset.run('email_verify_user_daily_cap');
    d = await limits.describeLimits(db);
    assert.deepStrictEqual({ ...by(d, 'email_user_daily_cap'), what: undefined, title: undefined },
        { key: 'email_user_daily_cap', default: 30, saved: '0', applies: 30, source: 'ignored', what: undefined, title: undefined });
    assert.strictEqual(by(d, 'email_daily_cap').applies, 3);
    assert.deepStrictEqual([by(d, 'email_verify_user_daily_cap').saved, by(d, 'email_verify_user_daily_cap').applies, by(d, 'email_verify_user_daily_cap').source], [null, 6, 'unset']);
    assert.strictEqual(d.per_person, 3);
    assert.strictEqual(await limits.appliedLimit(db, 'email_verify_user_daily_cap'), 6, 'what the address check uses');

    // ── The queue holds mail at the limit Setup shows ──
    await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'owner', 'x', 'admin'), (2, 'kim', 'x', 'user')").run();
    const svc = new NotificationService(db);
    const sent = db.prepare("INSERT INTO email_delivery_log (email_type, recipient, subject, status, user_id) VALUES ('notification', 'x@example.com', 's', 'sent', ?)");
    for (let i = 0; i < 2; i++) await sent.run(2);
    assert.strictEqual(await svc.emailCaps(1), null, '2 of 3 sent: still under');
    await sent.run(2);
    assert.strictEqual((await limits.describeLimits(db)).sent_24h, 3);
    assert.strictEqual(await svc.emailCaps(1), 'global-cap', 'the total of 3 Setup shows is the one that holds');
    await set.run('email_daily_cap', '2000');
    await set.run('email_user_daily_cap', '3');
    assert.strictEqual(await svc.emailCaps(2), 'user-cap', 'the person limit is checked first');
    assert.strictEqual(await svc.emailCaps(1), null);

    // ── GET /api/admin/setup carries them, read only ──
    const app = express();
    app.use(express.json());
    app.locals.db = db;
    app.use((req, _res, next) => { req.user = { id: 1, username: 'owner', role: 'admin', subject_id: OWNER, is_anon: 0 }; next(); });
    app.use('/api/admin/setup', createSetupRoutes({ db, services: [], log: { warn() {}, error() {}, info() {} } }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const before = await db.prepare("SELECT key, value FROM site_settings WHERE key LIKE 'email%cap' ORDER BY key").all();
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/setup`);
        const body = await r.json();
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(body.email_limits.limits.map((l) => l.applies), [3, 2000, 6]);
        assert.strictEqual(body.email_limits.per_person, 3);
        assert.ok(!body.rows.some((row) => /email_.*cap/.test(row.key)), 'a limit is not a to-do and never counts as one');
        assert.deepStrictEqual(await db.prepare("SELECT key, value FROM site_settings WHERE key LIKE 'email%cap' ORDER BY key").all(), before, 'reading changes no limit');
    } finally {
        await new Promise((r) => server.close(r));
    }

    // ── The Setup page says which applies ──
    const dir = path.join(ROOT, 'public', 'js', 'admin');
    const ctx = {
        esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
        timeAgo: () => '5m ago', currentUser: null, console, document: { addEventListener() {} }, location: { hash: '' },
    };
    vm.createContext(ctx);
    vm.runInContext(['glossary.js', 'ai.js', 'setup.js'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n') + '\n;globalThis.__l = setupLimitsHtml;', ctx);
    const html = ctx.__l({ limits: [
        { key: 'email_user_daily_cap', title: 'Emails to one person a day', what: 'w', saved: '0', applies: 30, default: 30, source: 'ignored' },
        { key: 'email_daily_cap', title: 'Emails in total a day', what: 'w', saved: '2000', applies: 2000, default: 2000, source: 'saved' },
        { key: 'email_verify_user_daily_cap', title: 'Address checks per person a day', what: 'w', saved: null, applies: 6, default: 6, source: 'unset' },
    ], per_person: 30, sent_24h: 1234 });
    assert.match(html, /For one person the lower limit wins: at most 30 notification emails a day\./);
    assert.match(html, /Applies: 30 a day \(the default: the saved &quot;0&quot; does not count\)\./, 'a saved value that does not count is said');
    assert.match(html, /Applies: 2,000 a day \(saved on Settings\)\. 1,234 sent in the last 24 hours\./);
    assert.match(html, /Applies: 6 a day \(the default; nothing is saved\)\./);
    assert.match(html, /Read only/);
    assert.ok(!/<input|<button|method=/.test(html), 'nothing on it changes a limit');
    assert.match(html, /href="\/admin\/settings">Change on Settings</);
    assert.match(ctx.__l({ limits: [{ key: 'email_user_daily_cap', title: 't', what: 'w', saved: '-1', applies: -1, source: 'saved' }], per_person: -1 }),
        /No notification emails are sent: a limit is below 1\..*Applies: none are sent/s);
    assert.strictEqual(ctx.__l(null), '', 'nothing drawn when the limits could not be read');
    assert.match(fs.readFileSync(path.join(dir, 'setup.js'), 'utf8'), /\+ setupLimitsHtml\(d\.email_limits\)/, 'drawn on the Setup tab');

    // ── Settings names each limit as Setup does (no two look alike) ──
    const copy = fs.readFileSync(path.join(dir, 'settings.js'), 'utf8');
    const titles = limits.LIMITS.map((l) => {
        const m = copy.match(new RegExp(`"${l.key}": \\[\\s*"([^"]+)"`));
        assert.ok(m, `${l.key} has its own name on Settings`);
        assert.strictEqual(m[1], l.title, `${l.key}: the same name as on Setup`);
        return m[1];
    });
    assert.strictEqual(new Set(titles).size, titles.length);

    console.log('email-limits: ok');
    await globalThis.__ovNetworkTestDbClose?.();
})().catch((err) => { console.error(err); process.exit(1); });
