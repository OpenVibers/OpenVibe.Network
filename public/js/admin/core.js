/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — admin panel (/admin): state, helpers (api, esc, toast, fmtBytes), tabs and URL routing.
   Split out of admin.html. Classic scripts, global scope: they rely on
   admin/core.js's helpers (api, esc, toast, API, token) and on the
   tabLoaders map in admin/boot.js (loaded last). No ES modules.
   ═══════════════════════════════════════════════════════════════ */
/* ═══════════════════════════════════════════════════════════════
   OpenVibe — Unified Admin Panel
   ═══════════════════════════════════════════════════════════════ */

const API = window.location.origin;
let token = localStorage.getItem('ov_token');
let currentUser = null;

// ── Helpers ──────────────────────────────────────────────────
// Attribute-safe: also escapes quotes, otherwise any value containing '"' (e.g. JSON) is cut
// short inside value="..." — which is how JSON settings got rendered as '{' and saved back as '{'.
function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

/**
 * Every on/off in the panel is the network's switch (openvibe-shared ov-forms: a checkbox with role="switch"; 2026-11-13,
 * the owner: "these checkboxes … use openvibe.design"). A checkbox in a table picks rows, so it stays a checkbox;
 * data-ov-native keeps the browser's own.
 */
(function adminSwitches() {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const one = (c) => { if (c.type === 'checkbox' && !c.hasAttribute('role') && !c.closest('table, [data-ov-native]')) c.setAttribute('role', 'switch'); };
    const mark = (root) => { if (root.matches && root.matches('input[type="checkbox"]')) one(root); if (root.querySelectorAll) root.querySelectorAll('input[type="checkbox"]').forEach(one); };
    const start = () => {
        mark(document);
        new MutationObserver((list) => { for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1) mark(n); }).observe(document.body, { childList: true, subtree: true });
    };
    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start, { once: true });
})();

