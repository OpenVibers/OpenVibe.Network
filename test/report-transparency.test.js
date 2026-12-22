'use strict';
// Plan 110: public transparency counts for user reports. Per finished month only, small counts
// hidden (and one more beside a lone hidden one), never a case detail; off by default.
//   ov test test/report-transparency.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');
const t = require('../server/identity/report-transparency');

(async () => {
    const db = getDb();
    const PREFIX = 'usr_T110';
    const SECRET = 'SECRET-DETAIL-110';
    await db.prepare(`DELETE FROM user_reports WHERE reporter_subject LIKE '${PREFIX}%'`).run();
    let seq = 0;
    const add = async (day, reason, status, count) => {
        for (let i = 0; i < count; i++) {
            seq++;
            await db.prepare(`INSERT INTO user_reports (reporter_subject, target_subject, reason, detail, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(`${PREFIX}R${seq}`, `${PREFIX}T${seq}`, reason, SECRET, status, `${day}T12:00:00.000Z`, `${day}T12:00:00.000Z`);
        }
    };
    // Far in the future so no other test's rows share these months.
    await add('2031-06-03', 'spam', 'open', 7);
    await add('2031-06-10', 'harassment', 'reviewed', 3);
    await add('2031-06-20', 'scam', 'open', 2);
    await add('2031-05-01', 'spam', 'open', 3);
    await add('2031-04-02', 'spam', 'open', 6);
    await add('2031-04-30', 'harassment', 'reviewed', 5);
    await add('2031-07-01', 'spam', 'open', 20); // the month in progress: never published
    await add('2030-06-30', 'spam', 'open', 20); // older than 12 finished months

    // Off by default.
    assert.strictEqual(t.isEnabled({}), false, 'off when unset');
    assert.strictEqual(t.isEnabled({ NETWORK_REPORT_TRANSPARENCY: '0' }), false, 'off when 0');
    assert.strictEqual(t.isEnabled({ NETWORK_REPORT_TRANSPARENCY: '1' }), true, 'on when 1');
    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(index, /if \(require\('\.\/identity\/report-transparency'\)\.isEnabled\(\)\) \{\n\s+app\.use\('\/api\/v1\/transparency\/reports'/,
        'the route is mounted only when the switch is on');

    const months = await t.monthlyCounts(db, { now: new Date('2031-07-15T08:00:00Z') });
    assert.strictEqual(months.length, 12, 'twelve finished months');
    assert.strictEqual(months[0].month, '2030-07', 'oldest first');
    assert.strictEqual(months[11].month, '2031-06', 'the month in progress is left out');
    const by = Object.fromEntries(months.map((m) => [m.month, m]));

    // 12 in June: two small reasons hide each other; one small status hides the next smallest too.
    assert.deepStrictEqual(by['2031-06'], {
        month: '2031-06', received: 12,
        by_reason: { spam: 7, harassment: null, impersonation: 0, explicit: 0, scam: null, other: 0 },
        by_status: { open: null, reviewed: null, dismissed: 0 },
    });
    // 3 in May: the total and the one reason are hidden.
    assert.deepStrictEqual(by['2031-05'], {
        month: '2031-05', received: null,
        by_reason: { spam: null, harassment: 0, impersonation: 0, explicit: 0, scam: 0, other: 0 },
        by_status: { open: null, reviewed: 0, dismissed: 0 },
    });
    // 11 in April: nothing small, all shown.
    assert.deepStrictEqual(by['2031-04'], {
        month: '2031-04', received: 11,
        by_reason: { spam: 6, harassment: 5, impersonation: 0, explicit: 0, scam: 0, other: 0 },
        by_status: { open: 6, reviewed: 5, dismissed: 0 },
    });
    assert.strictEqual(by['2030-07'].received, 0, 'an empty month is a plain 0');

    // No hidden count can be worked out by subtraction from what is shown.
    for (const m of months) {
        for (const cells of [m.by_reason, m.by_status]) {
            const hidden = Object.values(cells).filter((v) => v === null).length;
            assert.notStrictEqual(hidden === 1 && m.received !== null, true, `${m.month}: a lone hidden count beside a shown total`);
        }
    }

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
        assert.deepStrictEqual(Object.keys(body.months[0]).sort(), ['by_reason', 'by_status', 'month', 'received']);
        const text = JSON.stringify(body);
        assert.ok(!text.includes(PREFIX), 'no reporter or target subject');
        assert.ok(!text.includes(SECRET), 'no report text');
        assert.ok(!/\d{4}-\d{2}-\d{2}/.test(text), 'no day, only months');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await db.prepare(`DELETE FROM user_reports WHERE reporter_subject LIKE '${PREFIX}%'`).run();
    }
    console.log('report-transparency: off by default, finished months only, small counts hidden, no case details passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
