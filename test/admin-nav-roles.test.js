'use strict';
// The section search by role (review of #1976): the owner's tabs are the ones core.js names in OWNER_ONLY_TABS, so
// another admin's search never offers one, even a tab whose button lost its owner-only marker; and a tab showTab bounces
// to the Dashboard is never named on the phone's Sections button. Runs the real nav markup of admin.html and the real
// showTab/filterAdminNav/_adminNavFirst in a synthetic DOM: no account, no API, no browser.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const html = read('public/admin.html');
const core = read('public/js/admin/core.js');
const boot = read('public/js/admin/boot.js');
const between = (src, a, b) => {
    const i = src.indexOf(a), j = src.indexOf(b, i);
    assert.ok(i >= 0 && j > i, 'found ' + a);
    return src.slice(i, j);
};
const head = between(html, '<div class="page-title">', '</dialog>') + '</dialog>';
const nav = between(html, '<nav class="admin-nav" id="admin-nav"', '</nav>') + '</nav>';
const ids = [...nav.matchAll(/showTab\('([^']+)'/g)].map((m) => m[1]);
// The owner-only marker, as _bootAdmin applies it, then the list as the page builds it.
const bootHide = between(boot, "    if (!currentUser.is_owner) {\n        document.querySelectorAll('.owner-only')", '    // Init navbar');

function page(isOwner) {
    const { document, window } = parseHTML(`<!doctype html><html><body><div class="page">${head}<div class="admin-layout">${nav}<main class="admin-main">${ids.map((id) => `<div class="section" id="sec-${id}"></div>`).join('')}</main></div></div></body></html>`);
    const opened = [];
    const tabLoaders = Object.fromEntries(ids.map((id) => [id, () => opened.push(id)]));
    const ctx = { document, window, console, tabLoaders, setTimeout: () => 0, currentUser: { role: 'admin', is_owner: isOwner } };
    vm.createContext(ctx);
    vm.runInContext(`let currentUser = this.currentUser;
        ${between(core, '// ── Tab switching', '/* ── Admin URL routing')}
        function _syncAdminUrl() {}
        function centerActiveTab() {}
        ${between(core, 'function _tabButton', 'function _subBtn')}
        ${between(boot, 'function filterAdminNav', 'const _adminPhone')}
        ${bootHide}
        filterAdminNav('');
        this.showTab = showTab; this.filterAdminNav = filterAdminNav; this._adminNavFirst = _adminNavFirst; this.current = () => currentTab;`, ctx);
    const label = (b) => [...b.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
    const shown = () => [...document.querySelectorAll('#main-tabs .admin-tab-btn')]
        .filter((b) => !b.hidden && b.style.display !== 'none' && !b.closest('[hidden]')).map(label);
    // Typing a word, then Enter: the search's own keydown handler clicks _adminNavFirst(); its onclick is showTab.
    const enter = (words) => {
        ctx.filterAdminNav(words);
        const first = ctx._adminNavFirst();
        if (first) ctx.showTab(first.getAttribute('onclick').match(/showTab\('([^']+)'/)[1], first);
        return first ? label(first) : null;
    };
    const state = () => ({
        tab: ctx.current(),
        active: [...document.querySelectorAll('#main-tabs .admin-tab-btn.active')].map(label),
        say: document.getElementById('admin-sections-current').textContent,
        aria: document.getElementById('admin-sections-btn').getAttribute('aria-label'),
        open: [...document.querySelectorAll('.section.active')].map((s) => s.id),
    });
    return { ctx, document, shown, enter, state, opened };
}

// ── notifications-by-role ──
{
    const o = page(true);
    assert.deepStrictEqual((o.ctx.filterAdminNav('notifications'), o.shown()), ['Notifications'], 'the owner finds Notifications');
    assert.strictEqual(o.enter('notifications'), 'Notifications');
    assert.deepStrictEqual(o.state(), { tab: 'notifications', active: ['Notifications'], say: 'Notifications', aria: 'Sections: Notifications', open: ['sec-notifications'] });
    assert.strictEqual(o.enter('ban'), 'Bans', 'the owner: "ban" opens Bans');
    assert.strictEqual(o.state().say, 'Bans');
}
{
    const a = page(false);
    const all = (a.ctx.filterAdminNav(''), a.shown());
    assert.ok(!all.includes('Notifications'), 'another admin is not shown Notifications: ' + all);
    assert.deepStrictEqual((a.ctx.filterAdminNav('notifications'), a.shown()), [], 'another admin\'s search never finds Notifications');
    assert.strictEqual(a.document.getElementById('admin-nav-none').hidden, false, 'it says nothing has that name');
    assert.strictEqual(a.enter('notifications'), null, 'Enter opens nothing');
    assert.deepStrictEqual(a.opened, [], 'and loads nothing');
    assert.strictEqual(a.enter('ban'), 'Bans', 'another admin: "ban" opens Bans');
    assert.deepStrictEqual(a.state(), { tab: 'bans', active: ['Bans'], say: 'Bans', aria: 'Sections: Bans', open: ['sec-bans'] });
}

// ── every owner tab, for another admin: never offered, and a direct showTab lands on a Dashboard named Dashboard ──
const OWNER = [...vm.runInNewContext(between(core, 'const OWNER_ONLY_TABS', '\n') + '; OWNER_ONLY_TABS')];
for (const id of OWNER.filter((x) => ids.includes(x))) {
    const a = page(false);
    const btn = a.document.querySelector(`#main-tabs .admin-tab-btn[onclick^="showTab('${id}'"]`);
    assert.ok(btn.hidden || btn.style.display === 'none', id + ' is not in another admin\'s list');
    a.ctx.showTab(id, btn);
    assert.deepStrictEqual(a.state(), { tab: 'dashboard', active: ['Dashboard'], say: 'Dashboard', aria: 'Sections: Dashboard', open: ['sec-dashboard'] }, id + ' bounces to a Dashboard named Dashboard');
    assert.deepStrictEqual(a.opened, ['dashboard'], id + ' loads only the Dashboard');
}

// ── a button that lost its marker is still the owner's: the list follows OWNER_ONLY_TABS, not only the class ──
{
    const a = page(false);
    const btn = a.document.querySelector('#main-tabs .admin-tab-btn[onclick^="showTab(\'payments\'"]');
    btn.classList.remove('owner-only');
    btn.style.removeProperty('display');
    a.ctx.filterAdminNav('payments');
    assert.deepStrictEqual(a.shown(), [], 'an unmarked owner tab is still never found');
    a.ctx.filterAdminNav('');
    assert.ok(!a.shown().includes('Payments'), 'nor listed');
}
console.log('admin-nav-roles: Notifications is the owner\'s alone in the search, and a bounced tab never names the button');
