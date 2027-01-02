/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): the account, profile, avatar, merge, export and deletion.
   Split out of my.html. Classic scripts, global scope: they rely on
   my/core.js's helpers (apiFetch, getAuthToken, showSection, API) and on
   my/boot.js (loaded last), which starts the page. No ES modules.
   ═══════════════════════════════════════════════════════════════ */
// The wallet (MONEY.md D12) in the account menu on Network's own pages: Shared's navbar needs the same item on every
// site (the report says so); here Network can pass it in.
const OV_WALLET_MENU = { before: [{ id: 'ov-wallet', label: 'Wallet', short: 'Wallet', icon: 'fa-wallet', href: 'https://openvibe.network/wallet' }] };
// On openvibe.my the shared navbar's sign-in/out is the hub's own SDK session, not Network's cookie page.
const OV_NAV_AUTH = MY_HOST ? {
    silentLogin: '/auth/login?silent=1&next={url}',
    sessionUrl: '/auth/me',
    loginUrl: '/auth/login?next={path}',
    logoutUrl: '/auth/logout?next={path}',
} : {};

// The page list this host's shared navbar shows. openvibe.my's own sections, openvibe.link's machines hub (this file
// also renders /machines there), and Network's own pages everywhere else. Never the shared fallback: that is
// Home, My Account, Themes on every host (the owner, 2026-11-12).
const OV_PAGE_LINKS = MY_HOST
    ? [{"label":"My Account","href":"/"}]
    : location.hostname.replace(/^www\./, '') === 'openvibe.link'
        ? [{"label":"Link","href":"/","icon":"fa-desktop","featured":true},{"label":"Machines","href":"/machines","icon":"fa-laptop"},{"label":"Network","href":"https://openvibe.network/"},{"label":"My Account","href":"https://openvibe.my/"}]
        : [{"label":"Network","href":"/"},{"label":"Link","href":"https://openvibe.link/","icon":"fa-desktop","featured":true},{"label":"My Account","href":"https://openvibe.my/"},{"label":"Wallet","href":"/wallet"},{"label":"Themes","href":"/themes"}];

// /my#delete is the return target of the re-authentication path (and a deep link): it opens Account › Your data
// and puts the cursor in the delete confirmation field. Read before core.js rewrites the hash.
const OV_DELETE_DEEP_LINK = window.location.hash === '#delete';
/** Seconds left in the 10-minute fresh sign-in window, from the token's auth_time (OIDC; readable, not secret). */
function freshSignInLeft() {
    const token = getAuthToken();
    if (!token) return 0;
    try {
        const part = String(token.split('.')[1] || '').replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(part + '='.repeat((4 - part.length % 4) % 4)));
        const at = Number(payload && payload.auth_time);
        return Number.isFinite(at) ? Math.max(0, Math.floor(at + 600 - Date.now() / 1000)) : 0;
    } catch { return 0; }
}
function reauthForDeletion() {
    if (window.OpenVibeReauth) window.OpenVibeReauth.go('/my#delete');
    else window.location.href = '/login?reauth=1&return=' + encodeURIComponent('/my#delete');
}
// The banner's Keep my account has already cancelled it; refresh this page's card too.
window.addEventListener('ov:deletion-cancelled', () => { if (document.getElementById('delete-body')) renderDeletion(); });

/**
 * Signed out on openvibe.my: stay on the hub and offer the way in, plus "sign out everywhere" for the
 * browser that still has a Network session (the SDK cleared only this origin). Never a bounce loop.
 */
function showSignedOutHub() {
    const page = document.querySelector('.page');
    if (!page) { window.location.replace('/login'); return; }
    const here = new URL(window.location.href);
    here.searchParams.delete('sso');
    here.searchParams.delete('signed_out');
    const next = `${here.pathname}${here.search}${here.hash}`;
    // What the page is and what is inside it, then one way in. It was a small card on an empty screen that named an
    // "account hub" and offered "Sign out everywhere" to someone who is signed out; that link is still here for the
    // browser that kept a Network session, as a quiet line under the list.
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };
    const card = el('section', 'my-out');
    const heading = el('h1', 'my-out-h', 'Everything that is yours on OpenVibe');
    const text = el('p', 'my-out-lede', 'Your profile, your look, your sites and your numbers, in one place. Sign in to see yours.');
    const signIn = el('a', 'btn btn-primary my-out-go', 'Sign in');
    signIn.href = `/auth/login?next=${encodeURIComponent(next)}`;
    signIn.setAttribute('href', signIn.href);
    const list = el('ul', 'my-out-list');
    list.setAttribute('aria-label', 'What is here when you sign in');
    [
        ['fa-clock-rotate-left', 'Pick up where you left off', 'The pages and sites you used last.'],
        ['fa-table-cells', 'Your sites', 'Every OpenVibe site you use, and what is new on each.'],
        ['fa-chart-simple', 'Your numbers', 'What you made, watched and earned, counted.'],
        ['fa-gear', 'Settings', 'Your profile, your look, your sign-ins, your privacy and your data.'],
        ['my-i-phone', 'Sign in on another device', 'A code to scan: no password to type on a phone or a TV.'],
    ].forEach(([icon, title, says]) => {
        const li = el('li');
        // The tile is a wrapper: the glyph kit draws an svg as big as its <i>, so the <i> stays icon-sized.
        const tile = el('span', 'my-out-ic');
        // A phone is drawn as a phone (my.css .my-i-phone): the glyph set's phone is a telephone handset.
        const i = el('i', icon.startsWith('fa-') ? `fa-solid ${icon}` : icon);
        i.setAttribute('aria-hidden', 'true');
        tile.append(i);
        const words = el('span', 'my-out-t');
        words.append(el('b', '', title), el('small', '', says));
        li.append(tile, words);
        list.append(li);
    });
    const everywhere = el('a', 'my-out-all', 'Sign out everywhere');
    everywhere.href = 'https://openvibe.network/sso/fanout?action=logout&next=' + encodeURIComponent('https://openvibe.my/?sso=none');
    everywhere.setAttribute('href', everywhere.href);
    const still = el('p', 'my-out-still', 'Still signed in on another OpenVibe site? ');
    still.append(everywhere);
    card.append(heading, text, signIn, list, still);
    page.replaceChildren(card);
    try {
        if (window.OpenVibeNavbar) OpenVibeNavbar.init({ service: 'network', token: null, user: null, menu: OV_WALLET_MENU, links: OV_PAGE_LINKS, ...OV_NAV_AUTH });
    } catch { /* the page still offers the buttons */ }
}

