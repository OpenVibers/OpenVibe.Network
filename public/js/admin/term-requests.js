/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — admin panel (/admin): the Term requests tab.
   Concepts people asked the link registry to cover (POST /api/v1/terms/request), most asked first; staff answer
   one by naming the OpenVibe page that covers it (POST /api/v1/terms/requests/done — the server enforces staff).
   Classic deferred script, global scope: relies on admin/core.js helpers (api, esc, toast, timeAgo); boot.js
   maps the tab to loadTermRequests. No ES modules.
   ═══════════════════════════════════════════════════════════════ */
let _termRequestNames = [];
async function loadTermRequests() {
    const el = document.getElementById('term-requests-content');
    try {
        const data = await api('/api/v1/terms/requests?limit=100');
        const rows = data.requests || [];
        _termRequestNames = rows.map((r) => r.name);
        el.innerHTML = rows.length ? `<div style="overflow-x:auto"><table class="table"><thead><tr><th>Term people asked for</th><th>Asked</th><th>First asked</th><th>Last asked</th><th>Page that covers it</th><th></th></tr></thead><tbody>
        ${rows.map((r, i) => `<tr><td>${esc(r.name)}</td><td>${esc(r.count)}</td><td>${esc(timeAgo(r.first_at))}</td><td>${esc(timeAgo(r.last_at))}</td><td><label class="admin-filter"><span>Page address</span><input type="url" id="tr-url-${i}" aria-label="OpenVibe page address for ${esc(r.name)}" placeholder="https://openvibe.wiki/…"></label> <label class="admin-filter"><span>One line about it</span><input type="text" id="tr-summary-${i}" maxlength="200" aria-label="One line about ${esc(r.name)}" placeholder="What the page covers"></label></td><td><button class="btn btn-sm btn-primary" onclick="answerTermRequest(${i})"><i class="fa-solid fa-check"></i> Answer</button></td></tr>`).join('')}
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
    try {
        await api('/api/v1/terms/requests/done', { method: 'POST', body: { name, url, summary } });
        toast(`Answered: ${name} now links to its page`, 'success');
        loadTermRequests();
    } catch (err) {
        toast((err && err.message) || 'Could not answer this request', 'error');
    }
}
