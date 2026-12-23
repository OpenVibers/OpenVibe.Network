/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): the dashboard showcase, your tools, data and modules.
   Split out of my.html. Classic scripts, global scope: they rely on
   my/core.js's helpers (apiFetch, getAuthToken, showSection, API) and on
   my/boot.js (loaded last), which starts the page. No ES modules.
   ═══════════════════════════════════════════════════════════════ */
// Your tools: the tools.usage module (contracts 0.41.0, v2). OpenVibe.Tools keeps `recent`; `favorites`
// is the person's own (starred here or in the Tools launcher). Names come from the public Tools
// registry; a tool that is gone from it is skipped. Writes name the revision read (If-Match).
let toolsUsage = null, toolsRegistry = null;
async function saveToolFavorites(next) {
    for (let attempt = 0; attempt < 2; attempt++) {
        const data = { ...(toolsUsage ? toolsUsage.data : {}), favorites: next };
        try {
            toolsUsage = await apiFetch('/api/modules/tools.usage', { method: 'PUT', headers: { 'If-Match': String(toolsUsage ? toolsUsage.revision : 0) }, body: JSON.stringify({ data }) });
            return true;
        } catch (e) {
            if (e.status !== 412) return false;
            toolsUsage = await apiFetch('/api/modules/tools.usage').catch(() => null);   // moved: read again, then retry
        }
    }
    return false;
}
function renderYourTools() {
    const box = document.getElementById('my-recent-tools');
    const list = document.getElementById('my-recent-tools-list');
    if (!box || !list || !toolsRegistry) return;
    const data = toolsUsage && toolsUsage.data ? toolsUsage.data : {};
    const favorites = Array.isArray(data.favorites) ? data.favorites : [];
    const recent = Array.isArray(data.recent) ? data.recent : [];
    const entries = [...favorites.map(tool => ({ tool, fav: true })), ...recent.filter(e => !favorites.includes(e.tool)).map(e => ({ ...e, fav: false }))];
    list.replaceChildren();
    for (const e of entries) {
        const t = toolsRegistry.get(e.tool);
        if (!t || list.childElementCount >= 16) continue;
        const item = document.createElement('span');
        item.className = 'recent-tool-item';
        const a = document.createElement('a');
        a.className = 'recent-tool';
        a.href = t.hosts && t.hosts[0] ? 'https://' + t.hosts[0] : 'https://openvibe.tools/tool/' + encodeURIComponent(t.id);
        a.target = '_blank'; a.rel = 'noopener';
        a.textContent = t.name;
        if (e.at) a.title = 'Last used ' + new Date(e.at).toLocaleString();
        const star = document.createElement('button');
        star.type = 'button';
        star.className = 'recent-tool-star';
        star.setAttribute('aria-pressed', String(e.fav));
        star.setAttribute('aria-label', (e.fav ? 'Remove ' : 'Add ') + t.name + (e.fav ? ' from favourites' : ' to favourites'));
        star.innerHTML = `<i class="fa-${e.fav ? 'solid' : 'regular'} fa-star"></i>`;
        star.addEventListener('click', async () => {
            star.disabled = true;
            const next = e.fav ? favorites.filter(id => id !== e.tool) : [e.tool, ...favorites].slice(0, 24);
            const ok = await saveToolFavorites(next);
            const status = document.getElementById('my-recent-tools-status');
            if (status) status.textContent = ok ? '' : 'Could not save your favourites. Try again.';
            renderYourTools();
        });
        item.append(a, star);
        list.appendChild(item);
    }
    box.hidden = list.childElementCount === 0;
}
async function loadRecentTools() {
    try {
        toolsUsage = await apiFetch('/api/modules/tools.usage').catch(() => null);
        const d = toolsUsage && toolsUsage.data ? toolsUsage.data : {};
        if (!(d.recent || []).length && !(d.favorites || []).length) return;
        const reg = await fetchWithTimeout('https://openvibe.tools/api/v1/tools', {}, 8000).then(r => (r.ok ? r.json() : { tools: [] }));
        toolsRegistry = new Map((reg.tools || []).map(t => [t.id, t]));
        renderYourTools();
    } catch { /* optional */ }
}