// Load user data
async function loadUser() {
    // Hydrate localStorage from the host-only cookie if needed (e.g. cookie set by the login page)
    await _bootstrapFromCookie();
    const authToken = getAuthToken();
    const anonToken = getAnonToken();
    // A replace, not a new history entry: Back should not land on a page that bounces again, and a replace navigation
    // skips the cross-document view transition the sign-in page cannot finish (openvibe-shared 4.88.1).
    if (!authToken && !anonToken) {
        if (MY_HOST) { showSignedOutHub(); return; }
        window.location.replace('/login');
        return;
    }
    try {
        if (isAnonSession()) {
            const data = await anonFetch('/api/auth/anon/' + encodeURIComponent(anonToken));
            currentUser = {
                ...data.user,
                id: 'anon',
                display_name: data.user.username,
                role: 'anon',
                email: null,
                avatar_url: null,
                profile_color: '#8b5cf6',
                bio: '',
                is_anon: true,
            };
            renderHeader(currentUser);
            renderProfile(currentUser);
            applyAnonModeUI(currentUser);
            loadAccounts();
            loadAnonInfo();
            loadTopicFollows();   // a topic's Follow link: the sign-in offer
            OpenVibeNavbar.init({ service: 'network', notificationsRealtime: true, token: null, user: currentUser, menu: OV_WALLET_MENU, links: OV_PAGE_LINKS, ...OV_NAV_AUTH });
        } else {
            // The header is this token's account: read with it, and keep it as the page's account (myPageAccount) so a
            // card opened after another tab switched accounts still belongs to the account shown here.
            const active = localStorage.getItem('openvibe_active_account');
            const data = await apiFetch('/api/auth/me', { token: authToken });
            currentUser = data.user;
            myPageAccount = { active, token: authToken, userId: String(data.user.id) };
            if (typeof aiActivityPageReady === 'function') aiActivityPageReady();
            if (typeof appAccessPageReady === 'function') appAccessPageReady();
            loadQrSignin(data.features);
            renderHeader(data.user);
            renderProfile(data.user);
            renderAccountId(data.user);
            startUsernameEditor(data.user);
            myPageReads = Promise.allSettled([
                loadStanding(),
                // What the top card, Home and the page's look need. Every part reads its own when it first opens
                // (my/core.js MY_PART_READS, ask 152 §7): they all went at first paint, whichever tab was open.
                loadThemes(),
                loadAccounts(),
                loadTopicFollows(),
                loadAnonInfo(),
                loadEmailStatus(),
            ]);
            // Security's cards read when that section is shown (security.js loadSecuritySection), not with all of the
            // above. Opened already (the address named it, or a tap before this account answered): start it now.
            if (document.getElementById('sec-security')?.classList?.contains('active')) loadSecuritySection();
            // The same for the part that is open now (its reads waited for this account): on openvibe.my the tabs' open
            // row (Home has none), on openvibe.link's hub its one section.
            const framed = typeof myOn === 'function' && myOn();
            const openRow = framed ? [...document.querySelectorAll('.myf-row.active[data-part]')][0] : null;
            const openSec = framed ? null : [...document.querySelectorAll('.section')].find((sec) => sec.classList.contains('active'));
            const openPart = openRow ? openRow.dataset.part : openSec ? openSec.id.slice(4) : '';
            if (openPart && typeof partReads === 'function') partReads(openPart);

            // Init navbar
            OpenVibeNavbar.init({ service: 'network', notificationsRealtime: true, token: authToken, user: currentUser, menu: OV_WALLET_MENU, links: OV_PAGE_LINKS, ...OV_NAV_AUTH });
            const bellMount = OpenVibeNavbar.getBellMount();
            if (bellMount && window.OpenVibeNotifications && authToken) {
                OpenVibeNotifications.init({ token: authToken, apiBase: API, swPath: '/openvibe-sw.js' });
                const bell = OpenVibeNotifications.createBell();
                bellMount.replaceChildren(bell);
            }
            renderNotifInbox();
        }
    } catch (err) {
        console.error(err);
        // A genuine auth failure → send them to log in. Everything else (offline, weak signal,
        // timeout, server hiccup) → show a clear reason + retry instead of a stuck "Loading…".
        if (err.status === 401 || /401|Authentication|not found|revoked|Unauthorized/i.test(err.message || '')) {
            // One refresh attempt before giving up on the session (a stale localStorage token
            // with a still-good cookie used to bounce people to the login page for nothing).
            if (!window._ovRefreshTried) {
                window._ovRefreshTried = true;
                try {
                    const r = await fetchWithTimeout(API + '/api/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(getAuthToken() ? { Authorization: 'Bearer ' + getAuthToken() } : {}) }, credentials: API_CREDENTIALS });
                    if (r.ok) { const d = await r.json(); if (d.token) { localStorage.setItem('ov_token', d.token); document.cookie = `ov_token=${d.token};path=/;max-age=${60*60*24*90};SameSite=Lax${location.protocol === 'https:' ? ';Secure' : ''}`; location.reload(); return; } }
                } catch { /* fall through */ }
            }
            if (MY_HOST) { showSignedOutHub(); return; }
            // The address comes back whole: a topic's Follow link (/my?topic=<slug>#notifications) still asks after sign-in.
            window.location.replace('/login?return=' + encodeURIComponent(window.location.pathname + window.location.search + window.location.hash));
            return;
        }
        showAccountLoadError(err);
    }
}

// Replace the stuck "Loading…" with a readable reason + a Retry button.
function showAccountLoadError(err) {
    const nameEl = document.getElementById('user-name');
    const subEl = document.getElementById('user-subtitle');
    if (nameEl) nameEl.textContent = "Couldn't load your account";
    if (subEl) {
        const offline = (typeof navigator !== 'undefined' && navigator.onLine === false);
        const why = offline ? 'You appear to be offline'
            : err && err.status === 429 ? 'Too many requests from this connection; try again in a minute'
            : (err && err.message) || 'Something went wrong';
        subEl.textContent = why + ' · ';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'acct-retry-btn';
        btn.textContent = 'Retry';
        btn.onclick = () => { if (nameEl) nameEl.textContent = 'Loading…'; if (subEl) subEl.textContent = ''; loadUser(); };
        subEl.appendChild(btn);
    }
}

const ovSubjectRe = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const ovUsernameRe = /^[A-Za-z0-9_.-]{1,40}$/;
function markName(el, p) {
    if (!el || !p || p.is_anon) return;
    const subject = String(p.subject_id || p.subject || '');
    const username = String(p.username || '');
    el.removeAttribute('data-ov-subject');
    el.removeAttribute('data-ov-user');
    if (ovSubjectRe.test(subject)) el.setAttribute('data-ov-subject', subject);
    else if (ovUsernameRe.test(username)) el.setAttribute('data-ov-user', username);
}

function renderHeader(user) {
    const nameEl = document.getElementById('user-name');
    nameEl.textContent = usernameInput.label(user);
    markName(nameEl, user);
    // The longest word, so a long name shrinks to fit its line instead of breaking mid-word (my.css).
    nameEl.style.setProperty('--me-len', String(Math.max(1, ...String(nameEl.textContent).split(/\s+/).map((w) => w.length))));
    document.getElementById('user-subtitle').textContent = user.is_anon
        ? `Anonymous identity${user.anon_number ? ' · #' + user.anon_number : ''}`
        : '@' + user.username;   // never the email: this page may be on a stream (it is in Profile below)
    const badges = document.getElementById('user-badges');
    badges.innerHTML = user.is_anon
        ? `<span class="badge badge-anon">anonymous</span>`
        : (user.role && user.role !== 'user' ? `<span class="badge badge-${user.role}">${user.role.replace(/_/g, ' ')}</span>` : '');
    // A number is an anonymous identity's (11-15: "ANON #58" sat under the owner's own name): only an anonymous session shows it.
    if (user.anon_number && user.is_anon) badges.innerHTML += `<span class="badge badge-anon">Anon #${user.anon_number}</span>`;
    // The hero wears your profile colour, and its actions know whether you stream (today.js may have drawn them first).
    const hero = document.getElementById('page-header');
    if (hero && /^#[0-9a-f]{6}$/i.test(String(user.profile_color || ''))) hero.style.setProperty('--me', user.profile_color);
    if (typeof renderActions === 'function') renderActions();
    // The picture (the bar's own), the counts, the items and Public page: my/card.js.
    if (typeof meCard === 'function') meCard(user);
}

function renderUsernameLinks(user) {
    if (!user.username || user.is_anon) return;
    const canonical = user.username.toLowerCase();
    for (const id of ['pf-public-link', 'public-page-url']) {
        const link = document.getElementById(id);
        if (!link) continue;
        link.href = 'https://openvibe.network/@' + encodeURIComponent(canonical);
        link.textContent = 'openvibe.network/@' + canonical;
    }
}

// A profile response may have been sent before a rename committed. Do not roll the UI back
// when it arrives late or when an old server omits the identity version.
function mergeProfileResponse(user) {
    if (!user || String(user.id) !== String(currentUser?.id)) return;
    const identity = Number(user.identity_version || 0) > Number(currentUser.identity_version || 0) ? user : currentUser;
    currentUser = { ...currentUser, ...user, username: identity.username,
        display_name: identity.display_name, identity_version: identity.identity_version };
}

function renderProfile(user) {
    // One bio (ask 152 §4): the one your public page shows (its own, or else the profile's), saved as both.
    const bio = document.getElementById('pf-bio');
    bio.value = bio.dataset.saved = String(user.public_page_bio || user.bio || '');
    document.getElementById('pf-email').value = user.email || '';
    document.getElementById('pf-color').value = user.profile_color || '#8b5cf6';
    const pub = document.getElementById('pf-public');
    pub.checked = user.profile_public === undefined || Number(user.profile_public) !== 0;
    pub.disabled = !!user.is_anon;
    // The footer's "who is online" list names you only when this is on (off unless you turned it on).
    const listed = document.getElementById('pf-online-listed');
    if (listed) { listed.checked = Number(user.online_listed) === 1; listed.disabled = !!user.is_anon; }
    renderUsernameLinks(user);
    if (typeof myRowStates === 'function') myRowStates(user);
    const pageLinks = document.getElementById('public-page-links');
    if (pageLinks) {
        const unavailable = !!user.is_anon;
        let links = []; try { links = typeof user.public_page_links === 'string' ? JSON.parse(user.public_page_links) : (user.public_page_links || []); } catch {}
        document.getElementById('public-page-links').value = (Array.isArray(links) ? links : []).map(x => `${x.label} | ${x.url}`).join('\n');
        let places = {}; try { places = typeof user.public_page_places === 'string' ? JSON.parse(user.public_page_places) : (user.public_page_places || {}); } catch {}
        for (const key of ['live', 'media', 'space', 'community']) document.getElementById(`public-place-${key}`).checked = places[key] !== false;
        for (const id of ['public-page-links', 'public-place-live', 'public-place-media', 'public-place-space', 'public-place-community', 'public-page-preview-toggle', 'public-page-save']) document.getElementById(id).disabled = unavailable;
        // The featured video's choices are read when Your details opens (my/core.js MY_PART_READS).
        if (unavailable) document.getElementById('public-page-msg').textContent = 'Sign in to edit your public page.';
    }
    if (!user.is_anon) {
        document.getElementById('pf-bio').disabled = false;
        document.getElementById('pf-email').disabled = false;
        document.getElementById('pf-color').disabled = false;
        const emailHint = document.getElementById('pf-email-hint');
        if (emailHint) emailHint.textContent = DEFAULT_EMAIL_HINT;
        const saveButton = document.querySelector('#profile-form .btn-primary');
        if (saveButton) saveButton.textContent = 'Save profile';
    }
}

// ── Account ID: the person's own subject id (usr_…) ─────────────────────────────
// The id apps and robots ask for. It comes from GET /api/auth/me for the signed-in
// person only, so the page shows nobody else's.
function renderAccountId(user) {
    const value = document.getElementById('account-id-value');
    if (!value) return;
    const id = String((user && user.subject_id) || '').trim();
    value.textContent = id || 'Not available yet.';
}

// Profile form

// ── Avatar: one picture for every site (PUT/DELETE /api/profile/avatar) ─────
(function () {
    const save = document.getElementById('avatar-save'), clear = document.getElementById('avatar-clear'), src = document.getElementById('avatar-source'), msg = document.getElementById('avatar-msg'), prev = document.getElementById('avatar-preview');
    if (!save) return;
    const share = document.getElementById('avatar-share-pics');
    if (share) {
        apiFetch('/api/profile/avatar/sharing').then((data) => { share.checked = data.share; share.disabled = false; })
            .catch(() => { msg.textContent = 'Picture sharing could not be loaded. Refresh to change it.'; });
        share.addEventListener('change', async () => {
            const chosen = share.checked;
            share.disabled = true;
            try {
                await apiFetch('/api/profile/avatar/sharing', { method: 'PUT', body: JSON.stringify({ share: chosen }) });
                msg.textContent = chosen ? 'New public profile pictures will also appear on OpenVibe.Pics.' : 'Sharing is off. The current shared picture has left both public pages.';
            } catch {
                try {
                    const confirmed = await apiFetch('/api/profile/avatar/sharing');
                    share.checked = confirmed.share;
                    msg.textContent = confirmed.share === chosen ? 'Sharing setting saved.' : 'Sharing could not be saved. Try again.';
                } catch {
                    share.indeterminate = true;
                    msg.textContent = 'Could not confirm the sharing setting. Refresh before changing it again.';
                    return;
                }
            }
            share.disabled = false;
        });
    }
    const paint = () => { if (typeof currentUser !== 'undefined' && currentUser) meFace(prev, currentUser); };
    const refreshSavedAccountPhoto = (url) => {
        try {
            const all = JSON.parse(localStorage.getItem('openvibe_accounts') || '[]');
            let changed = false;
            for (const a of all) {
                if (a && String(a.id) === String(currentUser && currentUser.id)) { a.avatar_url = url || null; changed = true; }
            }
            if (changed) localStorage.setItem('openvibe_accounts', JSON.stringify(all));
        } catch { /* the chooser keeps its saved photo */ }
        // The chooser reads the NETWORK origin's storage, not this hub's, and a
        // hidden cross-origin iframe here would write partitioned storage the
        // top-level chooser never reads. So nothing is written across origins:
        // the chooser refreshes the saved photo authoritatively from
        // /api/auth/saved-avatar with the account's saved token when it renders.
    };
    const apply = async (method, body) => {
        save.disabled = clear.disabled = true; msg.textContent = method === 'PUT' ? 'Checking the picture…' : '';
        try {
            const data = await apiFetch('/api/profile/avatar', { method, body: body ? JSON.stringify(body) : undefined });
            currentUser = Object.assign({}, currentUser, { avatar_url: data.avatar_url });
            refreshSavedAccountPhoto(data.avatar_url);
            renderHeader(currentUser); paint(); src.value = '';
            msg.textContent = data.avatar_url ? 'Saved. Every OpenVibe site will show it within a few minutes.' : 'Removed. Sites will show your initial.';
        } catch (err) { msg.textContent = err.message || 'That did not work'; }
        save.disabled = clear.disabled = false;
    };
    save.addEventListener('click', () => { if (src.value.trim()) apply('PUT', { source: src.value.trim() }); else msg.textContent = 'Paste a link first, or choose a photo.'; });
    // A photo from the phone or computer (11-17: "Why can't I change my photo … Just shows a M": the card took only a
    // pasted link). It is made smaller here (1024 px, JPEG: a phone's photo, even HEIC where the browser reads it),
    // stored as the person on openvibe.media (Frame POST /runs/files, as a session's files are), then made the avatar
    // like any link: Media copies it into the person's own 512 px avatar object.
    const pick = document.getElementById('avatar-pick'), file = document.getElementById('avatar-file'), face = document.getElementById('avatar-face');
    const shrink = async (f) => {
        if (f.size <= 1.5 * 1024 * 1024 && /^image\/(jpeg|png|webp|gif)$/.test(f.type)) return f;
        try {
            const bmp = await createImageBitmap(f);
            const k = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
            const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
            c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
            const out = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
            return out || f;
        } catch { return f; }
    };
    // 12-12 (the owner on a feed card of a new profile picture: "ask auto AI enhance avatar with preview on upload new
    // image"): the photo is looked at once (POST /api/profile/avatar/tune, OpenVibe.AI's network.avatar_tune), and when
    // gentle corrections and a crop would help, the page shows Original and Enhanced side by side and the person
    // chooses. The corrections are plain pixel arithmetic here (every browser the same, Safari included), never a
    // generated face.
    const tune = (() => {
        const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0));
        /** The photo with the corrections and the square crop, at most `max` px a side, on a new canvas. */
        function render(bmp, t, max) {
            const W = bmp.width, H = bmp.height;
            const c = t && t.crop ? t.crop : { x: 0, y: 0, size: 1 };
            const side = Math.max(1, Math.round(clamp(c.size, 0.2, 1) * Math.min(W, H)));
            const sx = Math.round(clamp(c.x * W, 0, W - side)), sy = Math.round(clamp(c.y * H, 0, H - side));
            const out = Math.min(max, side);
            const cv = document.createElement('canvas'); cv.width = out; cv.height = out;
            const g = cv.getContext('2d', { willReadFrequently: true });
            g.drawImage(bmp, sx, sy, side, side, 0, 0, out, out);
            if (!t) return cv;
            const b = 1 + clamp(t.exposure, -0.4, 0.4), k = 1 + clamp(t.contrast, -0.4, 0.4), s = 1 + clamp(t.saturation, -0.4, 0.4), w = clamp(t.warmth, 0, 0.3);
            const img = g.getImageData(0, 0, out, out), px = img.data;
            for (let i = 0; i < px.length; i += 4) {
                let r = px[i] * b, gr = px[i + 1] * b, bl = px[i + 2] * b;
                r = (r - 128) * k + 128; gr = (gr - 128) * k + 128; bl = (bl - 128) * k + 128;
                const y = 0.2126 * r + 0.7152 * gr + 0.0722 * bl;
                r = y + (r - y) * s; gr = y + (gr - y) * s; bl = y + (bl - y) * s;
                if (w) {
                    const sr = 0.393 * r + 0.769 * gr + 0.189 * bl, sg = 0.349 * r + 0.686 * gr + 0.168 * bl, sb = 0.272 * r + 0.534 * gr + 0.131 * bl;
                    r = r * (1 - w) + sr * w; gr = gr * (1 - w) + sg * w; bl = bl * (1 - w) + sb * w;
                }
                px[i] = r < 0 ? 0 : r > 255 ? 255 : r; px[i + 1] = gr < 0 ? 0 : gr > 255 ? 255 : gr; px[i + 2] = bl < 0 ? 0 : bl > 255 ? 255 : bl;
            }
            g.putImageData(img, 0, 0);
            return cv;
        }
        /** Ask for a look; null when the AI cannot or the photo already looks good. */
        async function ask(bmp) {
            const small = render(bmp, null, 512).toDataURL('image/jpeg', 0.86);
            try {
                const t = await apiFetch('/api/profile/avatar/tune', { method: 'POST', body: JSON.stringify({ image: small }) });
                return t && t.worth ? t : null;
            } catch { return null; }
        }
        /** Original | Enhanced, and the person's choice: 'enhanced' | 'original'. */
        function choose(bmp, t) {
            return new Promise((done) => {
                const host = document.createElement('div'); host.className = 'av-tune'; host.setAttribute('role', 'group'); host.setAttribute('aria-label', 'Your new photo');
                const pane = (label, cv, primary) => {
                    const b = document.createElement('button'); b.type = 'button'; b.className = `av-tune-pick${primary ? ' is-primary' : ''}`;
                    cv.className = 'av-tune-img'; cv.setAttribute('aria-hidden', 'true');
                    const words = document.createElement('span'); words.textContent = label;
                    b.append(cv, words);
                    return b;
                };
                const orig = pane('Keep the original', render(bmp, { exposure: 0, contrast: 0, saturation: 0, warmth: 0, crop: { x: 0.5 - Math.min(bmp.width, bmp.height) / bmp.width / 2, y: 0.5 - Math.min(bmp.width, bmp.height) / bmp.height / 2, size: 1 } }, 160), false);
                const enh = pane('Use enhanced', render(bmp, t, 160), true);
                const head = document.createElement('p'); head.className = 'av-tune-head';
                const strong = document.createElement('b'); strong.textContent = 'Enhance your photo?';
                head.append(strong, document.createTextNode(t.note ? ` ${t.note}.`.replace(/\.\.$/, '.') : ' Brighter, clearer and centred: you choose.'));
                const row = document.createElement('div'); row.className = 'av-tune-row'; row.append(orig, enh);
                host.append(head, row);
                msg.textContent = '';
                msg.after(host);
                const end = (which) => { host.remove(); done(which); };
                orig.addEventListener('click', () => end('original'));
                enh.addEventListener('click', () => end('enhanced'));
            });
        }
        return { render, ask, choose };
    })();
    const choose = () => { if (!pick.disabled) file.click(); };
    if (pick && file) {
        pick.addEventListener('click', choose);
        if (face) face.addEventListener('click', choose);
        file.addEventListener('change', async () => {
            const f = file.files && file.files[0]; file.value = '';
            if (!f) return;
            if (!/^image\//.test(f.type || '')) { msg.textContent = 'Choose a picture: a photo, PNG, JPEG, WebP or GIF.'; return; }
            pick.disabled = save.disabled = clear.disabled = true; msg.textContent = 'Uploading your photo…';
            try {
                let pic = await shrink(f);
                if (pic.size > 10 * 1024 * 1024) throw new Error('That photo is over 10 MB: choose a smaller one.');
                // A look first: when it would help, the person sees both and chooses (12-12).
                let bmp = null;
                try { bmp = await createImageBitmap(pic); } catch { bmp = null; }
                if (bmp) {
                    msg.textContent = 'Looking at your photo…';
                    const t = await tune.ask(bmp);
                    if (t && (await tune.choose(bmp, t)) === 'enhanced') {
                        const out = await new Promise((r) => tune.render(bmp, t, 1024).toBlob(r, 'image/jpeg', 0.92));
                        if (out) pic = out;
                    }
                    msg.textContent = 'Uploading your photo…';
                }
                const up = await apiFetch('/api/frame/runs/files', { method: 'POST', headers: { 'Content-Type': pic.type || f.type, 'X-Filename': encodeURIComponent(f.name || 'photo.jpg') }, body: pic });
                const id = up && up.file && String(up.file.id || '');
                if (!/^med_[A-Za-z0-9]+$/.test(id)) throw new Error('That photo did not upload. Try again.');
                const link = up.file.url && /^https:\/\/openvibe\.media\//.test(up.file.url) ? up.file.url : `https://openvibe.media/o/${id}`;
                await apply('PUT', { source: link });
            } catch (err) { msg.textContent = (err && err.message) || 'That photo did not upload. Try again.'; }
            pick.disabled = save.disabled = clear.disabled = false;
        });
    }
    clear.addEventListener('click', () => apply('DELETE'));
    src.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save.click(); } });
    document.addEventListener('ov:account-ready', paint); setTimeout(paint, 1500);
})();

