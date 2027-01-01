/**
 * login.js — the sign-in page (/login, /forgot-password, /reset-password): the saved-account
 * chooser, the login / register / reset forms and the safe post-sign-in redirect.
 * Moved verbatim out of login.html's inline <script>; the init IIFE at the end runs on load.
 */
const API_BASE = window.location.origin;
const params = new URLSearchParams(window.location.search);
const isOAuth = params.has('client_id') && params.has('redirect_uri');
// ?reauth=1 is the one real re-authentication path (deleting the account, merging, the owner's AI settings,
// Locker reset/forget). It always shows the password form, even when this browser has a saved session:
// add_account=1 reuses that session and leaves auth_time alone, which is what made "Sign in again" loop.
const isReauth = params.get('reauth') === '1';
/** The design glyphs, drawn by /shared/ov-glyphs.js: an arrow is decoration, never the label. */
const ARROW_RIGHT = '<i data-ov-icon="arrow-right" aria-hidden="true"></i>';
const backLink = (label) => `<i data-ov-icon="arrow-left" aria-hidden="true"></i> ${label}`;
/** The username the re-authentication form starts with: login_hint when given ('' means blank), else the active account. */
function reauthUsername(accounts) {
    if (params.has('login_hint')) return String(params.get('login_hint') || '').trim().replace(/^@/, '');
    let activeId = null;
    try { activeId = localStorage.getItem('openvibe_active_account'); } catch { /* private mode */ }
    const account = accounts.find((a) => String(a.id) === String(activeId)) || accounts[0];
    return account ? String(account.username || '') : '';
}
// The app's name comes from the Network (GET /oauth/client-info), never from this page's URL:
// a crafted link could otherwise claim to be any app. Until it answers, show nothing.
let clientName = '';
let clientHost = '';
const PURPOSE_BY_CLIENT = {
    directory: 'manage your Directory listing',
    mail: 'open your inbox',
    exchange: 'create an Exchange API key',
    finance: 'see this month and what-if',
    wallet: 'see your Wallet',
};
// The one target a sign-in that is not an app's goes back to: ?return=, or ?next= when there is no ?return= (Network's
// own pages link /login?next=/apps). The purpose line, the redirect after sign-in, the sign-in apps and the guest
// button all read this, so the page never promises a place it does not return to. The server reads the same
// (loginReturnTarget in server/auth/providers/page.js).
function requestedReturn() { return params.get('return') || params.get('next') || ''; }
/**
 * The page a local return really opens, as the browser resolves it when getReturnUrl() hands it over: dot segments,
 * plain or percent-encoded, are applied first (/pay/%2e%2e is the home page, /x/../wallet the Wallet). '' for anything
 * that is not a path on this site, or that getReturnUrl() sends to / (a backslash or a control character). The server
 * reads the same (landingPath in server/auth/providers/page.js).
 */
