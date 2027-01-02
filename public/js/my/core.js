/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): accounts and tokens, fetch helpers, section routing and anonymous mode.
   Split out of my.html. Classic scripts, global scope: they rely on
   my/core.js's helpers (apiFetch, getAuthToken, showSection, API) and on
   my/boot.js (loaded last), which starts the page. No ES modules.
   ═══════════════════════════════════════════════════════════════ */
// The account hub has its own origin (openvibe.my) since 2026-11-07: its session is host-only there, while
// every /my API call stays on Network and carries the person's Bearer token. Cookies are never sent to
// openvibe.network, so credentials are omitted on the cross-origin calls (server/index.js CORS allows the origin).
const MY_HOST = window.location.hostname === 'openvibe.my' || window.location.hostname === 'www.openvibe.my';
const API = MY_HOST ? 'https://openvibe.network' : window.location.origin;
const API_CREDENTIALS = MY_HOST ? 'omit' : 'include';
let currentUser = null;
// The signed-in account the page's header shows, set by loadUser: { active, token, userId }. A card that saves account
// choices belongs to this account, not to whichever account another tab made active before the card first loaded.
let myPageAccount = null;
// The page's first reads (themes, notification settings, linked accounts and the rest), settled or not: set by loadUser.
// Security's cards wait for them when that section is the one the page opens on (security.js loadSecuritySection).
let myPageReads = null;
let availableThemes = [];
let activeThemeId = 'vibe';
const DEFAULT_EMAIL_HINT = 'Only for getting back in and for alerts you turn on. You can leave it empty.';

const LOCAL_THEME_MAP = {
    '--bg': '--bg-primary',
    '--bg-secondary': '--bg-secondary',
    '--bg-card': '--bg-card',
    '--bg-input': '--bg-input',
    '--border': '--border',
    '--accent': '--accent',
    '--accent-light': '--accent-light',
    '--accent-dark': '--accent-dark',
    '--text': '--text-primary',
    '--text-secondary': '--text-secondary',
    '--text-muted': '--text-muted',
    '--on-accent': '--on-accent',
};

function getStoredAccounts() {
    try { return JSON.parse(localStorage.getItem('openvibe_accounts') || '[]'); }
    catch { return []; }
}

function getActiveAccount() {
    const activeId = localStorage.getItem('openvibe_active_account');
    const accounts = getStoredAccounts();
    if (activeId === 'anon') return accounts.find(a => a?.is_anon) || null;
    return accounts.find(a => String(a?.id) === String(activeId)) || null;
}

function isAnonSession() {
    return !!getActiveAccount()?.is_anon || localStorage.getItem('openvibe_active_account') === 'anon';
}

/** Read ov_token from the host-only cookie (no Domain attribute — CONTRACTS.md) */
function _getCookieToken() {
    const m = document.cookie.match(/(?:^|; )ov_token=([^;]*)/);
    return m ? decodeURIComponent(m[1]) : null;
}

function getAuthToken() {
    if (isAnonSession()) return null;
    return localStorage.getItem('ov_token') || getActiveAccount()?.token || _getCookieToken() || null;
}

function getAnonToken() {
    return localStorage.getItem('openvibe_anon_token') || (getActiveAccount()?.is_anon ? getActiveAccount()?.token : null) || null;
}

/**
 * If localStorage has no token but the cross-domain cookie does,
 * hydrate localStorage so future getAuthToken() calls are instant.
 * Also bootstraps the account list from /api/auth/me.
 * If the token is expired, attempts a silent refresh.
 */
