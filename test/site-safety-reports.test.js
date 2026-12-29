'use strict';
// Plan 110: a safety report about an OpenVibe site (the footer's "Report a problem", sent on by OpenVibe.Help) goes
// into the same staff queue as a report about a person, and the public transparency counts count it too. Off by
// default: with the switch off a site report files nothing.
//   ov test test/site-safety-reports.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const reports = require('../server/identity/user-reports');
const t = require('../server/identity/report-transparency');

(async () => {
    const db = getDb();

    assert.strictEqual(reports.siteReportsEnabled({}), false, 'off when unset');
    assert.strictEqual(reports.siteReportsEnabled({ NETWORK_SITE_SAFETY_REPORTS: '0' }), false, 'off when 0');
    assert.strictEqual(reports.siteReportsEnabled({ NETWORK_SITE_SAFETY_REPORTS: 'on' }), true, 'on when on');
    assert.match(fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8'), /^# NETWORK_SITE_SAFETY_REPORTS=1$/m, 'the switch is documented, commented out');

    const people = [];
    for (let i = 0; i < 3; i++) {
        const subject = `usr_${ids.ulid()}`;
        const username = `S110p${i}${Date.now().toString(36)}`;
        await db.prepare("INSERT INTO users (username, password_hash, display_name, subject_id, role) VALUES (?, 'x', ?, ?, 'user')").run(username, username, subject);
        const row = await db.prepare('SELECT * FROM users WHERE subject_id = ?').get(subject);
        people.push({ id: row.id, username, subject_id: subject, is_anon: false, role: 'user' });
    }
    const [ana, ben, cy] = people;

    let me = ana;
    const asMe = (req, res, next) => { req.user = me; next(); };
    const mount = (siteReports) => {
        const app = express();
        app.locals.db = db;
        app.use('/api/v1/me/reports', reports.userRouter(asMe, { siteReports }));
        app.use('/api/v1/staff/user-reports', asMe, reports.staffRouter());
        return new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    };
    const off = await mount(false);
    const on = await mount(true);
    const url = (s, p) => `http://127.0.0.1:${s.address().port}${p}`;
    const post = (s, body) => fetch(url(s, '/api/v1/me/reports'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const intake = async (month) => (await db.prepare('SELECT reason, n FROM user_report_intake WHERE month = ?').all(month))
        .reduce((o, r) => ({ ...o, [r.reason]: Number(r.n) }), {});
    const TICKET = `tkt_${ids.ulid()}`;
    const report = { site: 'openvibe.live', reason: 'explicit', detail: 'a stream shows something it must not', page_url: 'https://openvibe.live/watch/7', help_ticket: TICKET };

    try {
        // Off: nothing is filed for a site.
        const refused = await post(off, report);
        assert.notStrictEqual(refused.status, 201, 'a site report is not filed while the switch is off');
        assert.strictEqual((await db.prepare('SELECT count(*) AS n FROM user_reports WHERE reporter_subject = ?').get(ana.subject_id)).n * 1, 0);

        // On: it is filed into the same table as person reports, and counted.
        const month = new Date().toISOString().slice(0, 7);
        const before = await intake(month);
        const res = await post(on, report);
        assert.strictEqual(res.status, 201, 'a site report is filed');
        const filed = (await res.json()).report;
        assert.strictEqual(filed.kind, 'site');
        assert.strictEqual(filed.site, 'openvibe.live');
        assert.strictEqual(filed.target, null, 'it names no person');
        assert.strictEqual(filed.page_url, 'https://openvibe.live/watch/7');
        assert.strictEqual(filed.help_ticket, TICKET);
        const after = await intake(month);
        assert.strictEqual((after.explicit || 0) - (before.explicit || 0), 1, 'the public counts count it under its reason');

        // Filing again while it is open returns the open one and counts nothing more.
        const again = await post(on, { ...report, site: 'OpenVibe.Live', detail: 'still there' });
        assert.strictEqual(again.status, 200, 'one open report per person and site');
        assert.strictEqual((await again.json()).report.id, filed.id);
        assert.deepStrictEqual(await intake(month), after, 'a repeat is not counted again');

        // Only OpenVibe's own sites, an http(s) page and a Help ticket id.
        for (const [bad, code] of [
            [{ site: 'example.com' }, 'user_reports.site'],
            [{ site: 'someone.openvibe.host' }, 'user_reports.site'],
            [{ site: 'openvibe.chat', page_url: 'javascript:alert(1)' }, 'user_reports.page_url'],
            [{ site: 'openvibe.chat', help_ticket: 'tkt_nope' }, 'user_reports.help_ticket'],
            [{ site: 'openvibe.chat', reason: 'bogus' }, 'user_reports.reason'],
            // Not text, or text PostgreSQL cannot hold: refused as a bad request, not a 500 from String() or the insert.
            [{ site: { toString: 1 } }, 'user_reports.site'],
            [{ site: 'openvibe.chat', page_url: 'https://openvibe.chat/a\u0000b' }, 'user_reports.page_url'],
            [{ site: 'openvibe.chat', page_url: { toString: 1 } }, 'user_reports.page_url'],
            [{ site: 'openvibe.chat', help_ticket: { toString: 1 } }, 'user_reports.help_ticket'],
            [{ site: 'openvibe.chat', reason: { toString: 1 } }, 'user_reports.reason'],
            [{ site: 'openvibe.chat', detail: { toString: 1 } }, 'user_reports.detail'],
        ]) {
            const r = await post(on, { reason: 'other', ...bad });
            assert.strictEqual(r.status, 400, JSON.stringify(bad));
            assert.strictEqual((await r.json()).code, code, JSON.stringify(bad));
        }

        // A site is one of OpenVibe's own sites exactly: a made-up subdomain of an owned zone is no site, so one person
        // cannot open report after report (each one counted in public) by changing the prefix.
        const beforeMadeUp = await intake(month);
        for (const madeUp of ['zz1.openvibe.live', 'zz2.openvibe.live', 'a.b.openvibe.network', 'x.openre.stream']) {
            const r = await post(on, { site: madeUp, reason: 'explicit' });
            assert.strictEqual(r.status, 400, `${madeUp} is not an OpenVibe site`);
            assert.strictEqual((await r.json()).code, 'user_reports.site', madeUp);
        }
        assert.deepStrictEqual(await intake(month), beforeMadeUp, 'made-up sites add nothing to the public counts');
        // A NUL in the text is dropped, so the report is filed instead of failing the insert.
        const nul = await post(on, { site: 'openvibe.games', reason: 'other', detail: 'a\u0000b' });
        assert.strictEqual(nul.status, 201, 'a NUL in the detail does not fail the filing');
        assert.strictEqual((await nul.json()).report.detail, 'ab');
        const listed = await post(on, { site: 'ingest.openvibe.live', reason: 'other' });
        assert.strictEqual(listed.status, 201, "a host a service's manifest lists is a site");

        // A person report still works beside it, through the same route, with the same text checks.
        const badPerson = await post(on, { target: cy.username, reason: 'spam', detail: { toString: 1 } });
        assert.strictEqual(badPerson.status, 400, 'a person report with a detail that is not text is a bad request');
        assert.strictEqual((await badPerson.json()).code, 'user_reports.detail');
        const person = await post(on, { target: cy.username, reason: 'spam' });
        assert.strictEqual(person.status, 201);
        assert.strictEqual((await person.json()).report.kind, 'person');

        // Staff read one queue holding both; kind narrows it. Nobody else reads it.
        me = ben;
        assert.strictEqual((await fetch(url(on, '/api/v1/staff/user-reports'))).status, 403, 'non-staff cannot read the queue');
        me = { ...ben, role: 'global_mod' };
        const queue = (await (await fetch(url(on, '/api/v1/staff/user-reports?limit=200'))).json()).reports;
        assert.ok(queue.some((r) => r.id === filed.id && r.kind === 'site'), 'the site report is in the queue');
        assert.ok(queue.some((r) => r.target === cy.subject_id && r.kind === 'person'), 'beside the person report');
        const sites = (await (await fetch(url(on, '/api/v1/staff/user-reports?kind=site&limit=200'))).json()).reports;
        assert.ok(sites.length && sites.every((r) => r.kind === 'site'), 'kind=site keeps site reports only');
        const persons = (await (await fetch(url(on, '/api/v1/staff/user-reports?kind=person&limit=200'))).json()).reports;
        assert.ok(persons.every((r) => r.kind === 'person') && !persons.some((r) => r.id === filed.id), 'kind=person leaves them out');
        assert.strictEqual((await fetch(url(on, '/api/v1/staff/user-reports?kind=bogus'))).status, 400);

        // The published month counts it; no site, page, ticket or text is in the answer.
        const [y, m] = month.split('-').map(Number);
        const published = (await t.monthlyCounts(db, { now: new Date(Date.UTC(y, m, 3)) })).find((x) => x.month === month);
        const text = JSON.stringify(published);
        for (const secret of ['openvibe.live', 'watch/7', TICKET, 'must not']) assert.ok(!text.includes(secret), `${secret} is not published`);

        // A row names a person or a site, never both, never neither.
        await assert.rejects(db.prepare("INSERT INTO user_reports (reporter_subject, target_subject, site, reason) VALUES (?, ?, 'openvibe.live', 'spam')").run(ana.subject_id, cy.subject_id));
        await assert.rejects(db.prepare("INSERT INTO user_reports (reporter_subject, reason) VALUES (?, 'spam')").run(ben.subject_id));
    } finally {
        off.close();
        on.close();
        await db.prepare('DELETE FROM user_reports WHERE reporter_subject IN (?, ?, ?)').run(ana.subject_id, ben.subject_id, cy.subject_id);
    }
    console.log('site-safety-reports: off by default; site reports share the queue and the counts; checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
