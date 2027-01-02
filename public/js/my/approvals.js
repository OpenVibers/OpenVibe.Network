/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): Approvals (plan T2 WS-Z2).
   The owner's confirmation inbox: an agent acting for this person asks before
   a sensitive capability runs (server/developer/confirmations.js). Lists the
   pending requests from GET /api/v1/confirmations; Approve and Deny post to
   /:id/approve and /:id/deny. Below them, what may run without asking (loadStandingGrants), each
   with its host, its operation and Revoke. Built from DOM nodes: summaries, names and
   resources come from agents, so nothing here is parsed as HTML.
   Classic script, global scope; relies on my/core.js (apiFetch, toast).
   ═══════════════════════════════════════════════════════════════ */
let approvalsState = { loading: false, items: [], agents: {}, review: '' };

function approvalsEl(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (v == null) continue;
        if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
    }
    for (const kid of kids) if (kid != null) n.append(kid);
    return n;
}

// Agent text shown for a decision is shown whole, and what a person cannot see is written out: a control character, a
// direction override or a zero-width character becomes ⟨U+202E⟩, so the text read is the text that runs. Line breaks
// and tabs stay as they are.
const APPROVALS_HIDDEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;
function approvalsVisible(s) {
    return String(s).replace(APPROVALS_HIDDEN, (ch) => `⟨U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`);
}

// "in 4 min", "in 1 h 5 min", "expired": the request lapses by itself (expires_at), so the owner sees how long is left.
function approvalsLeft(iso) {
    const ms = Date.parse(iso) - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return 'expired';
    const m = Math.ceil(ms / 60000);
    return m < 60 ? `${m} min left` : `${Math.floor(m / 60)} h ${m % 60} min left`;
}

// The agent's host is a SubjectRef ({ type: 'app', id: 'app_…' }) from agentContext; a string is taken as is.
function approvalsHost(agent) {
    const h = agent && agent.host;
    if (!h) return '';
    return typeof h === 'string' ? h : String(h.id || h.type || '');
}

// The row's number (and the Inbox tab's, my/frame.js) is the agents' requests plus, for a project's owner or admin, the
// app access requests waiting.
const approvalsBadgeParts = { agents: 0, grants: 0 };
function setApprovalsBadge(count, part = 'agents') {
    approvalsBadgeParts[part] = Math.max(0, Number(count) || 0);
    const n = approvalsBadgeParts.agents + approvalsBadgeParts.grants;
    const btn = [...document.querySelectorAll('.myf-row[data-part]')].find((b) => b.getAttribute('data-part') === 'approvals');
    if (!btn) return;
    if (typeof myRowState === 'function') myRowState('approvals', n ? `${n} waiting for you` : '');
    let badge = btn.querySelector('.tab-badge');
    if (!n) badge?.remove();
    else {
        if (!badge) { badge = approvalsEl('span', { class: 'tab-badge', 'aria-label': 'waiting for you' }); btn.append(badge); }
        badge.textContent = String(n);
    }
    if (typeof myBadges === 'function') myBadges();
}

function renderApprovals(error) {
    const list = document.getElementById('approvals-list');
    if (!list) return;
    list.replaceChildren();
    if (error) {
        // A review waiting on this load is not left behind to mark a row later; Try again picks it up again.
        const review = approvalsState.review;
        approvalsState.review = '';
        list.append(approvalsEl('div', { class: 'approvals-empty', role: 'alert' },
            approvalsEl('p', { text: `Could not load your approvals: ${error}` }),
            approvalsEl('button', { class: 'btn', type: 'button', text: 'Try again', onclick: () => { if (review) approvalsState.review = review; loadApprovals(); } })));
        return;
    }
    const items = approvalsState.items.filter((c) => c.state === 'pending');
    setApprovalsBadge(items.length);
    if (!items.length) {
        list.append(approvalsEl('p', { class: 'approvals-empty', text: 'Nothing is waiting for you. When an agent asks to do something sensitive on your behalf, it shows up here.' }));
        // The reviewed request was the last one and is gone: it is no longer waiting, said now, not on a later load.
        if (approvalsState.review) markReviewedApproval(list);
        return;
    }
    for (const c of items) list.append(approvalRow(c));
    if (approvalsState.review) markReviewedApproval(list);
}