// The Email field says at once whether mail can arrive there (js/email-check.js); a refused save says it there too.
const profileEmailCheck = typeof OpenVibeEmailCheck !== 'undefined' ? OpenVibeEmailCheck.attach(document.getElementById('pf-email'), document.getElementById('pf-email-check'),
    (email) => apiFetch('/api/auth/email-check', { method: 'POST', body: JSON.stringify({ email }) })) : { show() {} };

document.getElementById('profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
        if (isAnonSession()) return;
        // The form shows the header's account (myPageAccount, set by loadUser): the save names it, and the server
        // refuses it if another tab has switched this browser to someone else since.
        if (!myPageAccount) return alert('Your account is still loading. Try again in a moment.');
        // Bio and privacy edits never write an identity, even when an older tab saves last.
        // The bio goes only when it was changed here, as the profile's and the public page's one (the page had a second
        // field for it): a longer bio from before stays as it is while the colour or a switch is saved.
        const bioField = document.getElementById('pf-bio');
        const bio = bioField.value.trim();
        const saved = bioField.dataset ? bioField.dataset.saved : undefined;
        const bioChanged = saved === undefined || bio !== String(saved).trim();
        const data = await apiFetch('/api/auth/profile', { method: 'PUT', body: JSON.stringify({
            expect_user_id: myPageAccount.userId,
            ...(bioChanged ? { bio, public_page_bio: bio } : {}),
            profile_color: document.getElementById('pf-color').value,
            profile_public: document.getElementById('pf-public').checked,
            // undefined (a page from before the switch) leaves the choice as it is.
            online_listed: document.getElementById('pf-online-listed')?.checked,
        })});
        if (bioChanged && bioField.dataset) bioField.dataset.saved = bio;
        mergeProfileResponse(data.user);
        renderHeader(currentUser);
        if (typeof myRowStates === 'function') myRowStates(currentUser);
        alert('Profile updated!');
    } catch (err) {
        if (err.code === 'auth.sign_in_again' && window.OpenVibeReauth) { if (confirm(err.message + ' Sign in now?')) window.OpenVibeReauth.go('/my#profile'); return; }
        alert('Error: ' + err.message);
    }
});