async function _bootstrapFromCookie() {
    if (localStorage.getItem('ov_token')) return; // already have it
    const cookieToken = _getCookieToken();
    if (!cookieToken) return;
    // Store the token in localStorage for this origin
    localStorage.setItem('ov_token', cookieToken);
    // Try to populate the account list
    try {
        const res = await fetchWithTimeout(API + '/api/auth/me', {
            headers: { Authorization: 'Bearer ' + cookieToken, 'Content-Type': 'application/json' },
            credentials: API_CREDENTIALS,
        });
        if (res.ok) {
            const data = await res.json();
            const user = data.user || data;
            // Bootstrap openvibe_accounts + openvibe_active_account
            const accounts = [{ id: user.id, username: user.username, display_name: usernameInput.label(user), subject_id: user.subject_id, identity_version: user.identity_version, avatar_url: user.avatar_url || null, email: user.email || null, is_anon: false, token: cookieToken, added_at: Date.now() }];
            localStorage.setItem('openvibe_accounts', JSON.stringify(accounts));
            localStorage.setItem('openvibe_active_account', String(user.id));
        } else if (res.status === 401) {
            // Token expired — try refresh
            const refreshRes = await fetchWithTimeout(API + '/api/auth/refresh', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + cookieToken, 'Content-Type': 'application/json' },
                credentials: API_CREDENTIALS,
            });
            if (refreshRes.ok) {
                const refreshData = await refreshRes.json();
                if (refreshData.token) {
                    localStorage.setItem('ov_token', refreshData.token);
                    document.cookie = `ov_token=${refreshData.token};path=/;max-age=${60*60*24*30};SameSite=Lax${location.protocol === 'https:' ? ';Secure' : ''}`;
                    const user = refreshData.user;
                    if (user) {
                        const accounts = [{ id: user.id, username: user.username, display_name: usernameInput.label(user), subject_id: user.subject_id, identity_version: user.identity_version, avatar_url: user.avatar_url || null, email: user.email || null, is_anon: false, token: refreshData.token, added_at: Date.now() }];
                        localStorage.setItem('openvibe_accounts', JSON.stringify(accounts));
                        localStorage.setItem('openvibe_active_account', String(user.id));
                    }
                }
            } else {
                // Refresh failed — clear stale cookie
                localStorage.removeItem('ov_token');
                document.cookie = 'ov_token=;path=/;max-age=0';
            }
        }
    } catch { /* cookie may be expired — loadUser will handle redirect */ }
}

