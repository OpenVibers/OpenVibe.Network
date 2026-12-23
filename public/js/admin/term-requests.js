/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — admin panel (/admin): the Term requests tab.
   Concepts people asked the link registry to cover (POST /api/v1/terms/request), most asked first; staff answer
   one by naming the OpenVibe page that covers it (POST /api/v1/terms/requests/done — the server enforces staff).
   Classic deferred script, global scope: relies on admin/core.js helpers (api, esc, toast, timeAgo); boot.js
   maps the tab to loadTermRequests. No ES modules.
   ═══════════════════════════════════════════════════════════════ */
// The names of the rows on screen, by index (tr-url-<i>, tr-summary-<i>); empty while no table is shown.
let _termRequestNames = [];
// Unsaved per-row drafts, keyed by the term's own name so they survive refreshes, reorders, a failed refresh and
// a row that is briefly missing from one list: answering one row reloads the list, and another row's half-typed
// URL/summary must not be erased by that reload. A draft goes when its request is answered or the admin clears it.
const _termDrafts = {};
// Each load takes a number; only the newest load may paint, so an older list that answers late (sent before an
// answer, say) never brings a resolved request back on screen.
let _termLoadSeq = 0;
function _termHarvestDrafts() {
    _termRequestNames.forEach((name, i) => {
        const u = document.getElementById('tr-url-' + i);
        const s = document.getElementById('tr-summary-' + i);
        if (!u && !s) return;   // the row is not on screen: keep the draft already saved
        const url = (u && u.value) || '';
        const summary = (s && s.value) || '';
        if (url || summary) _termDrafts[name] = { url, summary };
        else delete _termDrafts[name];
    });
}
async function loadTermRequests() {
    const el = document.getElementById('term-requests-content');
    const seq = ++_termLoadSeq;
    let rows;
    try {
        const data = await api('/api/v1/terms/requests?limit=100', { cache: 'no-store' });
        rows = data.requests || [];
    } catch (err) {
        if (seq !== _termLoadSeq) return;   // a newer load owns the screen
        _termHarvestDrafts();
        _termRequestNames = [];
        el.innerHTML = '<p class="muted">Could not load the open term requests. Please try opening the tab again.</p>';
        return;
    }
    if (seq !== _termLoadSeq) return;   // stale: a newer load started after this one
    // Read the drafts now, not when the request left: the admin may have typed while it was in flight.
    _termHarvestDrafts();
    _termRequestNames = rows.map((r) => r.name);
    el.innerHTML = rows.length ? `<div style="overflow-x:auto"><table class="table admin-table"><thead><tr><th>Term people asked for</th><th>Asked</th><th>First asked</th><th>Last asked</th><th>Page that covers it</th><th></th></tr></thead><tbody>
    ${rows.map((r, i) => `<tr><td>${esc(r.name)}</td><td>${esc(r.count)}</td><td>${esc(timeAgo(r.first_at))}</td><td>${esc(timeAgo(r.last_at))}</td><td><label class="admin-filter"><span>Page address</span><input type="url" id="tr-url-${i}" aria-label="OpenVibe page address for ${esc(r.name)}" placeholder="https://openvibe.wiki/…" value="${esc((_termDrafts[r.name] || {}).url || '')}"></label> <label class="admin-filter"><span>One line about it</span><input type="text" id="tr-summary-${i}" maxlength="200" aria-label="One line about ${esc(r.name)}" placeholder="What the page covers" value="${esc((_termDrafts[r.name] || {}).summary || '')}"></label></td><td><button class="btn btn-sm btn-primary" onclick="answerTermRequest(${i})"><i class="fa-solid fa-check"></i> Answer</button></td></tr>`).join('')}
    </tbody></table></div>` : '<p class="muted">No open term requests: every concept people asked for already has its page.</p>';
    if (typeof adminTableCards === 'function') adminTableCards(el);
}
// The request is no longer open (answered here or elsewhere, or gone): drop its draft, and empty its inputs if
// the row is still on screen so the next refresh does not save the old text as a draft again.
function _termForgetDraft(name) {
    delete _termDrafts[name];
    const i = _termRequestNames.indexOf(name);
    if (i < 0) return;
    for (const id of ['tr-url-' + i, 'tr-summary-' + i]) { const input = document.getElementById(id); if (input) input.value = ''; }
}
async function answerTermRequest(i) {
    const name = _termRequestNames[i];
    const url = ((document.getElementById('tr-url-' + i) || {}).value || '').trim();
    const summary = ((document.getElementById('tr-summary-' + i) || {}).value || '').trim();
    if (url || summary) _termDrafts[name] = { url, summary };
    try {
        await api('/api/v1/terms/requests/done', { method: 'POST', body: { name, url, summary } });
        _termForgetDraft(name);
        toast(`Answered: ${name} now links to its page`, 'success');
        await loadTermRequests();
    } catch (err) {
        const status = err && err.status;
        if (status === 409 || status === 404) {
            // Stale row: already answered (or gone) since this list rendered. Refresh to current data
            // instead of leaving the resolved request actionable.
            _termForgetDraft(name);
            toast(status === 409 ? `${name} was already answered` : `${name} is no longer an open request`, 'error');
            await loadTermRequests();
        } else {
            toast((err && err.message) || 'Could not answer this request', 'error');
        }
    }
}