function timeAgo(dateStr) {
    const d = new Date(dateStr);
    const s = Math.floor((Date.now() - d.getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    if (s < 604800) return Math.floor(s / 86400) + 'd ago';
    return d.toLocaleDateString();
}

function fmtBytes(bytes) {
    if (!bytes || bytes < 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0, val = bytes;
    while (val >= 1024 && i < units.length - 1) { val /= 1024; i++; }
    return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtDuration(sec) {
    if (!sec) return '—';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h > 0 ? `${h}h ${m}m` : `${m}m ${s}s`;
}

function toast(msg, type = 'info') {
    const c = document.getElementById('toast-container');
    const t = document.createElement('div');
    t.className = `toast toast-${type}`;
    t.textContent = msg;
    c.appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(() => t.remove(), 300); }, 3500);
}

async function api(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...opts.headers };
    if (token) headers.Authorization = 'Bearer ' + token;
    const fetchOpts = { ...opts, headers, credentials: 'include' };
    if (opts.body && typeof opts.body === 'object') fetchOpts.body = JSON.stringify(opts.body);
    const res = await fetch(API + path, fetchOpts);
    const data = await res.json();
    if (!res.ok) {
        // Keep the payload: endpoints that reject with structured detail (e.g. the cookie
        // validator explaining WHICH check failed) are useless if only the message survives.
        const err = new Error(data.error || 'Request failed');
        err.body = data;
        err.status = res.status;
        throw err;
    }
    return data;
}

// Auth headers for raw fetch() calls.
function authHeaders() {
    const h = {};
    if (token) h.Authorization = 'Bearer ' + token;
    return h;
}

/**
 * Every admin table becomes a card on a phone (2026-11-14, the owner: "better design on mobile"): one card per
 * row, the main column as the card's title, the rest as "label: value" lines, and a row's checkbox as a small box
 * at the card's top-right. This helper only marks the cells — the shared pattern in css/admin.css (.admin-cards)
 * draws them — so every table in the panel reads the same way.
 *
 *   adminTableCards(el)   after a table is written into the page
 *
 * The label comes from the table's own header row, so a table that renames a column renames its card too.
 */
function adminTableCards(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const tables = [];
    if (scope.matches && scope.matches('table.admin-table')) tables.push(scope);
    scope.querySelectorAll('table.admin-table').forEach((t) => tables.push(t));
    // A tbody given on its own (the moderation log appends rows to one): its own table.
    const owner = scope.closest ? scope.closest('table.admin-table') : null;
    if (owner && !tables.includes(owner)) tables.push(owner);
    tables.forEach((table) => {
        const heads = [...table.querySelectorAll('thead th')].map((th) => (th.textContent || '').trim());
        // The main column is the card's title: the first column, or the one the table names (data-title-col).
        const titleCol = table.dataset.titleCol != null && table.dataset.titleCol !== '' ? Number(table.dataset.titleCol) : null;
        table.querySelectorAll('tbody tr').forEach((tr) => {
            const cells = [...tr.children].filter((c) => c.tagName === 'TD');
            let titled = false;
            cells.forEach((td, i) => {
                if (!td.dataset.label && heads[i]) td.dataset.label = heads[i];
                const box = td.querySelector('input[type=checkbox]');
                // A cell that holds nothing but a checkbox is the row's picker: the card puts it at its top-right.
                if (box && !td.querySelector(':scope > :not(input[type=checkbox])')) { td.classList.add('admin-cell-check'); return; }
                const isTitle = titleCol != null && !Number.isNaN(titleCol) ? i === titleCol : !titled;
                if (isTitle) { td.classList.add('admin-cell-title'); titled = true; return; }
                if (td.querySelector('button,select,a')) td.classList.add('admin-cell-actions');
            });
        });
    });
}

// ── Tab switching ────────────────────────────────────────────
let currentTab = 'dashboard';
// Tabs restricted to the network owner (API keys / money / infrastructure / core settings).
// NOTE: 'ai' is NOT here — admins may use its analytics/explorer tools; only the
// AI configuration form inside it is owner-gated (see loadAi).
// 'setup' is the owner's checklist of keys and accounts (js/admin/setup.js); its API answers 403 to anyone else too.
// The owner's alone (2026-11-13: Notifications too, "we don't want admins to be able to do this"). Email is open to
// admins as a read-only view of its delivery numbers; its settings and changes are the owner's (server/admin/routes.js).
// Activity's three views (plan §K.2) share one tab: Everything, Moderation, Account changes.
const ACTIVITY_VIEWS = new Set(['activity', 'modlog', 'audit']);
const OWNER_ONLY_TABS = new Set(['guide', 'setup', 'ai-setup', 'domains', 'payments', 'cashouts', 'storage', 'notifications', 'settings', 'grants', 'eventsops']);

function showTab(id, btn) {
    if (!tabLoaders[id]) id = 'dashboard';
    // Owner-only tabs (secrets / money / infra) — bounce non-owners to dashboard.
    if (OWNER_ONLY_TABS.has(id) && currentUser && !currentUser.is_owner) id = 'dashboard';
    currentTab = id;
    btn = btn || _tabButton(id) || (ACTIVITY_VIEWS.has(id) ? _tabButton('activity') : null);
    document.querySelectorAll('.activity-view').forEach((b) => {
        const on = b.dataset.view === id;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-pressed', String(on));
    });
    document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
    document.querySelectorAll('#main-tabs .admin-tab-btn').forEach(b => b.classList.remove('active'));
    document.getElementById('sec-' + id)?.classList.add('active');
    btn?.classList.add('active');
    centerActiveTab(true);
    // Again once the phone layout has settled: opened straight from /admin/email the strip was not laid out yet and the
    // tab stayed off screen (UI note #313, Codex 12-09: Email at x499-577 in a strip of x66-324).
    setTimeout(() => centerActiveTab(false), 350);
    setTimeout(checkMainTabsOverflow, 180);
    tabLoaders[id]?.();
    _syncAdminUrl();
}

/* ── Admin URL routing (History API + slugs + localStorage) ──────────
   /admin/<tab>[/<subtab>][?last=30d]  e.g. /admin/settings,
   /admin/analytics/openvibelive?last=12h. On load a slug wins; otherwise the
   last-visited location is restored from localStorage. */
let _applyingRoute = false;

/** Scrolls the tab strip (only the strip, never the page) so the active tab sits in its middle. */
function centerActiveTab(smooth) {
    const strip = document.getElementById('main-tabs');
    const b = strip && strip.querySelector('.admin-tab-btn.active');
    if (!strip || !b || strip.scrollWidth <= strip.clientWidth) return;
    const sr = strip.getBoundingClientRect(), br = b.getBoundingClientRect();
    strip.scrollBy({ left: (br.left + br.width / 2) - (sr.left + sr.width / 2), behavior: smooth ? 'smooth' : 'auto' });
}
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('load', () => centerActiveTab(false));

function _tabButton(id) {
    return [...document.querySelectorAll('#main-tabs .admin-tab-btn')]
        .find(b => (b.getAttribute('onclick') || '').includes(`showTab('${id}'`)) || null;
}
function _subBtn(containerId, tab) {
    return [...document.querySelectorAll(`#${containerId} button`)]
        .find(b => (b.getAttribute('onclick') || '').includes(`('${tab}'`)) || null;
}

// Analytics period ↔ URL param. Day options become "<n>d"; hour/3d pass through.
function periodToUrlParam(v) {
    if (v == null) return '';
    v = String(v);
    return /^\d+$/.test(v) ? v + 'd' : v;   // 30 -> 30d ; 12h/3d stay
}
function urlParamToPeriod(p) {
    if (!p) return null;
    p = String(p).toLowerCase().trim();
    const alias = { '1y': '365', '365d': '365', '1d': '24h', '24': '24h' };
    if (alias[p]) return alias[p];
    if (/^\d+d$/.test(p)) return p.slice(0, -1);          // 30d -> 30
    const valid = ['1h', '12h', '24h', '3d', '7', '14', '30', '90', '365'];
    if (valid.includes(p)) return p;
    if (/^\d+$/.test(p)) return p;                        // bare day count
    return null;
}

function _adminPath() {
    if (currentTab === 'ai-setup') return '/admin/ai/setup';
    if (currentTab === 'analytics') return '/admin/analytics/' + (analyticsCurrentSubTab || 'overview');
    if (currentTab && currentTab !== 'dashboard') return '/admin/' + currentTab;
    return '/admin';
}
function _syncAdminUrl(replace) {
    if (_applyingRoute) return;
    let url = _adminPath();
    if (currentTab === 'analytics') {
        const per = document.getElementById('analytics-period')?.value;
        if (per) url += '?last=' + periodToUrlParam(per);
    }
    try { history[replace ? 'replaceState' : 'pushState']({ adminTab: currentTab }, '', url); } catch { /* */ }
    try { localStorage.setItem('openvibe_admin_last_path', url); } catch { /* */ }
}

function routeFromUrl() {
    _applyingRoute = true;
    try {
        let rest = location.pathname.replace(/^\/admin\/?/, '');
        let parts = rest.split('/').filter(Boolean);
        let search = location.search;
        // A sign-in that returns to /admin#ai opens that tab (the Platform AI fresh-sign-in link), just as
        // /admin/ai does; the hash wins over the remembered last-visited tab.
        const hashTab = location.hash.replace(/^#\/?/, '').split(/[/?]/)[0];
        if (hashTab && tabLoaders[hashTab]) parts = [hashTab];
        // Bare /admin → restore last-visited location (a real slug always wins).
        if (parts.length === 0) {
            const last = localStorage.getItem('openvibe_admin_last_path');
            if (last && last !== '/admin' && last.startsWith('/admin')) {
                try { history.replaceState({}, '', last); } catch { /* */ }
                const u = new URL(last, location.origin);
                parts = u.pathname.replace(/^\/admin\/?/, '').split('/').filter(Boolean);
                search = u.search;
            }
        }
        let tab = parts[0];
        const sub = parts[1] || null;
        // /admin/ai/setup is its own page, not the AI tab: the guided setup walks one job at a time.
        if (tab === 'ai' && sub === 'setup') tab = 'ai-setup';
        if (!tab || !tabLoaders[tab]) tab = 'dashboard';
        const per = urlParamToPeriod(new URLSearchParams(search).get('last'));
        if (tab === 'analytics' && per) {
            const sel = document.getElementById('analytics-period'); if (sel) sel.value = per;
        }
        showTab(tab, _tabButton(tab));
        // Use the effective tab (showTab may bounce a non-owner off an owner's tab).
        if (currentTab === 'analytics' && sub) showAnalyticsSubTab(sub, _subBtn('analytics-sub-tabs', sub));
    } finally {
        _applyingRoute = false;
        _syncAdminUrl(true); // normalize (e.g. /admin/analytics -> /admin/analytics/overview)
    }
}

window.addEventListener('popstate', () => routeFromUrl());

function checkMainTabsOverflow() {
    const tabs = document.getElementById('main-tabs');
    if (!tabs) return;
    const left = document.getElementById('main-tabs-left');
    const right = document.getElementById('main-tabs-right');
    const hasOverflow = tabs.scrollWidth > tabs.clientWidth + 2;
    const atStart = tabs.scrollLeft <= 1;
    const atEnd = tabs.scrollLeft >= tabs.scrollWidth - tabs.clientWidth - 1;
    left?.classList.toggle('visible', hasOverflow && !atStart);
    right?.classList.toggle('visible', hasOverflow && !atEnd);
}

function scrollMainTabs(dir) {
    const tabs = document.getElementById('main-tabs');
    if (!tabs) return;
    tabs.scrollBy({ left: dir * 180, behavior: 'smooth' });
    let checks = 0;
    let lastPos = tabs.scrollLeft;
    const poll = setInterval(() => {
        checkMainTabsOverflow();
        if (tabs.scrollLeft === lastPos || ++checks > 12) clearInterval(poll);
        lastPos = tabs.scrollLeft;
    }, 60);
}

function initMainTabsOverflow() {
    const tabs = document.getElementById('main-tabs');
    if (!tabs) return;
    tabs.addEventListener('scroll', checkMainTabsOverflow, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(checkMainTabsOverflow).observe(tabs);
    }
    window.addEventListener('resize', checkMainTabsOverflow);
    setTimeout(checkMainTabsOverflow, 100);
}
