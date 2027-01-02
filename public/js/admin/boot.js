/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — admin panel (/admin): the tabLoaders map, sign-in bootstrap and init() (loaded last).
   Split out of admin.html. Classic scripts, global scope: they rely on
   admin/core.js's helpers (api, esc, toast, API, token) and on the
   tabLoaders map in admin/boot.js (loaded last). No ES modules.
   ═══════════════════════════════════════════════════════════════ */
// Network's own page list: the shared navbar's fallback (Home, My Account, Themes) is not this host's list.
const OV_PAGE_LINKS = [{"label":"Network","href":"/"},{"label":"Link","href":"https://openvibe.link/","icon":"fa-desktop","featured":true},{"label":"My Account","href":"https://openvibe.my/"},{"label":"Wallet","href":"/wallet"},{"label":"Themes","href":"/themes"}];
const tabLoaders = {
    setup: loadSetup,
    dashboard: loadDashboard,
    users: loadUsers,
    streams: loadStreams,
    lineage: () => loadLineage(),
    bans: loadBans,
    'flagged-speech': () => loadFlaggedSpeech(),
    'user-reports': () => loadUserReports(),
    'archive-requests': () => loadArchiveRemovalRequests(),
    'chat-logs': () => {}, // manual search
    moderators: loadModerators,
    settings: loadSettings,
    tts: loadTTS,
    cashouts: () => {}, // a pointer to OpenVibe.Billing's console
    payments: loadPayments,
    ai: loadAi,
    'ai-setup': loadAiSetup,
    guide: loadGuide,
    pastes: loadPastesAdmin,
    storage: loadStorage,
    notifications: () => {},
    email: loadEmail,
    audit: loadAudit,
    modlog: () => loadModLog(true),
    activity: () => loadActivity(true),
    grants: () => loadGrants(),
    themes: () => loadThemeReview(),
    'term-requests': () => loadTermRequests(),
    checklist: () => { loadOperatorChecklist(); loadBrandProfiles(); },
    eventsops: () => loadDeliveries(),
    analytics: loadAnalytics,
    domains: loadDomains,
    hosting: loadHosting,
    routes: loadRoutes,
    team: loadTeam,
};

// ═══════════════════════════════════════════════════════════════
// Initialization
// ═══════════════════════════════════════════════════════════════
function _adminLoginRedirect() {
    window.location.href = '/login?return=' + encodeURIComponent(window.location.href);
}

// Silent sliding refresh: exchange the current (possibly just-expired) token for a
// fresh one, same as index.html/my.html. Returns true if a new token was stored.
async function _adminTryRefresh() {
    try {
        const res = await fetch(API + '/api/auth/refresh', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + (token || ''), 'Content-Type': 'application/json' },
            credentials: 'include',
        });
        if (!res.ok) return false;
        const data = await res.json().catch(() => ({}));
        if (data && data.token) { token = data.token; localStorage.setItem('ov_token', data.token); return true; }
        return false;
    } catch { return false; }
}

async function _bootAdmin() {
    const data = await api('/api/auth/me');
    currentUser = data.user || data;
    if (!['admin', 'global_mod'].includes(currentUser.role)) {
        // A way back from here (UI note #196, Codex 12-09: only "Access Denied" and "Admin privileges required", no action).
        document.querySelector('.page').innerHTML = '<div class="card" style="text-align:center;padding:60px"><h3 style="color:var(--live-red-text, var(--live-red))"><i class="fa-solid fa-lock"></i> Access Denied</h3><p class="muted" style="margin-top:8px">The admin panel is for OpenVibe staff. Your account is not an admin.</p><p style="margin-top:18px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap"><a class="btn btn-primary" href="/profile">Back to your account</a><a class="btn" href="/">OpenVibe home</a></p></div>';
        return;
    }
    // Owner-only UI (Deploy tab, etc.) — hide for plain admins.
    if (!currentUser.is_owner) {
        document.querySelectorAll('.owner-only').forEach(el => { el.style.display = 'none'; });
    }
    // Init navbar
    if (window.OpenVibeNavbar) {
        OpenVibeNavbar.init({ service: 'network', token, user: currentUser, links: OV_PAGE_LINKS });
        const bellMount = OpenVibeNavbar.getBellMount();
        if (bellMount && window.OpenVibeNotifications) {
            OpenVibeNotifications.init({ mountEl: bellMount, apiBase: API, token });
        }
    }
    // A group whose every tab is the owner's (Money for another admin) goes with them.
    filterAdminNav('');
    // Open the tab from the URL slug (or restore the last-visited location).
    routeFromUrl();
    loadReviewCount();
    routesNavProbe();
}