// The main address (Account › Email addresses; it stood in Edit Profile too). It goes only when it was changed here:
// emptied, it takes the address out (email is optional; an empty field used to keep the old one), and a field this page
// never touched leaves an address added elsewhere alone.
document.getElementById('primary-email-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isAnonSession()) return;
    if (!myPageAccount) return alert('Your account is still loading. Try again in a moment.');
    const button = document.getElementById('pf-email-save');
    const typed = document.getElementById('pf-email').value.trim();
    if (typed === String(currentUser?.email || '')) return;
    if (button) button.disabled = true;
    try {
        const data = await apiFetch('/api/auth/profile', { method: 'PUT', body: JSON.stringify({ expect_user_id: myPageAccount.userId, email: typed }) });
        mergeProfileResponse(data.user);
        renderHeader(currentUser);
        if (typeof myRowStates === 'function') myRowStates(currentUser);
        if (typeof loadEmailStatus === 'function') loadEmailStatus();
        if (typeof loadEmails === 'function') loadEmails();
        if (data.email_suggestion) profileEmailCheck.show({ ok: true, suggestion: data.email_suggestion });
        alert(typed ? 'Your main address is saved.' : 'The address is out of your account.');
    } catch (err) {
        if (/^email\./.test(err.code || '')) { profileEmailCheck.show(err.data); document.getElementById('pf-email').focus(); return; }
        if (err.code === 'auth.sign_in_again' && window.OpenVibeReauth) { if (confirm(err.message + ' Sign in now?')) window.OpenVibeReauth.go('/my#emails'); return; }
        alert('Error: ' + err.message);
    } finally { if (button) button.disabled = false; }
});