function landingPath(raw) {
    const s = String(raw || '');
    if (!s.startsWith('/') || s.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(s)) return '';
    try {
        const u = new URL(s, location.origin);
        return u.origin === location.origin ? u.pathname + u.search + u.hash : '';
    } catch { return ''; }
}
/** A Vibes Pay link, /pay/:id (server/index.js), with an optional trailing slash, query or fragment. */
const PAY_LINK_PATH = /^\/pay\/[^/?#]+\/?(?:[?#]|$)/;
function showLoginPurpose() {
    const el = document.getElementById('login-purpose');
    if (!el) return;
    const id = params.get('client_id');
    // An app's sign-in finishes at the app (isOAuth), never at ?return=: only another sign-in names its return.
    const returnPath = isOAuth ? '' : landingPath(requestedReturn());
    const onLogin = location.pathname === '/login';
    const walletReturn = onLogin && /^\/wallet(?:[/?#]|$)/.test(returnPath);
    // A Vibes Pay link (/pay/:id) a guest opened from another site: say what it is and that signing in pays nothing.
    const payReturn = onLogin && PAY_LINK_PATH.test(returnPath);
    const purpose = PURPOSE_BY_CLIENT[id] || '';
    // The server already sent the requested sentence (server/auth/providers/page.js); do not replace it with a shorter one.
    if (!clientName && !purpose && (walletReturn || payReturn)) {
        if (!el.textContent.trim()) {
            el.textContent = walletReturn ? 'Sign in to open your Wallet and see your balance.'
                : 'Sign in to see this payment. Nothing is paid until you confirm it.';
        }
        el.hidden = false;
        return;
    }
    const site = clientName || (walletReturn ? 'your Wallet' : '');
    if (!site && !purpose) return;
    el.textContent = site ? `Sign in to ${site}${purpose ? ` to ${purpose}` : ''}.` : `Sign in to OpenVibe to ${purpose}.`;
    el.hidden = false;
}
showLoginPurpose();
if (isOAuth) {
    fetch(`${API_BASE}/oauth/client-info?${new URLSearchParams({ client_id: params.get('client_id'), redirect_uri: params.get('redirect_uri'),
        code_challenge: params.get('code_challenge') || '', code_challenge_method: params.get('code_challenge_method') || '',
        scope: params.get('scope') || '' })}`, { credentials: 'omit' })
        .then(r => (r.ok ? r.json() : null))
        .then((info) => {
            if (!info || !info.name) return;
            clientName = info.third_party ? `${info.name} (third-party app)` : info.name;
            clientHost = info.third_party ? info.redirect_host || '' : '';
            showLoginPurpose();
            renderChooserSubtitle();
            renderConsent(info);
            maybeContinue(info);
        })
        .catch(() => {});
}

/**
 * The consent screen (plan T2, docs/t2-projects-and-grants.md §9): what a third-party app may do if you continue,
 * from the Network's own answer (the capability catalog's names and descriptions, sensitive ones marked), never from
 * this page's URL. A request that names nothing gets nothing: the app only learns which account you are. Built from
 * DOM nodes: names and descriptions come from the catalog, the app's name from its developer.
 */
function renderConsent(info) {
    const box = document.getElementById('oauth-consent');
    const purposes = info && Array.isArray(info.purposes) ? info.purposes : [];
    if (!box || !info || (!info.third_party && !info.act_as_you && !purposes.length)) return;
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    box.replaceChildren();
    // An app's permission questions (consent:<purpose>): named here, asked one by one after the account is chosen.
    const asks = () => {
        if (!purposes.length) return;
        const p = el('p', 'consent-purposes', 'It will also ask your permission for: ');
        purposes.forEach((x, i) => { if (i) p.append(', '); p.append(el('b', null, x.title || x.id)); });
        p.append('. Each one stays off unless you tick it.');
        box.append(p);
    };
    // An app that acts AS the person (OpenVibe Link on the phone) says so in the Network's own words, every time:
    // it is never signed in silently and is never shown as a plain first-party site.
    if (info.act_as_you) {
        const head = el('p', 'consent-head');
        head.append(el('b', null, info.name), ' ');
        head.append(el('span', null, info.consent_text || 'will act as you.'));
        box.append(head);
        asks();
        box.hidden = false;
        return;
    }
    if (!info.third_party) {
        const head = el('p', 'consent-head');
        head.append(el('b', null, info.name), ' asks for your permission after you choose an account.');
        box.append(head);
        asks();
        box.dataset.onlyPurposes = '1';
        box.hidden = false;
        return;
    }
    const head = el('p', 'consent-head');
    head.append(el('b', null, info.name), ' ');
    if (info.redirect_host) head.append(el('span', 'consent-host', `(${info.redirect_host})`), ' ');
    const caps = Array.isArray(info.capabilities) ? info.capabilities : [];
    head.append(caps.length ? 'is a third-party app. If you continue, it can:' : 'is a third-party app.');
    box.append(head);
    if (caps.length) {
        const list = el('ul');
        for (const c of caps) {
            const li = el('li', c.sensitive ? 'sensitive' : null);
            li.append(el('span', 'consent-name', c.name || c.id));
            if (c.sensitive) li.append(el('span', 'consent-badge', 'Sensitive'));
            if (c.description) li.append(el('small', null, c.description));
            list.append(li);
        }
        box.append(list);
    } else if (!purposes.length) {
        box.append(el('p', 'consent-none', 'It asks for nothing else: it will only learn which OpenVibe account you are.'));
    }
    asks();
    const refused = Array.isArray(info.refused) ? info.refused : [];
    if (refused.length) {
        const p = el('p', 'consent-refused', 'It also asked for what it cannot be given, so it will not get: ');
        refused.forEach((id, i) => { if (i) p.append(', '); p.append(el('code', null, id)); });
        box.append(p);
    }
    box.hidden = false;
}
let oauthConfirmInFlight = false;

// Generate particles
(function() {
    const container = document.getElementById('particles');
    for (let i = 0; i < 30; i++) {
        const p = document.createElement('div');
        p.className = 'p';
        p.style.left = Math.random() * 100 + '%';
        p.style.animationDuration = (8 + Math.random() * 12) + 's';
        p.style.animationDelay = -(Math.random() * 20) + 's';
        p.style.width = p.style.height = (1 + Math.random() * 2) + 'px';
        container.appendChild(p);
    }
})();

// ── Saved Accounts ──────────────────────────────────────────
// ov_token is host-only on openvibe.network — NO Domain attribute (CONTRACTS.md).
function clearAuthCookie() {
    document.cookie = 'ov_token=;path=/;max-age=0;SameSite=Lax';
}

function setAuthCookie(token) {
    const secure = location.protocol === 'https:' ? ';Secure' : '';
    document.cookie = `ov_token=${token};path=/;max-age=${60*60*24*90};SameSite=Lax${secure}`;
}

// The ov_sso_unsettled mark (server/auth/session.js SSO_UNSETTLED_COOKIE): set while the httpOnly ov_sso cookie may name
// an account the page cookie is not. While it stands the server takes ov_sso for no one (a hidden frame's silent sign-in,
// /sso/check, FedCM), so an ov_sso a late answer left behind signs no one in, wherever the page that could correct it went.
// SameSite=None (on https) so a frame from another site carries it beside ov_sso.
function ssoMarkSameSite() {
    return location.protocol === 'https:' ? ';SameSite=None;Secure' : ';SameSite=Lax';
}
// Each write is this page's own value ('p' and a random tail, never a bound one's 43 characters), and it is returned:
// another tab, or a later request from this one, writes a different one, so a request only ever counts as settled over
// the mark it wrote itself. Every page mark used to be '1': an earlier request reading its answer could not tell a mark
// a retry had just written (over the server's mark for a late answer's ov_sso) from its own, took it away, and when the
// retry got no answer that ov_sso signed in unmarked.
function setSsoMarkCookie() {
    const own = 'p' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
    document.cookie = `ov_sso_unsettled=${own};path=/;max-age=${60*60*24*90}${ssoMarkSameSite()}`;
    return own;
}
// The page never deletes the mark: a cookie has no compare-and-delete, and between its read of the mark and a delete
// another answer can land (a late POST /sso/sync for the account before a sign-out) and write its ov_sso with its own
// mark, which the delete would erase, so that ov_sso would sign a hidden frame in after the sign-out. A bound mark is
// settled instead (server/auth/session.js SSO_SETTLED_COOKIE): ov_sso_settled set to that mark's value counts only while
// that same mark stands, and every answer that writes a bound mark clears it. Every other mark goes only with an answer
// that writes ov_sso beside it.
function settleSsoMarkCookie(mark) {
    document.cookie = `ov_sso_settled=${mark};path=/;max-age=${60*60*24*90}${ssoMarkSameSite()}`;
}
// Any value is a mark: 'p…' is a page's (setSsoMarkCookie), and the server sets one bound to the ov_sso it wrote and to that one
// answer (the answer of POST /sso/sync: '<nonce>.<hash>', a new nonce each answer) or 'stale', for whatever ov_sso is (a page load
// that found ov_sso without the page cookie). A bound mark the page settled (ov_sso_settled is that mark) stands for nothing; the
// earlier form without the nonce is no bound mark to the server any more, so it stands until an answer replaces it.
function ssoMarkCookie() {
    const mark = ssoMarkValue();
    if (!mark) return false;
    let settled = '';
    try { settled = (String(document.cookie || '').match(/(?:^|; )ov_sso_settled=([^;]*)/) || [])[1] || ''; } catch { settled = ''; }
    return settled !== mark || !/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(mark);
}
// The mark's value ('' for none): 'p…' is a page's, a bound one names the ov_sso the server wrote beside it.
function ssoMarkValue() {
    try { return (String(document.cookie || '').match(/(?:^|; )ov_sso_unsettled=([^;]*)/) || [])[1] || ''; } catch { return null; }
}
// Whether a bound mark ('<nonce>.<hash>', server/auth/session.js ssoMarkFor) names this page cookie token: the hash is the
// SHA-256 of the nonce, a dot and the ov_sso token the answer wrote. The request carries whatever the page cookie is
// when the browser sends it, which another tab can move after the page read it (and back before the answer): the answer
// then wrote another account's ov_sso, and its mark names that account, not the token the page read. False when it
// cannot be told (no Web Crypto): that mark is then left unsettled, signing no one in.
async function ssoMarkNamesToken(mark, token) {
    const m = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(String(mark || ''));
    if (!m || !token) return false;
    try {
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${m[1]}.${token}`)));
        let bin = '';
        for (let i = 0; i < digest.length; i++) bin += String.fromCharCode(digest[i]);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === m[2];
    } catch { return false; }
}

function clearLocalAuthState() {
    forgetRegistered();
    clearAuthCookie();
    localStorage.removeItem('ov_token');
    localStorage.removeItem('openvibe_active_account');
}

function isLoginLikeRedirect(target) {
    try {
        const parsed = new URL(target, window.location.origin);
        const pathname = (parsed.pathname || '/').toLowerCase();
        return pathname === '/login' || pathname === '/login.html' || pathname === '/auth/login';
    } catch {
        return true;
    }
}

function getSavedAccounts() {
    try { return JSON.parse(localStorage.getItem('openvibe_accounts') || '[]').filter(a => a && a.token && !a.is_anon)
        .map(a => ({ ...a, display_name: usernameInput.label(a) })); }
    catch { return []; }
}

function getAllAccounts() {
    try { return JSON.parse(localStorage.getItem('openvibe_accounts') || '[]').filter(a => a && a.token); }
    catch { return []; }
}

function saveAccount(user, token) {
    const accounts = getAllAccounts().filter(a => !a.is_anon);
    const idx = accounts.findIndex(a => a.id === user.id);
    const entry = {
        id: user.id,
        username: user.username,
        display_name: usernameInput.label(user),
        subject_id: user.subject_id || null,
        identity_version: user.identity_version || 0,
        avatar_url: user.avatar_url || null,
        email: user.email || null,
        token,
        is_anon: false,
    };
    if (idx !== -1) accounts[idx] = entry;
    else accounts.push(entry);
    localStorage.setItem('openvibe_accounts', JSON.stringify(accounts));
    localStorage.setItem('openvibe_active_account', user.id);
    return entry;
}

function saveAnonAccount(user, token) {
    const accounts = getAllAccounts().filter(a => !a.is_anon);
    const entry = {
        id: 'anon',
        username: user.username,
        display_name: user.username,
        avatar_url: null,
        email: null,
        token,
        is_anon: true,
        anon_number: user.anon_number || null,
    };
    accounts.push(entry);
    localStorage.setItem('openvibe_accounts', JSON.stringify(accounts));
    localStorage.setItem('openvibe_anon_token', token);
    localStorage.setItem('openvibe_active_account', 'anon');
    return entry;
}

function prefillAccount(account, msg) {
    try {
        if (typeof switchTab === 'function') { try { switchTab('login'); } catch { /* */ } }
        const u = document.querySelector('form input[name="username"]');
        const pw = document.querySelector('form input[name="password"]');
        if (u) u.value = account.username || '';
        if (pw) { pw.value = ''; pw.focus(); }
    } catch { /* */ }
    toast(msg || 'Enter your password to continue.', 'info');
}
function removeAccount(id) {
    const accounts = getSavedAccounts().filter(a => a.id !== id);
    localStorage.setItem('openvibe_accounts', JSON.stringify(accounts));
    renderChooser();
    if (accounts.length === 0) showAuthForm('login');
}

// ── View Management ─────────────────────────────────────────
let hasAccounts = false;

function setPrimaryExtrasVisible(visible) {
    const display = visible ? '' : 'none';
    document.querySelectorAll('.login-card > .divider').forEach(d => d.style.display = display);
    // By id: the passkey button wears .anon-btn too and comes first, so a class lookup hid it instead.
    const anonBtn = document.getElementById('anon-btn');
    if (anonBtn) anonBtn.style.display = display;
    // Every panel (sign in, create account, the chooser, back from recovery) comes through here: on a return into a
    // page that needs an account, showing the extras must not bring Continue as a guest back.
    if (visible) hideGuestOnAccountReturn();
}
/**
 * A return into a page that only makes sense signed in (the machines hub, the Wallet, a Vibes Pay link, Saved):
 * anonymous mode would only land on a sign-in wall, so Continue as a guest and the divider above it stay hidden.
 * Read from the validated target (safeReturnUrl), the place the sign-in will really go back to.
 */
function hideGuestOnAccountReturn() {
    if (!isSignedInOnlyReturn(safeReturnUrl(requestedReturn()))) return;
    const anon = document.getElementById('anon-btn');
    if (!anon) return;
    anon.style.display = 'none';
    const prev = anon.previousElementSibling;
    if (prev && prev.classList && prev.classList.contains('divider')) prev.style.display = 'none';
}

function setActivePanel(panelId, { showTabs = true, activeTab = null, showExtras = true } = {}) {
    document.querySelectorAll('.form-panel').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.tab-bar button').forEach(b => b.classList.remove('active'));
    document.getElementById('auth-tabs').style.display = showTabs ? '' : 'none';
    document.getElementById(panelId).classList.add('active');
    setPrimaryExtrasVisible(showExtras);
    // The provider buttons belong to signing in and making an account, not to a reset, an app's permissions or the
    // saved-accounts chooser (which has its own "Use another account"); an empty block (none offered) stays hidden.
    const providers = document.getElementById('signin-providers');
    if (providers) providers.hidden = !(panelId === 'panel-login' || panelId === 'panel-register') || !providers.firstElementChild;
    if (activeTab) {
        const buttons = document.querySelectorAll('.tab-bar button');
        const idx = activeTab === 'register' ? 1 : 0;
        buttons[idx]?.classList.add('active');
    }
}

function showChooser() {
    setActivePanel('panel-chooser', { showTabs: false, showExtras: true });
}

function showAuthForm(tab) {
    setActivePanel('panel-' + tab, { showTabs: true, activeTab: tab, showExtras: true });
    if (tab === 'register') loadUsernamePolicy();
    // Show "back" links if we have saved accounts
    if (hasAccounts) {
        document.getElementById('login-back').style.display = '';
        document.getElementById('register-back').style.display = '';
    }
}

function switchTab(tab, evt) {
    if (evt?.preventDefault) evt.preventDefault();
    showAuthForm(tab);
}

function showForgotForm() {
    const forgotBack = document.getElementById('forgot-back');
    forgotBack.innerHTML = backLink(hasAccounts ? 'Back to saved accounts' : 'Back to sign in');
    setActivePanel('panel-forgot', { showTabs: false, showExtras: false });
}

function returnFromRecovery() {
    if (hasAccounts) return showChooser();
    showAuthForm('login');
}

function showResetForm(token) {
    document.getElementById('reset-token').value = token || '';
    setActivePanel('panel-reset', { showTabs: false, showExtras: false });
}

// ── Continue as the account just chosen ─────────────────────
// An app's sign-in shows the chooser, the way Google's does (the owner, 2026-10-26: signing out and back in "immediately
// logs you in and doesn't allow you to choose"). Seamless sign-in across sites is the sites' silent one (prompt=none,
// answered by /oauth/authorize without this page). The chooser continues by itself only for an account the person chose
// a moment ago in this tab (a site menu's switch or "add another account": rememberChoice before going back through the
// site's sign-in) or one the site names (login_hint, OpenID Connect). Never for a third-party app (its consent), never
// when the site asks for the chooser (prompt=select_account | login), never as an anonymous account.
const CONTINUE_KEY = 'ov_continue_as';
const CONTINUE_MS = 2 * 60 * 1000;
function rememberChoice(id) {
    try { sessionStorage.setItem(CONTINUE_KEY, JSON.stringify({ id: String(id), at: Date.now() })); } catch { /* this tab only */ }
}
function takeChoice() {
    try {
        const raw = sessionStorage.getItem(CONTINUE_KEY);
        sessionStorage.removeItem(CONTINUE_KEY);
        const c = raw ? JSON.parse(raw) : null;
        return c && c.id && Date.now() - Number(c.at) < CONTINUE_MS ? String(c.id) : null;
    } catch { return null; }
}
let autoContinued = false;
function maybeContinue(info) {
    if (autoContinued || !isOAuth || !info) return;
    // An app that acts as the person is chosen by the person, in this tab: its sentence is read before any code.
    if (info.third_party || info.act_as_you) return;
    const chosen = takeChoice();
    if (['select_account', 'login'].includes(params.get('prompt') || '')) return;
    const hint = String(params.get('login_hint') || '').trim().replace(/^@/, '').toLowerCase();
    const accounts = getSavedAccounts().filter(a => !a.is_anon);
    const account = (chosen && accounts.find(a => String(a.id) === chosen))
        || (hint && accounts.find(a => String(a.username || '').toLowerCase() === hint || String(a.id) === hint));
    if (!account) return;
    autoContinued = true;
    const subtitle = document.getElementById('chooser-subtitle');
    if (subtitle) subtitle.textContent = `Continuing to ${info.name} as ${account.display_name || account.username}…`;
    selectAccount(account);
}

/** The sign-in form with a username filled in (login_hint, or a saved account that needs its password again). */
function prefillUsername(name) {
    const v = String(name || '').trim().replace(/^@/, '');
    const u = document.querySelector('#login-form input[name="username"]');
    if (!v || !u || u.value) return;
    u.value = v;
    const pw = document.querySelector('#login-form input[name="password"]');
    if (pw) pw.focus();
}

// ── Render Account Chooser ──────────────────────────────────
function renderChooserSubtitle() {
    const subtitle = document.getElementById('chooser-subtitle');
    if (!subtitle) return;
    if (isOAuth && clientName) {
        subtitle.innerHTML = `Choose an account to continue to <span class="app-name">${escapeHtml(clientName)}</span>`
            + (clientHost ? ` <span class="app-host">(${escapeHtml(clientHost)})</span>` : '');
    } else {
        subtitle.textContent = 'Choose an account to continue';
    }
}

function renderChooser() {
    const accounts = getSavedAccounts();
    const list = document.getElementById('account-list');
    const activeId = localStorage.getItem('openvibe_active_account');
    list.innerHTML = '';

    renderChooserSubtitle();

    accounts.forEach(account => {
        const item = document.createElement('div');
        item.className = 'account-item' + (String(account.id) === String(activeId) ? ' active-account' : '');
        // The chooser keeps this account's OWN saved photo: the subject picture route
        // answers a generic image for private profiles, and a username picture would
        // follow a recycled handle. No saved photo -> the initial mark below.
        const avatarSrc = safeHttpUrl(account.avatar_url);
        const initial = escapeHtml(String(account.display_name || account.username || '?').trim().charAt(0).toUpperCase() || '?');
        const avatarContent = '<span class="ov-mark" data-size="28" data-static="1"></span>';
        // The account is a real button (12-09, Codex's keyboard walk, UI note #368: the row was a div, so Tab went past
        // every saved account to "Use another account"). Its click bubbles to the row, which signs in; Remove is its own
        // button beside it, shown while the row has focus as well as on hover.
        const shown = escapeHtml(account.display_name || account.username);
        const acctSubject = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(account.subject_id || '')) ? account.subject_id : '';
        const acctUser = /^[A-Za-z0-9_.-]{1,40}$/.test(String(account.username || '')) ? account.username : '';
        const acctMark = acctSubject ? ` data-ov-subject="${acctSubject}"` : acctUser ? ` data-ov-user="${escapeHtml(acctUser)}"` : '';
        item.innerHTML = `
            <button type="button" class="account-pick" aria-label="Continue as ${shown} (${escapeHtml(account.username)})">
                <span class="avatar">${avatarContent}</span>
                <span class="info">
                    <span class="name"${acctMark}>${shown}</span>
                    <span class="detail">${escapeHtml(account.username)}${account.email ? ' · ' + escapeHtml(account.email) : ''}</span>
                </span>
                <span class="arrow" aria-hidden="true"><i data-ov-icon="arrow-right"></i></span>
            </button>
            <button type="button" class="remove-btn" title="Remove this saved account" aria-label="Remove ${shown} from this device" onclick="event.stopPropagation(); removeAccount(${account.id})"><i data-ov-icon="close" aria-hidden="true"></i></button>
        `;
        if (avatarSrc) {
            const img = document.createElement('img');
            img.alt = '';
            img.addEventListener('error', () => { img.parentElement.innerHTML = `<span class="avatar-initial">${initial}</span>`; }, { once: true });
            img.src = avatarSrc;
            item.querySelector('.avatar').replaceChildren(img);
        }
        item.addEventListener('click', () => selectAccount(account));
        list.appendChild(item);
    });
    refreshSavedAvatars(accounts);
}

// The chooser refreshes each saved photo authoritatively, on its own (Network)
// origin: with that account's saved token it reads the current avatar from
// /api/auth/saved-avatar (cookie-less, non-renewing) and writes it back only
// when the returned immutable id matches
// the saved account's. No other page can write this origin's storage -- a
// hidden cross-origin iframe would land in partitioned storage the top-level
// chooser never reads -- and no local write races this: the server's current
// photo (replaced, or removed) is what the next chooser render shows.
let savedAvatarRefreshInFlight = false;
async function refreshSavedAvatars(accounts) {
    if (savedAvatarRefreshInFlight) return;
    savedAvatarRefreshInFlight = true;
    let changed = false;
    try {
        for (const account of accounts) {
            if (!account || account.id == null || !account.token) continue;
            try {
                // Cookie-less and non-renewing: /saved-avatar only verifies the
                // saved token -- it mints nothing and sets no session cookie, so
                // opening the chooser never signs a remembered account in.
                const res = await fetch(API_BASE + '/api/auth/saved-avatar', { headers: { Authorization: 'Bearer ' + account.token }, credentials: 'omit' });
                if (!res.ok) continue;
                const { user } = await res.json();
                if (!user || String(user.id) !== String(account.id)) continue;
                const fresh = user.avatar_url || null;
                // Patch only this account's avatar, from storage re-read now: a
                // late answer must not restore an account removed meanwhile or
                // overwrite a token rotated since the request was sent.
                let all;
                try { all = JSON.parse(localStorage.getItem('openvibe_accounts') || '[]'); } catch { continue; }
                const entry = all.find(a => a && String(a.id) === String(account.id) && a.token === account.token);
                if (!entry || (entry.avatar_url || null) === fresh) continue;
                entry.avatar_url = fresh;
                changed = true;
                try { localStorage.setItem('openvibe_accounts', JSON.stringify(all)); } catch { /* storage unavailable: the saved photo stands */ }
            } catch { /* offline: the saved photo stands */ }
        }
    } finally {
        savedAvatarRefreshInFlight = false;
    }
    if (changed) renderChooser();
}

// Only approved provider HTTPS images load in the chooser: an arbitrary saved
// URL would contact that host before any account is picked. Extra hosts (for
// example loopback in a browser test) are allow-listed only by the page's own
// test configuration, never by default -- deployed code trusts no loopback.
const AVATAR_TEST_HOSTS = (typeof window !== 'undefined' && Array.isArray(window.OV_TEST_AVATAR_HOSTS)) ? window.OV_TEST_AVATAR_HOSTS : [];
const AVATAR_HOST_OK = (h) => h === 'openvibe.network' || h === 'openvibe.media' || h === 'openvibe.live'
    || h.endsWith('.googleusercontent.com') || h === 'avatars.githubusercontent.com'
    || h === 'cdn.discordapp.com' || h.endsWith('.fbcdn.net') || h === 'graph.facebook.com';
function safeHttpUrl(v) {
    try {
        const u = new URL(String(v || ''));
        if (AVATAR_TEST_HOSTS.includes(u.hostname)) {
            return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : null;
        }
        return u.protocol === 'https:' && AVATAR_HOST_OK(u.hostname) ? u.href : null;
    } catch { return null; }
}

function escapeHtml(str) {
    const d = document.createElement('div');
    d.textContent = str;
    return d.innerHTML;
}

// ── /oauth/confirm, and the purposes step ───────────────────
/** POST /oauth/confirm for this sign-in. `consent` is the person's answer on the purposes step, when there was one. */
async function postConfirm(token, consent, emailAddressId) {
    const res = await fetch(API_BASE + '/oauth/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            token,
            client_id: params.get('client_id'),
            redirect_uri: params.get('redirect_uri'),
            scope: params.get('scope') || 'profile theme',
            state: params.get('state') || '',
            code_challenge: params.get('code_challenge') || undefined,
            code_challenge_method: params.get('code_challenge_method') || undefined,
            nonce: params.get('nonce') || undefined,
            ...(consent ? { consent } : {}),
            ...(emailAddressId ? { email_address_id: emailAddressId } : {}),
        }),
    });
    let data = {};
    try { data = await res.json(); } catch {
        // An error status without a JSON body is reported from its status below. A 200 whose body never arrived (the
        // connection dropped after the headers) is not an answer either: said as such, not taken for an empty success.
        if (res.ok) throw new Error('The connection dropped before the answer arrived. Please try again.');
    }
    return { res, data };
}

// The server renews a session that is past half its lifetime on any request it verifies (server/auth/session.js
// makeRequireAuth): its answer carries the fresh token in X-OV-Token and sets the page cookie to it. The chooser's
// account check and the deletion-status read can be such a request, so the browser's session moves on from the token
// this page holds while it is still the same person. Such a renewal is kept here (sent token → fresh token), and only
// when the token sent was this browser's session at that moment: a renewal answered after a sign-out or a switch is not
// taken for the session. Nothing else moves a token on: another account or a sign-out still does not match.
//
// Those requests go with the Bearer alone (credentials: 'omit', SESSION_CHECK), so the renewal's Set-Cookie is never
// stored: a sign-out that landed while one was out (cookies cleared) would otherwise be undone by its late answer, the
// page cookie set to the fresh token before this page could look, and the httpOnly ov_sso one that /sso/check reads
// restored where no script can clear it. The page writes ov_token itself, once it knows the session still stands.
const sessionRenewals = new Map();
const SESSION_CHECK = 'omit';

/** The token `token` was renewed to on this page (following each renewal), or `token` itself. */
function renewedToken(token) {
    let t = token;
    for (let i = 0; i < 16 && sessionRenewals.has(t); i++) t = sessionRenewals.get(t);
    return t;
}

/**
 * Take the server's renewal of `sent` (the X-OV-Token of an answer to a request made with it) as this browser's session,
 * when `sent` is still it: the stored token, the page cookie and the saved account move to the fresh one.
 */
function adoptRenewal(sent, fresh) {
    if (!sent || !fresh || typeof fresh !== 'string' || fresh === sent) return;
    let stored = null;
    try { stored = localStorage.getItem('ov_token'); } catch { /* private mode */ }
    if (stored !== sent) return;
    // The page cookie must still be this session too: the sent token (the answer was not allowed to write it). An empty
    // or other cookie is a sign-out (POST /api/auth/logout clears the cookies and leaves the stored token) or a
    // switch that landed meanwhile; writing the cookie again here would sign that session back in.
    if (pageCookieToken() !== sent) return;
    sessionRenewals.set(sent, fresh);
    try { localStorage.setItem('ov_token', fresh); } catch { /* private mode */ }
    setAuthCookie(fresh);
    try {
        const accounts = JSON.parse(localStorage.getItem('openvibe_accounts') || '[]');
        if (Array.isArray(accounts) && accounts.some((a) => a && a.token === sent)) {
            localStorage.setItem('openvibe_accounts', JSON.stringify(accounts.map((a) => (a && a.token === sent ? { ...a, token: fresh } : a))));
        }
    } catch { /* the saved list is a convenience */ }
}

/** The fresh token in an answer to a request made with a session token, or null. */
function renewalIn(res) {
    try { return (res && res.headers && typeof res.headers.get === 'function' && res.headers.get('X-OV-Token')) || null; } catch { return null; }
}

/**
 * The token to confirm with when `token` (or the renewal of it this page took) is still this browser's session: the
 * stored token and the page cookie both hold it. Null otherwise. A switch to another account (here or in another tab)
 * replaces them; a sign-out clears the cookie (POST /api/auth/logout with keep_session leaves the token itself valid, so
 * asking the server would not tell). Read again before every /oauth/confirm: that confirm issues the app a code for the token's account
 * and sets its session cookies again.
 */
function sessionStillIs(token) {
    if (!token) return null;
    const current = renewedToken(token);
    let stored = null;
    try { stored = localStorage.getItem('ov_token'); } catch { /* private mode */ }
    const cookie = pageCookieToken();
    return stored === current && cookie === current ? current : null;
}

/** The ov_token page cookie ('' when there is none, null when it cannot be read). */
function pageCookieToken() {
    try { return decodeURIComponent((String(document.cookie || '').match(/(?:^|; )ov_token=([^;]*)/) || [])[1] || ''); } catch { return null; }
}

/** Confirm the sign-in; when the app asks for permission (consent:<purpose>), the person answers first. */
async function confirmWithPurposes(token) {
    let out, consent, emailAddressId;
    const before = (document.querySelector('.form-panel.active') || {}).id || 'panel-chooser';
    const restore = () => setActivePanel(before, { showTabs: before === 'panel-login' || before === 'panel-register', showExtras: true });
    for (let step = 0; step < 3; step++) {
        // The permissions or email panel (or the keep-my-account one before it) may have stayed open while this browser
        // signed out or switched account: that answer is not sent as the account that is no longer signed in here.
        const current = sessionStillIs(token);
        if (!current) {
            restore();
            throw new Error('You signed out or switched account while this was open, so nothing was sent to the app. Sign in again to continue.');
        }
        token = current;
        // A dropped connection (fetch rejects, or a 200 whose body never came) after the person answered: back to the
        // form they came from, where the caller shows the error and the person can press again, not on a permissions
        // panel whose Continue is spent.
        try { out = await postConfirm(token, consent, emailAddressId); } catch (err) { restore(); throw err; }
        if (!out.res.ok || !out.data) break;
        if (out.data.email_choice) {
            oauthConfirmInFlight = false;
            emailAddressId = await askEmailAddress(out.data.email_choice);
            oauthConfirmInFlight = true;
            if (!emailAddressId) return out;
            continue;
        }
        if (out.data.consent) {
            oauthConfirmInFlight = false;
            consent = await askPurposes(out.data.consent);
            oauthConfirmInFlight = true;
            continue;
        }
        break;
    }
    // Anything but the app's redirect is an error the caller shows on the form the person came from.
    if (!out?.res.ok || !out.data || !out.data.redirect || isLoginLikeRedirect(out.data.redirect)) restore();
    return out;
}

/** The app's email scope shares one verified address; primary starts selected and the list stays in this consent step. */
function askEmailAddress(step) {
    const make = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const head = document.getElementById('purposes-head');
    head.replaceChildren(make('b', null, clientName || 'This app'), ' asks which one verified email address you want to share.');
    const list = document.getElementById('purposes-list');
    list.replaceChildren(make('legend', 'sr-only', 'Choose one email address'));
    let selected = '';
    (Array.isArray(step.addresses) ? step.addresses : []).forEach((address) => {
        const row = make('label', 'purpose-item');
        const radio = make('input', 'purpose-box'); radio.type = 'radio'; radio.name = 'email-address-choice'; radio.value = address.id;
        radio.checked = address.id === step.selected_id || (!step.selected_id && !!address.primary); if (radio.checked) selected = address.id;
        radio.addEventListener('change', () => { if (radio.checked) selected = radio.value; });
        row.append(radio, make('span', 'purpose-text', `${address.email}${address.primary ? ' (primary)' : ''}`));
        list.append(row);
    });
    document.getElementById('purposes-adult').hidden = true;
    document.getElementById('purposes-already').hidden = true;
    const btn = document.getElementById('purposes-continue');
    btn.textContent = 'Share this address and continue'; btn.disabled = !selected;
    list.onchange = () => { btn.disabled = !selected; };
    const intro = document.getElementById('oauth-consent'); if (intro) intro.hidden = true;
    setActivePanel('panel-purposes', { showTabs: false, showExtras: false });
    head.focus();
    return new Promise((resolve) => { document.getElementById('purposes-form').onsubmit = (event) => {
        event.preventDefault(); if (!selected) return; event.target.onsubmit = (ev) => ev.preventDefault(); btn.disabled = true; resolve(selected);
    }; });
}

/**
 * The purposes step (the consent plan's C4): the app asks for your permission, one purpose at a time, in the Network's
 * own words. Every box starts unticked, and Continue works with none ticked: the app then learns only "not granted".
 * A purpose marked 18+ asks for "I am 18 or older" unless the account already confirmed it. Built from DOM nodes.
 * Resolves with the answer /oauth/confirm records: { shown, allow, adult, text_version }.
 */
function askPurposes(step) {
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    const ask = Array.isArray(step.ask) ? step.ask : [];
    const granted = Array.isArray(step.granted) ? step.granted : [];
    const head = document.getElementById('purposes-head');
    head.replaceChildren(el('b', null, clientName || 'This app'), ' asks for your permission. Tick only what you want to allow.');
    const list = document.getElementById('purposes-list');
    list.replaceChildren(el('legend', 'sr-only', 'What this app may do'));
    for (const p of ask) {
        const item = el('label', 'purpose-item');
        const box = el('input', 'purpose-box');
        box.type = 'checkbox';
        box.value = p.id;
        box.checked = false;
        const text = el('span', 'purpose-text');
        const title = el('span', 'purpose-title', p.title || p.id);
        if (p.adults_only) title.append(' ', el('span', 'purpose-badge', '18+'));
        text.append(title, el('small', null, p.allows || ''));
        if (p.cannot_undo) text.append(el('small', 'purpose-undo', `If you turn it off later: ${p.cannot_undo}`));
        item.append(box, text);
        list.append(item);
    }
    const needsAdult = !step.adult && ask.some((p) => p.adults_only);
    const adultRow = document.getElementById('purposes-adult');
    const adultBox = document.getElementById('purposes-adult-box');
    adultBox.checked = false;
    adultRow.hidden = !needsAdult;
    const already = document.getElementById('purposes-already');
    already.replaceChildren();
    if (granted.length) {
        already.append('You already allowed: ');
        granted.forEach((g, i) => { if (i) already.append(', '); already.append(el('b', null, g.title || g.id)); });
        already.append('.');
    }
    already.hidden = !granted.length;
    const btn = document.getElementById('purposes-continue');
    const label = () => {
        const n = list.querySelectorAll('.purpose-box:checked').length;
        btn.textContent = n ? `Allow ${n === 1 ? 'this' : `these ${n}`} and continue` : 'Continue without allowing any';
    };
    btn.disabled = false;
    label();
    list.onchange = label;
    // The box above said "it will also ask"; now it is asking, so that line (or a site's whole box) steps aside.
    const intro = document.getElementById('oauth-consent');
    if (intro && intro.dataset && intro.dataset.onlyPurposes) intro.hidden = true;
    else if (intro && intro.querySelector) { const line = intro.querySelector('.consent-purposes'); if (line) line.hidden = true; }
    setActivePanel('panel-purposes', { showTabs: false, showExtras: false });
    head.focus();
    return new Promise((resolve) => {
        document.getElementById('purposes-form').onsubmit = (e) => {
            e.preventDefault();
            const allow = [...list.querySelectorAll('.purpose-box:checked')].map((b) => b.value);
            const adultOnly = allow.some((id) => (ask.find((p) => p.id === id) || {}).adults_only);
            if (needsAdult && adultOnly && !adultBox.checked) {
                showMsg('purposes-msg', 'Tick "I am 18 or older" to allow the ones marked 18+, or untick them.', 'error');
                adultBox.focus();
                return;
            }
            e.target.onsubmit = (ev) => ev.preventDefault();
            btn.disabled = true;
            btn.textContent = 'Continuing…';
            resolve({ shown: ask.map((p) => p.id), allow, adult: adultBox.checked, text_version: step.text_version });
        };
    });
}

// ── Account Selection ───────────────────────────────────────
/** The token saved here for account `id`, or null when it is not saved. */
function savedTokenOf(id) {
    try {
        const list = JSON.parse(localStorage.getItem('openvibe_accounts') || '[]');
        const saved = Array.isArray(list) ? list.find((a) => a && String(a.id) === String(id)) : null;
        return (saved && saved.token) || null;
    } catch { return null; }
}

// The browser's session as the chooser was pressed: the stored token, the active account, the page cookie and the picked
// account's saved token.
function sessionAtPick(account) {
    let stored = null;
    try { stored = localStorage.getItem('ov_token'); } catch { /* private mode */ }
    let active = null;
    try { active = localStorage.getItem('openvibe_active_account'); } catch { /* private mode */ }
    return { stored, active, cookie: pageCookieToken(), saved: savedTokenOf(account.id) || account.token };
}

/**
 * Whether the account picked at `at` may still become this browser's session once its check answered with `fresh` (the
 * renewed or refreshed token, or the saved one). A sign-out in another tab while the check was out removes the saved
 * account (the sign-out fanout clears openvibe_accounts, ov_token and the cookie); POST /api/auth/logout alone clears
 * the cookie; a switch replaces the stored token. Then the answer is not taken: a renewal would otherwise sign the
 * account back in and confirm it to the app. The cookie must be the one seen at the pick: the check went without
 * cookies (SESSION_CHECK), so its answer cannot have moved it, and a cookie equal to the fresh token is a sign-out
 * undone by some other late answer, not this check.
 */
function pickStillStands(account, at) {
    const now = sessionAtPick(account);
    if (savedTokenOf(account.id) !== at.saved) return false;
    if (now.stored !== at.stored) return false;
    return now.cookie === at.cookie;
}

async function selectAccount(account) {
    if (oauthConfirmInFlight) return;
    forgetRegistered();
    const at = sessionAtPick(account);
    // Validate the saved token first — refresh if expired (7-day grace)
    let validToken = account.token;
    let checked = null;
    try {
        const checkRes = await fetch(API_BASE + '/api/auth/me', {
            headers: { Authorization: 'Bearer ' + account.token },
            credentials: SESSION_CHECK,
        });
        if (checkRes.ok) {
            const { user } = await checkRes.json();
            if (!user || String(user.id) !== String(account.id)) return showAuthForm('login');
            // The check renewed the saved token (past half its lifetime): this account's session is the fresh one now.
            const fresh = renewalIn(checkRes);
            if (fresh) validToken = fresh;
            checked = user;
        } else {
            // Token expired or invalid — try refresh
            const refreshRes = await fetch(API_BASE + '/api/auth/refresh', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + account.token, 'Content-Type': 'application/json' },
                credentials: SESSION_CHECK,
            });
            if (refreshRes.ok) {
                const refreshData = await refreshRes.json();
                validToken = refreshData.token;
                if (refreshData.user && String(refreshData.user.id) !== String(account.id)) return showAuthForm('login');
                checked = refreshData.user || account;
            } else {
                // Refresh also failed — this account needs its password again. Keep it in the
                // list and prefill it instead of deleting it (deleting it is what made people
                // re-add their account over and over).
                prefillAccount(account, 'Welcome back, ' + (account.display_name || account.username) + ' — enter your password to continue.');
                return;
            }
        }
    } catch {
        // Network error — proceed with existing token and let the redirect handle it
    }

    // Signed out (or switched) in another tab while the check was out: nothing is saved, made active or sent to the app.
    if (!pickStillStands(account, at)) {
        toast('You signed out or switched account while this was open, so nothing was sent to the app. Sign in again to continue.', 'error');
        return showAuthForm('login');
    }
    if (checked) account = saveAccount(checked, validToken);

    // Set this as the active account
    localStorage.setItem('ov_token', validToken);
    localStorage.setItem('openvibe_active_account', account.id);
    setAuthCookie(validToken);

    await guardScheduledDeletion(validToken, () => continueAsAccount(account, validToken, at));
}

// ── A scheduled deletion is offered before any sign-in continues ─────────────
// Every sign-in path (a saved account, or the password form) asks the API whether a deletion is scheduled.
// If it is, the person sees the same "Keep my account" choice as the banner before being sent on; the choice
// cancels it through DELETE /api/v1/account/deletion and then continues the sign-in.
let keepNext = null;
function offerKeep(token, deletion, next) {
    keepNext = next;
    const note = document.getElementById('keep-note');
    const when = window.OpenVibeDeletion ? window.OpenVibeDeletion.bannerText(deletion.delete_after) : `Your account will be deleted on ${new Date(deletion.delete_after).toLocaleString()}.`;
    if (note) note.textContent = `${when} It stays usable until then.`;
    const keep = document.getElementById('keep-account-btn');
    const start = document.getElementById('start-new-account-btn');
    if (start) start.onclick = async () => {
        start.disabled = true;
        try {
            const sent = renewedToken(token);
            const response = await fetch(API_BASE + '/api/v1/account/deletion/start-new', {
                method: 'POST', headers: { Authorization: `Bearer ${sent}`, 'Content-Type': 'application/json' }, body: '{}',
                credentials: SESSION_CHECK,
            });
            adoptRenewal(sent, renewalIn(response));
            const body = await response.json();
            if (!response.ok) throw new Error(body.detail || 'Please sign in again and try once more.');
            if (note) note.textContent = 'Check your address for a private confirmation link. Your old account remains scheduled for deletion.';
        } catch (error) { toast(error.message, 'error'); start.disabled = false; }
    };
    const cont = document.getElementById('keep-continue');
    if (keep) {
        keep.disabled = false;
        keep.textContent = 'Keep my account';
        keep.onclick = async () => {
            keep.disabled = true;
            keep.textContent = 'Keeping…';
            let result = { ok: false, body: {} };
            try {
                const sent = renewedToken(token);
                result = window.OpenVibeDeletion ? await window.OpenVibeDeletion.cancelDeletion(sent, { onRenew: (fresh) => adoptRenewal(sent, fresh), credentials: SESSION_CHECK }) : result;
            } catch { /* offline */ }
            if (!result.ok && result.status !== 404) {
                keep.disabled = false;
                keep.textContent = 'Keep my account';
                toast((result.body && result.body.detail) || 'Could not keep the account. Try again.', 'error');
                return;
            }
            keep.textContent = 'Kept. Your account stays.';
            const go = keepNext;
            keepNext = null;
            setTimeout(() => { if (go) go(); }, 650);
        };
    }
    if (cont) cont.onclick = (e) => {
        if (e) e.preventDefault();
        const go = keepNext;
        keepNext = null;
        if (go) go();
    };
    setActivePanel('panel-keep', { showTabs: false, showExtras: false });
}

async function guardScheduledDeletion(token, next) {
    if (!token || !window.OpenVibeDeletion || typeof window.OpenVibeDeletion.deletionStatus !== 'function') return next();
    let deletion = null;
    // The read may renew the session (the page then sets the cookie to the fresh token): that renewal is carried to the confirm.
    const sent = renewedToken(token);
    try { deletion = await window.OpenVibeDeletion.deletionStatus(sent, { onRenew: (fresh) => adoptRenewal(sent, fresh), credentials: SESSION_CHECK }); } catch { /* offline: the sign-in still goes on */ }
    if (!deletion) return next();
    offerKeep(token, deletion, next);
}

/**
 * Make the httpOnly ov_sso cookie, which /sso/check reads for every other OpenVibe site, follow the ov_token page cookie
 * (POST /sso/sync). Its answer writes only ov_sso, to the page cookie the request carried, and never ov_token.
 * → { cookie, signedIn } once the server answered: `cookie` is the page cookie the request carried ('' for none), and
 * `signedIn` whether the server took it for a person's session and set ov_sso to it (false: it cleared ov_sso, as for a
 * session revoked since it was last checked). null when it did not answer (then nothing was written).
 */
async function mirrorSsoCookie() {
    const sent = pageCookieToken();
    if (sent === null) return null;
    // Marked before the request leaves (the ov_sso_unsettled cookie): its answer may name an account this page has left
    // by the time it lands, and the page that would correct that may be gone by then. The answer replaces the mark with
    // its own (bound to the ov_sso it wrote, which the page settles once the page cookie is still the one it carried) or
    // clears it with ov_sso. A request that got no answer leaves this page's mark standing: taking it back would be a
    // delete, which could erase the mark another answer, landing meanwhile, left beside its ov_sso. That ov_sso signs no
    // one in until the next try (back online, or this page opened again, settleSsoCookie) settles it.
    const own = setSsoMarkCookie();
    let res;
    try {
        res = await fetch(API_BASE + '/sso/sync', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', credentials: 'same-origin',
        });
    } catch { return null; }
    if (!res || !res.ok) return null;
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    // Settled only while the page cookie is still the one it carried and the mark is still the one this answer left
    // (body.mark, bound to the ov_sso it wrote and to this answer alone; none when it cleared ov_sso, and then no bound mark
    // may have come since). Another answer for the same session has a mark of its own, so the settling written below
    // never counts for one that lands after these checks (a late answer for this session after a sign-out).
    // Another /sso/sync answer can land between this answer's Set-Cookie and this line: an earlier request's, late, which
    // wrote the account before back to ov_sso with its own mark. Its mark is not this one, so it stays, and that ov_sso
    // signs no one in until it is asked again.
    const expected = body && typeof body.mark === 'string' && body.mark ? body.mark : null;
    // The mark must name the token this page read and checks below, not only be this answer's: the browser sends the page
    // cookie as it is when the request leaves, and another tab can switch it to B after the read and back to A before
    // the answer. That answer wrote B's ov_sso and B's mark; settling it would let a hidden frame on A's browser get B's
    // code. Checked before the reads below, so nothing waits between them and the settling.
    const forSent = expected ? await ssoMarkNamesToken(expected, sent) : true;
    const mark = ssoMarkValue();
    // When it cleared ov_sso it cleared the mark the request carried too, so only no mark (or this request's own) shows
    // nothing came since. Any other came after: a bound mark or the server's 'stale' one (a page load's refusal,
    // server/auth/session.js SSO_STALE_MARK), maybe over a late answer's ov_sso, or another request's page mark, which
    // may have replaced such a mark and is that request's to take back, not this one's. It stays until an answer clears it.
    // Settled, a bound mark is settled (ov_sso_settled, never a delete); a cleared one needs nothing. Either way an answer
    // landing after this read leaves its own mark standing: one bound to another ov_sso is not the value settled here, and
    // its answer cleared ov_sso_settled beside it.
    const settled = !!body && forSent && pageCookieToken() === sent && (expected ? mark === expected : (!mark || mark === own));
    if (settled) {
        if (expected) settleSsoMarkCookie(expected);
        try { localStorage.removeItem(SSO_UNSETTLED); } catch { /* private mode */ }
    }
    return { cookie: sent, signedIn: !!(body && body.signed_in === true), settled };
}

// Set while ov_sso may name an account this page is not (a late answer wrote it and the correction got no answer).
const SSO_UNSETTLED = 'ov_sso_unsettled';

/**
 * Ask that ov_sso follow the page cookie, when it may not (SSO_UNSETTLED, or the ov_sso_unsettled cookie mark). Settled
 * once an answer came and the page cookie is still the one it carried. A switch or a sign-out that lands while the
 * request is out moves the page cookie, and the late answer has made ov_sso the one before: it is asked again, as the
 * page cookie is now (a bounded number of times). Without an answer the marks stay and the next try (back online, or
 * this page opened again) asks again. Until then the browser is told it is signed out here (FedCM login status, which
 * needs no server), and the server takes ov_sso for no one while the cookie mark stands (server/auth/session.js
 * requestToken, silentSignInToken).
 */
async function settleSsoCookie() {
    let marked = null;
    try { marked = localStorage.getItem(SSO_UNSETTLED); } catch { /* private mode */ }
    if (!marked && !ssoMarkCookie()) return true;
    setSsoMarkCookie();
    for (let i = 0; i < 4; i++) {
        const answer = await mirrorSsoCookie();
        if (!answer) return false;
        if (answer.settled) return true;
    }
    markSsoUnsettled();
    return false;
}
function markSsoUnsettled() {
    setSsoMarkCookie();
    try { localStorage.setItem(SSO_UNSETTLED, '1'); } catch { /* private mode */ }
    try { if (navigator.login && typeof navigator.login.setStatus === 'function') navigator.login.setStatus('logged-out'); } catch { /* not offered */ }
}
try { window.addEventListener('online', () => { settleSsoCookie(); }); } catch { /* no window events */ }

/**
 * ov_sso could not be made to follow the page cookie: sign out here rather than be seen as the wrong account. Both
 * cookies are cleared (POST /api/auth/logout); when that gets no answer either, ov_sso may still name the account a late
 * answer wrote, so it is marked for settleSsoCookie.
 */
async function dropSessionCookies() {
    clearAuthCookie();
    let cleared = false;
    try {
        // keep_session: only the cookies go; the sessions stay this browser's saved accounts.
        const res = await fetch(API_BASE + '/api/auth/logout', { method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keep_session: true }) });
        cleared = !!(res && res.ok);
    } catch { /* offline */ }
    if (!cleared) markSsoUnsettled();
}

/**
 * Make the server's session cookies this account's, outside an app sign-in (there /oauth/confirm sets them). The
 * chooser's checks go without cookies (SESSION_CHECK) and the page can write only ov_token: the httpOnly ov_sso cookie
 * that /sso/check reads still named the account before the switch. Once the pick stood and the page cookie is this
 * account's, POST /sso/sync makes ov_sso the same session. → { token } when the switch stands on both cookies;
 * { moved: true } when a sign-out or another switch landed meanwhile (that one wins); { failed: true } when the server
 * did not answer, after the pick was undone; { ended: true } when the server no longer takes this account's session
 * (revoked since the check), after the pick was undone.
 *
 * - The answer writes ov_sso only, and only to the page cookie its request carried. A sign-out or a switch that landed
 *   while it was out shows as a page cookie other than that one when it arrives: ov_sso is asked to follow the page
 *   cookie again (cleared after a sign-out, the other account after a switch), so a late answer never undoes either.
 *   Should that not settle, POST /api/auth/logout clears both: signed out rather than seen as the wrong account; and
 *   should that get no answer either, ov_sso is asked to follow again once the browser is back online.
 * - No answer (offline, refused): ov_sso still names the account before the pick, so the switch is not announced as
 *   done. The page is put back as it was at the pick (`at`: the stored token, the active account and the page cookie),
 *   unless something else changed it meanwhile.
 * - An answer that this page cookie is no session (signed_in: false): the server cleared ov_sso, and other sites see
 *   no one. The switch is not announced; the page is put back as at the pick and ov_sso asked to follow that.
 */
async function carrySessionCookies(account, token, at) {
    const sent = sessionStillIs(token);
    if (!sent) return { moved: true };
    const standsAs = () => {
        let stored = null, active = null;
        try { stored = localStorage.getItem('ov_token'); active = localStorage.getItem('openvibe_active_account'); } catch { /* private mode */ }
        return stored === sent && String(active) === String(account.id) && savedTokenOf(account.id) === sent && pageCookieToken() === sent;
    };
    let mirrored = await mirrorSsoCookie();
    if (mirrored === null) {
        if (at && standsAs()) undoPick(at);
        return { failed: true };
    }
    for (let i = 0; i < 3 && !mirrored.settled; i++) {
        mirrored = await mirrorSsoCookie();
        if (mirrored === null) break;
    }
    if (mirrored === null || !mirrored.settled) {
        await dropSessionCookies();
        return { moved: true };
    }
    if (!standsAs()) return { moved: true };
    if (!mirrored.signedIn) {
        if (at) undoPick(at);
        markSsoUnsettled();
        await settleSsoCookie();
        return { ended: true };
    }
    return { token: sent };
}

/** The page as it was when the chooser was pressed (sessionAtPick): the stored token, the active account, the page cookie. */
function undoPick(at) {
    try {
        if (at.stored) localStorage.setItem('ov_token', at.stored); else localStorage.removeItem('ov_token');
        if (at.active) localStorage.setItem('openvibe_active_account', at.active); else localStorage.removeItem('openvibe_active_account');
    } catch { /* private mode */ }
    if (at.cookie) setAuthCookie(at.cookie); else clearAuthCookie();
}

/** The part of a saved-account sign-in that leaves this page (an OAuth app, or back to the site). */
async function continueAsAccount(account, validToken, at) {
    if (isOAuth) {
        // Call /oauth/confirm to get the redirect URL (after the purposes step, when the app asks for permission)
        try {
            oauthConfirmInFlight = true;
            const { res, data } = await confirmWithPurposes(validToken);
            if (!res.ok) {
                if (res.status === 401) {
                    prefillAccount(account, 'Welcome back, ' + (account.display_name || account.username) + ' — enter your password to continue.');
                    return;
                }
                if (res.status === 403) {
                    clearLocalAuthState();
                    toast('Authorization denied for this account. Please sign in again.', 'error');
                    removeAccount(account.id);
                    return;
                }
                throw new Error(data.error_description || data.error || 'Authorization failed');
            }
            if (!data.redirect || isLoginLikeRedirect(data.redirect)) {
                throw new Error('Invalid redirect target returned by OAuth server');
            }
            toast('Redirecting as ' + (account.display_name || account.username) + '...', 'success');
            setTimeout(() => window.location.href = viaFanout(data.redirect, oauthClientId()), 400);
        } catch (err) {
            toast(err.message, 'error');
        } finally {
            oauthConfirmInFlight = false;
        }
    } else {
        // Not an app sign-in: this account is the active one now, once the server's session cookies say so too.
        const carried = await carrySessionCookies(account, validToken, at);
        if (carried.failed) {
            toast('OpenVibe.Network did not answer, so you are still signed in as before. Try again.', 'error');
            return showChooser();
        }
        if (carried.ended) {
            prefillAccount(account, 'This sign-in of ' + escapeHtml(account.display_name || account.username) + ' has ended — enter your password to continue.');
            return;
        }
        if (!carried.token) {
            toast('You signed out or switched account while this was open. Sign in again to continue.', 'error');
            return showAuthForm('login');
        }
        // Back where the person came from: a site's sign-in (its account menu) continues as it there (rememberChoice).
        rememberChoice(account.id);
        toast('Switched to ' + escapeHtml(account.display_name || account.username), 'success');
        goBack(300);
    }
}

// Password toggle
function togglePw(btn) {
    const input = btn.previousElementSibling;
    input.type = input.type === 'password' ? 'text' : 'password';
    btn.innerHTML = input.type === 'password' ? '<i data-ov-icon="eye" aria-hidden="true"></i>' : '<i data-ov-icon="eye-off" aria-hidden="true"></i>';
    btn.setAttribute('aria-label', input.type === 'password' ? 'Show password' : 'Hide password');
}

// The dealt names' cards (names-first.js) are fetched only by a page that shows them: nobody else loads any of it.
function withNames(then, failed = () => {}) {
    if (typeof firstNames === 'function') return then();
    const s = document.createElement('script');
    s.src = '/js/names-first.js';
    s.onload = () => (typeof firstNames === 'function' ? then() : failed());
    s.onerror = failed;
    document.head.appendChild(s);
}

let registrationPolicy;
async function loadUsernamePolicy() {
    if (registrationPolicy) return;
    try {
        const res = await fetch(API_BASE + '/api/auth/username/policy');
        if (!res.ok) return;
        const data = await res.json();
        if (!Number.isInteger(data.min_length) || !Number.isInteger(data.max_length)) return;
        registrationPolicy = data;
        document.getElementById('register-username-rule').textContent = usernameInput.hint(data) + ' You can edit capitalization later.';
        // Names dealt (switch on): the cards above the form, the field filled from them (names-first.js).
        if (data.names_dealt === true) withNames(() => signupNames(document.getElementById('register-username')));
    } catch { /* The registration endpoint still checks the authoritative policy. */ }
}

// Show message
function showMsg(id, text, type) {
    const el = document.getElementById(id);
    el.textContent = text;
    el.className = 'message visible ' + type;
    setTimeout(() => el.classList.remove('visible'), 5000);
}

// Toast
function toast(text, type = 'success') {
    const el = document.getElementById('toast');
    el.innerHTML = text;
    el.className = 'login-toast ' + type + ' show';
    setTimeout(() => el.classList.remove('show'), 3000);
}

// Button ripple
function ripple(btn, e) {
    const r = document.createElement('span');
    r.className = 'ripple';
    const rect = btn.getBoundingClientRect();
    r.style.left = (e.clientX - rect.left - 10) + 'px';
    r.style.top = (e.clientY - rect.top - 10) + 'px';
    r.style.width = r.style.height = '20px';
    btn.appendChild(r);
    setTimeout(() => r.remove(), 600);
}

// safe-redirect:begin
// Where a sign-in may send the browser: a path on this site, this origin, or https on a zone
// OpenVibe owns (server/auth/sso-owned.js). Never javascript:/data:, never another host.
const OV_OWNED_ZONES = ['openvibe.network', 'openvibe.live', 'openvibe.tools', 'openvibe.media', 'openvibe.games', 'openvibe.community', 'openvibe.space', 'openvibe.chat', 'openvibe.codes', 'openvibe.blog', 'openvibe.wiki', 'openvibe.news', 'openvibe.reviews', 'openvibe.tips', 'openvibe.vip', 'openvibe.trade', 'openvibe.host', 'openvibe.deals', 'openvibe.coupons', 'openre.stream', 'open.shoes', 'openvibe.today', 'openvibe.vision', 'openvibe.domains', 'openvibe.report', 'openvibe.meme', 'openvibe.casino', 'openvibe.surf', 'openvibe.fun', 'openvibe.tours', 'openvibe.exchange', 'openvibe.cam', 'openvibe.design', 'openvibe.computer', 'openvibe.email', 'openvibe.link', 'openvibe.locker', 'openvibe.my', 'openvibe.party', 'openvibe.studio', 'openvibe.compare', 'openvibe.directory', 'openvibe.markets', 'openvibe.expert', 'openvibe.finance'];
const OV_USER_CONTENT_ZONES = ['openvibe.host', 'openvibe.link']; // tenant sites: only the apex is ours
function safeReturnUrl(raw) {
    const s = String(raw == null ? '' : raw);
    if (!s || /[\\\u0000-\u001f\u007f]/.test(s)) return '/';
    if (s.startsWith('/') && !s.startsWith('//')) return s;
    try {
        const u = new URL(s);
        if (u.username || u.password) return '/';
        if (u.origin === window.location.origin) return u.toString();
        const h = u.hostname.toLowerCase();
        if (u.protocol === 'https:' && (['connect.openvibe.website', 'connect.openvibe.link'].includes(h) || OV_OWNED_ZONES.some(z => h === z || (h.endsWith('.' + z) && !OV_USER_CONTENT_ZONES.includes(z))))) return u.toString();
        const local = /^(localhost|127\.0\.0\.1)$/;
        if (u.protocol === 'http:' && local.test(h) && local.test(window.location.hostname)) return u.toString();
    } catch (e) { /* not a URL */ }
    return '/';
}
// safe-redirect:end

// The first-party sites this page may send people back to (?return=): the manifests' and the admin list's origins
// (GET /api/auth/return-origins). The owned zones above stay the floor when that cannot be read.
let returnOrigins = new Set();
const returnOriginsReady = fetch(`${API_BASE}/api/auth/return-origins`, { credentials: 'omit' })
    .then(r => (r.ok ? r.json() : null))
    .then((d) => { if (d && Array.isArray(d.origins)) returnOrigins = new Set(d.origins.map(String)); })
    .catch(() => {});

// Get return URL (non-OAuth)
function getReturnUrl() {
    const raw = requestedReturn();
    const safe = safeReturnUrl(raw);
    if (safe !== '/' || !raw || /[\\\u0000-\u001f\u007f]/.test(String(raw))) return safe;
    try {
        const u = new URL(String(raw));
        if (u.protocol === 'https:' && !u.username && !u.password && returnOrigins.has(u.origin)) return u.toString();
    } catch { /* not a URL */ }
    return '/';
}
/** Leave for the return URL once the list of sites is known (at most a short wait). */
function goBack(delayMs) {
    const wait = new Promise(r => setTimeout(r, 1500));
    Promise.race([returnOriginsReady, wait]).then(() => setTimeout(() => { window.location.href = viaFanout(getReturnUrl()); }, delayMs || 0));
}

// After any successful sign-in the browser runs the sign-in-everywhere chain (/sso/fanout):
// one silent hop through each first-party site so the account is signed in on all of them,
// then on to where the user was going. An OAuth client that just got its code is skipped
// (it is about to sign in with that code).
function viaFanout(url, skipClient) {
    // Sites now pick the session up on their own (hidden /sso/check + silent sign-in when they
    // are opened), so the chain only runs when explicitly asked for.
    if (params.get('everywhere') !== '1') return url;
    if (!url || /[?&]error=/.test(String(url))) return url;
    const u = new URL('/sso/fanout', window.location.origin);
    u.searchParams.set('next', String(url));
    if (skipClient) u.searchParams.set('skip', skipClient);
    return u.toString();
}
function oauthClientId() { return params.get('client_id') || ''; }

// ── Login Handler ───────────────────────────────────────────
async function handleLogin(e) {
    e.preventDefault();
    const btn = document.getElementById('login-submit');
    btn.classList.add('loading');
    btn.textContent = 'Signing in...';
    ripple(btn, e);

    const form = new FormData(e.target);
    try {
        const res = await fetch(API_BASE + '/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: form.get('username'), password: form.get('password'), reauth: isReauth }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Login failed');

        if (data.mfa_required) {
            e.target.reset();
            showMfaChallenge();
            return;
        }

        // Store token & save account
        localStorage.setItem('ov_token', data.token);
        setAuthCookie(data.token);
        saveAccount(data.user, data.token);

        // If a deletion is scheduled, the same "Keep my account" choice comes before this sign-in continues.
        await guardScheduledDeletion(data.token, () => finishSignIn(data));
    } catch (err) {
        showMsg('login-msg', err.message, 'error');
        btn.innerHTML = (isReauth ? 'Sign In Again' : 'Sign In') + ' ' + ARROW_RIGHT;
        btn.classList.remove('loading');
    } finally {
        oauthConfirmInFlight = false;
    }
}

/** Leave the sign-in page for an OAuth app, or back where the person came from (after the password form). */
async function finishSignIn(data) {
    try {
        if (isOAuth) {
            oauthConfirmInFlight = true;
            // Confirm OAuth with the new token (after the purposes step, when the app asks for permission)
            const { res: confirmRes, data: confirmData } = await confirmWithPurposes(data.token);
            if (!confirmRes.ok) {
                if (confirmRes.status === 401 || confirmRes.status === 403) {
                    clearLocalAuthState();
                    throw new Error('Session invalid during redirect. Please sign in again.');
                }
                throw new Error(confirmData.error_description || confirmData.error || 'Authorization failed');
            }
            if (!confirmData.redirect || isLoginLikeRedirect(confirmData.redirect)) {
                throw new Error('Invalid redirect target returned by OAuth server');
            }
            toast('Welcome back, ' + (data.user.display_name || data.user.username) + '! <span class="ov-mark" data-size="16" data-static="1"></span>');
            setTimeout(() => window.location.href = viaFanout(confirmData.redirect, oauthClientId()), 800);
        } else {
            rememberChoice(data.user.id);
            toast('Welcome back, ' + escapeHtml(data.user.display_name || data.user.username) + '! <span class="ov-mark" data-size="16" data-static="1"></span>');
            goBack(800);
        }
    } catch (err) {
        showMsg('login-msg', err.message, 'error');
        const btn = document.getElementById('login-submit');
        if (btn) {
            btn.innerHTML = (isReauth ? 'Sign In Again' : 'Sign In') + ' ' + ARROW_RIGHT;
            btn.classList.remove('loading');
        }
    } finally {
        oauthConfirmInFlight = false;
    }
}

// ── Register Handler ────────────────────────────────────────
// The account this page has just made, kept while its app sign-in is still to finish: a second press of Create Account
// with the same username continues as it, instead of asking the server for a username that is now its own. Only while
// it is still this browser's session: a sign-out, another account or a guest (here or in another tab) drops it, so a
// retry never sends its token to /oauth/confirm, which would set that account's session cookie again. The account was
// made with the email and password of the first press: a second press that changed either is told so, instead of
// going on as an account whose address and password are not the ones the person typed last.
let registeredHere = null;
function forgetRegistered() { registeredHere = null; }

/**
 * The kept account's sign-in answer for this username, when it is still the active session; null otherwise. Throws
 * when the username is the kept one but the email or password differs from what the account was made with.
 */
function registeredRetry(username, email, password) {
    const kept = registeredHere;
    if (!kept || !kept.data || !kept.data.token || !kept.data.user) return null;
    let active = null;
    try { active = localStorage.getItem('openvibe_active_account'); } catch { /* private mode */ }
    if (!sessionStillIs(kept.data.token) || String(active) !== String(kept.data.user.id)) { forgetRegistered(); return null; }
    if (String(kept.username).toLowerCase() !== String(username || '').toLowerCase()) return null;
    if (kept.email !== String(email || '') || kept.password !== String(password || '')) {
        throw new Error(`@${kept.data.user.username || kept.username} was made a moment ago with the email and password you typed first. Type those again to continue, or change them on your account page once you are in.`);
    }
    return kept.data;
}

// The email field says at once whether mail can arrive there (email-check.js); a refused save says it there too.
const registerEmailCheck = typeof OpenVibeEmailCheck !== 'undefined'
    ? OpenVibeEmailCheck.attach(document.getElementById('register-email'), document.getElementById('register-email-check')) : { show() {} };

async function handleRegister(e) {
    e.preventDefault();
    const btn = document.getElementById('register-submit');
    const form = new FormData(e.target);
    const username = form.get('username');

    const usernameError = usernameInput.problem(username, registrationPolicy);
    if (usernameError) {
        showMsg('register-msg', usernameError, 'error');
        return;
    }

    if (form.get('password') !== form.get('password_confirm')) {
        showMsg('register-msg', 'Passwords do not match', 'error');
        return;
    }

    btn.classList.add('loading');
    btn.textContent = 'Creating...';
    ripple(btn, e);

    try {
        let data = isOAuth ? registeredRetry(username, form.get('email'), form.get('password')) : null;
        if (!data) {
            const res = await fetch(API_BASE + '/api/auth/register', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: form.get('username'),
                    email: form.get('email') || undefined,
                    password: form.get('password'),
                }),
            });
            data = await res.json();
            if (!res.ok && /^email\./.test(data.code || '')) {
                registerEmailCheck.show(data);
                document.getElementById('register-email')?.focus();
                throw Object.assign(new Error(data.error), { underField: true });
            }
            if (!res.ok) throw new Error(data.error || 'Registration failed');

            localStorage.setItem('ov_token', data.token);
            setAuthCookie(data.token);
            saveAccount(data.user, data.token);
            registeredHere = { username, email: String(form.get('email') || ''), password: String(form.get('password') || ''), data };
        }

        if (isOAuth) {
            oauthConfirmInFlight = true;
            // The same confirm as a sign-in (finishSignIn): an app that asks permission (consent:<purpose>) or for one
            // email address gets the person's answer on this page first, then sends them back with its redirect.
            const { res: confirmRes, data: confirmData } = await confirmWithPurposes(data.token);
            if (!confirmRes.ok) {
                if (confirmRes.status === 401 || confirmRes.status === 403) {
                    forgetRegistered();
                    clearLocalAuthState();
                    throw new Error('Session invalid during redirect. Please sign in again.');
                }
                throw new Error(confirmData.error_description || confirmData.error || 'Authorization failed');
            }
            if (!confirmData.redirect || isLoginLikeRedirect(confirmData.redirect)) {
                throw new Error('Invalid redirect target returned by OAuth server');
            }
            toast('Account created! Welcome to the network <span class="ov-mark" data-size="16" data-static="1"></span>');
            setTimeout(() => window.location.href = viaFanout(confirmData.redirect, oauthClientId()), 800);
        } else {
            toast('Account created! Welcome to the network <span class="ov-mark" data-size="16" data-static="1"></span>');
            setTimeout(() => window.location.href = viaFanout(getReturnUrl()), 800);
        }
    } catch (err) {
        if (!err.underField) showMsg('register-msg', err.message, 'error');
        btn.innerHTML = 'Create Account <span class="ov-mark" data-size="16" data-static="1"></span>';
        btn.classList.remove('loading');
    } finally {
        oauthConfirmInFlight = false;
    }
}

async function handleForgotPassword(e) {
    e.preventDefault();
    const btn = document.getElementById('forgot-submit');
    const form = new FormData(e.target);
    btn.classList.add('loading');
    btn.textContent = 'Sending...';
    ripple(btn, e);

    try {
        const res = await fetch(API_BASE + '/api/auth/forgot-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: form.get('email') }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Unable to send reset link');
        showMsg('forgot-msg', data.message || 'If that email exists, a reset link has been sent.', 'success');
        e.target.reset();
    } catch (err) {
        showMsg('forgot-msg', err.message, 'error');
    } finally {
        btn.innerHTML = 'Send Reset Link <i data-ov-icon="mail" aria-hidden="true"></i>';
        btn.classList.remove('loading');
    }
}

async function validateResetToken(token) {
    const res = await fetch(API_BASE + '/api/auth/reset-password/validate?token=' + encodeURIComponent(token));
    const data = await res.json();
    if (!res.ok || !data.valid) throw new Error(data.error || 'Invalid or expired reset link');
    return data;
}

async function handleResetPassword(e) {
    e.preventDefault();
    const btn = document.getElementById('reset-submit');
    const form = new FormData(e.target);

    if (form.get('new_password') !== form.get('confirm_password')) {
        showMsg('reset-msg', 'Passwords do not match', 'error');
        return;
    }

    btn.classList.add('loading');
    btn.textContent = 'Resetting...';
    ripple(btn, e);

    try {
        const res = await fetch(API_BASE + '/api/auth/reset-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: form.get('token'), new_password: form.get('new_password') }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Password reset failed');
        showMsg('reset-msg', data.message || 'Password reset complete. You can sign in now.', 'success');
        setTimeout(() => {
            params.delete('token');
            const cleanUrl = window.location.pathname === '/reset-password' ? '/login' : window.location.pathname;
            window.history.replaceState({}, '', cleanUrl);
            showAuthForm('login');
        }, 1200);
    } catch (err) {
        showMsg('reset-msg', err.message, 'error');
    } finally {
        btn.innerHTML = 'Reset Password <i data-ov-icon="lock" aria-hidden="true"></i>';
        btn.classList.remove('loading');
    }
}

// Anonymous mode
async function continueAnonymous() {
    try {
        const res = await fetch(API_BASE + '/api/auth/anon-session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed');
        forgetRegistered();
        clearAuthCookie();
        localStorage.removeItem('ov_token');
        saveAnonAccount(data.user, data.token);

        toast('Browsing as Anonymous #' + data.user.anon_number);
        setTimeout(() => window.location.href = viaFanout(getReturnUrl()), 600);
    } catch (err) {
        toast(err.message, 'error');
    }
}

// ── Sign-in apps (plan §AB.20) ───────────────────────────────
// The buttons themselves are in the server's HTML (server/auth/providers/page.js), so the page is indexable. This asks
// for the same list again: a provider the owner switched on since the cached page, an app's authorize query that each
// button must carry back, and the refusals (?error=) the callback redirects here with.
let signInProviders = null;
const PROVIDER_GLYPH = {
    google: { brand: 'google' }, discord: { brand: 'discord' }, twitch: { brand: 'twitch' }, github: { brand: 'github' },
    apple: { brand: 'apple' }, steam: { brand: 'steam' }, kick: { brand: 'kick' }, x: { brand: 'x' },
    facebook: { brand: 'facebook' }, microsoft: { icon: 'window' }, roblox: { icon: 'game' },
};
function providerGlyph(id) {
    const g = PROVIDER_GLYPH[id] || { icon: 'globe' };
    return g.brand ? `<i data-ov-brand="${g.brand}" aria-hidden="true"></i>` : `<i data-ov-icon="${g.icon}" aria-hidden="true"></i>`;
}
function providerStartUrl(id) {
    const u = new URL('/api/auth/connect/' + encodeURIComponent(id), window.location.origin);
    if (isOAuth) u.searchParams.set('app', window.location.search.replace(/^\?/, ''));
    else {
        const back = requestedReturn();
        if (back) u.searchParams.set('return', back);
        if (params.get('everywhere') === '1') u.searchParams.set('everywhere', '1');
    }
    return u.toString();
}
// The provider buttons belong to signing in and making an account, not to a reset, an app's permissions or the
// saved-accounts chooser (which has its own "Use another account"); an empty block is never shown.
function providersBelongHere() {
    const active = document.querySelector('.form-panel.active');
    return !!active && (active.id === 'panel-login' || active.id === 'panel-register');
}
function renderProviderButtons(list) {
    // The server leaves an empty, hidden block when it offered none (page.js MOUNT): a provider back since this page
    // was drawn (or cached) is filled in here. With none offered now the block empties and hides, and stays to be filled.
    const el = document.getElementById('signin-providers');
    if (!el) return;
    if (!list.length) { el.innerHTML = ''; el.hidden = true; return; }
    const names = list.map(p => p.name);
    const sentence = names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}`
        : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    // The same markup as the server's (server/auth/providers/page.js): one provider says "Sign in with Steam"; two
    // or more sit two to a row and show their names, the full words kept for screen readers.
    const many = list.length > 1;
    const button = (p) => `<a class="provider-btn" href="${escapeHtml(providerStartUrl(p.id))}" data-provider="${escapeHtml(p.id)}" rel="nofollow"${many ? ` aria-label="Sign in with ${escapeHtml(p.name)}" title="${escapeHtml(p.name)}"` : ''}>${providerGlyph(p.id)}<span>${many ? '' : 'Sign in with '}${escapeHtml(p.name)}</span></a>`;
    // Under the forms, opened by its own "or continue with"; two or more are a row of marks (12-10, as the server's).
    el.innerHTML = `<div class="divider providers-or"><span>or continue with</span></div>
        <h2 class="providers-head${many ? ' sr-only' : ''}" id="providers-head">Sign in to OpenVibe with ${escapeHtml(sentence)}</h2>
        <div class="provider-list${many ? ' is-marks' : ''}">${list.map(button).join('')}</div>
        <p class="providers-note">New here? Your first sign-in with any of these makes your account.</p>`;
    el.setAttribute('aria-labelledby', 'providers-head');
    el.hidden = !providersBelongHere();
}
const PROVIDER_ERRORS = {
    state_mismatch: 'That sign-in link was not the one this browser started. Please try again.',
    state_expired: 'That sign-in took too long (more than ten minutes) or was already used. Please try again.',
    email_taken: 'This email has an OpenVibe account: sign in to it, then link',
    email_shared: 'This address is on two accounts. Sign in with the username of the account you want, then manage its addresses in your account settings.',
    banned: 'This account cannot sign in.',
    account_deleted: 'This account no longer exists.',
    session_gone: 'Your session ended before the link finished. Sign in and try again.',
    mfa_unavailable: 'Two-factor sign-in cannot be checked right now. Sign in with your password instead.',
    provider_access_denied: 'You cancelled on the provider’s page. No account was created.',
};
// The provider switched off OpenVibe's app there (plan new 31): say so, and point at the ways in that still work.
const providerUnavailable = (name) => `Sign in with ${name} is not working right now. Use your password or another way in.`;
const PROVIDER_NAMES = { google: 'Google', discord: 'Discord', steam: 'Steam', twitch: 'Twitch', github: 'GitHub', apple: 'Apple', microsoft: 'Microsoft', kick: 'Kick', x: 'X', roblox: 'Roblox', facebook: 'Facebook' };
function showProviderError() {
    const code = params.get('error');
    if (!code || !/^(state_|email_taken|email_shared|banned|account_deleted|session_gone|mfa_unavailable|provider_|openid_|id_token_)/.test(code)) return false;
    const provider = params.get('provider') || '';
    const name = PROVIDER_NAMES[provider] || 'that app';
    let text;
    if (code === 'email_taken') {
        // The provider verified this address before the redirect; it is the person's own, and this sentence is the
        // whole point (ADR-029: never link or merge by email automatically).
        const email = params.get('email') || '';
        text = `${email ? escapeHtml(email) + ' already has' : 'This email has'} an OpenVibe account: sign in to it below, then link ${escapeHtml(name)} from your account page.`;
    } else if (code.startsWith('provider_')) {
        text = code === 'provider_unavailable' ? providerUnavailable(escapeHtml(name))
            : PROVIDER_ERRORS[code] || `${escapeHtml(name)} could not finish the sign-in. Please try again.`;
    } else if (code.startsWith('id_token') || code.startsWith('openid_')) {
        text = `${escapeHtml(name)} answered in a way this site does not trust, so nothing was signed in. Please try again.`;
    } else {
        text = PROVIDER_ERRORS[code] || 'That sign-in did not finish. Please try again.';
    }
    showAuthForm('login');
    showMsg('login-msg', text, 'error');
    return true;
}
function loadSignInProviders() {
    return fetch(`${API_BASE}/api/auth/connect`, { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : null))
        .then((d) => { signInProviders = d && Array.isArray(d.providers) ? d.providers : null; if (signInProviders) renderProviderButtons(signInProviders); return signInProviders; })
        .catch(() => { signInProviders = []; return signInProviders; });
}

// Back or Forward can bring this page back from the browser's back-forward cache without running it again: the providers
// it shows were read when it was first drawn (an empty place when none was offered then). Read them again, so one that
// is back, or gone, since is drawn as it is now.
function refreshProvidersOnShow(event) {
    if (event && event.persisted) loadSignInProviders();
}
window.addEventListener('pageshow', refreshProvidersOnShow);

// ── Page Init ───────────────────────────────────────────────
(function init() {
    loadSignInProviders();
    settleSsoCookie();
    const accounts = getSavedAccounts();
    hasAccounts = accounts.length > 0;
    const resetToken = params.get('token');

    const restartToken = params.get('restart');
    if (restartToken) {
        showAuthForm('register');
        window.history.replaceState(null, '', '/login?tab=register');
        fetch(API_BASE + '/api/v1/account/deletion/start-new/confirm', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: restartToken }),
        }).then(async (response) => {
            const body = await response.json();
            if (!response.ok) throw new Error(body.detail || 'This link could not be used.');
            toast('The address is ready for a new account. Your old account remains scheduled for deletion.', 'success');
        }).catch((error) => { showAuthForm('login'); toast(error.message, 'error'); });
        return;
    }

    // Before any panel is chosen (first paint); setPrimaryExtrasVisible keeps it so on every later panel.
    hideGuestOnAccountReturn();

    // A new account's cards (names-first.js), then on exactly as without them: an app's confirm, or the return. Only
    // with the session the provider's callback set: a crafted link without one is the ordinary sign-in, never a bounce.
    if (window.location.pathname === '/admin/names-preview') return void withNames(() => firstNames(null, { preview: true }));
    if (params.get('names') === 'first' && pageCookieToken()) {
        const goOn = () => {
            if (!isOAuth) return goBack();
            params.delete('names');
            params.delete('signed_in');
            window.history.replaceState({}, '', window.location.pathname + '?' + params.toString());
            adoptSignedInProvider();
        };
        // Without the cards' script the page goes on at once, as without cards.
        withNames(() => firstNames(goOn), goOn);
        return;
    }

    if (window.location.pathname === '/forgot-password') {
        showForgotForm();
        return;
    }

    if (window.location.pathname === '/reset-password' || resetToken) {
        showResetForm(resetToken || '');
        if (resetToken) {
            validateResetToken(resetToken)
                .then((data) => {
                    document.getElementById('reset-note').textContent = `Choose a new password for @${data.username}.`;
                })
                .catch((err) => {
                    showMsg('reset-msg', err.message, 'error');
                    document.getElementById('reset-submit').disabled = true;
                    document.getElementById('reset-submit').classList.add('loading');
                    document.getElementById('reset-submit').textContent = 'Reset Link Invalid';
                });
        } else {
            showMsg('reset-msg', 'Missing reset token. Request a new reset link to continue.', 'error');
            document.getElementById('reset-submit').disabled = true;
            document.getElementById('reset-submit').classList.add('loading');
            document.getElementById('reset-submit').textContent = 'Reset Link Required';
        }
        return;
    }

    // A refusal from a provider comes back here with ?error=: say what happened and show the password form.
    if (showProviderError()) return;

    // Direct link to the create-account tab (e.g. landing page CTA)
    if (params.get('tab') === 'register') {
        showAuthForm('register');
        return;
    }

    // A real re-authentication: the password form every time, even with saved accounts and even for an app's
    // silent continue. add_account=1 would hand back the existing session with its old auth_time.
    if (isReauth) {
        showAuthForm('login');
        const username = reauthUsername(accounts);
        if (username) prefillUsername(username);
        else {
            const field = document.querySelector('#login-form input[name="username"]');
            if (field) field.focus();
        }
        const tabs = document.getElementById('auth-tabs');
        if (tabs) tabs.style.display = 'none';
        const note = document.getElementById('reauth-note');
        if (note) note.hidden = false;
        const submit = document.getElementById('login-submit');
        if (submit) submit.innerHTML = 'Sign In Again ' + ARROW_RIGHT;
        const back = document.getElementById('login-back');
        if (back) back.style.display = 'none';
        return;
    }

    // A site's account menu (the shared navbar): switch to one of this browser's accounts, then back through the site's
    // sign-in, which continues as it. An account not saved here (or signed out) gets its sign-in, the name filled in.
    const switchTo = params.get('switch_to');
    if (switchTo && !isOAuth) {
        const account = accounts.find(a => String(a.id) === String(switchTo));
        if (account) {
            renderChooser();
            showChooser();
            const subtitle = document.getElementById('chooser-subtitle');
            if (subtitle) subtitle.textContent = `Switching to ${account.display_name || account.username}…`;
            selectAccount(account);
            return;
        }
        showAuthForm('login');
        prefillUsername(params.get('login_hint'));
        return;
    }
    // "Add another account" (a site's menu) and "use another account" (an app's prompt=login): the sign-in form.
    if (params.get('add_account') === '1' || params.get('prompt') === 'login') {
        showAuthForm('login');
        prefillUsername(params.get('login_hint'));
        return;
    }

    if (hasAccounts) {
        // Show account chooser
        renderChooser();
        showChooser();
    } else {
        // No saved accounts — show login form directly
        document.getElementById('panel-chooser').classList.remove('active');
        document.getElementById('auth-tabs').style.display = '';
        document.getElementById('panel-login').classList.add('active');
        prefillUsername(params.get('login_hint'));
    }
})();

// ── Back from a provider (plan §AB.20) ─────────────────────
// A provider sign-in set this browser's session before the callback redirected here. The page reads the session
// token (the ov_token cookie is readable; the provider's callback set it) and continues exactly as a password
// sign-in would for an app: its consent, then its code.
async function adoptSignedInProvider() {
    const cookie = (document.cookie.match(/(?:^|; )ov_token=([^;]*)/) || [])[1];
    if (!cookie) return false;
    const token = decodeURIComponent(cookie);
    try {
        const res = await fetch(API_BASE + '/api/auth/me', { headers: { Authorization: 'Bearer ' + token } });
        if (!res.ok) return false;
        const data = await res.json();
        if (!data || !data.user) return false;
        setAuthCookie(token);
        localStorage.setItem('ov_token', token);
        saveAccount(data.user, token);
        return await finishSignIn({ token, user: data.user });
    } catch { return false; }
}
// A provider's callback with an app's query comes back with signed_in=1: continue for that app without another click.
if (params.get('signed_in') === '1' && isOAuth && !(params.get('names') === 'first' && pageCookieToken())) {
    params.delete('signed_in');
    window.history.replaceState({}, '', window.location.pathname + (params.toString() ? '?' + params.toString() : ''));
    adoptSignedInProvider();
}

// Pending sign-in lives only in the server's short-lived HttpOnly cookie.
function showMfaChallenge() {
    networkPasskeys.library().then(lib => lib.WebAuthnAbortService.cancelCeremony()).catch(() => {});
    const previous = document.getElementById('mfa-login');
    if (previous) previous.remove();
    const form = document.createElement('form');
    form.id = 'mfa-login';
    form.innerHTML = '<label>Authenticator or recovery code <input name="code" autocomplete="one-time-code" required maxlength="30"></label><label><input name="remember" type="checkbox"> Remember this browser for 30 days</label><button class="ovk-btn ovk-btn--primary" type="submit">Continue</button><p role="status"></p>';
    document.getElementById('login-form').hidden = true;
    document.getElementById('login-form').after(form);
    form.elements.code.focus();
    form.addEventListener('submit', async e => {
        e.preventDefault();
        const button = form.querySelector('button');
        button.disabled = true;
        try {
            const res = await fetch(API_BASE + '/api/auth/mfa/verify', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: form.elements.code.value, remember: form.elements.remember.checked }) });
            const data = await res.json();
            form.elements.code.value = '';
            if (!res.ok) throw new Error(data.error || 'Sign-in failed');
            localStorage.setItem('ov_token', data.token);
            setAuthCookie(data.token);
            saveAccount(data.user, data.token);
            await guardScheduledDeletion(data.token, () => finishSignIn(data));
        } catch (err) { form.querySelector('[role="status"]').textContent = err.message; }
        finally { button.disabled = false; }
    });
}

