/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — openvibe.link/machines: Your domains (plan 167, a private network on a domain you own).
   Add a domain, see the TXT record to publish at _openvibe.<domain>, and press Check. The API is
   server/link/mesh-domains.js (/api/v1/mesh/domains); server/link/routes.js puts the box and this script on the hub
   only while NETWORK_MESH_DOMAINS is on, the switch that mounts that API. A proven domain turns nothing on.
   Classic script, global scope (my/core.js's apiFetch and getAuthToken); built from DOM nodes.
   ═══════════════════════════════════════════════════════════════ */
const MD_API = '/api/v1/mesh/domains';
let mdDomains = [];
let mdGen = 0;            // each load; an answer meant for an older load is dropped
let mdOwner = null;       // the account the list was read for: every request goes as it, and only its answers are shown
const mdBusy = new Set(); // domains with a check or a removal out: a second click sends nothing
let mdAdding = false;

function mdEl(tag, cls, kids, attrs) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    for (const k in attrs || {}) n.setAttribute(k, attrs[k]);
    (kids || []).forEach((c) => { if (c != null) n.append(c); });
    return n;
}
const mdAccount = () => ({ active: localStorage.getItem('openvibe_active_account'), token: getAuthToken() });
function mdSameOwner() {
    const now = mdAccount();
    if (!mdOwner || !now.token || String(now.active ?? '') !== String(mdOwner.active ?? '')) return false;
    return now.active != null || now.token === mdOwner.token;
}
const mdSay = (t) => { const s = document.getElementById('md-status'); if (s) s.textContent = t || ''; };
function mdWhy(e) {
    if (!e || !e.status) return 'OpenVibe could not be reached. Nothing changed. Try again.';
    if (e.status === 404 && !e.code) return 'Your domains are not open right now.';
    if (e.status === 401) return 'Sign in again to see your domains.';
    return e.message || 'That did not work. Try again.';
}
// A request as the account that read the list. Another account active now: nothing is sent and the list is read again.
async function mdSend(path, opts) {
    if (!mdSameOwner()) { loadDomains(); return { stale: true }; }
    const gen = mdGen;
    let r;
    try { r = { out: await apiFetch(MD_API + path, { ...opts, token: mdOwner.token }) }; } catch (err) { r = { err }; }
    if (gen !== mdGen) return { stale: true };              // the list was read again meanwhile
    if (!mdSameOwner()) { loadDomains(); return { stale: true }; } // the account changed while it waited
    return r;
}
function mdPut(d) {
    const i = mdDomains.findIndex((x) => x.id === d.id);
    if (i >= 0) mdDomains[i] = d; else mdDomains.push(d);
}

function mdCopy(label, value) {
    const b = mdEl('button', 'btn btn-outline btn-small md-copy', ['Copy'], { type: 'button', 'aria-label': `Copy the ${label}` });
    b.addEventListener('click', () => navigator.clipboard.writeText(value).then(() => mdSay(`The ${label} is copied.`), () => mdSay('Copy did not work: select the text instead.')));
    return mdEl('div', 'md-rec-row', [mdEl('dt', '', [label]), mdEl('dd', '', [mdEl('code', '', [value]), b])]);
}
function mdRow(d) {
    const proven = d.status === 'verified';
    const check = mdEl('button', 'btn btn-primary btn-small', [mdBusy.has(d.id) ? 'Checking…' : 'Check'], { type: 'button' });
    check.disabled = mdBusy.has(d.id);
    check.addEventListener('click', () => mdCheck(d.id));
    const remove = mdEl('button', 'btn btn-outline btn-small', ['Remove'], { type: 'button' });
    remove.disabled = mdBusy.has(d.id);
    remove.addEventListener('click', () => {
        if (remove.getAttribute('data-armed') !== '1') { remove.setAttribute('data-armed', '1'); remove.textContent = `Remove ${d.domain}?`; return; }
        mdRemove(d.id);
    });
    const rec = d.record || {};
    return mdEl('li', `md-row${proven ? ' is-proven' : ''}`, [
        mdEl('div', 'md-row-h', [mdEl('b', '', [d.domain]), mdEl('span', 'md-chip', [proven ? 'Proven' : 'Not proven yet'])]),
        mdEl('p', 'ma-note muted', [proven
            ? 'Keep this record in place. Nothing uses this domain yet.'
            : 'Add this record where you manage the DNS for this domain, then press Check. It can take a few minutes to show.']),
        mdEl('dl', 'md-rec', [mdCopy('name', String(rec.name || '')), mdEl('div', 'md-rec-row', [mdEl('dt', '', ['type']), mdEl('dd', '', [mdEl('code', '', [String(rec.type || 'TXT')])])]), mdCopy('value', String(rec.value || ''))]),
        d.note ? mdEl('p', 'ma-note', [d.note]) : null,
        mdEl('div', 'md-acts', [check, remove]),
    ]);
}
function mdPaint() {
    const list = document.getElementById('md-list');
    if (!list) return;
    list.replaceChildren(...(mdDomains.length ? mdDomains.map(mdRow) : [mdEl('li', 'muted', ['No domains yet.'])]));
}