// Featured video (plan 196): your own public videos and clips to pin first on your page. Hidden while it is off.
async function loadFeaturedChoices() {
    const field = document.getElementById('public-page-featured-field');
    const select = document.getElementById('public-page-featured');
    if (!field || !select) return;
    let data;
    try { data = await apiFetch('/api/auth/profile/featured'); } catch { return; }
    if (!data || !data.on) { field.hidden = true; return; }
    const options = [new Option('None', '')];
    for (const c of data.choices || []) options.push(new Option(`${c.kind === 'clip' ? 'Clip' : 'Video'}: ${c.title}${c.date ? ` (${c.date})` : ''}`, c.url));
    if (data.current && !options.some((o) => o.value === data.current)) options.push(new Option('Your current pin', data.current));
    select.replaceChildren(...options);
    select.value = select.dataset.saved = data.current || '';
    field.hidden = false;
}

// Public-page editor: browser preview uses text nodes, and the server repeats every validation.
(() => {
    const save = document.getElementById('public-page-save');
    if (!save) return;
    const preview = () => {
        const box = document.getElementById('public-page-preview'); box.hidden = false;
        box.replaceChildren();
        const h = document.createElement('h4'); h.textContent = (currentUser && usernameInput.label(currentUser)) || 'Your name'; box.append(h);
        const bio = document.createElement('p'); bio.textContent = document.getElementById('pf-bio').value; box.append(bio);
        for (const row of document.getElementById('public-page-links').value.split('\n').filter(Boolean)) { const a = document.createElement('p'); a.textContent = row; box.append(a); }
    };
    document.getElementById('public-page-preview-toggle').addEventListener('click', preview);
    save.addEventListener('click', async () => {
        const msg = document.getElementById('public-page-msg');
        const links = document.getElementById('public-page-links').value.split('\n').map(x => x.trim()).filter(Boolean).map(line => { const i = line.indexOf('|'); return { label: i < 0 ? '' : line.slice(0, i).trim(), url: i < 0 ? '' : line.slice(i + 1).trim() }; });
        if (links.length > 8) { msg.textContent = 'Add up to 8 links.'; return; }
        const places = Object.fromEntries(['live', 'media', 'space', 'community'].map(key => [key, document.getElementById(`public-place-${key}`).checked]));
        // The pin is sent only when it changed, so a pin that has since gone private never blocks saving the rest.
        // The value sent is taken now: a choice made while the save is on its way stays unsaved, so the next Save sends it.
        const featured = document.getElementById('public-page-featured');
        const pin = document.getElementById('public-page-featured-field').hidden || featured.value === featured.dataset.saved ? null : featured.value;
        save.disabled = true; msg.textContent = 'Saving…';
        try {
            const data = await apiFetch('/api/auth/profile', { method: 'PUT', body: JSON.stringify({ public_page_links: links, public_page_places: places,
                ...(pin === null ? {} : { public_page_featured: pin }) }) });
            if (pin !== null) featured.dataset.saved = pin;
            mergeProfileResponse(data.user); msg.textContent = 'Your public page is saved.'; preview();
        } catch (err) { msg.textContent = err.message || 'Could not save your public page.'; }
        save.disabled = false;
    });
})();

