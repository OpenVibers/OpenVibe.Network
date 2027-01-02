/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): the Home tab (plan L43; ask 152, 2027-01-01: "a short Home").
   What needs you, four actions, what you were doing, who you follow that is live, and your agents only while one runs
   or waits. Every block is real data, and a block with nothing in it is left out; with nothing at all, one kind line
   says where to start. Every site and tool is in the Apps tab (my/apps.js), not here.
   Classic script, global scope: my/core.js's apiFetch and showSection; my/boot.js calls loadToday(). No ES modules.
   ═══════════════════════════════════════════════════════════════ */
// [label, icon, address] for each site the history knows.
const TD_SITES = {
    live: ['Live', 'fa-tower-broadcast', 'https://openvibe.live'], tools: ['Tools', 'fa-screwdriver-wrench', 'https://openvibe.tools'],
    games: ['Games', 'fa-gamepad', 'https://openvibe.games'], media: ['Media', 'fa-photo-film', 'https://openvibe.media'],
    network: ['Network', 'fa-circle-nodes', 'https://openvibe.network'], community: ['Community', 'fa-users', 'https://openvibe.community'],
    space: ['Space', 'fa-shapes', 'https://openvibe.space'], chat: ['Chat', 'fa-comments', 'https://openvibe.chat'],
    codes: ['Codes', 'fa-code', 'https://openvibe.codes'], blog: ['Blog', 'fa-pen-nib', 'https://openvibe.blog'],
    wiki: ['Wiki', 'fa-book-open', 'https://openvibe.wiki'], news: ['News', 'fa-newspaper', 'https://openvibe.news'],
    reviews: ['Reviews', 'fa-star', 'https://openvibe.reviews'], tips: ['Tips', 'fa-hand-holding-heart', 'https://openvibe.tips'],
    vip: ['VIP', 'fa-crown', 'https://openvibe.vip'], trade: ['Trade', 'fa-chart-line', 'https://openvibe.trade'],
    host: ['Host', 'fa-server', 'https://openvibe.host'], deals: ['Deals', 'fa-tags', 'https://openvibe.deals'],
    coupons: ['Coupons', 'fa-ticket', 'https://openvibe.coupons'], openre: ['Restream', 'fa-share-nodes', 'https://openre.stream'],
    design: ['Design', 'fa-palette', 'https://openvibe.design'], report: ['Report', 'fa-chart-column', 'https://openvibe.report'],
    'media-hub': ['Video', 'fa-play', 'https://openvibe.video'], video: ['Video', 'fa-play', 'https://openvibe.video'],
    download: ['Download', 'fa-folder', 'https://openvibe.download'], cam: ['Cam', 'fa-camera', 'https://openvibe.cam'],
    // The three doors of 2026-11-13: their own services come later, their domains are the network's own.
    expert: ['Expert', 'fa-user-secret', 'https://openvibe.expert'], markets: ['Markets', 'fa-tags', 'https://openvibe.markets'],
    finance: ['Finance', 'fa-wallet', 'https://openvibe.finance'],
};
function tdEl(tag, cls, kids, attrs) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    for (const k in attrs || {}) n.setAttribute(k, attrs[k]);
    (kids || []).forEach((c) => { if (c != null) n.append(c); });
    return n;
}
const tdIcon = (name) => tdEl('i', `fa-solid ${name}`, [], { 'aria-hidden': 'true' });
function tdAgo(at) {
    const t = Date.parse(at && !/[zZ]|[+-]\d\d:?\d\d$/.test(at) ? String(at).replace(' ', 'T') + 'Z' : at);
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
const tdNum = (n) => Number(n || 0).toLocaleString();
const tdSafeUrl = (u) => (/^https:\/\//.test(String(u || '')) ? String(u) : null);

/** Live from people you follow: who of them is live now; nobody, and the row stays out. */
function renderNow(live) {
    const box = document.getElementById('td-now');
    const rail = document.getElementById('td-live');
    const people = (live && live.live) || [];
    rail.replaceChildren(...people.map((p) => {
        const thumb = tdEl('span', 'td-thumb', [tdEl('span', 'td-live-dot', ['LIVE'])]);
        const src = tdSafeUrl(p.thumbnail);
        if (src) { const img = tdEl('img', '', [], { src, alt: '', loading: 'lazy', decoding: 'async' }); img.onerror = () => img.remove(); thumb.prepend(img); }
        if (p.viewers) thumb.append(tdEl('span', 'td-viewers', [tdIcon('fa-eye'), ` ${tdNum(p.viewers)}`]));
        return tdEl('a', 'td-live', [thumb, tdEl('span', 'td-live-name', [p.name || p.username]), tdEl('span', 'td-live-title', [p.title || ''])], { href: p.url });
    }));
    box.hidden = people.length === 0;
    const sub = document.getElementById('td-now-sub');
    if (sub) sub.textContent = people.length ? `${people.length} of the ${tdNum(live.following)} you follow` : '';
}

/**
 * Home's four actions (ask 152): Go live, Messages, Ask Actor, Your files, in one row. Messages and Ask Actor open in
 * place, in the menu (navbar.js), and are plain links where it is not there. Codes, Wallet, Notifications and Settings
 * are in the bar and the tabs, so they are not here twice.
 */
function renderActions() {
    const nav = document.getElementById('me-acts');
    if (!nav) return;
    const hero = document.getElementById('page-header');
    const color = currentUser && /^#[0-9a-f]{6}$/i.test(String(currentUser.profile_color || '')) ? currentUser.profile_color : null;
    if (hero && color && hero.style && hero.style.setProperty) hero.style.setProperty('--me', color);
    // The menu at a place (openvibe-shared 4.223.0 OpenVibeNavbar.openMenu); before it, the Dock's opener; else the link.
    const dock = (tab) => () => { try { const nb = globalThis.OpenVibeNavbar; if (nb && nb.openMenu) { nb.openMenu(tab); return true; } if (nb && nb.openDock) { nb.openDock(tab); return true; } } catch (e) { /* the link works */ } return false; };
    const acts = [
        ['Go live', 'fa-tower-broadcast', 'https://openvibe.live/broadcast', 'live'],
        ['Messages', 'fa-comment-dots', 'https://openvibe.chat/messages', 'chat', dock('chats')],
        // Your agent (11-15, the owner: "use the actor … instead of vibe character"): Ask Actor, the menu's Vibe door.
        ['Ask Actor', 'fa-wand-magic-sparkles', 'https://openvibe.chat/vibe', 'vibe', dock('vibe')],
        ['Your files', 'fa-folder', 'https://openvibe.download/files', 'files'],
    ];
    nav.replaceChildren(...acts.map(([label, icon, href, tone, open]) => {
        const a = tdEl('a', 'me-act', [tdEl('span', 'me-act-ic', [tdIcon(icon)]), tdEl('span', 'me-act-t', [label])], { href, 'data-tone': tone });
        if (open) a.addEventListener('click', (e) => { if (e && (e.metaKey || e.ctrlKey || e.shiftKey)) return; if (open() && e && e.preventDefault) e.preventDefault(); });
        return a;
    }));
}

/**
 * Your status beside your name (11-07): a mirror of the dot presence.js (openvibe-shared 4.131.0) draws on your picture
 * in the bar, and one tap opens its picker. Hidden until presence.js has drawn the dot, so it never offers a picker that
 * is not there.
 */
function renderStatus() {
    const btn = document.getElementById('me-status');
    if (!btn || btn.getAttribute('data-wired')) return;
    btn.setAttribute('data-wired', '1');
    const sync = () => {
        const P = globalThis.OpenVibePresence;
        const dot = document.querySelector('.ovp-wrap .ovp-dot');
        const img = document.getElementById('openvibe-avatar-btn');
        if (!P || !dot) { btn.hidden = true; return; }
        btn.hidden = false;
        btn.setAttribute('data-state', dot.getAttribute('data-state') || 'online');
        const t = btn.querySelector('[data-me-status-t]');
        if (t) t.textContent = (img && img.getAttribute('title')) || 'Online';
    };
    btn.addEventListener('click', () => { try { globalThis.OpenVibePresence.open(); } catch (e) { /* not loaded */ } });
    const mount = document.getElementById('navbar-mount');
    if (mount && typeof MutationObserver !== 'undefined') new MutationObserver(sync).observe(mount, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-state', 'title'] });
    sync();
}

/** Continue: the newest things you opened across the sites (Network history), one card per address. */
function renderContinue(hist) {
    const box = document.getElementById('td-continue');
    const list = document.getElementById('td-continue-list');
    const seen = new Set();
    // A search is not a place to continue (plan §AB.34: searches are kept for the menu's "Recent searches").
    const items = ((hist && hist.items) || []).filter((it) => { const u = tdSafeUrl(it.url); if (!u || it.type === 'search' || seen.has(u)) return false; seen.add(u); return true; }).slice(0, 10);
    list.replaceChildren(...items.map((it) => {
        const site = TD_SITES[it.service] || [it.service_label || 'OpenVibe', 'fa-globe'];
        const icon = /^fa-[a-z0-9-]+$/.test(String(it.icon || '')) ? it.icon : site[1];
        return tdEl('a', 'td-card td-cont', [
            tdEl('span', 'td-cont-ic', [tdIcon(icon)]),
            tdEl('span', 'td-cont-t', [it.title || it.url]),
            tdEl('span', 'td-cont-m', [`${it.service_label || site[0]} · ${tdAgo(it.updated_at || it.created_at)}`]),
        ], { href: it.url });
    }));
    box.hidden = items.length === 0;
}

/** Your balances in the top card: OpenCoins and Vibes, two plain numbers beside Wallet. */
function renderMoney(coins) {
    const box = document.getElementById('coins');   // the navbar's OpenCoins chip links to /my#coins
    if (!coins || coins.balance == null) { box.hidden = true; return; }
    document.getElementById('td-coins').textContent = tdNum(coins.balance);
    const vibes = document.getElementById('td-vibes-row');
    vibes.hidden = coins.vibes == null;
    // Vibes at their scale (UI note #502, 12-11: the hero read "400 Vibes" while the bar read 4.00 for the same balance):
    // Billing counts hundredths at par (vibes_scale 2), so 400 of them are 4.00 Vibes.
    if (coins.vibes != null) {
        const raw = Number(typeof coins.vibes === 'object' ? coins.vibes.balance : coins.vibes);
        const scale = [0, 2].includes(Number(coins.vibes_scale)) ? Number(coins.vibes_scale) : 0;
        document.getElementById('td-vibes').textContent = scale
            ? (raw / Math.pow(10, scale)).toLocaleString(undefined, { minimumFractionDigits: scale, maximumFractionDigits: scale })
            : tdNum(raw);
    }
    box.hidden = false;
}


/* ── Needs you (plan OpenVibe_Seven_Domains_Plan §4) ─────────────────────────────────────────────
   The Action Center's waiting bucket, above the hero. One button per item, its primary action:
   approve/retry go through POST /api/v1/me/actions/:service/:id/:action; open is the item's page.
   A waiting row is plain text (title, summary) from the authority, so it is built with DOM nodes. */
const NY_ICONS = { actor: 'fa-robot', codes: 'fa-code', ai: 'fa-wand-magic-sparkles', domains: 'fa-globe', network: 'fa-shield-halved', run: 'fa-terminal' };

function nyHref(item) {
    if (item && item.service === 'network') return '#approvals';
    const href = String((item && item.href) || '');
    return /^https:\/\//.test(href) ? href : '#approvals';
}

// An approval is never one tap from here: the hub shows a line, and a step may delete, spend or send. Review opens the
// approval itself (what exactly runs, Approve or Decline). Try again stays one tap: it only repeats what already ran.
function nyButton(item, action) {
    const label = action === 'approve' ? (item.kind === 'approval' ? 'Approve' : 'Review') : action === 'decline' ? 'Decline' : action === 'retry' ? 'Try again' : 'Open';
    if (action !== 'retry') {
        const href = nyHref(item);
        const a = document.createElement('a');
        a.className = 'ny-btn';
        a.setAttribute('href', href);
        a.href = href;
        a.textContent = label;
        if (a.getAttribute('href').startsWith('#')) {
            a.addEventListener('click', (e) => { e.preventDefault(); showSection(a.getAttribute('href').slice(1)); });
        } else {
            a.target = '_blank';
            a.rel = 'noopener';
        }
        return a;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ny-btn';
    b.textContent = label;
    b.addEventListener('click', () => nyDo(item, action, b));
    return b;
}

// A Network approval is reviewed in Approvals below (plan 378): Review opens that one request, with the exact command,
// where it runs and the time left, and only there does Approve once or Deny decide it. Nothing here approves.
function nyReview(item, name) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ny-btn';
    b.textContent = 'Review';
    b.setAttribute('aria-label', `Review: ${name}`);
    b.addEventListener('click', () => {
        if (typeof reviewApproval === 'function') reviewApproval(item.id);
        else showSection('approvals');
    });
    return b;
}

async function nyDo(item, action, button) {
    if (!item || !item.service || !item.id) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = action === 'retry' ? 'Trying…' : action === 'decline' ? 'Declining…' : 'Approving…';
    try {
        await apiFetch(`/api/v1/me/actions/${encodeURIComponent(item.service)}/${encodeURIComponent(item.id)}/${action}`, { method: 'POST' });
        const row = button.closest('.ny-item');
        if (row) row.remove();
        const left = document.querySelectorAll('#needs-you-list .ny-item').length;
        const box = document.getElementById('needs-you');
        const sub = document.getElementById('needs-you-sub');
        if (sub) sub.textContent = left ? `${left} more waiting` : '';
        if (!left && box) box.hidden = true;
        // The Agents row counts the same list: the item leaves its waiting count too.
        const kept = globalThis.__tdActs;
        if (kept && kept.buckets && Array.isArray(kept.buckets.waiting)) renderAgents({ ...kept, buckets: { ...kept.buckets, waiting: kept.buckets.waiting.filter((x) => !(x.service === item.service && x.id === item.id)) } });
        if (typeof toast === 'function') toast(action === 'retry' ? 'Trying it again' : action === 'decline' ? 'Declined' : 'Approved', 'success');
    } catch (err) {
        button.disabled = false;
        button.textContent = label;
        if (typeof toast === 'function') toast(err && err.message ? err.message : 'That did not go through', 'error');
    }
}

function renderNeedsYou(doc, confirmationDoc) {
    const box = document.getElementById('needs-you');
    const list = document.getElementById('needs-you-list');
    if (!box || !list) return;
    const items = doc && doc.buckets && Array.isArray(doc.buckets.waiting) ? doc.buckets.waiting : [];
    const confirmations = new Map(((confirmationDoc && confirmationDoc.confirmations) || []).map((c) => [c.id, c]));
    if (!items.length) { box.hidden = true; list.replaceChildren(); return; }
    const sub = document.getElementById('needs-you-sub');
    if (sub) sub.textContent = `${items.length} thing${items.length === 1 ? '' : 's'} waiting`;
    list.replaceChildren(...items.map((source) => {
        const confirmation = source.service === 'network' ? confirmations.get(source.id) : null;
        const item = confirmation ? { ...source, details: confirmation.details, resources: confirmation.resources, capability: confirmation.capability } : source;
        const row = document.createElement('article');
        row.className = 'ny-item';
        const icon = document.createElement('span');
        icon.className = 'ny-ic';
        const i = document.createElement('i');
        i.className = `fa-solid ${NY_ICONS[item.service] || 'fa-circle-exclamation'}`;
        i.setAttribute('aria-hidden', 'true');
        icon.append(i);
        const body = document.createElement('div');
        body.className = 'ny-body';
        const title = document.createElement('h3');
        const isApproval = item.kind === 'approval' && item.service === 'network';
        const details = item.details && typeof item.details === 'object' ? item.details : {};
        const host = details.machine_name || details.machine || details.target || item.resources?.find((r) => r && typeof r === 'object' && /machine|computer|host/i.test(String(r.type || '')) && r.name);
        const hostName = typeof host === 'string' ? host : host && (host.name || host.hostname);
        // A preview: a cut command or reason says it is cut (…), and hidden characters are written out as in Approvals,
        // where Review shows the whole request.
        const shown = (t, n) => { const v = typeof approvalsVisible === 'function' ? approvalsVisible(t) : String(t); return v.length > n ? `${v.slice(0, n - 1)}…` : v; };
        const commandText = typeof details.command === 'string' && details.command ? shown(details.command, 500) : '';
        const commandRequest = Boolean(commandText || details.action === 'command');
        title.textContent = isApproval ? `${commandRequest ? 'Run a command' : 'Approve a request'}${hostName ? ` on ${hostName}` : ''}` : (item.title || 'Something needs you');
        body.append(title);
        if (isApproval && commandText) body.append(Object.assign(document.createElement('code'), { className: 'ny-command', textContent: commandText }));
        if (isApproval && typeof details.reason === 'string') { const why = document.createElement('p'); why.className = 'ny-meta'; why.textContent = shown(details.reason, 300); body.append(why); }
        if (!isApproval && item.summary) {
            const summary = document.createElement('p');
            summary.textContent = item.summary;
            body.append(summary);
        }
        // The agent by its name; a raw id (agt_…, app_…) says nothing to a person, so it is left out.
        if (item.agent && !/^(agt|app|svc|usr)[_0-9A-HJKMNP-TV-Z]{20,}$/i.test(String(item.agent))) {
            const meta = document.createElement('span');
            meta.className = 'ny-meta';
            meta.textContent = item.agent;
            body.append(meta);
        }
        const actions = Array.isArray(item.actions) ? item.actions : [];
        const primary = actions.includes('approve') ? 'approve' : actions.includes('retry') ? 'retry' : 'open';
        const actionsWrap = document.createElement('div'); actionsWrap.className = 'ny-actions';
        if (isApproval) {
            const detailsToggle = document.createElement('details'); detailsToggle.className = 'ny-details';
            const summary = document.createElement('summary'); summary.textContent = 'Details'; detailsToggle.append(summary);
            const agentName = item.agent && !/^(agt|app|svc|usr)[_0-9A-HJKMNP-TV-Z]{20,}$/i.test(String(item.agent)) ? item.agent : '';
            const words = [agentName ? `Asked by ${agentName}` : '', item.summary || ''].filter(Boolean).join(' · ');
            if (words) { const p = document.createElement('p'); p.textContent = words; detailsToggle.append(p); }
            actionsWrap.append(detailsToggle, nyReview(item, title.textContent));
        } else actionsWrap.append(nyButton(item, primary));
        row.append(icon, body, actionsWrap);
        return row;
    }));
    box.hidden = false;
}

/* ── Agents (plan 61): the phone's door to the Action Center ─────────────────────────────────────────────
   The ✦ beside the bell is hidden under 640 px; this row opens the same queue on every screen. Its counts are the
   lengths of the lists GET /api/v1/me/actions returned, the lists the Action Center draws under each tab (AL12), never
   the answer's separate counts. With no answer it still shows, so the queue is never out of reach. */
const AG_BUCKETS = ['running', 'waiting', 'scheduled', 'done', 'failed'];
function agentCounts(doc) {
    const b = doc && doc.buckets;
    return Object.fromEntries(AG_BUCKETS.map((id) => [id, b && Array.isArray(b[id]) ? b[id].length : 0]));
}

// The Action Center itself (openvibe-shared action-center.js, the file the bell's ✦ loads), from this host's /shared/.
let agLoading = null;
function agActionCenter() {
    if (globalThis.OpenVibeActionCenter) return Promise.resolve(globalThis.OpenVibeActionCenter);
    return agLoading || (agLoading = new Promise((ok) => {
        const s = document.createElement('script');
        s.src = '/shared/action-center.js';
        s.async = true;
        s.onload = () => ok(globalThis.OpenVibeActionCenter || null);
        s.onerror = () => { agLoading = null; ok(null); };
        document.head.appendChild(s);
    }));
}

// Opened with this page's own session, read at the tap: the shared bell's openActions sends the token the bell got in
// loadUser, and before that finished (or when /api/auth/me failed) it had none, so the Action Center opened signed out
// ("Sign in to see your agents" on openvibe.my) while this row counted the person's work.
function openAgents(anchor) {
    return agActionCenter().then((AC) => {
        if (AC && AC.toggle) { AC.toggle({ anchor, token: () => getAuthToken(), apiBase: API }); return; }
        // Without the Action Center (it did not load), the Notifications section's AI tab still links to every agent's work.
        showSection('notifications');
        document.getElementById('sec-notifications')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
}

/* Redrawn when the Action Center closes (plan 61), so what was approved, declined or finished inside it leaves its count.
   Shared's Action Center has no close callback, but its dialog (div.ovac) loses the class "open" on every way out: ×,
   Escape, a tap outside, a drag down, the row or the ✦ again, another panel. So the row watches that dialog, whoever
   opened it: this row or the ✦ beside the bell. Only the newest answer draws; a failed one says "See what your agents
   are doing", never the old counts or "nothing". Needs you, the same waiting list, is redrawn from a complete answer. */
let agAsk = 0, agRowAt = 0, agNyAt = 0, agDialog = null, agConfirm = null;
let agClock = null;
function agKeepCurrent() {
    if (agClock) return;
    agClock = setInterval(() => {
        if (!document.hidden && document.getElementById('me-agents') && getAuthToken()) agRefresh();
    }, 60000);
}
async function agRefresh() {
    const mine = ++agAsk;
    const quiet = (p) => p.catch(() => null);
    const [acts, conf] = await Promise.all([quiet(apiFetch('/api/v1/me/actions')), quiet(apiFetch('/api/v1/confirmations?state=pending&limit=100'))]);
    if (mine !== agAsk) return;
    if (conf) agConfirm = conf;
    agRowAt = mine;
    renderAgents(acts);
    if (acts && acts.buckets && typeof acts.buckets === 'object' && !acts.partial) { agNyAt = mine; renderNeedsYou(acts, agConfirm); }
}
function agWatch(el) {
    if (!el || el === agDialog || typeof MutationObserver !== 'function') return;
    agDialog = el;
    let was = el.classList.contains('open');
    // Closed, or something inside changed while closed: an Approve tapped just before × answers after it, and its
    // "Approved" or the Action Center's own reload is the sign to ask once more.
    new MutationObserver((list) => {
        const now = el.classList.contains('open');
        if (!now && (was || list.some((m) => m.target !== el))) agRefresh();
        was = now;
    }).observe(el, { attributes: true, attributeFilter: ['class'], childList: true, characterData: true, subtree: true });
}
// From loadToday, for a signed-in person only, before its answers come: a close while they are asked counts too.
let agWatching = false;
function agWatchDialogs() {
    if (agWatching || typeof MutationObserver !== 'function' || !document.body) return;
    agWatching = true;
    agWatch(document.querySelector('div.ovac[role="dialog"]'));
    new MutationObserver((list) => {
        for (const m of list) for (const n of m.addedNodes) if (n.classList && n.classList.contains('ovac') && n.getAttribute('role') === 'dialog') agWatch(n);
    }).observe(document.body, { childList: true });
}

function renderAgents(doc) {
    const a = document.getElementById('me-agents');
    const line = document.getElementById('me-agents-counts');
    if (!a || !line) return;
    globalThis.__tdActs = doc || null;
    agKeepCurrent();
    const n = agentCounts(doc);
    const shown = ['running', 'waiting', 'done', 'failed'].filter((id) => n[id] > 0);
    // A partial answer left out a service that was slow or down (sources says which): its empty lists are not "nothing".
    // Nor is an answer without the lists: apiFetch hands back {} for a 200 that was not JSON (a proxy's page).
    const known = !!(doc && doc.buckets && typeof doc.buckets === 'object' && !doc.partial);
    const words = shown.length ? shown.map((id) => `${tdNum(n[id])} ${id === 'done' ? 'done today' : id === 'failed' ? (n[id] === 1 ? 'needs a hand' : 'need a hand') : id === 'waiting' ? 'waiting for you' : id}`).join(', ') : known ? 'Nothing running or waiting' : 'See what your agents are doing';
    if (doc && shown.length) line.replaceChildren(...shown.map((id) => tdEl('span', 'me-agents-c', [tdEl('b', '', [tdNum(n[id])]), ` ${id === 'done' ? 'done today' : id === 'failed' ? (n[id] === 1 ? 'needs a hand' : 'need a hand') : id === 'waiting' ? 'waiting for you' : id}`], { 'data-b': id })));
    else line.replaceChildren(words);
    a.setAttribute('aria-label', `Agents: ${words}`);
    if (!a.getAttribute('data-wired')) {
        a.setAttribute('data-wired', '1');
        a.addEventListener('click', (e) => {
            if (e && (e.metaKey || e.ctrlKey || e.shiftKey)) return;
            if (e && e.preventDefault) e.preventDefault();
            openAgents(a);
        });
    }
    // Only while something runs, waits or needs a hand (ask 152): an empty or unread queue is no row; the ✦ opens it.
    a.hidden = !(n.running + n.waiting + n.failed > 0);
    tdQuiet();
}

/** Nothing on Home at all (nothing waits, runs, was open or is live): one kind line with where to start. */
let tdDrawn = false;   // loadToday has its answers: until then an empty Home is only not known yet
function tdQuiet() {
    const line = document.getElementById('td-empty');
    if (!line) return;
    const shown = ['needs-you', 'me-agents', 'td-continue', 'td-now'].some((id) => { const el = document.getElementById(id); return el && !el.hidden; });
    line.hidden = shown || !tdDrawn;
}

function openMachines(pair) {
    showSection('machines');
    document.getElementById('sec-machines')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (pair) mcPair();
}

function renderMachineSummary(doc) {
    const box = document.getElementById('td-machines-summary');
    const state = document.getElementById('td-machines-state');
    const count = document.getElementById('td-machines-count');
    if (!box || !state) return;
    // A list that could not be read (Bot slow or down, a 200 that was not JSON) is not "no machines": no card, as Your money.
    if (!doc || !Array.isArray(doc.machines)) { box.hidden = true; return; }
    const machines = doc.machines.filter((m) => !m.revoked_at);
    const online = machines.filter((m) => m.online === true).length;
    count.textContent = `${machines.length} paired`;
    state.textContent = machines.length ? `${online} online now${online ? ` · ${machines.filter((m) => m.online).map((m) => m.name).filter(Boolean).slice(0, 3).join(', ')}` : ''}` : 'Pair a computer to run your work on OpenVibe.';
    box.hidden = false;
}

async function loadToday() {
    if (!document.getElementById('today')) return;
    if (typeof isAnonSession === 'function' && isAnonSession()) return;   // a guest identity keeps no history, follows or coins
    const quiet = (p) => p.catch(() => null);
    renderActions();
    renderStatus();
    agWatchDialogs();
    const asked = agAsk;   // an Action Center closed while these were asked already drew a newer answer
    const [acts, live, hist, coins, confirmationsDoc, machineList] = await Promise.all([
        quiet(apiFetch('/api/v1/me/actions')),
        quiet(apiFetch('/api/v1/me/live-follows')),
        quiet(apiFetch('/api/history?limit=30')),
        quiet(apiFetch('/api/coins/me?with=vibes')),
        quiet(apiFetch('/api/v1/confirmations?state=pending&limit=100')),
        quiet(apiFetch('/api/v1/machines')),
    ]);
    if (!agConfirm) agConfirm = confirmationsDoc;
    if (agNyAt <= asked) renderNeedsYou(acts, confirmationsDoc);
    if (agRowAt <= asked) renderAgents(acts);
    renderNow(live);
    renderContinue(hist);
    renderMoney(coins);
    if (typeof meFollowing === 'function') meFollowing(live);
    renderMachineSummary(machineList);
    // The same answer gives Connections › Your machines its line (ask 152 §3), with no read of its own.
    if (machineList && Array.isArray(machineList.machines) && typeof myRowState === 'function') {
        const on = machineList.machines.filter((m) => m && m.online === true).length;
        myRowState('machines', machineList.machines.length ? `${machineList.machines.length} paired, ${on} online` : 'None paired yet');
    }
    document.getElementById('today').classList.add('td-ready');
    tdDrawn = true;
    tdQuiet();
    const machineSection = document.getElementById('sec-machines');
    if (machineSection && machineSection.classList.contains('active') && typeof location !== 'undefined' && typeof window !== 'undefined' && location.hash === '#machines') {
        const y = machineSection.getBoundingClientRect().top + window.scrollY - 90;
        window.scrollTo(0, Math.max(0, y));
    }
}

// A card reached with Tab comes whole into its strip (12-09, UI note #450, Codex's keyboard walk at 1280:
// the sixth Continue card showed 84 of its 180 px). The browser's focus scroll moved the strip a few pixels and its
// mandatory snapping pulled it back to an earlier card. While focus is in a strip it does not snap, and the focused card
// is brought fully inside (with room for its ring); snapping comes back when focus leaves.
document.addEventListener('focusin', (e) => {
    const card = e.target && e.target.closest ? e.target.closest('.td-rail > *') : null;
    const rail = card && card.parentElement;
    if (!rail) return;
    rail.style.scrollSnapType = 'none';
    const c = card.getBoundingClientRect(), r = rail.getBoundingClientRect(), pad = 6;
    if (c.left < r.left + pad) rail.scrollLeft -= r.left + pad - c.left;
    else if (c.right > r.right - pad) rail.scrollLeft += c.right - (r.right - pad);
});
document.addEventListener('focusout', (e) => {
    const rail = e.target && e.target.closest ? e.target.closest('.td-rail') : null;
    if (rail && !rail.contains(e.relatedTarget)) rail.style.scrollSnapType = '';
});
