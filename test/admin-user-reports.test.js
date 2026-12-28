'use strict';
// Plan 110: the staff queue of person reports as a page for moderators. The admin panel's "User reports" tab reads
// GET /api/v1/staff/user-reports and names people through /names, which only names people who are in reports. A
// failed read is never shown as an empty queue, a failed name lookup never as a gone account, and a late answer for
// a filter left behind never paints over the newer one. The person card's staff link opens this tab.
//   ov test test/admin-user-reports.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const T1 = 'usr_01JAB2C3D4E5F6G7H8J9K0XRT1';
const R1 = 'usr_01JAB2C3D4E5F6G7H8J9K0XRR1';
const GONE = 'usr_01JAB2C3D4E5F6G7H8J9K0XRG1';
const OUT = 'usr_01JAB2C3D4E5F6G7H8J9K0XRZ1';

async function page() {
    const html = read('public/admin.html');
    assert.ok(html.includes(`onclick="showTab('user-reports',this)"`), 'a User reports tab');
    assert.ok(html.includes('id="sec-user-reports"') && html.includes('id="user-reports-content"') && html.includes('id="user-reports-filter"'));
    assert.ok(/'user-reports': \(\) => loadUserReports\(\)/.test(read('public/js/admin/boot.js')), 'the tab has its loader');
    assert.ok(/\.ur-filter button\{min-height:44px\}/.test(read('public/css/admin.css')), 'the filter tabs are touch targets');

    const els = { 'user-reports-content': { innerHTML: '' }, 'user-reports-filter': { innerHTML: '' } };
    const calls = [];
    let answer = null;
    const ctx = {
        document: { getElementById: (id) => els[id] || null },
        window: {},
        location: { hash: '' },
        console,
        URLSearchParams,
        encodeURIComponent,
        esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
        timeAgo: () => '2h ago',
        toast: () => {},
        api: async (p, opts) => { calls.push(p); return answer(p, opts); },
    };
    vm.createContext(ctx);
    vm.runInContext(read('public/js/admin/moderation.js'), ctx);
    const out = () => els['user-reports-content'].innerHTML;
    const queue = (reports, names) => async (p) => {
        if (p.startsWith('/api/v1/staff/user-reports/names?')) { if (names instanceof Error) throw names; return { names }; }
        return { reports };
    };

    answer = queue([
        { id: 2, reporter: R1, target: T1, reason: 'harassment', detail: 'said <b>bad</b> things', status: 'open', created_at: '2026-12-23T08:00:00.000Z' },
        { id: 1, reporter: R1, target: GONE, reason: 'scam', detail: '', status: 'open', created_at: '2026-12-23T07:00:00.000Z' },
    ], { [T1]: 'tara<x>', [R1]: 'rob' });
    await ctx.loadUserReports();
    assert.strictEqual(calls[0], '/api/v1/staff/user-reports?status=open&limit=100', 'the open queue');
    assert.strictEqual(calls[1], `/api/v1/staff/user-reports/names?subjects=${T1},${R1},${GONE}`, 'one lookup for every person shown');
    assert.ok(out().includes('href="https://openvibe.network/@tara%3Cx%3E"') && out().includes('@tara&lt;x&gt;') && !out().includes('tara<x>'), 'the reported person, escaped');
    assert.ok(out().includes('Harassment') && out().includes('Scam'), 'the reason in plain words');
    assert.ok(out().includes('said &lt;b&gt;bad&lt;/b&gt; things'), 'the words, escaped');
    assert.ok(out().includes('No words added.'), 'a report without words says so');
    assert.ok(out().includes('Reported 2h ago by <a class="ban-who" href="https://openvibe.network/@rob"'), 'who reported and when');
    assert.ok(out().includes('An account that is gone') && !out().includes(GONE + '</span>'), 'a deleted account is gone, not an id');
    assert.ok(out().includes(`loadUserReports(null,{target:'${T1}'})`), 'all reports about one person');
    assert.ok(els['user-reports-filter'].innerHTML.includes('aria-selected="true" class="active" onclick="loadUserReports(\'open\')">Open'), 'the open filter is on');

    // A site safety report (main's plan 110 site reports share this queue): the site, its page as text (never a link),
    // the Help conversation, and no "All about this person" button.
    calls.length = 0;
    answer = queue([
        { id: 5, kind: 'site', reporter: R1, target: null, site: 'openvibe.live', page_url: 'https://openvibe.live/watch?x=<i>1</i>', help_ticket: 'tkt_01JAB2C3D4E5F6G7H8J9K0XRK1', reason: 'explicit', detail: 'on the front page', status: 'open', created_at: '2026-12-23T09:00:00.000Z' },
    ], { [R1]: 'rob' });
    await ctx.loadUserReports();
    assert.strictEqual(calls[1], `/api/v1/staff/user-reports/names?subjects=${R1}`, 'a site is never looked up as a person');
    assert.ok(out().includes('<span class="ban-who">openvibe.live</span>') && out().includes('Sexual content'), 'the site and the reason');
    assert.ok(out().includes('Page: <code>https://openvibe.live/watch?x=&lt;i&gt;1&lt;/i&gt;</code>') && !out().includes('href="https://openvibe.live/watch'), 'the page as escaped text, not a link');
    assert.ok(out().includes('Help conversation: <code>tkt_01JAB2C3D4E5F6G7H8J9K0XRK1</code>'), 'the Help conversation staff answer in');
    assert.ok(!out().includes('All about this person') && !out().includes('An account that is gone'), 'a site is not a person, nor a gone one');

    // A failed name lookup shows the ids and says so; nobody is called gone.
    answer = queue([{ id: 2, reporter: R1, target: T1, reason: 'spam', detail: '', status: 'open', created_at: '2026-12-23T08:00:00.000Z' }], new Error('down'));
    await ctx.loadUserReports();
    assert.ok(out().includes('Names did not load') && out().includes(T1) && !out().includes('An account that is gone'), 'ids, not "gone"');

    // A failed queue read is not an empty queue.
    answer = async () => { throw Object.assign(new Error('boom'), { status: 500 }); };
    await ctx.loadUserReports();
    assert.ok(out().includes('could not be read') && !out().includes('Nothing is waiting'), 'an error is never "nothing waiting"');
    answer = async () => { throw Object.assign(new Error('forbidden'), { status: 403 }); };
    await ctx.loadUserReports();
    assert.ok(out().includes('Only staff who can read the moderation log'), '403 says who may');
    answer = queue([], {});
    await ctx.loadUserReports();
    assert.ok(out().includes('Nothing is waiting'), 'a real empty queue says so');

    // A late answer for the filter left behind does not paint over the newer one.
    let release;
    const slow = new Promise((r) => { release = r; });
    answer = async (p) => {
        if (p.includes('status=open')) { await slow; return { reports: [{ id: 9, reporter: R1, target: T1, reason: 'spam', detail: 'LATE', status: 'open', created_at: '2026-12-23T08:00:00.000Z' }] }; }
        if (p.includes('/names?')) return { names: {} };
        return { reports: [{ id: 3, reporter: R1, target: T1, reason: 'other', detail: 'DISMISSED ONE', status: 'dismissed', created_at: '2026-12-23T06:00:00.000Z' }] };
    };
    const first = ctx.loadUserReports('open');
    await ctx.loadUserReports('dismissed');
    release();
    await first;
    assert.ok(out().includes('DISMISSED ONE') && !out().includes('LATE'), 'the newer filter stays on the page');
    // The same when the late answer is an empty queue (no names to look up).
    let release2;
    const slow2 = new Promise((r) => { release2 = r; });
    const before = answer;
    answer = async (p, opts) => { if (p.includes('status=open')) { await slow2; return { reports: [] }; } return before(p, opts); };
    const late = ctx.loadUserReports('open');
    await ctx.loadUserReports('dismissed');
    release2();
    await late;
    assert.ok(out().includes('DISMISSED ONE') && !out().includes('Nothing is waiting'), 'a late empty answer does not empty the page');

    // The person card's link: /admin#user-reports?target=usr_… opens that person's reports, and Show everyone clears it.
    ctx.location.hash = `#user-reports?target=${T1}`;
    answer = queue([], { [T1]: 'tara' });
    calls.length = 0;
    await ctx.loadUserReports('open');
    assert.strictEqual(calls[0], `/api/v1/staff/user-reports?status=open&limit=100&target=${T1}`, 'filtered to the person');
    assert.ok(out().includes('Reports about <a class="ban-who" href="https://openvibe.network/@tara"') && out().includes('Show everyone'));
    await ctx.loadUserReports(null, { target: null });
    assert.strictEqual(calls.at(-1), '/api/v1/staff/user-reports?status=open&limit=100', 'Show everyone drops the filter');
    ctx.location.hash = '#user-reports?target=nope';
    await ctx.loadUserReports(null, { target: "x'),alert(1)//" });
    assert.ok(!calls.at(-1).includes('target='), 'only a usr_ subject filters');
}