// fetch with an abort timeout so a weak connection can't hang the page forever.
async function fetchWithTimeout(url, opts = {}, ms = 15000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
        return await fetch(url, { ...opts, signal: ctrl.signal });
    } catch (e) {
        const err = new Error(e && e.name === 'AbortError'
            ? 'Request timed out — check your connection'
            : 'Network error — check your connection');
        err.network = true;
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

// How long to pause before apiFetch's one retry, from a Retry-After header (seconds or an HTTP date). No header (or one
// the browser may not read cross-origin) keeps the short 0.6-1.5 s pause; a wait over RETRY_WAIT_MAX_MS means no
// retry (null). A little spread keeps the cards that failed together from all coming back in the same instant.
const RETRY_WAIT_MAX_MS = 4000;
function retryWaitMs(header) {
    const spread = 100 + Math.random() * 400;
    const raw = String(header == null ? '' : header).trim();
    if (!raw) return 600 + Math.random() * 900;
    let ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
    if (!Number.isFinite(ms)) return 600 + Math.random() * 900;
    ms = Math.max(0, ms);
    return ms > RETRY_WAIT_MAX_MS ? null : ms + spread;
}

async function apiFetch(path, options = {}) {
    // options.token sends the request as that account instead of whichever one is active when it leaves: a save queued
    // behind another one keeps the account that made the choice, even if another tab switches accounts meanwhile.
    const { token: boundToken, ...opts } = options;
    const headers = { 'Content-Type':'application/json', ...opts.headers };
    const authToken = boundToken !== undefined ? boundToken : getAuthToken();
    if (authToken) headers.Authorization = 'Bearer ' + authToken;
    // Never through the HTTP cache: an account answer is private and no-store anyway, and a browser keeps a 301 it
    // once saw for good. openvibe.link sent /api/v1/me/nodes/* to openvibe.network with a 301 until 11-12; a browser
    // that saw it still went there without this host's session, so the machine switches read 401 ("Sign in again")
    // two days after nginx was fixed (11-14). A cached redirect is not followed in no-store mode.
    // A read that the connection dropped, or that came back 429 or 5xx, is tried once more after a short pause: a phone on
    // a weak signal with many OpenVibe tabs open lost the whole account page to one failed request (the owner, 12-05).
    // A stale availability retry can race the next keystroke and amplify throttling.
    // The pause follows the server's Retry-After (plan new 32): a fixed 0.6-1.5 s retry landed in the same rate-limit
    // minute, so it failed too and spent one more request of the budget. A wait longer than a few seconds is not
    // waited out: the read fails now and its card offers Try again.
    const read = (!opts.method || /^(GET|HEAD)$/i.test(opts.method)) && !path.startsWith('/api/auth/username/availability?');
    let res;
    let wait = null;
    try {
        res = await fetchWithTimeout(API + path, { cache: 'no-store', ...opts, headers, credentials: API_CREDENTIALS });
        if (read && (res.status === 429 || res.status >= 500)) {
            wait = retryWaitMs(res.headers.get('Retry-After'));
            if (wait !== null) throw Object.assign(new Error('retry'), { retry: true });
        }
    } catch (e) {
        if (!read || !(e.network || e.retry)) throw e;
        await new Promise((r) => setTimeout(r, wait === null ? 600 + Math.random() * 900 : wait));
        res = await fetchWithTimeout(API + path, { cache: 'no-store', ...opts, headers, credentials: API_CREDENTIALS });
    }
    // Sliding sessions: the server hands back a renewed token when the old one is due.
    try { const fresh = res.headers.get('X-OV-Token'); if (fresh && getAuthToken() === authToken) { localStorage.setItem('ov_token', fresh); document.cookie = `ov_token=${fresh};path=/;max-age=${60*60*24*90};SameSite=Lax${location.protocol === 'https:' ? ';Secure' : ''}`; } } catch { /* */ }
    let data = {};
    try { data = await res.json(); } catch { /* non-JSON (e.g. proxy error page) */ }
    if (!res.ok) { const err = new Error(data.detail || data.error || res.statusText || 'Request failed'); err.status = res.status; err.code = data.code || data.error; err.reauth_url = data.reauth_url; err.data = data; throw err; }
    return data;
}

async function anonFetch(path, opts = {}) {
    const headers = { 'Content-Type':'application/json', ...opts.headers };
    const res = await fetchWithTimeout(API + path, { ...opts, headers, credentials: API_CREDENTIALS });
    let data = {};
    try { data = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok) { const err = new Error(data.error || res.statusText || 'Request failed'); err.status = res.status; throw err; }
    return data;
}

// A read worth trying again: the connection dropped, the server was busy (429) or failed (5xx). A 401/403/404 is an answer.
function isRetryableLoadError(err) {
    return !!err && (err.network || !err.status || err.status === 429 || err.status >= 500);
}

// A Security card whose read failed says so and offers Try again. A hidden card or "nothing here" would look like the
// real answer when it was only a busy server or a weak signal (plan new 32: the cards loaded at once and some failed).
function showLoadFailed(box, what, err, retry) {
    const why = err && err.status === 429 ? ': too many requests just now. Wait a moment.'
        : (typeof navigator !== 'undefined' && navigator.onLine === false) ? ': you seem to be offline.'
        : '.';
    const p = document.createElement('p');
    p.className = 'load-failed';
    p.setAttribute('role', 'status');
    p.textContent = 'Could not load ' + what + why;
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'btn btn-outline load-again';
    again.textContent = 'Try again';
    again.addEventListener('click', () => { again.disabled = true; retry(); });
    p.append(' ', again);
    box.replaceChildren(p);
}

// Runs page loaders a few at a time instead of all at once (plan new 32). When the Security cards started their reads
// together on first load, a phone and a desktop behind one address went over the request limit. Each loader shows its
// own failure (showLoadFailed), so one that fails or throws never stops the ones after it.
const SECURITY_READS_AT_ONCE = 2;
async function loadInTurn(loaders, atOnce) {
    const queue = loaders.filter((fn) => typeof fn === 'function');
    const lane = async () => {
        while (queue.length) {
            const next = queue.shift();
            try { await next(); } catch (err) { console.error(err); }
        }
    };
    const lanes = Math.max(1, Math.min(Number(atOnce) || 1, queue.length));
    await Promise.all(Array.from({ length: lanes }, lane));
}

// A part's own scripts and reads wait until it first opens (ask 152 §7): the first paint loads what Home and the top card
// need, and each part asks for its own the first time it is shown. The scripts go in page order; one that does not load
// lets the part show its own failure. A page that already has the script (a test, a later open) starts at once.
const MY_PART_SCRIPTS = {
    security: { has: 'loadMfaSettings', src: ['/js/passkeys.js', '/js/my/passkeys.js', '/js/my/mfa.js'] },
    emails: { has: 'loadEmails', src: ['/js/my/emails.js'] },
    data: { has: 'loadAiTraining', src: ['/js/my/ai-training.js'] },
    labels: { has: 'loadLabelPrefs', src: ['/js/my/labels.js'] },
};
const myPartScripts = {};
function partScripts(id) {
    const want = MY_PART_SCRIPTS[id];
    if (!want || typeof globalThis[want.has] === 'function') return null;
    if (!myPartScripts[id]) {
        myPartScripts[id] = want.src.reduce((before, src) => before.then(() => new Promise((done) => {
            if (document.querySelector(`script[src="${src}"]`)) return done();
            const el = document.createElement('script');
            el.src = src; el.async = false;
            el.onload = el.onerror = () => done();
            document.head.appendChild(el);
        })), Promise.resolve());
    }
    return myPartScripts[id];
}
// What a part reads, once, when it first opens: after the header's account is known (loadUser starts the open part's
// then), so each read belongs to the account the page shows; each loader says itself when another tab switched
// accounts. An anon page has no such account and reads none of these. (emails.js and
// ai-training.js read as they load, and they load with their part.)
const MY_PART_READS = {
    profile: ['loadFeaturedChoices'],
    themes: ['loadThemeSubmissions'],
    notifications: ['loadNotifPrefs', 'loadQuietHours'],
    linked: ['loadLinked', 'loadSignInMethods', 'loadCodePlaces'],
    allowed: ['loadApps', 'loadConsentApps'],
    data: ['loadConsent'],
    ai: ['loadDataSection'],
    labels: ['loadLabelPrefs'],
    blocks: ['loadBlocks'],
    export: ['renderExport', 'renderDeletion', 'loadModules'],
};
const myPartRead = new Set();
function partReads(id) {
    if (!MY_PART_READS[id] || myPartRead.has(id) || typeof myPageAccount === 'undefined' || !myPageAccount) return;
    myPartRead.add(id);
    const go = () => {
        for (const name of MY_PART_READS[id]) {
            if (typeof globalThis[name] === 'function') Promise.resolve().then(() => globalThis[name]()).catch((err) => console.error(err));
        }
    };
    // The account can answer before the part's own script has arrived: its reads wait for it.
    const wait = partScripts(id);
    if (wait) wait.then(go); else go();
}

// Section switching
function showSection(id, btn) {
    document.body.classList.toggle('my-machines-open', id === 'machines');
    document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
    document.getElementById('sec-' + id).classList.add('active');
    // openvibe.my's tabs (my/frame.js) open the section's tab, mark its row and keep the address; the link hub has none.
    if (typeof myShown !== 'function' || !myShown(id)) {
        // A link to one machine (#machine-<id>, or -you / -others from pairing's line and OpenVibe Link) keeps its address:
        // loadMachines reads it once the cards are drawn, so writing #machines here first would lose the card and its tab.
        const keep = id === 'machines' && /^#machine-[A-Za-z0-9_-]{1,80}$/.test(window.location.hash || '') ? window.location.hash : `#${id}`;
        history.replaceState(null, '', id === 'profile' ? window.location.pathname : `${window.location.pathname}${keep}`);
    }
    const run = () => {
        if (id === 'history' && typeof loadHistory === 'function') loadHistory();
        if (id === 'content' && typeof loadAdultSection === 'function') loadAdultSection();
        if (id === 'themes' && typeof loadThemeList === 'function') loadThemeList();   // the 100 themes wait for Look
        if (id === 'approvals' && typeof loadApprovals === 'function') loadApprovals();
        if (id === 'machines' && typeof loadMachines === 'function') loadMachines();
        if (id === 'machines' && typeof loadSpare === 'function') loadSpare().catch(() => {});
        if (id === 'security' && typeof loadSecuritySection === 'function') loadSecuritySection();
        if (typeof partReads === 'function') partReads(id);
    };
    const wait = typeof partScripts === 'function' ? partScripts(id) : null;
    if (wait) return wait.then(run);
    run();
    return Promise.resolve();
}

// A later #section (a link on this page, the menu's links) opens that section and scrolls to it.
if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('hashchange', () => {
        if (typeof myOn === 'function' && myOn()) return;   // the tabs route every address (my/frame.js)
        const id = window.location.hash.replace(/^#/, '');
        if (id === 'username' && !isAnonSession()) {
            showSection('profile');
            document.getElementById('username')?.scrollIntoView?.({ block: 'start' });
            return;
        }
        if (!id || !document.getElementById('sec-' + id)) return;
        showSection(id);
        document.getElementById('sec-' + id)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
}

function openInitialSection() {
    const pathSection = { '/themes': 'themes', '/notifications': 'notifications', '/verify-email': 'notifications', '/linked': 'linked', '/security': 'security', '/machines': 'machines', '/profile': 'profile', '/history': 'history' }[window.location.pathname];
    // #delete is the re-authentication return target: the delete step lives in the accounts section.
    const hash = window.location.hash.replace(/^#/, '');
    const routeSection = pathSection || (hash === 'delete' ? 'accounts' : hash === 'pair' ? 'machines' : hash === 'username' ? 'profile' : hash) || 'profile';
    if (window.location.pathname === '/verify-email') setTimeout(handleVerifyEmailToken, 50);
    // openvibe.my's tabs open what the address names, old addresses included (a hash first, then /themes, /security …).
    const framed = typeof myGo === 'function' && myGo(window.location.hash || (pathSection ? `#${pathSection}` : ''));
    if (!framed && isAnonSession() && ['notifications','linked','security','data','content','approvals','machines','apps'].includes(routeSection)) {
        return showSection('anon');
    }
    // Pairing intent: openvibe.link/machines#pair (and /pair, which lands on ?pair=1 so the intent survives
    // a sign-in round trip). An account session opens Machines and starts pairing at once; anywhere else the
    // hash or query is just ignored.
    let pairWanted = hash === 'pair';
    try { pairWanted = pairWanted || new URLSearchParams(window.location.search).get('pair') === '1'; } catch { /* keep the hash answer */ }
    if (pairWanted && !isAnonSession() && document.getElementById('sec-machines')) {
        if (!framed) showSection('machines');
        else if (hash !== 'pair') { history.replaceState(null, '', `${window.location.pathname}#machines`); myGo('#machines'); }   // ?pair=1
        if (typeof mcPair === 'function') mcPair();
        return;
    }
    if (framed) return;
    if (document.getElementById('sec-' + routeSection)) {
        showSection(routeSection);
        // On openvibe.network the section sits below the account home, so the page scrolls to it; openvibe.link's hub
        // (body.link-hub) is the section alone and stays at the top.
        // A section named in the address (openvibe.my/history, /my#history, the menu's Full history) is where the reader
        // lands: it sits below the account home, so the page scrolls to it (it opened the section and stayed at the top).
        if (routeSection !== 'profile' && !document.body?.classList?.contains('link-hub')) document.getElementById('sec-' + routeSection)?.scrollIntoView?.({ block: 'start' });
        if (routeSection === 'machines' && hash === 'pair') setTimeout(() => mcPair(), 0);
    }
}

function setSectionDisabled(sectionId, message) {
    const section = document.getElementById('sec-' + sectionId);
    if (!section) return;
    section.innerHTML = `
        <div class="card">
            <h3><span class="icon"><i class="fa-solid fa-user-secret"></i></span> Anonymous Mode</h3>
            <p>${message}</p>
        </div>
    `;
}

function applyAnonModeUI(user) {
    document.getElementById('pf-bio').disabled = true;
    document.getElementById('pf-email').disabled = true;
    document.getElementById('pf-color').disabled = true;
    document.getElementById('pf-bio').value = '';
    document.getElementById('pf-email').value = '';
    document.getElementById('pf-bio').placeholder = 'Anonymous mode does not store bios.';
    document.getElementById('pf-email').placeholder = 'Anonymous mode does not use email addresses';
    const emailHint = document.getElementById('pf-email-hint');
    if (emailHint) emailHint.textContent = 'Sign in with a full account to choose a username and edit your profile.';
    const saveButton = document.querySelector('#profile-form .btn-primary');
    if (saveButton) saveButton.hidden = true;

    // The tabs and rows an anon cannot open are left out (my-frame.css, body.my-anon); an address to one opens Anon.
    document.body.classList.add('my-anon');
    setSectionDisabled('notifications', 'Notification inbox, email preferences, and alert delivery are only available for full accounts.');
    setSectionDisabled('linked', 'Linked services are only available once you sign in with a full OpenVibe account.');
    setSectionDisabled('security', 'Anonymous identities do not have passwords or device sessions to manage.');
    setSectionDisabled('approvals', 'Approvals for your agents are only available for full accounts.');

    const themeGrid = document.getElementById('theme-grid');
    if (themeGrid) {
        themeGrid.innerHTML = '<div class="theme-empty">Theme syncing is unavailable for anonymous sessions right now.</div>';
    }
    const currentName = document.getElementById('theme-current-name');
    if (currentName) currentName.textContent = 'Anon sessions do not sync themes';

    // An anonymous session has no account to name: no Account ID card.
    const idCard = document.getElementById('account-id-card');
    if (idCard) idCard.hidden = true;
}

// Small helpers (my.html has no global toast/esc of its own).
if (typeof window.esc !== 'function') window.esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
if (typeof window.toast !== 'function') window.toast = (msg, type = 'info') => {
    let c = document.getElementById('my-toasts');
    if (!c) { c = document.createElement('div'); c.id = 'my-toasts'; c.style.cssText = 'position:fixed;top:78px;right:16px;z-index:100001;display:flex;flex-direction:column;gap:8px;max-width:360px'; document.body.appendChild(c); }
    const t = document.createElement('div');
    t.style.cssText = `padding:10px 14px;border-radius:10px;font-size:13px;color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.35);background:${type === 'error' ? '#dc2626' : type === 'success' ? '#16a34a' : '#4c4c5e'}`;
    t.textContent = msg; c.appendChild(t);
    setTimeout(() => { t.style.transition = 'opacity .3s'; t.style.opacity = '0'; setTimeout(() => t.remove(), 300); }, 4500);
};