/**
 * How many publications wait for review, on the Review queue tab (plan §K.3): reviewers see it each time they open
 * the panel. Red once the oldest has waited a week. Someone who is not editorial staff gets a 403 and no count.
 */
async function loadReviewCount() {
    const badge = document.getElementById('review-count');
    if (!badge) return;
    try {
        const r = await api('/admin/review/count');
        const n = Number(r && r.total) || 0;
        if (!n) { badge.hidden = true; return; }
        const days = Number(r.oldest_days);
        const old = Number.isFinite(days) && days >= 7;
        badge.textContent = n > 999 ? '999+' : String(n);
        // App access requests (counts.grants) are a project owner's or admin's to decide, so the label names them apart.
        const grants = Number(r.counts && r.counts.grants) || 0;
        const apps = grants > 0 ? ` (${grants === n ? (grants === 1 ? 'an app access request' : 'all app access requests') : `${grants} app access request${grants === 1 ? '' : 's'}`})` : '';
        const say = `${n} waiting for review${apps}${Number.isFinite(days) && days > 0 ? `, the oldest for ${days} day${days === 1 ? '' : 's'}` : ''}`;
        badge.title = say;
        badge.setAttribute('aria-label', say);
        badge.classList.toggle('is-old', old);
        badge.hidden = false;
    } catch { badge.hidden = true; }
}

async function init() {
    if (!token) { _adminLoginRedirect(); return; }
    if (window.OpenVibeAdminStyleReady) await window.OpenVibeAdminStyleReady;
    const reveal = () => {
        if (!window.OpenVibeAdminStyleReady) return;
        for (const el of document.querySelectorAll('#navbar-mount,body>.page,#toast-container')) el.style.removeProperty('visibility');
        document.getElementById('admin-style-skeleton').hidden = true;
        document.documentElement.dataset.adminBoot = 'ready';
    };
    try {
        await _bootAdmin();
        reveal();
    } catch (e) {
        // Invalid/expired token → try one silent refresh, then retry; if that fails,
        // send the user through the OAuth login instead of showing a dead-end error.
        if (await _adminTryRefresh()) {
            try { await _bootAdmin(); reveal(); return; } catch { /* fall through to login */ }
        }
        _adminLoginRedirect();
    }
}


/**
 * The section list (01-01): the tabs in groups, with a search. A computer shows it on the left; a phone opens the same
 * list in the Sections sheet, so there is one list and one set of addresses. A tab another admin may not open (an
 * owner's: see _adminTabAllowed) is never listed or found, and a group left with none goes with it.
 */