async function names() {
    const { getDb } = require('../server/db/database');
    const { staffRouter } = require('../server/identity/user-reports');
    const db = getDb();
    for (const s of [T1, R1, GONE, OUT]) {
        await db.prepare('DELETE FROM user_reports WHERE reporter_subject = ? OR target_subject = ?').run(s, s);
        await db.prepare('DELETE FROM users WHERE subject_id = ?').run(s);
    }
    await db.prepare(`INSERT INTO users(username,password_hash,display_name,subject_id,role) VALUES
        ('UrTara','x','UrTara',?,'user'),('UrRob','x','UrRob',?,'user'),('UrGone','x','UrGone',?,'user'),('UrOut','x','UrOut',?,'user')`).run(T1, R1, GONE, OUT);
    await db.prepare(`INSERT INTO user_reports (reporter_subject, target_subject, reason) VALUES (?, ?, 'spam'), (?, ?, 'scam')`).run(R1, T1, R1, GONE);
    await require('../server/identity/usernames').retire(db, await db.prepare('SELECT id FROM users WHERE subject_id = ?').get(GONE), Date.now());
    await db.prepare('UPDATE users SET deleted_at = ? WHERE subject_id = ?').run(new Date().toISOString(), GONE);

    const who = { user: null };
    const app = express();
    app.locals.db = db;
    app.use('/q', (req, res, next) => { req.user = who.user; next(); }, staffRouter());
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/q`;
    try {
        const ask = (qs) => fetch(`${base}/names?subjects=${qs}`);
        who.user = { id: 1, username: 'UrRob', subject_id: R1, role: 'user' };
        assert.strictEqual((await ask(T1)).status, 403, 'a person without the moderation log is refused');
        assert.strictEqual((await fetch(base)).status, 403, 'and the queue too (one check for both)');
        who.user = { id: 1, username: 'UrMod', subject_id: OUT, role: 'global_mod' };
        const r = await ask([T1, R1, GONE, OUT].join(','));
        assert.strictEqual(r.status, 200);
        assert.match(r.headers.get('cache-control') || '', /private/);
        assert.deepStrictEqual((await r.json()).names, { [T1]: 'UrTara', [R1]: 'UrRob' }, 'only living people who are in reports');
        assert.strictEqual((await ask('UrTara')).status, 400, 'a username is not a subject');
        assert.strictEqual((await ask(Array.from({ length: 201 }, (_, i) => `usr_01JAB2C3D4E5F6G7H8J9K${String(i).padStart(5, '0')}`).join(','))).status, 400, 'at most 200');
        assert.deepStrictEqual((await (await ask('')).json()).names, {}, 'nothing asked, nothing named');
        assert.strictEqual((await fetch(base)).status, 200, 'the queue still reads');

        // The card's staff link for a living person nobody has reported: /names rightly does not name them (they are in
        // no report), and the page must not call them gone; it shows their account id.
        const els = { 'user-reports-content': { innerHTML: '' }, 'user-reports-filter': { innerHTML: '' } };
        const ctx = {
            document: { getElementById: (id) => els[id] || null }, window: {}, location: { hash: `#user-reports?target=${OUT}` },
            console, URLSearchParams, encodeURIComponent, timeAgo: () => 'now', toast: () => {},
            esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
            api: async (p) => {
                const res = await fetch(base + p.replace('/api/v1/staff/user-reports', ''));
                if (!res.ok) throw Object.assign(new Error('failed'), { status: res.status });
                return res.json();
            },
        };
        vm.createContext(ctx);
        vm.runInContext(read('public/js/admin/moderation.js'), ctx);
        await ctx.loadUserReports();
        const shown = els['user-reports-content'].innerHTML;
        assert.ok(shown.includes(`Reports about <span class="ban-who">${OUT}</span>`), 'the person asked about shows their id');
        assert.ok(!shown.includes('An account that is gone') && shown.includes('Nothing is waiting'), 'a person never reported is not gone');
        // A deleted person who is in reports is still gone.
        ctx.location.hash = `#user-reports?target=${GONE}`;
        await ctx.loadUserReports();
        assert.ok(els['user-reports-content'].innerHTML.includes('Reports about <span class="ban-who muted">An account that is gone</span>'), 'gone when reports prove it');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

(async () => {
    await page();
    await names();
    console.log('admin-user-reports: the tab reads the queue, names people in reports only, and never reads an error as empty');
})().catch((e) => { console.error(e); process.exit(1); });
