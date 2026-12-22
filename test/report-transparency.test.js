'use strict';
// Plan 110: public transparency counts for user reports. Per finished month only, by reason only,
// small counts hidden (and enough beside them that neither a hidden count nor a small sum of them
// follows from the total), read from the anonymous intake count so erasure and later status
// changes never move a finished month; never a case detail; off by default.
//   ov test test/report-transparency.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { uncovered } = require('openvibe-sdk/account-data');
const { getDb } = require('../server/db/database');
const t = require('../server/identity/report-transparency');
const reports = require('../server/identity/user-reports');
const accountData = require('../server/identity/account-data');

(async () => {
    const db = getDb();

    // Off by default.
    assert.strictEqual(t.isEnabled({}), false, 'off when unset');
    assert.strictEqual(t.isEnabled({ NETWORK_REPORT_TRANSPARENCY: '0' }), false, 'off when 0');
    assert.strictEqual(t.isEnabled({ NETWORK_REPORT_TRANSPARENCY: '1' }), true, 'on when 1');
    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(index, /if \(require\('\.\/identity\/report-transparency'\)\.isEnabled\(\)\) \{\n\s+app\.use\('\/api\/v1\/transparency\/reports'/,
        'the route is mounted only when the switch is on');

    // The static privacy check, before the switch is ever on: every month of up to 14 reports over the six reasons,
    // grouped by what is published. Whoever reads the counts and knows the rule sees one group, never the month.
    const reasons = [...reports.REASONS];
    const groups = new Map();
    let cases = 0;
    const walk = (i, left, cells) => {
        if (i === reasons.length - 1) {
            const byReason = { ...cells, [reasons[i]]: left };
            const out = t.publish('2031-01', byReason);
            const key = JSON.stringify(out);
            if (!groups.has(key)) groups.set(key, { out, months: [] });
            groups.get(key).months.push(byReason);
            cases++;
            return;
        }
        for (let n = 0; n <= left; n++) walk(i + 1, left - n, { ...cells, [reasons[i]]: n });
    };
    for (let total = 0; total <= 14; total++) walk(0, total, {});
    assert.strictEqual(cases, 38760, 'every split of 0 to 14 reports over six reasons');
    for (const { out, months } of groups.values()) {
        assert.deepStrictEqual(Object.keys(out).sort(), ['by_reason', 'month', 'received'], 'one breakdown beside the total, no second one');
        const hidden = reasons.filter((r) => out.by_reason[r] === null);
        for (const r of reasons) {
            if (out.by_reason[r] !== null) assert.ok(out.by_reason[r] === 0 || out.by_reason[r] >= t.MIN_COUNT, `${r} is shown only as 0 or ${t.MIN_COUNT}+`);
        }
        if (out.received === null) {
            assert.ok(months.every((m) => reasons.reduce((a, r) => a + m[r], 0) < t.MIN_COUNT), 'a hidden total is a small one');
            assert.ok(hidden.length === reasons.length, 'a month with a hidden total shows no reason, not even a 0');
        } else {
            // The total minus the shown counts: never one hidden count, never a small sum of hidden counts.
            const rest = out.received - reasons.filter((r) => out.by_reason[r] !== null).reduce((a, r) => a + out.by_reason[r], 0);
            assert.ok(rest === 0 || rest >= t.MIN_COUNT, `${JSON.stringify(out)}: the hidden counts add up to ${rest}, a small count`);
            assert.ok(hidden.length !== 1, `${JSON.stringify(out)}: one hidden count beside a shown total`);
            if (hidden.length) assert.ok(reasons.every((r) => out.by_reason[r] !== 0), `${JSON.stringify(out)}: a 0 shown beside hidden counts`);
        }
        // Knowing the rule, no hidden count is pinned to one value by what is shown.
        for (const r of hidden) {
            const values = new Set(months.map((m) => m[r]));
            assert.ok(values.size >= 2, `${JSON.stringify(out)}: ${r} can only be ${[...values][0]}`);
        }
    }

    // The published months, from the intake count. Far in the future so no other row shares these months.
    const intake = async (month, reason, n) => {
        await db.prepare('INSERT INTO user_report_intake (month, reason, n) VALUES (?, ?, ?) ON CONFLICT (month, reason) DO UPDATE SET n = excluded.n').run(month, reason, n);
    };
    await intake('2031-06', 'spam', 7);
    await intake('2031-06', 'harassment', 1);
    await intake('2031-06', 'scam', 2);
    await intake('2031-05', 'spam', 3);
    await intake('2031-04', 'spam', 6);
    await intake('2031-04', 'harassment', 5);
    await intake('2031-03', 'spam', 9);
    await intake('2031-03', 'retired-reason', 6); // a reason no longer offered counts under other
    await intake('2031-07', 'spam', 20); // the month in progress: never published
    await intake('2030-06', 'spam', 20); // older than 12 finished months

    const months = await t.monthlyCounts(db, { now: new Date('2031-07-15T08:00:00Z') });
    assert.strictEqual(months.length, 12, 'twelve finished months');
    assert.strictEqual(months[0].month, '2030-07', 'oldest first');
    assert.strictEqual(months[11].month, '2031-06', 'the month in progress is left out');
    const by = Object.fromEntries(months.map((m) => [m.month, m]));
    // 10 in June: harassment 1 and scam 2 add up to 3, so spam is hidden too, and the zeros beside them; the total stays.
    assert.deepStrictEqual(by['2031-06'], {
        month: '2031-06', received: 10,
        by_reason: { spam: null, harassment: null, impersonation: null, explicit: null, scam: null, other: null },
    });
    // 3 in May: the total and every reason are hidden, so not even which reasons had none shows.
    assert.deepStrictEqual(by['2031-05'], {
        month: '2031-05', received: null,
        by_reason: { spam: null, harassment: null, impersonation: null, explicit: null, scam: null, other: null },
    });
    // 11 in April: nothing small, all shown.
    assert.deepStrictEqual(by['2031-04'], {
        month: '2031-04', received: 11,
        by_reason: { spam: 6, harassment: 5, impersonation: 0, explicit: 0, scam: 0, other: 0 },
    });
    assert.deepStrictEqual(by['2031-03'].by_reason, { spam: 9, harassment: 0, impersonation: 0, explicit: 0, scam: 0, other: 6 });
    assert.strictEqual(by['2030-07'].received, 0, 'an empty month is a plain 0');

    // A month is first shown a day after it ends, so a filing committing just after midnight is in it by then.
    assert.strictEqual((await t.monthlyCounts(db, { now: new Date('2031-07-01T12:00:00Z') }))[11].month, '2031-05', 'not on the first day after');
    assert.strictEqual((await t.monthlyCounts(db, { now: new Date('2031-07-02T00:00:01Z') }))[11].month, '2031-06', 'from the second day');

    // Filing counts into the intake; erasure and a status change never move a finished month afterwards.
    const people = [];
    for (let i = 0; i < 7; i++) {
        const subject = `usr_${ids.ulid()}`;
        const username = `T110p${i}${Date.now().toString(36)}`;
        await db.prepare("INSERT INTO users (username, password_hash, display_name, subject_id, role) VALUES (?, 'x', ?, ?, 'user')").run(username, username, subject);
        people.push(await db.prepare('SELECT * FROM users WHERE subject_id = ?').get(subject));
    }
    const target = people[6];
    const SECRET = 'SECRET-DETAIL-110';
    for (const p of people.slice(0, 6)) {
        const out = await reports.file(db, p.subject_id, target.subject_id, 'spam', SECRET);
        assert.strictEqual(out.created, true);
    }
    assert.strictEqual((await reports.file(db, people[0].subject_id, target.subject_id, 'spam', SECRET)).created, false, 'a second filing while open is not counted again');
    const filed = await db.prepare('SELECT DISTINCT substr(created_at, 1, 7) AS month FROM user_reports WHERE target_subject = ?').all(target.subject_id);
    assert.strictEqual(filed.length, 1);
    const month = filed[0].month;
    const [y, m] = month.split('-').map(Number);
    const later = new Date(Date.UTC(y, m, 3)); // the third day of the next month: this one is finished
    const read = async () => (await t.monthlyCounts(db, { now: later })).find((x) => x.month === month);
    const before = await read();
    assert.deepStrictEqual(before, { month, received: 6, by_reason: { spam: 6, harassment: 0, impersonation: 0, explicit: 0, scam: 0, other: 0 } });
    const intakeBefore = await db.prepare('SELECT month, reason, n FROM user_report_intake ORDER BY month, reason').all();

    // Staff look at one report: the finished month reads the same.
    await db.prepare("UPDATE user_reports SET status = 'reviewed' WHERE reporter_subject = ?").run(people[1].subject_id);
    assert.deepStrictEqual(await read(), before, 'a status change does not move a finished month');

    // A reporter and the reported person are erased: their reports go, the published month does not move.
    const eraseNow = async (u) => {
        const delId = `del_${ids.ulid()}`;
        await db.prepare(`INSERT INTO account_deletions (id, user_id, subject, status, requested_at, delete_after) VALUES (?, ?, ?, 'scheduled', ?, ?)`)
            .run(delId, u.id, u.subject_id, '2026-10-30T12:00:00.000Z', '2026-11-29T12:00:00.000Z');
        const deletion = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(delId);
        assert.ok(await accountData.erase(db, deletion, { now: Date.parse('2026-11-29T12:00:00Z') }), 'erased');
    };
    await eraseNow(people[0]);
    assert.strictEqual((await db.prepare('SELECT count(*) AS n FROM user_reports WHERE reporter_subject = ?').get(people[0].subject_id)).n, 0, "the reporter's report is erased");
    assert.deepStrictEqual(await read(), before, "a reporter's erasure does not move a finished month");
    await eraseNow(target);
    assert.strictEqual((await db.prepare('SELECT count(*) AS n FROM user_reports WHERE target_subject = ?').get(target.subject_id)).n, 0, 'the reports about the person are erased');
    assert.deepStrictEqual(await read(), before, "the reported person's erasure does not move a finished month");
    assert.deepStrictEqual(await db.prepare('SELECT month, reason, n FROM user_report_intake ORDER BY month, reason').all(), intakeBefore, 'erasure leaves the intake alone');
    // The intake names nobody: the SDK guard sees no person-shaped column in it, so it needs no erasure or export.
    assert.ok(!(await uncovered(db, {})).includes('user_report_intake'), 'user_report_intake holds nothing about a person');
    const columns = (await db.prepare("SELECT column_name FROM information_schema.columns WHERE table_name = 'user_report_intake' ORDER BY column_name").all()).map((c) => c.column_name);
    assert.deepStrictEqual(columns, ['month', 'n', 'reason'], 'month, reason and a count, nothing else');

    // The HTTP read: public, cacheable, and no case details at all.
    const app = express();
    app.locals.db = db;
    app.use('/api/v1/transparency/reports', t.router());
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/transparency/reports`);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=3600');
        const body = await res.json();
        assert.strictEqual(body.min_count, t.MIN_COUNT);
        assert.strictEqual(body.months.length, 12);
        assert.deepStrictEqual(Object.keys(body.months[0]).sort(), ['by_reason', 'month', 'received']);
        const text = JSON.stringify(body);
        assert.ok(!text.includes('usr_'), 'no reporter or target subject');
        assert.ok(!text.includes(SECRET), 'no report text');
        assert.ok(!/\d{4}-\d{2}-\d{2}/.test(text), 'no day, only months');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    console.log(`report-transparency: off by default, ${cases} months checked against the rule, finished months only, erasure and status changes move nothing, no case details passed`);
})().catch((e) => { console.error(e); process.exitCode = 1; });