async function mdCheck(id) {
    if (mdBusy.has(id)) return;
    mdBusy.add(id); mdPaint();
    const r = await mdSend(`/${encodeURIComponent(id)}/verify`, { method: 'POST' });
    mdBusy.delete(id);
    if (r.stale) return;
    if (r.out && r.out.domain) {
        mdPut(r.out.domain);
        mdSay(r.out.domain.status === 'verified' ? `${r.out.domain.domain} is proven.` : (r.out.domain.note || 'The record is not there yet.'));
    } else if (r.err && r.err.code === 'mesh_domains.not_found') {
        mdDomains = mdDomains.filter((x) => x.id !== id); mdSay('That domain is no longer on your list.');
    } else mdSay(mdWhy(r.err));
    mdPaint();
}
async function mdRemove(id) {
    if (mdBusy.has(id)) return;
    mdBusy.add(id); mdPaint();
    const r = await mdSend(`/${encodeURIComponent(id)}`, { method: 'DELETE' });
    mdBusy.delete(id);
    if (r.stale) return;
    if (!r.err || r.err.code === 'mesh_domains.not_found') { mdDomains = mdDomains.filter((x) => x.id !== id); mdSay('Removed.'); } else mdSay(mdWhy(r.err));
    mdPaint();
}
async function mdAdd(input, button) {
    const domain = String(input.value || '').trim();
    if (!domain || mdAdding) return;
    mdAdding = true; button.disabled = true;
    const r = await mdSend('', { method: 'POST', body: JSON.stringify({ domain }) });
    mdAdding = false; button.disabled = false;
    if (r.stale) return;
    if (r.out && r.out.domain) {
        mdPut(r.out.domain); input.value = '';
        mdSay(r.out.created ? `Added ${r.out.domain.domain}. Publish its record, then press Check.` : `${r.out.domain.domain} is on your list already.`);
        mdPaint();
    } else mdSay(mdWhy(r.err));
}

async function loadDomains() {
    const box = document.getElementById('mc-domains');
    if (!box) return;
    const gen = ++mdGen;
    mdOwner = mdAccount();
    mdBusy.clear(); mdAdding = false;
    box.hidden = false;
    const head = [mdEl('h4', 'ma-h', ['Your domains'], { id: 'md-h' }),
        mdEl('p', 'ma-note muted', ['Prove you hold a domain, for a private network of your machines under it later. Proving it turns nothing on.'])];
    // No token to bind (a guest session is active, or nobody is signed in on this page): nothing is read. A request
    // without one went out on whatever session cookie the browser held, and its answer never matched the empty owner,
    // so the list was read again at once, in a loop.
    if (!mdOwner.token) {
        box.replaceChildren(...head, mdEl('p', 'ma-say', ['Sign in with an account to add a domain.']));
        return;
    }
    let v;
    try { v = await apiFetch(MD_API, { token: mdOwner.token }); } catch (e) {
        if (gen !== mdGen) return;
        // A failed read is never shown as an empty list.
        const again = mdEl('button', 'btn btn-outline btn-small', ['Try again'], { type: 'button' });
        again.addEventListener('click', () => loadDomains());
        box.replaceChildren(...head, mdEl('p', 'ma-say', [e && e.status ? mdWhy(e) : 'Your domains could not be read just now.']), again);
        return;
    }
    if (gen !== mdGen) return;
    if (!mdSameOwner()) { loadDomains(); return; }
    mdDomains = Array.isArray(v && v.domains) ? v.domains.slice() : [];
    const input = mdEl('input', '', [], { type: 'text', inputmode: 'url', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: '253', required: '', placeholder: 'home.your-name.net', 'aria-label': 'Your domain' });
    const button = mdEl('button', 'btn btn-primary btn-small', ['Add'], { type: 'submit' });
    const form = mdEl('form', 'md-add', [input, button]);
    form.addEventListener('submit', (e) => { e.preventDefault(); mdAdd(input, button); });
    box.replaceChildren(...head, form, mdEl('ul', 'md-list', [], { id: 'md-list', role: 'list' }), mdEl('p', 'ma-note', [], { id: 'md-status', role: 'status' }));
    mdPaint();
}
document.addEventListener('DOMContentLoaded', () => { loadDomains().catch(() => {}); });