// Accounts
function loadAccounts() {
    const accounts = JSON.parse(localStorage.getItem('openvibe_accounts') || '[]');
    const activeId = localStorage.getItem('openvibe_active_account');
    const list = document.getElementById('account-list');
    list.innerHTML = accounts.map(a => {
        const subject = String(a.subject_id || a.subject || '');
        const username = String(a.username || '');
        const label = usernameInput.label(a);
        const mark = a.is_anon ? '' : ovSubjectRe.test(subject) ? ` data-ov-subject="${subject}"` : ovUsernameRe.test(username) ? ` data-ov-user="${username}"` : '';
        return `
        <div class="account-item ${String(a.id) === String(activeId) ? 'active' : ''}">
            <img src="${avatarSrc(a, 64)}" alt="${esc(label)}" onerror="this.onerror=null;this.src='${avatarPlaceholder({ display_name: label, username: a.username, profile_color: a.profile_color }, 64)}'">
            <div>
                <div class="name"${mark}>${esc(label)}${a.is_anon ? ' <i class="fa-solid fa-user-secret" style="font-size:12px"></i>' : ''}</div>
                <div class="meta">${a.is_anon ? 'Anonymous #' + (a.anon_number || '?') : '@' + esc(username)}</div>
            </div>
            <div class="actions">
                ${String(a.id) !== String(activeId) ? `<button class="btn btn-outline" onclick="switchAccount('${a.id}')">Switch</button>` : '<span style="font-size:12px;color:var(--success-text, var(--success));font-weight:600">Active</span>'}
                ${String(a.id) !== String(activeId) ? `<button class="btn btn-danger" onclick="removeAccount('${a.id}')"><i class="fa-solid fa-xmark"></i></button>` : ''}
            </div>
        </div>
    `;
    }).join('');
    // Its row says how many are here (the list is this browser's own: no read).
    if (typeof myRowState === 'function') myRowState('accounts', accounts.length > 1 ? `${accounts.length} accounts on this device` : accounts.length === 1 ? 'Only this account here' : '');
}