// AI & Data: the ai.preferences user module (read by OpenVibe.AI for runs made on your behalf) and the list
// of every module record kept with this account (GET /api/modules), each deletable, all downloadable.
let aiPrefsRecord = null, modulesExport = null;
// Each switch saves only itself, and saves go one after another in the order they were made, so a quick on then off
// ends off on the account too, and a switch that could not load is never written by the other one. The switches stay
// disabled until the account's choices have loaded.
// aiActivityPending holds, per switch, the last choice made whose save has not answered yet: a reload (after a failed
// save, or the section loading again) keeps it, so the box never shows off while a queued save turns it on.
let aiActivitySaves = Promise.resolve(), aiActivityLast = null, aiActivityPending = {};
const AI_ACTIVITY_SWITCHES = { 'pref-show-ai-activity': 'show_ai_activity', 'pref-show-me-as-lender': 'show_me_as_lender' };
const AI_ACTIVITY_NAMES = { show_ai_activity: 'Show my AI activity', show_me_as_lender: 'Show me as a lender' };
// The account these switches belong to (the one whose choices loaded first). A choice is sent with the token of the
// account active when it was made, never the one active when its queued save leaves: another tab switching from A to
// B must not put A's opt-in on B. A click made after such a switch is refused and the page asks for a reload.
let aiActivityOwner = null, aiActivityGone = false;
// Per switch: saves on the wire, and a count bumped whenever one leaves or answers. A read that overlapped a save of a
// switch may have been answered before or after it, so its value for that switch is discarded.
const aiActivityInFlight = {}, aiActivityWrites = {};
// Switches whose save failed and whose stored value has not been read back since: shown neither on nor off, and the
// status keeps saying so ("Saved." of the other switch never hides it).
const aiActivityUnresolved = {};
// Switches whose last save got no answer (the connection dropped or timed out, or the gateway gave up waiting): the
// server may still store it after any read, so no read settles them; only a later save of that switch that answers does.
const aiActivityUnanswered = {};
function aiActivityAccount() {
    return { active: localStorage.getItem('openvibe_active_account'), token: getAuthToken() };
}
function aiActivitySameOwner(now) {
    const owner = aiActivityOwner;
    if (!owner || !now.token || String(now.active ?? '') !== String(owner.active ?? '')) return false;
    return now.active != null || now.token === owner.token;   // no account list: only the very same token
}
function aiActivityStatus(text) {
    const status = document.getElementById('ai-activity-prefs-status');
    if (status && !aiActivityGone) status.textContent = text;
    return status;
}
function aiActivityUnresolvedText() {
    const keys = Object.keys(aiActivityUnresolved);
    if (!keys.length) return '';
    return 'Could not confirm ' + keys.map((k) => '“' + AI_ACTIVITY_NAMES[k] + '”').join(' and ') + '. Turn it on or off again, or reload the page.';
}
function aiActivityPaint(id, key) {
    const input = document.getElementById(id);
    if (input) input.indeterminate = !!aiActivityUnresolved[key] && !(key in aiActivityPending);
    return input;
}
function aiActivitySwitched() {
    aiActivityStatus('You switched accounts in another tab. Reload this page to manage these choices.');
    aiActivityGone = true;
    for (const id of Object.keys(AI_ACTIVITY_SWITCHES)) { const input = document.getElementById(id); if (input) input.disabled = true; }
}
async function loadAiActivityPrefs() {
    if (aiActivityGone) return;
    const account = aiActivityAccount();
    if (aiActivityOwner && !aiActivitySameOwner(account)) return aiActivitySwitched();
    const keys = Object.values(AI_ACTIVITY_SWITCHES);
    const before = {}, busy = {};
    for (const key of keys) { before[key] = aiActivityWrites[key] || 0; busy[key] = (aiActivityInFlight[key] || 0) > 0; }
    let me;
    try { me = await apiFetch('/api/auth/me', { token: account.token }); }
    catch { aiActivityStatus(aiActivityUnresolvedText() || 'Could not load your AI activity choices.'); return; }
    if (aiActivityGone) return;
    if (!aiActivityOwner) aiActivityOwner = account;
    else if (!aiActivitySameOwner(account)) {
        // Another account's answer (a read that left before a switch in another tab and came back after a newer
        // read owned the page): never painted as the owner's. If that account is still the active one, lock.
        if (!aiActivitySameOwner(aiActivityAccount())) aiActivitySwitched();
        return;
    }
    const p = (me && me.preferences && me.preferences.ai_activity) || {};
    for (const [id, key] of Object.entries(AI_ACTIVITY_SWITCHES)) {
        const input = document.getElementById(id);
        if (!input) continue;
        // A switch with a save still waiting shows the choice being saved, not the account's older value.
        if (key in aiActivityPending) input.checked = aiActivityPending[key].value;
        // Only a read no save of this switch overlapped tells what the account holds; it also settles a failed save.
        else if (!busy[key] && !aiActivityUnanswered[key] && (aiActivityWrites[key] || 0) === before[key]) { input.checked = p[key] === true; delete aiActivityUnresolved[key]; }
        aiActivityPaint(id, key);
        input.disabled = false;
    }
    const unresolved = aiActivityUnresolvedText();
    const status = document.getElementById('ai-activity-prefs-status');
    if (unresolved) aiActivityStatus(unresolved);
    else if (status && status.textContent.startsWith('Could not confirm ')) aiActivityStatus('');
}
function saveAiActivityPrefs(input) {
    const key = input && AI_ACTIVITY_SWITCHES[input.id];
    if (!key || aiActivityGone || !aiActivityOwner) return aiActivitySaves;   // disabled until the choices load
    const value = !!input.checked;
    const account = aiActivityAccount();
    if (!aiActivitySameOwner(account)) {
        input.checked = !value;   // not saved: the box goes back to what it showed
        aiActivitySwitched();
        return aiActivitySaves;
    }
    input.indeterminate = false;
    aiActivityStatus('Saving…');
    const run = async () => {
        const settled = () => { if (aiActivityPending[key] && aiActivityPending[key].run === run) delete aiActivityPending[key]; };
        const wire = (n) => { aiActivityInFlight[key] = (aiActivityInFlight[key] || 0) + n; aiActivityWrites[key] = (aiActivityWrites[key] || 0) + 1; };
        wire(1);
        let failed = null;
        try { await apiFetch('/api/auth/me/preferences', { method: 'PUT', token: account.token, body: JSON.stringify({ ai_activity: { [key]: value } }) }); }
        catch (e) { failed = e; }
        finally { wire(-1); }
        settled();
        if (!failed) {
            delete aiActivityUnresolved[key];
            delete aiActivityUnanswered[key];
            aiActivityPaint(input.id, key);
            const unresolved = aiActivityUnresolvedText();
            if (unresolved) aiActivityStatus(unresolved);
            else if (run === aiActivityLast) {
                const status = aiActivityStatus('Saved.');
                setTimeout(() => { if (status && status.textContent === 'Saved.') status.textContent = ''; }, 2000);
            }
            return;
        }
        // Not saved: the box shows neither choice until a read tells what the account holds.
        aiActivityUnresolved[key] = true;
        if (failed.network || failed.status === 504) aiActivityUnanswered[key] = true;
        aiActivityPaint(input.id, key);
        aiActivityStatus(failed.message || 'Could not save. Try again.');
        await loadAiActivityPrefs();
    };
    aiActivityLast = run;
    aiActivityPending[key] = { value, run };
    aiActivitySaves = aiActivitySaves.then(run);
    return aiActivitySaves;
}
async function loadDataSection() {
    loadAiActivityPrefs();
    const status = document.getElementById('ai-prefs-status');
    try {
        aiPrefsRecord = await apiFetch('/api/modules/ai.preferences').catch((e) => { if (e.status === 404) return { revision: 0, data: {} }; throw e; });
        const d = aiPrefsRecord.data || {};
        document.getElementById('ai-style').value = d.style || '';
        document.getElementById('ai-length').value = d.length || '';
        document.getElementById('ai-perspective').value = d.perspective || '';
        document.getElementById('ai-history').checked = d.history !== false;
    } catch { if (status) status.textContent = 'Could not load your AI preferences.'; }
    loadModules();
}
async function saveAiPrefs(event) {
    event.preventDefault();
    const status = document.getElementById('ai-prefs-status');
    const data = { ...((aiPrefsRecord && aiPrefsRecord.data) || {}) };
    for (const k of ['style', 'length', 'perspective']) {
        const v = document.getElementById('ai-' + k).value.trim();
        if (v) data[k] = v; else delete data[k];
    }
    if (document.getElementById('ai-history').checked) delete data.history; else data.history = false;
    try {
        aiPrefsRecord = await apiFetch('/api/modules/ai.preferences', { method: 'PUT', headers: { 'If-Match': String(aiPrefsRecord ? aiPrefsRecord.revision : 0) }, body: JSON.stringify({ data }) });
        status.textContent = 'Saved.';
        loadModules();
    } catch (e) {
        status.textContent = e.status === 412 ? 'Changed somewhere else: reloaded. Save again.' : 'Could not save. Try again.';
        if (e.status === 412) loadDataSection();
    }
}
async function loadModules() {
    const box = document.getElementById('modules-list');
    if (!box) return;
    try {
        modulesExport = await apiFetch('/api/modules');
        const about = new Map((modulesExport.namespaces || []).map((n) => [n.namespace, n]));
        box.replaceChildren();
        if (!(modulesExport.modules || []).length) { const p = document.createElement('p'); p.textContent = 'Nothing yet.'; box.appendChild(p); return; }
        for (const m of modulesExport.modules) {
            const row = document.createElement('div'); row.className = 'module-row';
            const main = document.createElement('div'); main.className = 'module-row-main';
            const title = document.createElement('strong'); title.textContent = m.namespace;
            const info = document.createElement('small');
            const n = about.get(m.namespace);
            const keeper = n && n.owner ? (n.owner === 'openre' ? 'OpenRe.Stream' : 'OpenVibe.' + n.owner.charAt(0).toUpperCase() + n.owner.slice(1)) : 'OpenVibe';
            info.textContent = `${n && n.description ? n.description + ' ' : ''}Kept by ${keeper}; updated ${m.updated_at ? new Date(String(m.updated_at).replace(' ', 'T') + (String(m.updated_at).includes('Z') ? '' : 'Z')).toLocaleString() : 'recently'}.`;
            const code = document.createElement('code'); code.textContent = JSON.stringify(m.data);
            main.append(title, info, code);
            const del = document.createElement('button'); del.type = 'button'; del.className = 'btn btn-small btn-danger';
            del.textContent = 'Delete'; del.setAttribute('aria-label', 'Delete ' + m.namespace);
            del.addEventListener('click', async () => {
                if (!confirm(`Delete ${m.namespace}? A site may write its summary again the next time you use it.`)) return;
                try { await apiFetch('/api/modules/' + encodeURIComponent(m.namespace), { method: 'DELETE' }); } catch { /* shown by the reload */ }
                if (m.namespace === 'ai.preferences') loadDataSection(); else loadModules();
            });
            row.append(main, del);
            box.appendChild(row);
        }
    } catch { box.textContent = 'Could not load your data. Try again later.'; }
}
function exportModules() {
    if (!modulesExport) return;
    const blob = new Blob([JSON.stringify({ exported_at: new Date().toISOString(), subject: modulesExport.subject, modules: modulesExport.modules }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'openvibe-account-modules.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// The Exchange remake's uncensored tier: the account's own 18+ confirmation (server/identity/adult.js). The flag is
// read from the account, never inferred; withdrawing it takes effect at once.
let adultWired = false, adultState = null;
function renderAdult(state) {
    adultState = state || { adult: false, confirmed_at: null };
    const status = document.getElementById('adult-status');
    const box = document.getElementById('adult-confirm-box');
    const yes = document.getElementById('adult-confirm');
    const no = document.getElementById('adult-withdraw');
    if (!status || !box || !yes || !no) return;
    status.textContent = adultState.adult
        ? 'Confirmed ' + (adultState.confirmed_at ? 'on ' + new Date(adultState.confirmed_at).toLocaleDateString() : '') + '. Uncensored models are available on Exchange.'
        : 'Not confirmed. Uncensored models are off for this account.';
    box.checked = Boolean(adultState.adult);
    yes.disabled = Boolean(adultState.adult);
    no.hidden = !adultState.adult;
}
async function loadAdultSection() {
    const box = document.getElementById('adult-confirm-box');
    if (!box) return;
    const msg = document.getElementById('adult-msg');
    try { renderAdult(await apiFetch('/api/v1/me/adult')); }
    catch { renderAdult({ adult: false, confirmed_at: null }); if (msg) msg.textContent = 'Could not read your account. Try again later.'; }
    if (adultWired) return;
    adultWired = true;
    document.getElementById('adult-confirm').addEventListener('click', async () => {
        if (!box.checked) { msg.textContent = 'Tick the box first.'; return; }
        if (!confirm('This records on your account that you are 18 or older. Uncensored AI is for adults only, and the hard floor still applies. Continue?')) return;
        try {
            renderAdult(await apiFetch('/api/v1/me/adult', { method: 'PUT', body: JSON.stringify({ confirm: true }) }));
            msg.textContent = 'Confirmed.';
        } catch (e) { msg.textContent = e.message || 'Could not confirm.'; }
    });
    document.getElementById('adult-withdraw').addEventListener('click', async () => {
        if (!confirm('Withdraw your 18+ confirmation? Uncensored models stop answering for this account at once.')) return;
        try {
            renderAdult(await apiFetch('/api/v1/me/adult', { method: 'DELETE' }));
            msg.textContent = 'Withdrawn.';
        } catch (e) { msg.textContent = e.message || 'Could not withdraw.'; }
    });
}