function filterAdminNav(query) {
    const words = String(query || '').trim().toLowerCase();
    let found = 0;
    document.querySelectorAll('#main-tabs .admin-nav-group').forEach((group) => {
        const head = (group.querySelector('.admin-nav-head')?.textContent || '').toLowerCase();
        let shown = 0;
        group.querySelectorAll('.admin-tab-btn').forEach((tab) => {
            const name = [...tab.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').toLowerCase();
            tab.hidden = !_adminTabAllowed(tab) || (!!words && !(name + ' ' + head).includes(words));
            if (!tab.hidden) shown++;
        });
        group.hidden = shown === 0;
        found += shown;
    });
    const none = document.getElementById('admin-nav-none');
    if (none) none.hidden = found > 0;
    return found;
}
/**
 * A tab this person may open. For another admin the owner's tabs are the ones showTab bounces (OWNER_ONLY_TABS), not
 * only the ones whose button carries the owner-only marker, so a button that lost it is still never listed or found.
 */
function _adminTabAllowed(tab) {
    // data-off: a tab whose part is off on this server until its own check says otherwise (Routes, js/admin/routes.js).
    if (tab.style.display === 'none' || tab.hasAttribute('data-off')) return false;
    const id = ((tab.getAttribute('onclick') || '').match(/showTab\('([^']+)'/) || [])[1];
    return !(id && OWNER_ONLY_TABS.has(id) && currentUser && !currentUser.is_owner);
}
function _adminNavFirst() {
    return [...document.querySelectorAll('#main-tabs .admin-tab-btn')].find((tab) => !tab.hidden && _adminTabAllowed(tab) && !tab.closest('[hidden]')) || null;
}
const _adminPhone = () => !!(window.matchMedia && window.matchMedia('(max-width:900px)').matches);

function openAdminSections(findFirst) {
    const dlg = document.getElementById('admin-sections');
    const grid = document.getElementById('admin-sections-grid');
    const nav = document.getElementById('admin-nav');
    if (!dlg || !grid || !nav) return;
    grid.appendChild(nav);
    if (typeof dlg.showModal === 'function') { if (!dlg.open) dlg.showModal(); } else dlg.setAttribute('open', '');
    if (findFirst) document.getElementById('admin-nav-search')?.focus();
    else nav.querySelector('.admin-tab-btn.active')?.scrollIntoView({ block: 'nearest' });
}
/** The list goes back to its place on the left (closing by Escape, the backdrop, Close or a chosen tab). */
function _adminSectionsClosed() {
    const nav = document.getElementById('admin-nav');
    const home = document.querySelector('.admin-layout');
    const search = document.getElementById('admin-nav-search');
    if (search && search.value) { search.value = ''; filterAdminNav(''); }
    if (nav && home && nav.parentElement !== home) home.insertBefore(nav, home.firstChild);
}
function closeAdminSections() {
    const dlg = document.getElementById('admin-sections');
    if (!dlg) return;
    if (typeof dlg.close === 'function' && dlg.open) dlg.close(); else { dlg.removeAttribute('open'); _adminSectionsClosed(); }
}
document.addEventListener('DOMContentLoaded', () => {
    const open = document.getElementById('admin-sections-btn');
    const close = document.getElementById('admin-sections-close');
    const dlg = document.getElementById('admin-sections');
    const search = document.getElementById('admin-nav-search');
    const tabs = document.getElementById('main-tabs');
    if (open) open.addEventListener('click', () => openAdminSections(false));
    if (close) close.addEventListener('click', closeAdminSections);
    if (dlg) {
        dlg.addEventListener('click', (e) => { if (e.target === dlg) closeAdminSections(); });
        dlg.addEventListener('close', _adminSectionsClosed);
    }
    if (search) {
        search.addEventListener('input', () => filterAdminNav(search.value));
        search.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); _adminNavFirst()?.click(); }
            else if (e.key === 'Escape' && search.value) { e.preventDefault(); e.stopPropagation(); search.value = ''; filterAdminNav(''); }
        });
    }
    // A chosen tab closes the sheet, and a search that found it is done.
    if (tabs) tabs.addEventListener('click', (e) => {
        if (!e.target.closest('.admin-tab-btn')) return;
        if (dlg && dlg.open) closeAdminSections();
        else if (search && search.value) { search.value = ''; filterAdminNav(''); }
    });
    // "/" finds a section from anywhere on the page but a field being typed in or another open dialog. Here it is the
    // section search, not the Frame's: this listener is added before the navbar's and keeps the key; Ctrl+K still opens
    // the OpenVibe search.
    document.addEventListener('keydown', (e) => {
        if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
        const t = e.target;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        if (document.querySelector('dialog[open]:not(#admin-sections)')) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (_adminPhone()) openAdminSections(true); else search?.focus();
    });
});

init();