// ── Your data (ADR-033): the export job (each service adds its part; ready within 30 minutes, kept 7 days) and
// the scheduled deletion (30 days of grace, cancellable; scheduling it needs a fresh sign-in and the username).
async function accountApi(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    const t = getAuthToken();
    if (t) headers.Authorization = 'Bearer ' + t;
    const res = await fetchWithTimeout(API + path, { ...opts, headers, credentials: API_CREDENTIALS });
    let body = {};
    try { body = await res.json(); } catch { /* */ }
    return { status: res.status, ok: res.ok, body };
}
const ovEl = (tag, text, cls) => { const n = document.createElement(tag); if (text) n.textContent = text; if (cls) n.className = cls; return n; };
const whenText = (s) => new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const sizeText = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
let exportPoll = null;
async function renderExport() {
    const body = document.getElementById('export-body');
    if (!body || !currentUser) return;
    clearTimeout(exportPoll);
    body.textContent = '';
    if (currentUser.is_anon) { body.appendChild(ovEl('p', 'An anon has no account to export.')); return; }
    const r = await accountApi('/api/v1/account/export');
    const latest = ((r.body && r.body.exports) || [])[0];
    const row = ovEl('div', '', 'btn-row');
    if (latest && latest.status === 'pending') {
        const waiting = latest.services.filter((s) => s.status === 'waiting').map((s) => s.service);
        body.appendChild(ovEl('p', `Gathering your data since ${whenText(latest.requested_at)}${waiting.length ? `; waiting for ${waiting.join(', ')}` : ''}. It is ready by ${whenText(latest.deadline)} at the latest, and you get a notification.`));
        exportPoll = setTimeout(renderExport, 15000);
        return;
    }
    if (latest && (latest.status === 'ready' || latest.status === 'partial')) {
        body.appendChild(ovEl('p', `Ready since ${whenText(latest.ready_at)} (${sizeText(latest.size_bytes || 0)}), until ${whenText(latest.expires_at)}.`));
        for (const line of exportStatusLines(latest.services)) body.appendChild(ovEl('p', line));
        const dl = ovEl('button', 'Download (.zip)', 'btn btn-primary');
        dl.type = 'button';
        dl.onclick = () => downloadExport(latest.export_id, dl);
        row.appendChild(dl);
    } else if (latest && latest.status === 'failed') {
        body.appendChild(ovEl('p', 'The last export could not be built. Ask again.'));
    }
    const since = latest && latest.status !== 'failed' ? Date.now() - Date.parse(latest.requested_at) : Infinity;
    if (since >= 86400000) {
        const start = ovEl('button', latest ? 'Request a new copy' : 'Request my data', latest ? 'btn btn-outline' : 'btn btn-primary');
        start.type = 'button';
        start.onclick = async () => {
            start.disabled = true;
            const s = await accountApi('/api/v1/account/export', { method: 'POST', body: '{}' });
            if (!s.ok) { start.disabled = false; toast(s.body.detail || 'Could not start the export', 'error'); return; }
            toast('Gathering your data. You get a notification when it is ready.', 'success');
            renderExport();
        };
        row.appendChild(start);
    } else if (latest) {
        body.appendChild(ovEl('p', `You can ask for a new copy from ${whenText(Date.parse(latest.requested_at) + 86400000)}.`));
    }
    if (row.children.length) body.appendChild(row);
}
async function downloadExport(id, btn) {
    btn.disabled = true;
    try {
        const headers = {};
        const t = getAuthToken();
        if (t) headers.Authorization = 'Bearer ' + t;
        const res = await fetch(API + `/api/v1/account/export/${encodeURIComponent(id)}/download`, { headers, credentials: API_CREDENTIALS });
        if (!res.ok) { toast('That copy is no longer available.', 'error'); renderExport(); return; }
        const blob = await res.blob();
        const name = (/filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '') || [])[1] || 'openvibe-data.zip';
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    } catch { toast('The download failed. Try again.', 'error'); } finally { btn.disabled = false; }
}
async function renderDeletion() {
    const body = document.getElementById('delete-body');
    if (!body || !currentUser) return;
    body.textContent = '';
    if (currentUser.is_anon) { body.appendChild(ovEl('p', 'An anon has no account to delete.')); return; }
    const r = await accountApi('/api/v1/account/deletion');
    const d = r.body && r.body.deletion;
    const row = ovEl('div', '', 'btn-row');
    if (d) {
        body.appendChild(ovEl('p', `Your account will be deleted on ${whenText(d.delete_after)}. Until then it stays fully usable, and you can keep it at any time before that date. Download your data before then if you want a copy.`));
        const keep = ovEl('button', 'Keep my account', 'btn btn-primary');
        keep.type = 'button';
        keep.onclick = async () => {
            keep.disabled = true;
            const c = await accountApi('/api/v1/account/deletion', { method: 'DELETE' });
            if (c.ok) {
                if (window.OpenVibeDeletion) window.OpenVibeDeletion.removeBanner();
                toast('Kept. Your account stays.', 'success');
            }
            renderDeletion();
        };
        row.appendChild(keep); body.appendChild(row);
        return;
    }
    body.appendChild(ovEl('p', 'Your account stays usable for 30 days after you ask, and you can keep it at any time before then. On the day, your account and what the OpenVibe services keep about you are erased; that cannot be undone.'));
    const freshLeft = freshSignInLeft();
    const freshLine = ovEl('p', freshLeft > 0
        ? `You signed in again just now: you have about ${Math.max(1, Math.ceil(freshLeft / 60))} minute${Math.ceil(freshLeft / 60) === 1 ? '' : 's'} to confirm.`
        : 'For your security, this asks you to sign in again first. A fresh sign-in gives you 10 minutes to confirm.');
    freshLine.id = 'delete-fresh-line';
    body.appendChild(freshLine);
    const field = ovEl('div', '', 'form-field');
    const label = ovEl('label', `Type your username, ${currentUser.username}, to confirm`);
    const input = ovEl('input');
    input.type = 'text'; input.autocomplete = 'off'; input.spellcheck = false; input.id = 'delete-confirm';
    label.htmlFor = 'delete-confirm';
    field.append(label, input);
    const go = ovEl('button', 'Delete my account in 30 days', 'btn btn-danger');
    go.type = 'button';
    const addReauth = () => {
        if (row.querySelector('.ov-delete-reauth')) return;
        const again = ovEl('button', 'Sign in again', 'btn btn-outline ov-delete-reauth');
        again.type = 'button';
        again.onclick = reauthForDeletion;
        row.appendChild(again);
    };
    if (freshLeft <= 0) addReauth();
    go.onclick = async () => {
        go.disabled = true;
        const s = await accountApi('/api/v1/account/deletion', { method: 'POST', body: JSON.stringify({ confirm_username: input.value }) });
        go.disabled = false;
        if (s.status === 401 && s.body.error === 'deletion.sign_in_again') {
            toast('To make sure it is you, sign in again. You will then have 10 minutes to confirm, and come straight back here.', 'error');
            addReauth();
            return;
        }
        if (!s.ok) { toast(s.body.detail || 'That did not work', 'error'); return; }
        if (window.OpenVibeDeletion) window.OpenVibeDeletion.showBanner(s.body);
        toast(`Scheduled: your account will be deleted on ${whenText(s.body.delete_after)}. It stays usable until then, and you can keep it at any time before that date.`, 'success');
        renderDeletion();
    };
    row.appendChild(go);
    body.append(field, row);
    if (OV_DELETE_DEEP_LINK && !body.dataset.ovDeleteFocused) {
        body.dataset.ovDeleteFocused = '1';
        setTimeout(() => {
            try {
                const card = document.getElementById('delete-card');
                if (card && card.scrollIntoView) card.scrollIntoView({ block: 'center' });
                input.focus();
            } catch { /* */ }
        }, 60);
    }
}

