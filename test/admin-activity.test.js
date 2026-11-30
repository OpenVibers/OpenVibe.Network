'use strict';
// Activity (plan §K.2): Network's account changes and every service's moderation as one list, newest first, with the
// two logs as its other views. Runs moderation.js in a DOM against two fake logs: the merge keeps time order across
// pages, the audit's zone-less times are UTC, sign-ins stay out, and a log that fails leaves the other shown.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const html = read('public/admin.html');
const src = read('public/js/admin/moderation.js');

// One tab, three views.
assert.match(html, /<button class="admin-tab-btn" onclick="showTab\('activity',this\)"><i class="fa-solid fa-clock-rotate-left"><\/i> Activity<\/button>/);
assert.ok(!/showTab\('audit',this\)|showTab\('modlog',this\)/.test(html), 'the two old tab buttons are gone');
assert.strictEqual((html.match(/class="activity-views"/g) || []).length, 3, 'each view carries the chips');
assert.match(read('public/js/admin/boot.js'), /activity: \(\) => loadActivity\(true\),/);
assert.match(read('public/js/admin/core.js'), /btn = btn \|\| _tabButton\(id\) \|\| \(ACTIVITY_VIEWS\.has\(id\) \? _tabButton\('activity'\) : null\);/);

// Two logs, newest first, 50 to a page. Audit times are "YYYY-MM-DD HH:MM:SS" UTC; moderation times ISO.
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const pad = (n) => String(n).padStart(2, '0');
const sqlTime = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; };
const AUDIT = Array.from({ length: 70 }, (_, i) => ({ action: 'setting_update', username: 'alex', details: JSON.stringify({ key: `k${i}` }), created_at: sqlTime(T0 - (2 * i) * 60e3) }));
const MOD = Array.from({ length: 60 }, (_, i) => ({ id: 1000 - i, service: 'live', action: 'site_ban', actor_name: 'alex', target_name: `p${i}`, occurred_at: new Date(T0 - (2 * i + 1) * 60e3).toISOString() }));

function harness({ modFails = false } = {}) {
    const { document, window } = parseHTML(`<!doctype html><html><body>
        <ol id="activity-list"></ol><p id="activity-state"></p><div id="activity-more"></div></body></html>`);
    const calls = [];
    const api = async (url) => {
        calls.push(url);
        const u = new URL(url, 'https://openvibe.network');
        if (u.pathname === '/api/admin/audit') {
            assert.strictEqual(u.searchParams.get('signins'), '0', 'sign-ins stay out of Everything');
            const off = Number(u.searchParams.get('offset'));
            return { entries: AUDIT.slice(off, off + 50) };
        }
        if (u.pathname === '/api/v1/staff/moderation-audit') {
            if (modFails) throw new Error('403');
            const before = Number(u.searchParams.get('before') || Infinity);
            const rows = MOD.filter((r) => r.id < before).slice(0, 50);
            return { items: rows, next: rows.length === 50 ? rows[rows.length - 1].id : null };
        }
        throw new Error('unexpected ' + url);
    };
    const ctx = { document, window, api, console, URLSearchParams, currentTab: 'activity', currentUser: { is_owner: true },
        timeAgo: () => 'a while ago', esc: (s) => String(s), adminTableCards: () => {}, IntersectionObserver: undefined };
    vm.createContext(ctx);
    vm.runInContext(src + '\nthis.loadActivity = loadActivity; this.actTime = actTime;', ctx);
    return { ctx, document, calls };
}

(async () => {
    const { ctx, document } = harness();
    assert.strictEqual(ctx.actTime('2026-11-30 02:37:34'), Date.UTC(2026, 10, 30, 2, 37, 34), 'an audit time is UTC');
    assert.strictEqual(ctx.actTime('2026-11-24T22:20:53.509Z'), Date.parse('2026-11-24T22:20:53.509Z'));
    assert.strictEqual(ctx.actTime('nonsense'), 0);

    await ctx.loadActivity(true);
    let rows = [...document.querySelectorAll('.activity-row')];
    assert.strictEqual(rows.length, 40, 'forty to begin');
    const times = () => [...document.querySelectorAll('.activity-row time')].map((t) => Date.parse(t.getAttribute('datetime')));
    const sorted = (a) => a.every((t, i) => i === 0 || a[i - 1] >= t);
    assert.ok(sorted(times()), 'newest first');
    assert.strictEqual(rows[0].querySelector('.activity-from').textContent, 'Network');
    assert.strictEqual(rows[1].querySelector('.activity-from').textContent, 'live');
    assert.strictEqual(rows[1].querySelector('.activity-what').textContent, 'alex site ban @p0', 'the badge names the service, the sentence does not repeat it');

    // Keep going to the end: every entry once, still in order across both logs' pages.
    for (let i = 0; i < 6; i += 1) await ctx.loadActivity(false);
    rows = [...document.querySelectorAll('.activity-row')];
    assert.strictEqual(rows.length, AUDIT.length + MOD.length, 'every entry, once');
    assert.ok(sorted(times()), 'still newest first after the pages joined');
    assert.strictEqual(document.getElementById('activity-state').textContent, "That's everything.");
    assert.strictEqual(document.getElementById('activity-more').hidden, true);

    // The moderation log refused: account changes still show, and the page says what is missing.
    const failing = harness({ modFails: true });
    await failing.ctx.loadActivity(true);
    assert.strictEqual(failing.document.querySelectorAll('.activity-row').length, 40);
    assert.strictEqual(failing.document.getElementById('activity-state').textContent, 'Could not load the moderation log; the rest is shown.');
    console.log('activity: one list by time from both logs, sign-ins out, a failing log named');
})().catch((e) => { console.error(e); process.exit(1); });