// Native conditional UI and the explicit button complete the existing SSO continuation.
// Its states (plan §Y.1 A11, 11-29): the button waits visibly while the browser asks for the passkey, and every outcome
// is said in plain words (networkPasskeys.explain) where the page shows its messages; a cancelled or missing passkey
// hands the person back to the username field. Before, the text went into a hidden message box: nothing showed.
async function signInWithPasskey(conditional = false) {
    const call = async (path, body) => {
        const res = await fetch(API_BASE + '/api/auth/passkeys/' + path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        let data = {};
        try { data = await res.json(); } catch { /* a proxy's error page */ }
        if (!res.ok) { const e = new Error(data.error || 'Passkey sign-in failed'); e.status = res.status; throw e; }
        return data;
    };
    const button = conditional ? null : document.getElementById('passkey-btn');
    const label = button && button.textContent;
    if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); button.textContent = 'Waiting for your passkey…'; }
    try {
        const data = await networkPasskeys.authenticate(call, 'login', conditional);
        localStorage.setItem('ov_token', data.token); setAuthCookie(data.token); saveAccount(data.user, data.token);
        await guardScheduledDeletion(data.token, () => finishSignIn(data));
    } catch (err) {
        const text = conditional ? null : networkPasskeys.explain(err, 'login');
        if (text) {
            showMsg('login-msg', text, 'error');
            if (err && err.name === 'NotAllowedError') document.querySelector('#login-form [name="username"]')?.focus();
        }
    } finally {
        if (button) { button.disabled = false; button.removeAttribute('aria-busy'); button.textContent = label; }
    }
}
if (window.PublicKeyCredential) {
    const button = document.createElement('button'); button.type = 'button'; button.id = 'passkey-btn'; button.className = 'anon-btn'; button.textContent = 'Sign in with a passkey';
    button.onclick = () => signInWithPasskey();
    document.getElementById('login-form').after(button);
    PublicKeyCredential.isConditionalMediationAvailable?.().then(available => { if (available) signInWithPasskey(true); }).catch(() => {});
}

// Pages that only make sense signed in: the machines hub, and this site's pages that send a guest straight back to
// sign in (public/js/wallet/common.js person(): /wallet, /pay/:id, /saved). Continue as a guest would only land on a
// sign-in wall, so the button (and its divider) stays hidden when the return targets one of them.
// (The rule lives inside the function: init() above calls it while the script is still loading.)
function isSignedInOnlyReturn(raw) {
    const accountOnly = /^\/(?:machines(?:[/?#]|$)|wallet\/?(?:[?#]|$)|saved\/?(?:[?#]|$)|pay\/[^/?#]+\/?(?:[?#]|$))/;
    const s = String(raw || '');
    if (!s) return false;
    if (s.startsWith('/') && !s.startsWith('//')) return accountOnly.test(landingPath(s));
    try {
        const u = new URL(s);
        if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'openvibe.link' && /^\/machines(\/|$)/.test(u.pathname)) return true;
        return u.origin === location.origin && accountOnly.test(u.pathname);
    } catch { return false; }
}
