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
    initMainTabsOverflow();
    // Open the tab from the URL slug (or restore the last-visited location).
    routeFromUrl();
    loadReviewCount();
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
 * The Sections sheet (a phone): every tab this person may open, as a grid; a tap opens it and brings it into the strip.
 * Built from the strip itself, so an owner-only tab another admin cannot see never shows here either.
 */
function openAdminSections() {
    const dlg = document.getElementById('admin-sections');
    const grid = document.getElementById('admin-sections-grid');
    if (!dlg || !grid) return;
    grid.replaceChildren();
    document.querySelectorAll('#main-tabs .admin-tab-btn').forEach((tab) => {
        if (getComputedStyle(tab).display === 'none' || tab.hidden) return;
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'admin-sections-item' + (tab.classList.contains('active') ? ' is-active' : '');
        const ico = tab.querySelector('i');
        if (ico) item.appendChild(ico.cloneNode(true));
        const name = document.createElement('span');
        // The tab's own words (its text, not a count beside it); a count comes along as its own badge.
        name.textContent = [...tab.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
        item.appendChild(name);
        const count = tab.querySelector('.tab-count');
        if (count && !count.hidden) {
            const copy = count.cloneNode(true);
            copy.removeAttribute('id');
            item.appendChild(copy);
        }
        item.addEventListener('click', () => {
            if (typeof dlg.close === 'function') dlg.close(); else dlg.removeAttribute('open');
            tab.click();
            try { tab.scrollIntoView({ inline: 'center', block: 'nearest' }); } catch { /* an old browser */ }
        });
        grid.appendChild(item);
    });
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
}
document.addEventListener('DOMContentLoaded', () => {
    const open = document.getElementById('admin-sections-btn');
    const close = document.getElementById('admin-sections-close');
    const dlg = document.getElementById('admin-sections');
    if (open) open.addEventListener('click', openAdminSections);
    if (close && dlg) close.addEventListener('click', () => { if (typeof dlg.close === 'function') dlg.close(); else dlg.removeAttribute('open'); });
    if (dlg) dlg.addEventListener('click', (e) => { if (e.target === dlg && typeof dlg.close === 'function') dlg.close(); });
});

init();