// Review from Needs you on the Today page (plan 378): open Approvals on that one request. Once the list is drawn the
// request is marked and brought into view; Approve once and Deny stay on its own row, so nothing is decided by the tap.
function reviewApproval(id) {
    approvalsState.review = String(id || '');
    if (typeof showSection === 'function') showSection('approvals');
    else loadApprovals();
    document.getElementById('sec-approvals')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
}

// A request decided elsewhere or lapsed meanwhile is not in the pending list: say so, never mark another one.
function markReviewedApproval(list) {
    const id = approvalsState.review;
    approvalsState.review = '';
    const row = [...list.querySelectorAll('.approval')].find((r) => r.getAttribute('data-id') === id);
    for (const r of list.querySelectorAll('.approval.is-review')) { r.classList.remove('is-review'); r.removeAttribute?.('aria-current'); }
    if (!row) { if (typeof toast === 'function') toast('That request is no longer waiting', 'info'); return; }
    row.classList.add('is-review');
    row.setAttribute('aria-current', 'true');
    row.setAttribute('tabindex', '-1');
    row.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    row.focus?.({ preventScroll: true });
}

function approvalRow(c) {
    const agent = approvalsState.agents[c.requested_by && c.requested_by.id] || null;
    const who = agent ? agent.name : (c.requested_by && c.requested_by.id) || 'An agent';
    const row = approvalsEl('div', { class: 'approval', 'data-id': c.id });
    const meta = approvalsEl('div', { class: 'approval-meta' },
        approvalsEl('span', { class: 'approval-who', text: who }),
        approvalsHost(agent) ? approvalsEl('span', { class: 'approval-host', text: ` on ${approvalsHost(agent)}` }) : null,
        approvalsEl('span', { class: 'approval-sep', text: ' · ' }),
        approvalsEl('code', { class: 'approval-cap', text: c.capability }),
        approvalsEl('span', { class: 'approval-sep', text: ' · ' }),
        approvalsEl('span', { class: 'approval-left', text: approvalsLeft(c.expires_at) }));
    const resources = Array.isArray(c.resources) && c.resources.length
        ? approvalsEl('ul', { class: 'approval-resources', 'aria-label': 'What it touches' },
            ...c.resources.slice(0, 8).map((r) => approvalsEl('li', { text: typeof r === 'string' ? r : [r.type, r.id || r.name].filter(Boolean).join(' ') })))
        : null;
    const approve = approvalsEl('button', { class: 'btn btn-primary', type: 'button', onclick: () => decideApproval(c.id, 'approve', row) },
        approvalsEl('i', { class: 'fa-solid fa-check', 'aria-hidden': 'true' }), ' Approve once');
    const deny = approvalsEl('button', { class: 'btn', type: 'button', onclick: () => decideApproval(c.id, 'deny', row) },
        approvalsEl('i', { class: 'fa-solid fa-xmark', 'aria-hidden': 'true' }), ' Deny');
    // The exact pending action, as the agent sent it: the summary, the command and its reason, whole (Network caps a
    // request's details at 8 KB), with hidden characters written out. Approve once approves all of it, so none is cut.
    const details = c.details && typeof c.details === 'object' ? c.details : {};
    const command = typeof details.command === 'string' && details.command
        ? approvalsEl('code', { class: 'approval-command', 'aria-label': 'Command', text: approvalsVisible(details.command) }) : null;
    const reason = typeof details.reason === 'string' && details.reason
        ? approvalsEl('p', { class: 'approval-reason', text: approvalsVisible(details.reason) }) : null;
    // A part that is not there stays out: Element.append(null) would write the word "null".
    row.append(...[approvalsEl('p', { class: 'approval-summary', text: approvalsVisible(c.summary || c.capability) }), command, reason, meta, resources,
        approvalsEl('div', { class: 'btn-row' }, approve, deny)].filter(Boolean));
    return row;
}