function switchAccount(id) { OpenVibeAccountSwitcher.switchTo(id); }
function removeAccount(id) { OpenVibeAccountSwitcher.removeAccount(id); loadAccounts(); }
function addAccount() { window.location.href = '/login?add_account=1&return=' + encodeURIComponent(window.location.pathname); }
function signOutAll() { OpenVibeAccountSwitcher.logoutAll(); }

// Network owns this choice. Off hides the person from both boards, their rank, and the level on their card and feed
// posts; the public page and chat (levels/people, levels/batch) still show it. README: What the leaderboard switch hides.
// The switch shows only a side the server confirmed: an answer that names the setting (a boolean `leaderboard`).
// Until the first read answers, and after a read that failed, it is "unknown" (no side, not clickable) with Try again,
// which reads the setting back. A save is settled only by the PUT's own answer naming the side, or by a read back that
// shows the side asked for (a late copy of the same save can only write that same side). An empty or malformed answer,
// a dropped connection, a timeout (408) or a 5xx leaves its outcome unknown, so the setting is read back; a read back
// that still shows the old side is not settled either (the save may still land), so the switch stays unknown and Try
// again sends the same save once more. A refusal (any other 4xx) of a save that started from a confirmed side is an
// answer: the switch returns to that side.
(() => {
    const input = document.getElementById('levels-board');
    if (!input) return;
    const status = document.getElementById('levels-setting-status');
    const PATH = '/api/v1/me/levels';
    let confirmed = null;
    const say = (text, retry) => {
        const parts = [text];
        if (retry) {
            const again = document.createElement('button');
            again.type = 'button';
            again.className = 'btn btn-outline load-again';
            again.textContent = 'Try again';
            again.addEventListener('click', () => { again.disabled = true; retry(); });
            parts.push(' ', again);
        }
        status.replaceChildren(...parts);
    };
    const show = (on) => {
        confirmed = typeof on === 'boolean' ? on : null;
        input.indeterminate = confirmed === null;
        input.checked = confirmed === true;
        input.dataset.state = confirmed === null ? 'unknown' : (confirmed ? 'on' : 'off');
        input.disabled = confirmed === null;
    };
    const setting = (data) => (data && typeof data.leaderboard === 'boolean' ? data.leaderboard : null);
    // A refusal: the server answered and did not apply the save. 408 is a timeout, not a refusal.
    const refused = (err) => !!err && err.status >= 400 && err.status < 500 && err.status !== 408;
    // The boards and the rank are cached for up to 30 seconds (README: What the leaderboard switch hides).
    const savedText = () => 'Saved. The leaderboards and your rank can take up to 30 seconds to catch up.';
    // Read the setting back. wanted: the side a save asked for, when its outcome is not known.
    const check = async (wanted) => {
        show(null);
        say(wanted === undefined ? '' : 'Checking whether it saved…');
        let on;
        try {
            on = setting(await apiFetch(PATH));
        } catch { on = null; }
        if (on === null) return say(wanted === undefined ? 'Could not load this setting.' : 'Could not confirm it saved.', () => check(wanted));
        if (wanted === undefined) { show(on); return say(''); }
        if (on === wanted) { show(on); return say(savedText()); }
        // The old side for now, but the save may still land: no side until a save of the same side is confirmed.
        say('Not saved yet.', () => save(wanted, null));
    };
    // before: the confirmed side the save started from; null when an earlier save of `wanted` is still unsettled.
    const save = async (wanted, before) => {
        input.disabled = true;
        say('Saving…');
        let on;
        try {
            on = setting(await apiFetch(PATH, { method: 'PUT', body: JSON.stringify({ leaderboard: wanted }) }));
        } catch (err) {
            if (refused(err) && before !== null) { show(before); return say('Could not save. Try again.'); }
            if (refused(err)) { show(null); return say('Could not save.', () => save(wanted, null)); }
            return check(wanted);
        }
        if (on === null) return check(wanted);
        show(on);
        say(on === wanted ? savedText() : 'Not saved. Try again.');
    };
    input.addEventListener('change', () => {
        if (confirmed === null) return show(null);
        save(input.checked, confirmed);
    });
    check();
})();
