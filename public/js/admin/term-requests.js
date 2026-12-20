/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — admin panel (/admin): the Term requests tab.
   Concepts people asked the link registry to cover (POST /api/v1/terms/request), most asked first; staff answer
   one by naming the OpenVibe page that covers it (POST /api/v1/terms/requests/done — the server enforces staff).
   Classic deferred script, global scope: relies on admin/core.js helpers (api, esc, toast, timeAgo); boot.js
   maps the tab to loadTermRequests. No ES modules.
   ═══════════════════════════════════════════════════════════════ */
let _termRequestNames = [];
// Unsaved per-row drafts, keyed by the term's own name so they survive refreshes and reorders: answering
// one row reloads the list, and another row's half-typed URL/summary must not be erased by that reload.
const _termDrafts = {};
function _termHarvestDrafts() {
    _termRequestNames.forEach((name, i) => {
        const url = ((document.getElementById('tr-url-' + i) || {}).value || '');
        const summary = ((document.getElementById('tr-summary-' + i) || {}).value || '');
        if (url || summary) _termDrafts[name] = { url, summary };
        else delete _termDrafts[name];
    });
}
async function loadTermRequests() {
    const el = document.getElementById('term-requests-content');
    _termHarvestDrafts();
    try {
        const data = await api('/api/v1/terms/requests?limit=100', { cache: 'no-store' });
        const rows = data.requests || [];
        _termRequestNames = rows.map((r) => r.name);
        for (const name of Object.keys(_termDrafts)) if (!_termRequestNames.includes(name)) delete _termDrafts[name];
        el.innerHTML = rows.length ? `<div style="overflow-x:auto"><table class="table admin-table"><thead><tr><th>Term people asked for</th><th>Asked</th><th>First asked</th><th>Last asked</th><th>Page that covers it</th><th></th></tr></thead><tbody>
        ${rows.map((r, i) => `<tr><td>${esc(r.name)}</td><td>${esc(r.count)}</td><td>${esc(timeAgo(r.first_at))}</td><td>${esc(timeAgo(r.last_at))}</td><td><label class="admin-filter"><span>Page address</span><input type="url" id="tr-url-${i}" aria-label="OpenVibe page address for ${esc(r.name)}" placeholder="https://openvibe.wiki/…" value="${esc((_termDrafts[r.name] || {}).url || '')}"></label> <label class="admin-filter"><span>One line about it</span><input type="text" id="tr-summary-${i}" maxlength="200" aria-label="One line about ${esc(r.name)}" placeholder="What the page covers" value="${esc((_termDrafts[r.name] || {}).summary || '')}"></label></td><td><button class="btn btn-sm btn-primary" onclick="answerTermRequest(${i})"><i class="fa-solid fa-check"></i> Answer</button></td></tr>`).join('')}
        </tbody></table></div>` : '<p class="muted">No open term requests: every concept people asked for already has its page.</p>';
        if (typeof adminTableCards === 'function') adminTableCards(el);
    } catch (err) {
        el.innerHTML = '<p class="muted">Could not load the open term requests. Please try opening the tab again.</p>';
    }
}
async function answerTermRequest(i) {
    const name = _termRequestNames[i];
    const url = ((document.getElementById('tr-url-' + i) || {}).value || '').trim();
    const summary = ((document.getElementById('tr-summary-' + i) || {}).value || '').trim();
    if (url || summary) _termDrafts[name] = { url, summary };
    try {
        await api('/api/v1/terms/requests/done', { method: 'POST', body: { name, url, summary } });
        delete _termDrafts[name];
        toast(`Answered: ${name} now links to its page`, 'success');
        await loadTermRequests();
    } catch (err) {
        const status = err && err.status;
        if (status === 409 || status === 404) {
            // Stale row: already answered (or gone) since this list rendered. Refresh to current data
            // instead of leaving the resolved request actionable.
            toast(status === 409 ? `${name} was already answered` : `${name} is no longer an open request`, 'error');
            await loadTermRequests();
        } else {
            toast((err && err.message) || 'Could not answer this request', 'error');
        }
    }
}
