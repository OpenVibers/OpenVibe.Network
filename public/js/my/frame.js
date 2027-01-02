/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — openvibe.my's frame (ask 152): who you are on top, six tabs under it, and only the open tab.
   Home · Profile · Apps · Inbox · Connections · Account. Every block of my.html says its tab in data-my-tab (a .section
   is one part of a tab, opened from the tab's rows); my-frame.css shows the open tab's alone. The address names the tab
   and the part (#inbox, #security, #prefs …), so Back and Forward walk through them and every old address still opens
   its place. Classic script after core.js: showSection() tells myShown() which part opened. Off on openvibe.link's hub.
   ═══════════════════════════════════════════════════════════════ */
const MY_TABS = ['home', 'profile', 'apps', 'inbox', 'connections', 'account'];
// Old addresses that name no element of their own.
const MY_ALIASES = { details: 'sec-profile', pair: 'sec-machines', phone: 'sec-security', settings: 'account', consent: 'consent-card', delete: 'delete-card', inventory: 'profile' };
// What an anon cannot open: the anon part says what an account adds.
const MY_ACCOUNT_ONLY = new Set(['inbox', 'account', 'profile:profile', 'connections:linked', 'connections:allowed', 'connections:machines']);
let myRouting = false, myLast = null;

function myOn() { return typeof document !== 'undefined' && !!document.getElementById('my-tabs') && !document.body.classList.contains('link-hub'); }
function myWide() { return typeof matchMedia === 'function' && matchMedia('(min-width: 900px)').matches; }
function myTabOf(el) { const t = (el && el.closest('[data-my-tab]')?.getAttribute('data-my-tab') || '').split(' ')[0]; return MY_TABS.includes(t) ? t : ''; }

/** What an address opens: { tab, part, at } (at: the element it names inside the part), or null. */
function myRoute(hash) {
    let h = String(hash || '').replace(/^#/, '');
    try { h = decodeURIComponent(h); } catch { return null; }
    if (!h) return { tab: 'home' };
    if (/^machine-[A-Za-z0-9_-]{1,80}$/.test(h)) return { tab: 'connections', part: 'machines' };
    h = MY_TABS.includes(h) ? h : (MY_ALIASES[h] || h);
    if (MY_TABS.includes(h)) return { tab: h };
    if (!/^[A-Za-z][\w-]{0,80}$/.test(h)) return null;
    const el = document.getElementById(h.startsWith('sec-') ? h : 'sec-' + h) || document.getElementById(h);
    const tab = myTabOf(el);
    if (!tab) return null;
    const sec = el.closest('.section');
    return { tab, part: sec ? sec.id.slice(4) : '', at: el === sec ? null : el };
}

/** Draws the tab and the part as open; open: the part was asked for (a phone shows it alone, with a way back). */
function myPaint(tab, part, open) {
    const b = document.body;
    b.setAttribute('data-my-at', tab);
    b.toggleAttribute('data-my-open', !!open);
    for (const t of document.querySelectorAll('#my-tabs [role="tab"]')) {
        const on = t.dataset.tab === tab;
        t.setAttribute('aria-selected', String(on));
        t.tabIndex = on ? 0 : -1;
    }
    let row = null;
    for (const r of document.querySelectorAll('.myf-row[data-part]')) {
        const on = r.dataset.part === part && myTabOf(r) === tab;
        r.classList.toggle('active', on);
        if (on) { r.setAttribute('aria-current', 'true'); row = r; } else r.removeAttribute('aria-current');
    }
    const back = document.getElementById('my-back');
    if (back) {
        back.href = `#${tab}`;
        back.querySelector('span').textContent = row ? row.querySelector('b').textContent : '';
        back.setAttribute('aria-label', `Back to ${document.getElementById('my-tab-' + tab)?.textContent.trim() || tab}`);
    }
}

/** Opens what an address names. Returns false when the frame is off (the link hub, a test without it). */
function myGo(hash) {
    if (!myOn()) return false;
    myLast = location.href;
    let r = myRoute(hash) || { tab: 'home' };
    const anon = typeof isAnonSession === 'function' && isAnonSession();
    document.body.classList.toggle('my-anon', anon);
    if (anon && (MY_ACCOUNT_ONLY.has(r.tab) || MY_ACCOUNT_ONLY.has(`${r.tab}:${r.part}`))) r = { tab: 'connections', part: 'anon' };
    let part = r.part;
    if (!part && r.tab !== 'apps' && myWide()) {
        // A computer opens the tab's first row beside the list.
        const first = [...document.querySelectorAll(`.myf-parts[data-my-tab="${r.tab}"] .myf-row[data-part]`)].find((x) => !(anon && x.hasAttribute('data-my-account')));
        part = first ? first.dataset.part : '';
    }
    // Scrolled past the card, a new tab starts under the stuck tab row (the page keeps room for it), not down the last one.
    const bar = document.getElementById('my-tabs'), card = document.getElementById('page-header'), main = document.getElementById('main');
    const y = card ? card.getBoundingClientRect().bottom + (parseFloat(getComputedStyle(card).marginBottom) || 0) + window.scrollY - (parseFloat(getComputedStyle(bar).top) || 0) : 0;
    const stuck = !!card && window.scrollY > y;
    myRouting = true;
    try { if (part && typeof showSection === 'function') showSection(part); } finally { myRouting = false; }
    myPaint(r.tab, part, !!r.part || r.tab === 'apps');
    if (main) main.style.minHeight = stuck ? `${y + window.innerHeight - (main.getBoundingClientRect().top + window.scrollY)}px` : '';
    // The Apps tab is its own list (my/apps.js): read when it first opens.
    if (r.tab === 'apps' && typeof myApps === 'function') myApps();
    if (r.at) r.at.scrollIntoView?.({ block: 'start' });
    else if (stuck) window.scrollTo(0, y);
    return true;
}

/** showSection(id) from the page's own code (Review, a notice, a count): the part's tab opens, and Back returns. */
function myShown(part) {
    if (!myOn()) return false;
    if (myRouting) return true;
    const tab = myTabOf(document.getElementById('sec-' + part));
    if (!tab) return false;
    const h = `#${part === 'profile' ? 'details' : part}`;
    if (location.hash !== h && !(part === 'machines' && /^#machine-/.test(location.hash))) history.pushState(null, '', `${location.pathname}${location.search}${h}`);
    myLast = location.href;
    myPaint(tab, part, true);
    return true;
}

/** A row's second line says its part's present state where the page knows it without another read (ask 152 §3:
 *  "3 paired, 2 online", "not verified", "Off"). Nothing known (null, '') keeps the row's own plain words. */
function myRowState(part, text) {
    if (typeof document === 'undefined') return;
    const small = document.querySelector(`.myf-row[data-part="${part}"] small`);
    if (!small) return;
    if (small.dataset.plain === undefined) small.dataset.plain = small.textContent;
    small.textContent = text ? String(text) : small.dataset.plain;
    small.classList.toggle('is-state', !!text);
}
/** The lines the account's own answer (/api/auth/me) already tells: a field it did not send says nothing. */
function myRowStates(user) {
    if (!user || user.is_anon) { myRowState('anon', user && user.anon_number ? `Anon #${user.anon_number}` : ''); return; }
    const has = (k) => Object.prototype.hasOwnProperty.call(user, k) && user[k] !== undefined;
    if (has('profile_public')) myRowState('profile', Number(user.profile_public) === 0 ? 'Hidden: only your name and picture' : `Public at @${String(user.username || '').toLowerCase()}`);
    if (has('email')) {
        const at = String(user.email || '');
        const short = at.includes('@') ? `${at.slice(0, at.indexOf('@'))}@…` : at;
        const how = user.email_bounced_at ? 'mail does not arrive' : has('email_verified') ? (Number(user.email_verified) ? 'verified' : 'not verified') : '';
        myRowState('emails', at ? [short, how].filter(Boolean).join(' · ') : 'No address yet');
    }
    if (has('adult_confirmed_at')) myRowState('content', user.adult_confirmed_at ? 'On: you confirmed you are 18+' : 'Off');
    if (has('ai_training_opt_out')) myRowState('data', Number(user.ai_training_opt_out) ? 'AI training of your posts: off' : 'AI training of your posts: on');
    if (user.anon_number) myRowState('anon', `Anon #${user.anon_number}`);
}

/** The number on a tab: what waits in its rows (Approvals' count today). */
function myBadges() {
    for (const t of document.querySelectorAll('#my-tabs [role="tab"]')) {
        const n = [...document.querySelectorAll(`.myf-parts[data-my-tab="${t.dataset.tab}"] .tab-badge`)].reduce((s, b) => s + (Number(b.textContent) || 0), 0);
        let badge = t.querySelector('.myf-n');
        if (!n) { badge?.remove(); continue; }
        if (!badge) { badge = document.createElement('b'); badge.className = 'myf-n'; t.append(badge); }
        badge.textContent = n > 99 ? '99+' : String(n);
        badge.setAttribute('aria-label', `${n} waiting`);
    }
}

if (myOn()) {
    const bar = document.getElementById('my-tabs');
    // Arrow keys walk the tabs (and open them, without a history entry each); Home and End go to the ends.
    bar.addEventListener('keydown', (e) => {
        const tabs = [...bar.querySelectorAll('[role="tab"]')].filter((t) => t.offsetParent);
        const i = tabs.indexOf(document.activeElement);
        if (i < 0) return;
        const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (to === undefined) { if (e.key === ' ') { e.preventDefault(); tabs[i].click(); } return; }
        e.preventDefault();
        const t = tabs[(to + tabs.length) % tabs.length];
        history.replaceState(null, '', `${location.pathname}${location.search}#${t.dataset.tab}`);
        myGo(location.hash);
        t.focus();
    });
    const again = () => { if (location.href !== myLast) myGo(location.hash); };
    window.addEventListener('hashchange', again);
    window.addEventListener('popstate', again);
    // Before the account answers, the address's tab is already the one drawn (nothing loads until openInitialSection).
    myPaint((myRoute(location.hash) || { tab: 'home' }).tab, '', false);
}