async function decideApproval(id, action, row) {
    for (const b of row.querySelectorAll('button')) b.disabled = true;
    try {
        await apiFetch(`/api/v1/confirmations/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(action === 'approve' ? { standing_rule: 'once' } : {}) });
        approvalsState.items = approvalsState.items.filter((c) => c.id !== id);
        renderApprovals();
        toast(action === 'approve' ? 'Approved: the agent can go ahead once' : 'Denied: the agent was told no', 'success');
    } catch (e) {
        for (const b of row.querySelectorAll('button')) b.disabled = false;
        // 409: it was decided elsewhere or lapsed meanwhile; reload so the list says what is true.
        if (e.status === 409) { toast('That request is no longer pending', 'info'); return loadApprovals(); }
        toast(`Could not ${action}: ${e.message}`, 'error');
    }
}

async function loadApprovals() {
    refreshAppAccess();
    if (approvalsState.loading) return;
    // An anonymous session has no confirmations to read (the API needs a full account): say so, call nothing.
    if (typeof isAnonSession === 'function' && isAnonSession()) {
        document.getElementById('approvals-list')?.replaceChildren(approvalsEl('p', { class: 'approvals-empty', text: 'Approvals are only available once you sign in with a full OpenVibe account.' }));
        approvalsState.review = '';
        document.getElementById('grants-list')?.replaceChildren();
        return;
    }
    loadStandingGrants();
    approvalsState.loading = true;
    const list = document.getElementById('approvals-list');
    if (list && !approvalsState.items.length) list.replaceChildren(approvalsEl('p', { class: 'approvals-empty', text: 'Loading…' }));
    try {
        const r = await apiFetch('/api/v1/confirmations?state=pending&limit=100');
        approvalsState.items = r.confirmations || [];
        approvalsState.agents = r.agents || {};
        renderApprovals();
    } catch (e) {
        renderApprovals(e.message);
    } finally {
        approvalsState.loading = false;
    }
}

// ── Allowed without asking (plan 378): the standing grants, from both places that keep them ──
// An agent's rules (an approval for a session, until a date or always: /api/v1/confirmations/rules) and the Connect
// recipes that need not ask (/api/v1/connect/rules). Each row names the host and the operation it covers; Revoke takes it
// back where it lives. A source that failed to load says so with Try again: a failure never reads as "nothing allowed".
// The reads and the revoke carry the account that loaded the list, and a reply for an older load or another account
// is dropped, so a switch meanwhile never shows or revokes the wrong account's grants.
const standingGrantsState = { seq: 0 };

function standingGrantWhen(iso) {
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

function agentStandingGrant(r, token) {
    const host = (r.host && r.host.name) || (r.host && r.host.type === 'service' ? r.host.id : 'an app');
    const scope = r.rule === 'always' ? 'Always' : r.rule === 'session' ? `This session, until ${standingGrantWhen(r.until_at)}` : `Until ${standingGrantWhen(r.until_at)}`;
    return { key: `agent:${r.id}`, title: (r.agent && r.agent.name) || 'Your agent', where: `on ${host}`, operation: r.capability, scope,
        revoke: () => apiFetch(`/api/v1/confirmations/rules/${encodeURIComponent(r.id)}`, { method: 'DELETE', token }) };
}

function connectStandingGrant(r, token) {
    return { key: `connect:${r.app}:${r.action}`, title: r.action_title || r.action, where: `in ${r.app_name || r.app}${r.host ? ` (${r.host})` : ''}`,
        operation: r.action, scope: 'Always, for any of your app keys',
        revoke: () => apiFetch('/api/v1/connect/rules', { method: 'PUT', body: JSON.stringify({ app: r.app, action: r.action, on: false }), token }) };
}

function standingGrantRow(g) {
    const row = approvalsEl('div', { class: 'approval grant', 'data-grant': g.key });
    const btn = approvalsEl('button', { class: 'btn', type: 'button', 'aria-label': `Revoke: ${g.title} ${g.where}`, onclick: () => revokeStandingGrant(g, row, btn) }, 'Revoke');
    row.append(approvalsEl('p', { class: 'approval-summary', text: approvalsVisible(g.title) }),
        approvalsEl('div', { class: 'approval-meta' },
            approvalsEl('span', { class: 'approval-host', text: approvalsVisible(g.where) }),
            approvalsEl('span', { class: 'approval-sep', text: ' · ' }),
            approvalsEl('code', { class: 'approval-cap', text: approvalsVisible(g.operation) }),
            approvalsEl('span', { class: 'approval-sep', text: ' · ' }),
            approvalsEl('span', { class: 'approval-left', text: g.scope })),
        approvalsEl('div', { class: 'btn-row' }, btn));
    return row;
}

async function loadStandingGrants() {
    const list = document.getElementById('grants-list');
    if (!list) return;
    const seq = ++standingGrantsState.seq;
    const token = typeof getAuthToken === 'function' ? getAuthToken() : undefined;
    const current = () => seq === standingGrantsState.seq && (typeof getAuthToken !== 'function' || getAuthToken() === token);
    const [agentR, connectR] = await Promise.allSettled([
        apiFetch('/api/v1/confirmations/rules', { token }), apiFetch('/api/v1/connect/rules', { token })]);
    if (!current()) return;
    const rows = [];
    const failed = [];
    if (agentR.status === 'fulfilled' && Array.isArray(agentR.value && agentR.value.rules)) rows.push(...agentR.value.rules.map((r) => agentStandingGrant(r, token)));
    else failed.push('your agents');
    if (connectR.status === 'fulfilled' && Array.isArray(connectR.value && connectR.value.rules)) rows.push(...connectR.value.rules.map((r) => connectStandingGrant(r, token)));
    else failed.push('your apps');
    list.replaceChildren(...rows.map(standingGrantRow));
    if (failed.length) {
        list.append(approvalsEl('div', { class: 'approvals-empty', role: 'alert' },
            approvalsEl('p', { text: `Could not load what ${failed.join(' and ')} may do without asking.` }),
            approvalsEl('button', { class: 'btn', type: 'button', text: 'Try again', onclick: () => loadStandingGrants() })));
    } else if (!rows.length) {
        list.append(approvalsEl('p', { class: 'approvals-empty', text: 'Nothing runs without asking you. When you approve something for a session, until a date or always, it shows up here.' }));
    }
}

async function revokeStandingGrant(g, row, btn) {
    btn.disabled = true;
    try {
        await g.revoke();
        row.remove();
        toast('Revoked: it asks you again next time', 'success');
        loadStandingGrants();
    } catch (e) {
        // 404: it was revoked elsewhere or lapsed meanwhile; reload so the list says what is true.
        if (e.status === 404) { toast('That one was already gone', 'info'); loadStandingGrants(); return; }
        btn.disabled = false;
        toast(`Could not revoke: ${e.message}`, 'error');
    }
}

// The tab shows how many wait even before it is opened (a quiet read; a failure leaves the badge off).
async function refreshApprovalsBadge() {
    if (typeof isAnonSession === 'function' && isAnonSession()) return;
    try { const r = await apiFetch('/api/v1/confirmations?state=pending&limit=100'); setApprovalsBadge((r.confirmations || []).filter((c) => c.state === 'pending').length); } catch { /* signed out or offline: no badge */ }
}

/* App access requests (plan new 328): an owner or admin of a developer project decides which capabilities its apps get,
   in the review queue (/admin/review). This card says how many wait and links there; it decides nothing itself. Shown
   only to someone the server counts as such a reviewer (a 403 hides it). A failed read is never "none": a card already
   shown says it could not check and offers Try again, and the badge keeps its last number.
   The card is the header's account's (myPageAccount, set by loadUser), never whichever account is active when a read
   leaves: it waits for the header (a cookie-only sign-in fills in the account list while the page starts), reads only
   while that account is still the active one, and shows an answer only when the server says it is that account's.
   With A's header on screen, another tab switching to B made the card read B's count and show it under A's name. */
let appAccessSeq = 0;
let appAccessShown = false;
let appAccessWaiting = false;
// The page's account, once the header has it.
function appAccessOwner() {
    return typeof myPageAccount !== 'undefined' && myPageAccount ? myPageAccount : null;
}
// Still the header's account? The same account with a renewed token (a sliding session's X-OV-Token) is; the server's
// answer names the account it counted for, which settles it either way.
function appAccessOwnerActive(owner) {
    if (!owner || (typeof isAnonSession === 'function' && isAnonSession()) || !getAuthToken()) return false;
    return String(localStorage.getItem('openvibe_active_account') ?? '') === String(owner.active ?? '');
}
// loadUser calls this once the header's account is known: a read asked for before then happens now.
function appAccessPageReady() {
    if (!appAccessWaiting) return;
    appAccessWaiting = false;
    refreshAppAccess();
}
// Another account is active now: nothing more is read or shown for it here, and the header's number leaves the tab.
function appAccessSwitched(card) {
    setApprovalsBadge(0, 'grants');
    if (!appAccessShown) { card.hidden = true; return; }
    const text = document.getElementById('app-access-text');
    const retry = document.getElementById('app-access-retry');
    const open = document.getElementById('app-access-open');
    if (text) text.textContent = 'You switched accounts in another tab. Reload this page to see this account\u2019s app access requests.';
    if (retry) retry.hidden = true;
    if (open) open.hidden = true;
}
async function refreshAppAccess() {
    const card = document.getElementById('app-access-card');
    if (!card) return;
    if (typeof isAnonSession === 'function' && isAnonSession()) { card.hidden = true; setApprovalsBadge(0, 'grants'); return; }
    const owner = appAccessOwner();
    if (!owner) { appAccessWaiting = true; return; }
    const seq = ++appAccessSeq;
    if (!appAccessOwnerActive(owner)) return appAccessSwitched(card);
    const token = getAuthToken();
    let r = null;
    let failed = false;
    try { r = await apiFetch('/admin/review/count?only=grants', { token }); } catch (e) { if (e.status !== 401 && e.status !== 403) failed = true; }
    // A later read went out meanwhile: this answer is older than the card.
    if (seq !== appAccessSeq) return;
    // Another account became active, or the server counted for someone other than the header's account.
    if (!appAccessOwnerActive(owner) || (r && String(r.account_id) !== String(owner.userId))) return appAccessSwitched(card);
    const text = document.getElementById('app-access-text');
    const retry = document.getElementById('app-access-retry');
    const open = document.getElementById('app-access-open');
    if (retry && !retry.dataset.wired) { retry.dataset.wired = '1'; retry.addEventListener('click', () => refreshAppAccess()); }
    if (failed) {
        // Nothing known yet: no card. A card shown says it could not check.
        if (!appAccessShown) { card.hidden = true; setApprovalsBadge(0, 'grants'); return; }
        if (text) text.textContent = 'App access requests could not be checked just now.';
        if (retry) retry.hidden = false;
        return;
    }
    const n = r && r.counts ? Number(r.counts.grants) : NaN;
    if (!Number.isInteger(n) || n < 0) { card.hidden = true; appAccessShown = false; setApprovalsBadge(0, 'grants'); return; }
    const days = Number(r.oldest_days);
    if (text) text.textContent = n
        ? `${n} app access request${n === 1 ? ' waits' : 's wait'} for your decision in your projects.${Number.isInteger(days) && days > 0 ? ` The oldest has waited ${days} day${days === 1 ? '' : 's'}.` : ''}`
        : 'No app in your projects waits for access.';
    if (open) {
        open.textContent = n ? 'Review the requests' : 'Open the review queue';
        // The queue is Network's page, signed in with Network's own session, which may be another account than this
        // page's (openvibe.my keeps its own): the link names the account, and the queue shows nothing for another one.
        open.setAttribute('href', `/admin/review?${new URLSearchParams({ account: String(owner.userId) })}#rq-grants`);
        open.hidden = false;
    }
    if (retry) retry.hidden = true;
    card.hidden = false;
    appAccessShown = true;
    setApprovalsBadge(n, 'grants');
}
