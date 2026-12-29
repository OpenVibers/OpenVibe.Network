/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — admin panel (/admin): streams, lineage, bans, chat logs, moderators, mod log, audit, deliveries, checklist, theme review and grants.
   Split out of admin.html. Classic scripts, global scope: they rely on
   admin/core.js's helpers (api, esc, toast, API, token) and on the
   tabLoaders map in admin/boot.js (loaded last). No ES modules.
   ═══════════════════════════════════════════════════════════════ */
// ═══════════════════════════════════════════════════════════════
// Streams (via openvibelive proxy)
// ═══════════════════════════════════════════════════════════════
/** A stream's picture on Live: a Live path (/api/thumbnails/…) or a Media link; anything else draws the letter card. */
function streamThumb(s) {
    const u = String(s.thumbnail_url || '');
    if (/^\/[^/]/.test(u)) return 'https://openvibe.live' + u;
    if (/^https:\/\/openvibe\.(live|media)\//.test(u)) return u;
    return '';
}

/** The live streams as cards (plan §K.12): the picture with how many watch, the title, who and since when, Watch,
 * and End broadcast for the owner only. Built as nodes: titles and names are people's text. */
async function loadStreams() {
    // 11-28: #902 put the ban cards here by mistake ("bans is not defined" whenever someone was live); the live
    // streams are back here, and the ban cards are in loadBans.
    const c = document.getElementById('streams-content');
    c.innerHTML = '<div class="loading">Loading...</div>';
    try {
        const data = await api('/api/admin/streamer/streams');
        const streams = data.streams || [];
        if (!streams.length) { c.innerHTML = '<p class="muted">No streams are live. Return when someone starts broadcasting.</p>'; return; }
        const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
        const icon = (name) => { const i = document.createElement('i'); i.className = `fa-solid fa-${name}`; return i; };
        const list = el('ul', 'stream-cards');
        for (const s of streams) {
            const name = String(s.username || '');
            const watch = name ? `https://openvibe.live/${encodeURIComponent(name)}` : '';
            const card = el('li', 'stream-card');
            const pic = el(watch ? 'a' : 'div', 'stream-card-pic');
            if (watch) { pic.href = watch; pic.target = '_blank'; pic.rel = 'noopener'; pic.setAttribute('aria-label', `Watch ${name}`); }
            const src = streamThumb(s);
            if (src) {
                const img = el('img');
                img.src = src; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
                img.addEventListener('error', () => { img.remove(); pic.classList.add('is-empty'); });
                pic.appendChild(img);
            } else pic.classList.add('is-empty');
            pic.appendChild(el('span', 'stream-card-letter', (s.display_name || name || '?').trim().charAt(0).toUpperCase()));
            const n = Number(s.viewer_count) || 0;
            const pill = el('span', 'stream-card-live', `Live · ${n} watching`);
            pic.appendChild(pill);
            if (s.protocol) pic.appendChild(el('span', 'stream-card-proto', String(s.protocol).toUpperCase()));
            card.appendChild(pic);
            const body = el('div', 'stream-card-body');
            body.appendChild(el('b', 'stream-card-title', s.title || 'Untitled'));
            const meta = el('div', 'stream-card-meta muted');
            if (name) {
                const who = el('a', 'stream-card-who', `@${name}`);
                who.href = `https://openvibe.network/@${encodeURIComponent(name)}`;
                who.setAttribute('data-ov-user', name);
                meta.appendChild(who);
            }
            if (s.started_at) meta.appendChild(el('span', '', `${name ? ' · ' : ''}started ${timeAgo(s.started_at)}`));
            body.appendChild(meta);
            const acts = el('div', 'stream-card-acts');
            if (watch) {
                const w = el('a', 'btn btn-sm btn-outline');
                w.href = watch; w.target = '_blank'; w.rel = 'noopener';
                w.append(icon('arrow-up-right-from-square'), ' Watch');
                acts.appendChild(w);
            }
            if (currentUser && currentUser.is_owner) {
                const end = el('button', 'btn btn-sm btn-danger');
                end.type = 'button';
                end.append(icon('power-off'), ' End broadcast');
                end.addEventListener('click', () => endStream(s.id));
                acts.appendChild(end);
            }
            body.appendChild(acts);
            body.appendChild(el('p', 'admin-help', currentUser && currentUser.is_owner
                ? 'End broadcast disconnects viewers; the streamer must restart to resume.'
                : 'Only the owner ends a broadcast.'));
            card.appendChild(body);
            list.appendChild(card);
        }
        c.replaceChildren(el('p', 'stream-count muted', `${streams.length} live now`), list);
    } catch (e) { c.innerHTML = `<p class="muted">Error: ${esc(e.message)}</p>`; }
}

// Unresolved lineage references (Live GET /api/admin/lineage/unresolved through the /api/admin/streamer proxy).
async function loadLineage(reason = '') {
    const c = document.getElementById('lineage-content');
    const tabs = document.getElementById('lineage-reasons');
    c.innerHTML = '<div class="loading">Loading...</div>';
    try {
        const data = await api(`/api/admin/streamer/lineage/unresolved${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`);
        const by = data.by_reason || {};
        tabs.innerHTML = [['', 'All']].concat(Object.keys(by).sort().map(r => [r, `${r.replace(/_/g, ' ')} (${by[r].refs})`]))
            .map(([r, label]) => `<button class="${r === reason ? 'active' : ''}" onclick="loadLineage('${esc(r)}')">${esc(label)}</button>`).join('');
        const rows = data.unresolved || [];
        if (!rows.length) { c.innerHTML = '<p class="muted">No unmatched references in the last 30 days. Return here if a channel link stops resolving.</p>'; return; }
        c.innerHTML = `
            <div style="overflow-x:auto"><table class="admin-table">
                <thead><tr><th>Reference</th><th>Reason</th><th>Detail</th><th>Last caller</th><th>Times</th><th>First seen</th><th>Last seen</th></tr></thead>
                <tbody>${rows.map(u => `
                    <tr>
                        <td><code>${esc(u.ref)}</code></td>
                        <td><span class="badge badge-warning">${esc(adminWords(u.reason))}</span></td>
                        <td>${esc(u.detail || '')}</td>
                        <td>${esc(u.last_caller || '-')}</td>
                        <td>${Number(u.count) || 0}</td>
                        <td>${u.first_at ? timeAgo(u.first_at) : '-'}</td>
                        <td>${u.last_at ? timeAgo(u.last_at) : '-'}</td>
                    </tr>`).join('')}</tbody>
            </table></div>`;
    } catch (e) { c.innerHTML = `<p class="muted">Error: ${esc(e.message)}</p>`; }
}

async function endStream(id) {
    if (!confirm('End this broadcast now? Viewers will be disconnected. The streamer must start a new broadcast to resume.')) return;
    try {
        await api(`/api/admin/streamer/streams/${id}`, { method: 'DELETE' });
        toast('Stream ended', 'success');
        loadStreams();
    } catch (e) { toast(e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
// Bans (via openvibelive proxy)
// ═══════════════════════════════════════════════════════════════
async function loadBans() {
    const c = document.getElementById('bans-content');
    c.innerHTML = '<div class="loading">Loading...</div>';
    try {
        const data = await api('/api/admin/streamer/bans');
        const bans = data.bans || [];
        // Only the owner lifts a site-wide ban (2026-11-13); admins see the list, who and why.
        const owner = !!(typeof currentUser !== 'undefined' && currentUser && currentUser.is_owner);
        if (!bans.length) { c.innerHTML = '<p class="muted">No active bans. Review Users if an account needs a restriction.</p>'; return; }
        // Each ban is a card (the owner, 11-13: on a phone the table scrolled who and why out of sight): who, as a name
        // that opens their card; the reason; who banned them and when; how long; and, for the owner, lifting it.
        const when = (t) => (t ? `${timeAgo(t)}` : '');
        const nameTag = (u) => `<a class="ban-who" href="https://openvibe.network/@${encodeURIComponent(u)}" data-ov-user="${esc(u)}">@${esc(u)}</a>`;
        // Who a ban is on, in words (UI note #308, Codex 12-09: 15 of 28 read "user null"): an account by its name, a
        // network address by its last part only, a guest, or an account since deleted. Live answers kind and
        // address_hint; an older Live answers banned_username, and its raw address is never shown.
        const kindOf = (b) => b.kind || (b.user_id ? 'account' : b.anon_id ? 'guest' : b.ip_address ? 'address' : 'deleted');
        const who = (b) => {
            const u = b.username || b.banned_username;
            if (u) return nameTag(u);
            const k = kindOf(b);
            if (k === 'address') return `<span class="ban-who">A network address${b.address_hint ? ` ending ${esc(String(b.address_hint).replace(/^…:?/, ''))}` : ''}</span>`;
            if (k === 'guest') return '<span class="ban-who">A guest (not signed in)</span>';
            if (k === 'deleted') return '<span class="ban-who muted">An account since deleted</span>';
            return `<span class="ban-who muted">Account ${esc(String(b.user_id))}</span>`;
        };
        const channelOf = (b) => (b.scope === 'channel' || b.stream_id)
            ? `<span class="ban-where">On ${b.channel_username ? nameTag(b.channel_username) + '\'s channel' : 'one channel'}${b.stream_title ? ` · ${esc(b.stream_title)}` : ''}</span>`
            : '<span class="ban-where">Across the site</span>';
        const siteWide = bans.filter((b) => !(b.scope === 'channel' || b.stream_id)).length;
        const onChannels = bans.length - siteWide;
        c.innerHTML = `<p class="muted ban-count">${siteWide === 1 ? '1 ban' : `${siteWide} bans`} across the site${onChannels ? `, ${onChannels === 1 ? '1' : onChannels} on single channels` : ''}.</p>
            <ul class="ban-list">${bans.map((b) => `
                <li class="ban-card">
                    <div class="ban-top">${who(b)}<span class="ban-len ${b.expires_at ? '' : 'is-perm'}">${b.expires_at ? `until ${esc(new Date(b.expires_at).toLocaleDateString())}` : 'Permanent'}</span></div>
                    <div class="ban-meta muted">${channelOf(b)}</div>
                    <p class="ban-reason">${b.reason ? esc(b.reason) : '<span class="muted">No reason was written.</span>'}</p>
                    <div class="ban-meta muted">Banned ${b.banned_by_username ? `by ${nameTag(b.banned_by_username)}` : ''} ${esc(when(b.created_at))}</div>
                    <div class="ban-act">${owner
                        ? (b.id != null
                            ? `<button class="btn btn-sm btn-outline" onclick="liftBan('${esc(String(b.id))}')"><i class="fa-solid fa-user-check"></i> Allow access again</button>`
                            : `<button class="btn btn-sm btn-outline" onclick="unbanStreamer('${esc(String(b.user_id))}')"><i class="fa-solid fa-user-check"></i> Allow access again</button>`)
                        : '<span class="muted ban-owner" title="Only the owner can lift a site-wide ban">Only the owner can lift it</span>'}</div>
                </li>`).join('')}</ul>`;
        if (window.OVUser && typeof window.OVUser.bind === 'function') { try { window.OVUser.bind(c); } catch (e) { /* the card is optional */ } }
    } catch (e) { c.innerHTML = `<p class="muted">Error: ${esc(e.message)}</p>`; }
}

/** Lifts one ban by its id (Live DELETE /api/mod/ban/:id; a site-wide one by the owner): an address or a guest has no account to unban. */
async function liftBan(banId) {
    try {
        await api(`/api/admin/streamer-mod/ban/${encodeURIComponent(banId)}`, { method: 'DELETE' });
        toast('Ban lifted', 'success');
        loadBans();
    } catch (e) { toast(e.message, 'error'); }
}

async function unbanStreamer(userId) {
    try {
        await api(`/api/admin/streamer/users/${userId}/ban`, { method: 'DELETE' });
        toast('User unbanned on OpenVibe.Live', 'success');
        loadBans();
    } catch (e) { toast(e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
// Chat Logs (via openvibelive mod proxy)
// ═══════════════════════════════════════════════════════════════
let chatLogsOffset = 0;
async function searchChatLogs() {
    chatLogsOffset = 0;
    await fetchChatLogs();
}

async function fetchChatLogs() {
    const c = document.getElementById('chat-logs-content');
    const pager = document.getElementById('chat-logs-pager');
    const q = document.getElementById('chat-search-q')?.value.trim() || '';
    const uid = document.getElementById('chat-search-uid')?.value.trim() || '';
    if (!q && !uid) { c.innerHTML = '<p class="muted">Enter a search query or user ID</p>'; return; }
    c.innerHTML = '<div class="loading">Loading...</div>';

    try {
        const params = new URLSearchParams({ limit: '50', offset: String(chatLogsOffset) });
        if (q) params.set('q', q);
        if (uid) params.set('user_id', uid);
        const data = await api(`/api/admin/streamer-mod/chat/search?${params}`);
        const msgs = data.messages || [];
        const total = data.total || 0;

        if (!msgs.length) { c.innerHTML = '<p class="muted">No messages match. Try different words or another person.</p>'; pager.innerHTML = ''; return; }

        c.innerHTML = `
            <table class="admin-table">
                <thead><tr><th>Time</th><th>User</th><th>Message</th><th>Stream</th></tr></thead>
                <tbody>${msgs.map(m => `
                    <tr>
                        <td style="white-space:nowrap;font-size:11px">${m.timestamp ? timeAgo(m.timestamp) : '-'}</td>
                        <td style="white-space:nowrap;color:${esc(m.profile_color || (m.anon_id ? '#6b7280' : '#999'))}">${esc(m.display_name || m.username || m.anon_id || 'anon')}</td>
                        <td style="word-break:break-word">${esc(m.message)}</td>
                        <td style="font-size:11px">${m.stream_id || '-'}</td>
                    </tr>
                `).join('')}</tbody>
            </table>`;

        const pages = Math.ceil(total / 50);
        const curPage = Math.floor(chatLogsOffset / 50) + 1;
        pager.innerHTML = pages > 1 ? `
            <button class="btn btn-sm btn-outline" ${chatLogsOffset<=0?'disabled':''} onclick="chatLogsOffset=Math.max(0,chatLogsOffset-50);fetchChatLogs()"><i class="fa-solid fa-chevron-left"></i></button>
            <span class="muted">Page ${curPage}/${pages} (${total} results)</span>
            <button class="btn btn-sm btn-outline" ${curPage>=pages?'disabled':''} onclick="chatLogsOffset+=50;fetchChatLogs()"><i class="fa-solid fa-chevron-right"></i></button>
        ` : `<span class="muted">${total} results</span>`;
    } catch (e) { c.innerHTML = `<p class="muted">Error: ${esc(e.message)}</p>`; pager.innerHTML = ''; }
}

// ═══════════════════════════════════════════════════════════════
// Moderators (via openvibelive proxy)
// ═══════════════════════════════════════════════════════════════
async function loadModerators() {
    const c = document.getElementById('mods-content');
    c.innerHTML = '<div class="loading">Loading...</div>';
    try {
        const data = await api('/api/admin/streamer/moderators');
        const mods = data.moderators || [];
        if (!mods.length) { c.innerHTML = '<p class="muted">No global moderators yet. Enter a trusted username above to add one.</p>'; return; }
        c.innerHTML = `
            <table class="admin-table">
                <thead><tr><th>Username</th><th>Display Name</th><th>Last Seen</th><th>Actions</th></tr></thead>
                <tbody>${mods.map(m => `
                    <tr>
                        <td><strong data-ov-handle data-ov-user="${esc(m.username)}">${esc(m.username)}</strong></td>
                        <td data-ov-user="${esc(m.username)}">${esc(m.display_name || m.username)}</td>
                        <td>${m.last_seen ? timeAgo(m.last_seen) : 'Never'}</td>
                        <td>
                            <button class="btn btn-sm btn-danger" onclick="demoteMod('${m.id}','${esc(m.username)}')"><i class="fa-solid fa-user-minus"></i> Remove moderator access</button>
                        </td>
                    </tr>
                `).join('')}</tbody>
            </table>`;
    } catch (e) { c.innerHTML = `<p class="muted">Error: ${esc(e.message)}</p>`; }
}

async function promoteMod() {
    const username = document.getElementById('mod-username')?.value.trim();
    if (!username) return toast('Enter a username', 'error');
    try {
        await api('/api/admin/streamer/moderators', { method: 'POST', body: { username } });
        toast(`${username} promoted to global moderator`, 'success');
        document.getElementById('mod-username').value = '';
        loadModerators();
    } catch (e) { toast(e.message, 'error'); }
}

async function demoteMod(id, username) {
    if (!confirm(`Remove global moderation access from ${username}? They will lose these permissions. Promote them again to restore access.`)) return;
    try {
        await api(`/api/admin/streamer/moderators/${id}`, { method: 'DELETE' });
        toast(`${username} demoted`, 'success');
        loadModerators();
    } catch (e) { toast(e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
// Audit Log
// ═══════════════════════════════════════════════════════════════
let auditOffset = 0;
let _modlogNext = null;
// The filters as a query: dates are whole days (until includes its day).
function modLogQuery() {
    const q = new URLSearchParams();
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    for (const [k, id] of [['service', 'modlog-service'], ['action', 'modlog-action'], ['actor', 'modlog-actor'], ['target', 'modlog-target']]) if (val(id)) q.set(k, val(id));
    if (val('modlog-since')) q.set('since', `${val('modlog-since')}T00:00:00Z`);
    if (val('modlog-until')) { const d = new Date(`${val('modlog-until')}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); q.set('until', d.toISOString()); }
    return q;
}
async function exportModLog() {
    const q = modLogQuery();
    q.set('format', 'csv');
    try {
        const headers = token ? { Authorization: 'Bearer ' + token } : {};
        const res = await fetch(`${API}/api/v1/staff/moderation-audit?${q}`, { headers, credentials: 'include' });
        if (!res.ok) throw new Error(`export failed (${res.status})`);
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url; a.download = `moderation-audit-${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) { alert(err.message || 'Export failed'); }
}
let _deliveries = [];
async function loadDeliveries() {
    const c = document.getElementById('dlq-content');
    const q = new URLSearchParams({ status: document.getElementById('dlq-status').value, limit: '200' });
    const sub = document.getElementById('dlq-sub').value.trim();
    if (sub) q.set('subscription_id', sub);
    c.innerHTML = '<div class="loading">Loading...</div>';
    try {
        const d = await api(`/api/admin/events/deliveries?${q}`);
        _deliveries = d.deliveries || [];
        const counts = d.counts || {};
        document.getElementById('dlq-counts').textContent = Object.entries(counts).map(([k, v]) => `${{dead:'Stopped retrying',failed:'Retrying after a failure',pending:'Waiting to be delivered',delivered:'Delivered successfully'}[k] || adminWords(k)}: ${v} deliveries`).join(' · ');
        const bySub = {};
        for (const x of _deliveries) (bySub[x.subscription_id] = bySub[x.subscription_id] || []).push(x.event_id);
        const replayAll = Object.entries(bySub).map(([s, ids]) => `<button class="btn btn-sm" data-sub="${esc(s)}" onclick="replayDeliveries(this.dataset.sub, null)"><i class="fa-solid fa-rotate-right"></i> Replay ${ids.length} deliveries for ${esc(s.slice(0, 14))}…</button>`).join(' ');
        c.innerHTML = _deliveries.length ? `<div style="margin-bottom:8px">${replayAll}</div><table class="admin-table"><thead><tr><th>Event</th><th>Subscription</th><th>Seq</th><th>Attempts</th><th>Last answer</th><th></th></tr></thead><tbody>${_deliveries.map(x => `
            <tr><td style="font-size:11px"><code>${esc(x.event_id)}</code></td><td style="font-size:11px"><code>${esc(x.subscription_id)}</code></td><td>${esc(String(x.seq))}</td><td>${esc(String(x.attempt))}</td>
            <td style="font-size:11px;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(x.last_error || '')}">${x.last_status ? `The receiver answered HTTP ${esc(String(x.last_status))}.` : 'No response recorded.'} ${esc(x.last_error || '')}</td>
            <td><button class="btn btn-sm" data-sub="${esc(x.subscription_id)}" data-evt="${esc(x.event_id)}" onclick="replayDeliveries(this.dataset.sub, [this.dataset.evt])"><i class="fa-solid fa-rotate-right"></i> Replay delivery</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted">No deliveries match. Choose another delivery state or clear the subscription filter.</p>';
        // A card per delivery on a phone, its Replay beside the reason (UI note #312).
        if (typeof adminTableCards === 'function') adminTableCards(c);
    } catch (err) {
        c.innerHTML = `<p class="muted">Deliveries could not be loaded: ${esc(err.message || 'error')}</p>`;
    }
}
async function replayDeliveries(sub, ids) {
    const eventIds = ids || _deliveries.filter(x => x.subscription_id === sub).map(x => x.event_id);
    if (!eventIds.length || !confirm(`Replay ${eventIds.length} deliver${eventIds.length === 1 ? 'y' : 'ies'} to ${sub}? This sends the events again and cannot be recalled. Fix the destination before retrying.`)) return;
    try { const r = await api('/api/admin/events/replay', { method: 'POST', body: { subscription_id: sub, event_ids: eventIds } }); alert(`Queued ${r.queued}`); loadDeliveries(); }
    catch (err) { alert(err.message || 'Replay failed'); }
}
// The status words the status page uses (server/status/routes.js): up, degraded, down, not-running, unknown.
// The panel used to ask for "ready", a word the status service never returns, so every row said the status was
// unavailable (2026-11-14, the owner's phone).
const CHECKLIST_STATUS = {
    up: 'Ready to use.',
    degraded: 'Working with a problem; check the linked service.',
    down: 'Unavailable; check the linked service.',
    'not-running': 'Not running on this host.',
    unknown: 'Not checked.',
};

// Each open of the Checklist tab asks again; only the newest ask may draw, so an older reply that lands late never
// replaces a newer one (or its error) on the screen.
let _checklistAsk = 0;
async function loadOperatorChecklist() {
    const c = document.getElementById('checklist-content');
    const ask = ++_checklistAsk;
    let areas = [];
    try { areas = (await api('/api/admin/operator-checklist')).areas || []; } catch (err) { if (ask === _checklistAsk) c.textContent = 'Could not load: ' + err.message; return; }
    if (ask !== _checklistAsk) return;
    c.replaceChildren();
    const colour = { up: 'var(--success, #3ee6b0)', degraded: 'var(--warning, #f5a524)', down: 'var(--danger, #ef4444)', 'not-running': 'var(--text-muted, #888)', unknown: 'var(--text-muted, #888)' };
    for (const a of areas) {
        const h = document.createElement('h3'); h.textContent = a.area; h.className = 'checklist-area'; c.appendChild(h);
        for (const it of a.items) {
            const row = document.createElement('div');
            row.className = 'checklist-row';
            const dot = document.createElement('span'); dot.className = 'checklist-dot';
            dot.title = (it.service || '') + ': ' + (it.status || 'unknown');
            dot.style.background = colour[it.status] || 'var(--text-muted, #888)';
            const name = document.createElement('strong'); name.className = 'checklist-name';
            const word = CHECKLIST_STATUS[it.status] || CHECKLIST_STATUS.unknown;
            // A service the status service has not answered for says so, and why.
            let why = (it.status === 'unknown' || it.status === 'not-running') ? String(it.status_reason || '').trim() : '';
            if (/^not checked/i.test(why)) why = '';   // the word already says it
            name.textContent = it.item + ': ' + word + (why ? ' ' + why : '');
            const places = document.createElement('div'); places.className = 'checklist-places';
            for (const w of it.where) {
                let el;
                if (w.kind === 'tab') { el = document.createElement('button'); el.type = 'button'; el.className = 'btn'; el.innerHTML = '<i class="fa-solid fa-arrow-up-right-from-square"></i> Open ' + esc(w.tab); el.onclick = () => showTab(w.tab, null); }
                else if (w.kind === 'url') { el = document.createElement('a'); el.href = w.url; el.target = '_blank'; el.rel = 'noopener'; el.textContent = w.url.replace(/^https:\/\//, ''); }
                else { el = document.createElement('code'); el.textContent = (w.kind === 'cli' ? '$ ' : 'API ') + (w.cli || w.api); }
                places.appendChild(el);
                if (w.note) { const n = document.createElement('span'); n.className = 'muted'; n.textContent = '(' + w.note + ')'; places.appendChild(n); }
            }
            if (!it.console) { const gap = document.createElement('span'); gap.className = 'checklist-gap'; gap.textContent = 'No settings page yet; use the listed command or API.'; places.appendChild(gap); }
            row.append(dot, name, places);
            c.appendChild(row);
        }
    }
}

// Brand profiles, read back (plan new 373): every field as the public sees it now, never a change.
const BRAND_STATE = { complete: 'Complete', partial: 'Not complete', missing: 'Not found', ok: 'OK' };
let _brandAsk = 0;   // only the newest ask draws, like the checklist above
async function loadBrandProfiles() {
    const c = document.getElementById('brand-profiles-content');
    if (!c) return;
    const ask = ++_brandAsk;
    let out;
    try { out = await api('/api/admin/brand-profiles'); } catch (err) { if (ask === _brandAsk) c.textContent = 'Could not load: ' + err.message; return; }
    if (ask !== _brandAsk) return;
    c.replaceChildren();
    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    if (!out.enabled) { c.appendChild(el('p', 'muted', 'No brand accounts are listed. The host setting NETWORK_BRAND_PROFILES lists them (handle=name).')); return; }
    for (const p of out.profiles || []) {
        const card = el('div', 'brand-card is-' + p.state);
        const head = el('div', 'brand-head');
        const link = el('a', null, '@' + p.handle); link.href = p.profile_url; link.target = '_blank'; link.rel = 'noopener';
        head.append(link, el('span', 'brand-state', BRAND_STATE[p.state] || p.state), el('span', 'muted', 'Should show ' + p.expected_name));
        card.appendChild(head);
        if (p.say) card.appendChild(el('p', 'brand-say', p.say));
        for (const f of p.fields || []) {
            const row = el('div', 'brand-row is-' + f.state);
            row.append(el('strong', null, f.field), el('span', 'brand-state', f.state === 'ok' ? 'OK' : f.state === 'partial' ? 'Not complete' : 'Missing'), el('span', 'brand-say', f.say));
            if (f.field === 'picture' && Array.isArray(f.shown)) {
                const pics = el('div', 'brand-pics');
                // Drawn at each size the place draws it (display), from the address that place asks for (request_px):
                // the resolution asked for is not the size anyone sees.
                for (const s of f.shown) {
                    for (const d of s.display || []) {
                        const img = document.createElement('img'); img.src = s.url; img.width = d.px; img.height = d.px; img.alt = s.slot + ', shown at ' + d.px + ' px';
                        const fig = el('figure');
                        fig.append(img, el('figcaption', 'muted', s.slot + ' · shown at ' + d.px + ' px, ' + d.on + ' · asks for ' + s.request_px + ' px'));
                        pics.appendChild(fig);
                    }
                }
                row.appendChild(pics);
                // The file's own size beside the approved mark's, so a stretched or small picture is plain to see.
                if (f.approved) row.appendChild(el('span', 'brand-shown', (f.stored ? 'Stored ' + f.stored.width + ' × ' + f.stored.height + ' px' : 'Stored size unknown')
                    + ' · approved mark ' + f.approved.width + ' × ' + f.approved.height + ' px'));
            } else if (typeof f.shown === 'string' || Array.isArray(f.shown)) row.appendChild(el('span', 'brand-shown', [].concat(f.shown).join(' · ')));
            card.appendChild(row);
        }
        c.appendChild(card);
    }
    c.appendChild(el('p', 'muted', 'Read ' + new Date(out.checked_at).toLocaleString() + '.'));
}

// One page of pending themes (the API pages them, oldest first); `after` is the last id of the page before.
async function loadThemeReview(after) {
    const c = document.getElementById('themes-review-content');
    let list = [], total = 0, next = null;
    try {
        const got = await api('/api/admin/themes?status=pending' + (after ? '&after=' + encodeURIComponent(after) : ''));
        list = got.themes || []; total = Number(got.total) || list.length; next = got.next || null;
    } catch (err) { c.textContent = 'Could not load: ' + err.message; return; }
    c.replaceChildren();
    if (!list.length) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'No themes are waiting for review. Return after a theme author submits one.'; c.appendChild(p); return; }
    for (const t of list) {
        const card = document.createElement('div');
        card.style.cssText = 'border:1px solid var(--border);border-radius:10px;padding:10px 12px;margin-bottom:8px;display:grid;gap:8px';
        const head = document.createElement('div');
        const n = document.createElement('strong'); n.textContent = t.name + ' ';
        const meta = document.createElement('span'); meta.className = 'muted'; meta.textContent = `/${t.slug} · ${t.mode} · by ${t.author || 'unknown'}`;
        head.append(n, meta);
        const swatches = document.createElement('div'); swatches.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap';
        for (const [k, v] of Object.entries(t.variables || {}).filter(([, v]) => /^#|^rgb|^hsl/i.test(v)).slice(0, 14)) {
            const sw = document.createElement('span'); sw.title = `${adminWords(k)}: ${v}`; sw.style.cssText = 'width:22px;height:22px;border-radius:6px;border:1px solid var(--border)'; sw.style.background = v; swatches.appendChild(sw);
        }
        const note = document.createElement('input'); note.placeholder = 'Reason (needed to reject)'; note.setAttribute('aria-label', 'Review reason; required for rejection, for example unreadable text'); note.maxLength = 300; note.style.minWidth = '240px';
        const act = (decision) => async () => {
            try { await api(`/api/admin/themes/${encodeURIComponent(t.id)}/review`, { method: 'POST', body: JSON.stringify({ decision, note: note.value }) }); loadThemeReview(); }
            catch (err) { alert(err.message); }
        };
        const ok = document.createElement('button'); ok.className = 'btn'; ok.innerHTML = '<i class="fa-solid fa-check"></i> Approve'; ok.onclick = act('approve');
        const no = document.createElement('button'); no.className = 'btn'; no.innerHTML = '<i class="fa-solid fa-circle-xmark"></i> Reject'; no.onclick = act('reject');
        const row = document.createElement('div'); row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:center'; row.append(note, ok, no);
        const help = document.createElement('p'); help.className = 'admin-help'; help.textContent = 'Explain a rejection so the author can fix and resubmit the theme; for example, text is unreadable. Approval publishes the theme; there is no undo control in this queue.'; card.append(head, swatches, help, row);
        c.appendChild(card);
    }
    if (next || after) {
        const pages = document.createElement('p'); pages.className = 'muted';
        pages.textContent = `This page shows ${list.length} of the ${total} waiting. `;
        if (after) { const first = document.createElement('button'); first.className = 'btn'; first.innerHTML = '<i class="fa-solid fa-chevron-left"></i> Back to the oldest'; first.onclick = () => loadThemeReview(); pages.appendChild(first); }
        if (next) { const more = document.createElement('button'); more.className = 'btn'; more.innerHTML = '<i class="fa-solid fa-chevron-right"></i> Next page'; more.onclick = () => loadThemeReview(next); pages.appendChild(more); }
        c.appendChild(pages);
    }
}

let _grants = [];
async function loadGrants() {
    const c = document.getElementById('grants-content');
    try {
        const [g, ch] = await Promise.all([api('/api/admin/grants'), api('/api/admin/grants/changes?limit=50')]);
        _grants = g.grants || [];
        renderGrants();
        const rows = (ch.changes || []).map(x => `<tr><td style="white-space:nowrap;font-size:11px" title="${esc(x.at)}">${timeAgo(x.at)}</td><td><strong>${esc(x.change)}</strong></td><td><code>${esc(x.client_id)}</code></td><td><code>${esc(x.capability)}</code></td><td style="font-size:11px">${esc(x.reason || '-')}</td><td style="font-size:11px"><code>${esc(x.actor || 'system')}</code></td></tr>`).join('');
        document.getElementById('grant-changes').innerHTML = rows ? `<table class="admin-table"><thead><tr><th>When</th><th>Change</th><th>Service</th><th>Capability</th><th>Reason</th><th>By</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="muted">No changes yet: every grant is still a default.</p>';
    } catch (err) {
        c.innerHTML = `<p class="muted">Grants could not be loaded: ${esc(err.message || 'error')}</p>`;
    }
}
function renderGrants() {
    const f = (document.getElementById('grant-filter').value || '').trim().toLowerCase();
    const list = _grants.filter(g => !f || g.client_id.includes(f));
    const badge = { active: 'badge-success', revoked: 'badge-danger', expired: 'badge-warning' };
    document.getElementById('grants-content').innerHTML = list.length ? `<table class="admin-table"><thead><tr><th>Service</th><th>Capability</th><th>Audience</th><th>Namespaces</th><th>State</th><th>Expires</th><th>By</th><th></th></tr></thead><tbody>${list.map(g => `
        <tr><td><code>${esc(g.client_id)}</code></td><td><code>${esc(g.capability)}</code></td><td style="font-size:11px">${esc(g.audience)}</td>
        <td style="font-size:11px">${esc((g.namespaces || []).join(', ') || '-')}</td><td><span class="badge ${badge[g.state] || ''}">${esc({active:'Access is allowed.',revoked:'Access was removed.',expired:'Access has expired.'}[g.state] || 'Access state is unknown.')}</span></td>
        <td style="font-size:11px">${g.expires_at ? esc(g.expires_at.slice(0, 10)) : '-'}</td><td style="font-size:11px">${esc(g.granted_by === 'default' ? 'default' : (g.granted_by || '-'))}</td>
        <td>${g.state === 'active' ? `<button class="btn btn-sm" data-client="${esc(g.client_id)}" data-cap="${esc(g.capability)}" title="Remove access; grant again to restore it" onclick="revokeGrant(this.dataset.client, this.dataset.cap)"><i class="fa-solid fa-trash"></i> Revoke access</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No permissions match. Clear the service filter or add the required permission above.</p>';
    // A card per grant on a phone, its Revoke beside it (UI note #309).
    if (typeof adminTableCards === 'function') adminTableCards(document.getElementById('grants-content'));
}
async function submitGrant() {
    const v = (id) => document.getElementById(id).value.trim();
    const body = { client_id: v('grant-client'), capability: v('grant-cap'), reason: v('grant-reason'), namespaces: v('grant-ns') ? v('grant-ns').split(',').map(x => x.trim()).filter(Boolean) : [] };
    if (v('grant-exp')) body.expires_at = `${v('grant-exp')}T00:00:00Z`;
    try { await api('/api/admin/grants', { method: 'POST', body }); document.getElementById('grant-reason').value = ''; loadGrants(); }
    catch (err) { alert(err.message || 'Grant failed'); }
}
async function revokeGrant(client, capability) {
    const reason = prompt(`Revoke ${capability} from ${client}? This stops that service from using the permission. Grant it again to restore access. Reason:`);
    if (!reason) return;
    try { await api('/api/admin/grants/revoke', { method: 'POST', body: { client_id: client, capability, reason } }); loadGrants(); }
    catch (err) { alert(err.message || 'Revoke failed'); }
}
/** A moderation entry as a sentence (plan §K.2): "alex banned @someone on live: spam". Names come from the API. */
function modlogSentence(e) {
    const who = e.actor_name ? e.actor_name : (e.actor_subject ? 'Staff' : 'The system');
    const what = String(e.action || 'acted').replace(/[._]+/g, ' ').trim();
    const target = e.target_name ? `@${e.target_name}` : [e.target_type, e.target_id].filter(Boolean).join(' ') || 'something';
    return `${who} ${what} ${target}${e.service ? ` on ${e.service}` : ''}${e.reason ? `: ${e.reason}` : ''}`;
}

async function loadModLog(reset) {
    const c = document.getElementById('modlog-content');
    const more = document.getElementById('modlog-more');
    if (reset) { _modlogNext = null; c.innerHTML = '<div class="loading">Loading...</div>'; }
    try {
        const q = modLogQuery();
        q.set('limit', '50');
        if (!reset && _modlogNext) q.set('before', String(_modlogNext));
        const data = await api(`/api/v1/staff/moderation-audit?${q}`);
        const items = data.items || [];
        const rowsHtml = items.map(e => `
            <tr>
                <td style="white-space:nowrap;font-size:12px" title="${esc(e.occurred_at)}">${e.occurred_at ? timeAgo(e.occurred_at) : '-'}</td>
                <td><span class="badge badge-info">${esc(e.service)}</span></td>
                <td>${esc(modlogSentence(e))}${e.scope ? `<div class="muted" style="font-size:12px">${esc(e.scope)}</div>` : ''}</td>
                <td style="font-size:11px"><code>${esc(e.actor_subject || '-')}</code></td>
                <td style="font-size:11px">${esc(e.target_type || '')} <code>${esc(e.target_id || '-')}</code>${e.target_subject && e.target_subject !== e.target_id ? `<div class="muted">${esc(e.target_subject)}</div>` : ''}</td>
                <td style="font-size:11px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(e.reason || '')}">${esc(e.reason || '-')}</td>
            </tr>`).join('');
        if (reset) {
            c.innerHTML = items.length ? `<table class="admin-table" data-title-col="2"><thead><tr><th>When</th><th>Service</th><th>Action</th><th>By</th><th>Target</th><th>Reason</th></tr></thead><tbody id="modlog-rows">${rowsHtml}</tbody></table>` : '<p class="muted">No staff actions match these filters. Clear the filters or return after staff activity.</p>';
            adminTableCards(c);
        } else {
            const rows = document.getElementById('modlog-rows');
            rows?.insertAdjacentHTML('beforeend', rowsHtml);
            if (rows) adminTableCards(rows);
        }
        _modlogNext = data.next || null;
        more.hidden = !_modlogNext;
    } catch (err) {
        c.innerHTML = `<p class="muted">The moderation log could not be loaded: ${esc(err.message || 'error')}</p>`;
    }
}

/**
 * One audit entry as a sentence people read (plan §K.2: "readable sentences"; 11-29: the tab showed codes such as
 * user_rename beside raw JSON, under 12,549 sign-ins). Unknown actions read as their words. Email addresses in the
 * details are never shown.
 */
const ROLE_WORDS = { user: 'a member', streamer: 'a streamer', global_mod: 'a global moderator', admin: 'an admin' };
function auditSentence(e) {
    let d = {};
    try { d = e.details ? JSON.parse(e.details) : {}; } catch { d = {}; }
    if (!d || typeof d !== 'object') d = {};
    const who = e.username || 'Someone';
    const target = d.targetUsername || (d.targetId ? `account #${d.targetId}` : 'an account');
    const app = d.client_id ? ` (${d.client_id})` : '';
    switch (e.action) {
        case 'signin_started': return `${who} started signing in`;
        case 'signin': return `${who} signed in${d.provider ? ` with ${d.provider}` : ''}${d.outcome && d.outcome !== 'ok' ? ` (${d.outcome})` : ''}`;
        case 'user_rename': return d.from && d.to ? `${who} renamed @${d.from} to @${d.to}` : `${who} renamed ${target}`;
        case 'user_role_change': return `${who} made ${target} ${ROLE_WORDS[d.role] || d.role || 'something else'}`;
        case 'user_ban': return `${who} banned ${target}${d.reason ? `: ${d.reason}` : ''}`;
        case 'user_unban': return `${who} lifted the ban on ${target}`;
        case 'user_sign_out': return `${who} ended ${target}'s sessions on every device`;
        case 'sign_out_everywhere': return `${who} signed out on every device`;
        case 'user_email_change': return `${who} changed the email address of ${target}`;
        case 'user_password_reset_sent': return `${who} sent ${target} a password reset`;
        case 'avatar_change': return `${who} changed their picture`;
        case 'adult.confirmed': return `${who} confirmed they are an adult`;
        case 'setting_update': return `${who} changed the setting ${d.key || ''}`.trim();
        case 'ai_config_change': return `${who} changed the AI setup${d.service ? ` for ${d.service}` : ''}${d.key ? ` (${d.key})` : ''}`;
        case 'email_config_update': case 'ses_config_update': return `${who} changed how email is sent`;
        case 'broadcast_notification': return `${who} sent everyone a notice${d.title ? `: "${d.title}"` : ''}${d.recipients != null ? ` (${d.recipients} people)` : ''}`;
        case 'oauth_refresh_revoked': return `${who} ended an app's session${app}`;
        case 'oauth_refresh_reuse': return `A reused app sign-in was caught and its session ended${app}`;
        case 'run_token_issued': return `${who} issued a run token${app}`;
        case 'url_registry_update': return `${who} changed the address of ${d.key || 'a service'}`;
        case 'url_registry_refresh_all': case 'url_registry_refresh_request': return `${who} refreshed the service addresses`;
        default: return `${who}: ${String(e.action || 'a change').replace(/[._]+/g, ' ')}`;
    }
}
/** The raw details for staff who need them, with email addresses masked. */
function auditDetails(e) {
    if (!e.details || e.details === '{}') return '';
    return String(e.details).replace(/[^\s"@,]+@[^\s"@,]+\.[A-Za-z]{2,}/g, '[email]');
}
let auditSignins = false;

/* ── Activity (plan §K.2): Network's account changes and every service's moderation as one list, newest first ── */

/** A log time as epoch ms. The audit's "YYYY-MM-DD HH:MM:SS" is UTC with no zone (read as local time it was off by the
 * viewer's offset); the moderation log's is ISO. */
function actTime(s) {
    const v = String(s || '');
    const t = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d(\.\d+)?)?$/.test(v) ? v.replace(' ', 'T') + 'Z' : v);
    return Number.isFinite(t) ? t : 0;
}

const _act = { audit: null, mod: null, seq: 0, busy: false, observer: null };
const _actSource = (kind) => ({ kind, buf: [], done: false, failed: false, offset: 0, before: null });

/** Tops up one log's buffer with its next page (both logs come newest first). A log that fails ends; the other goes on. */
async function _actFill(src) {
    if (src.done || src.buf.length) return;
    try {
        if (src.kind === 'audit') {
            const data = await api(`/api/admin/audit?limit=50&offset=${src.offset}&signins=0`);
            const rows = data.entries || [];
            src.offset += rows.length;
            if (rows.length < 50) src.done = true;
            src.buf.push(...rows.map((e) => ({ at: actTime(e.created_at), from: 'Network', text: auditSentence(e) })));
        } else {
            const q = new URLSearchParams({ limit: '50' });
            if (src.before) q.set('before', String(src.before));
            const data = await api(`/api/v1/staff/moderation-audit?${q}`);
            const rows = data.items || [];
            src.before = data.next || null;
            if (!src.before) src.done = true;
            // The badge names the service, so the sentence leaves out its "on <service>".
            src.buf.push(...rows.map((e) => ({ at: actTime(e.occurred_at), from: String(e.service || 'a service'), text: modlogSentence({ ...e, service: '' }) })));
        }
    } catch {
        src.done = true;
        src.failed = true;
    }
}

/** The next entry across both logs, newest first. */
async function _actNext() {
    await Promise.all([_actFill(_act.audit), _actFill(_act.mod)]);
    const a = _act.audit.buf[0], m = _act.mod.buf[0];
    if (!a && !m) return null;
    return !m || (a && a.at >= m.at) ? _act.audit.buf.shift() : _act.mod.buf.shift();
}

function _actRow(e) {
    const li = document.createElement('li');
    li.className = 'activity-row';
    const when = document.createElement('time');
    when.className = 'activity-when';
    if (e.at) { const d = new Date(e.at); when.dateTime = d.toISOString(); when.title = d.toLocaleString(); when.textContent = timeAgo(d.toISOString()); } else when.textContent = '-';
    const what = document.createElement('span');
    what.className = 'activity-what';
    what.textContent = e.text;
    const from = document.createElement('span');
    from.className = 'activity-from';
    from.textContent = e.from;
    li.append(when, what, from);
    return li;
}

/** Everything: 40 entries at a time; the next 40 come as the end of the list nears. */
async function loadActivity(reset) {
    const list = document.getElementById('activity-list');
    const state = document.getElementById('activity-state');
    const more = document.getElementById('activity-more');
    if (!list || !state || !more) return;
    if (reset || !_act.audit) {
        _act.seq += 1;
        _act.audit = _actSource('audit');
        _act.mod = _actSource('mod');
        _act.busy = false;
        list.replaceChildren();
        state.textContent = 'Loading…';
    }
    if (_act.busy) return;
    _act.busy = true;
    const seq = _act.seq;
    try {
        const batch = document.createDocumentFragment();
        for (let n = 0; n < 40; n += 1) {
            const e = await _actNext();
            if (seq !== _act.seq) return;
            if (!e) break;
            batch.appendChild(_actRow(e));
        }
        list.appendChild(batch);
        const end = _act.audit.done && _act.mod.done && !_act.audit.buf.length && !_act.mod.buf.length;
        const failed = [_act.audit.failed ? 'account changes' : '', _act.mod.failed ? 'the moderation log' : ''].filter(Boolean);
        state.textContent = failed.length ? `Could not load ${failed.join(' or ')}; the rest is shown.`
            : end ? (list.children.length ? "That's everything." : 'Nothing has been recorded yet.') : '';
        more.hidden = end;
        if (!end && typeof IntersectionObserver === 'function') {
            if (!_act.observer) {
                _act.observer = new IntersectionObserver((seen) => {
                    if (seen.some((x) => x.isIntersecting) && currentTab === 'activity') loadActivity(false);
                }, { rootMargin: '400px 0px' });
            }
            _act.observer.disconnect();
            _act.observer.observe(more);
        }
    } finally {
        if (seq === _act.seq) _act.busy = false;
    }
}

async function loadAudit() {
    const c = document.getElementById('audit-content');
    const pager = document.getElementById('audit-pager');
    c.innerHTML = '<div class="loading">Loading...</div>';
    try {
        const data = await api(`/api/admin/audit?limit=50&offset=${auditOffset}${auditSignins ? '' : '&signins=0'}`);
        const entries = data.entries || [];
        const toggle = `<label class="admin-filter" style="display:inline-flex;gap:8px;align-items:center;margin-bottom:10px"><input type="checkbox" ${auditSignins ? 'checked' : ''} onchange="auditSignins=this.checked;auditOffset=0;loadAudit()"> Show sign-ins</label>`;
        if (!entries.length) { c.innerHTML = toggle + '<p class="muted">No administrative changes recorded here. Return after a settings or account change.</p>'; pager.innerHTML = ''; return; }
        c.innerHTML = toggle + `
            <table class="admin-table" data-title-col="1">
                <thead><tr><th>When</th><th>What happened</th></tr></thead>
                <tbody>${entries.map(e => {
                    const raw = auditDetails(e);
                    return `
                    <tr>
                        <td style="white-space:nowrap;font-size:12px">${e.created_at ? timeAgo(new Date(actTime(e.created_at)).toISOString()) : '-'}</td>
                        <td>${esc(auditSentence(e))}${raw ? `<details style="margin-top:4px"><summary class="muted" style="font-size:12px;cursor:pointer">Details</summary><code style="font-size:12px;word-break:break-all">${esc(raw)}</code></details>` : ''}</td>
                    </tr>`;
                }).join('')}</tbody>
            </table>`;
        adminTableCards(c);

        const hasMore = entries.length >= 50;
        pager.innerHTML = `
            <button class="btn btn-sm btn-outline" ${auditOffset<=0?'disabled':''} onclick="auditOffset=Math.max(0,auditOffset-50);loadAudit()"><i class="fa-solid fa-chevron-left"></i></button>
            <span class="muted">Showing records from ${auditOffset + 1}</span>
            <button class="btn btn-sm btn-outline" ${!hasMore?'disabled':''} onclick="auditOffset+=50;loadAudit()"><i class="fa-solid fa-chevron-right"></i></button>
        `;
    } catch (e) { c.innerHTML = `<p class="muted">Error: ${esc(e.message)}</p>`; pager.innerHTML = ''; }
}

// ═══════════════════════════════════════════════════════════════
// Flagged speech (Live GET /api/mod/transcript-flags through the /api/admin/streamer-mod proxy)
// A transcribed window whose words read as one of OpenVibe.AI's hard-floor lines: the recording and the moment, never
// the words. Staff open it there, act with the usual tools, and mark it cleared (nothing wrong) or handled.
// Each row has a reason (Live plan new 174): 'speech' (a flagged window, at its second) or 'summary' (the model refused
// to summarise the recording: Live holds that overview back from public pages, no second). A row without one is speech.
// When Live's queue cannot be reached (down, or a Live without the route), the tab says so: never an empty queue.
// ═══════════════════════════════════════════════════════════════
const FLAG_LINES = { minors: 'Minor, sexual', non_consensual: 'Non-consensual', mass_harm: 'Mass harm' };
const FLAG_FILTERS = [['open', 'Open'], ['handled', 'Handled'], ['cleared', 'Nothing wrong'], ['all', 'All']];
let flaggedSpeechStatus = 'open';
// Only the newest load writes the tab: a slower answer for another filter (or a failure behind a retry) is dropped.
let flaggedSpeechSeq = 0;

/**
 * The proxy could not reach Live (502/503/504), Live has no queue route (404), no JSON came back at all, or what came
 * back holds no queue (no flags list: never read as an empty one).
 */
function flagQueueUnavailable(e) {
    if (!e) return false;
    if (e.flagQueueMissing) return true;
    if ([404, 502, 503, 504].includes(Number(e.status))) return true;
    return !e.status && (e.name === 'TypeError' || e.name === 'SyntaxError');
}

function flagMoment(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return (h ? `${h}:${String(m).padStart(2, '0')}` : String(m)) + ':' + String(r).padStart(2, '0');
}

async function loadFlaggedSpeech(status) {
    if (status) flaggedSpeechStatus = status;
    const c = document.getElementById('flagged-speech-content');
    const bar = document.getElementById('flagged-speech-filter');
    if (!c) return;
    const seq = ++flaggedSpeechSeq;
    c.innerHTML = '<div class="loading">Loading...</div>';
    try {
        const data = await api(`/api/admin/streamer-mod/transcript-flags?status=${encodeURIComponent(flaggedSpeechStatus)}&limit=100`);
        if (seq !== flaggedSpeechSeq) return;
        if (!data || !Array.isArray(data.flags)) { const e = new Error('Live answered without a queue'); e.flagQueueMissing = true; throw e; }
        const flags = data.flags;
        const open = Number(data.open) || 0;
        if (bar) {
            bar.innerHTML = FLAG_FILTERS.map(([s, label]) => `<button type="button" role="tab" aria-selected="${s === flaggedSpeechStatus}" class="${s === flaggedSpeechStatus ? 'active' : ''}" onclick="loadFlaggedSpeech('${s}')">${esc(label)}${s === 'open' ? ` (${open})` : ''}</button>`).join('');
        }
        if (!flags.length) {
            c.innerHTML = `<p class="muted">${flaggedSpeechStatus === 'open' ? 'Nothing is waiting. A flagged moment appears here as soon as a recording is transcribed.' : 'None here.'}</p>`;
            return;
        }
        const liveBase = 'https://openvibe.live';
        const who = (ch) => (ch && ch.username
            ? `<a class="ban-who" href="https://openvibe.network/@${encodeURIComponent(ch.username)}" data-ov-user="${esc(ch.username)}">@${esc(ch.username)}</a>`
            : '<span class="ban-who muted">A channel</span>');
        const isSummary = (f) => f.reason === 'summary';
        const badge = (f) => (isSummary(f)
            ? `Summary refused${FLAG_LINES[f.rule] ? ` · ${FLAG_LINES[f.rule]}` : ''}`
            : (FLAG_LINES[f.rule] || f.rule));
        const why = (f) => (isSummary(f)
            ? `<p class="ban-reason flag-why">The AI would not summarise this recording. Its summary is kept off public pages.${f.current === false ? ' The recording has been replaced since.' : ''}</p>`
            : '');
        const where = (f) => {
            const what = f.kind === 'clip' ? 'Clip' : f.kind === 'vod' ? 'Recording' : 'A recording';
            const label = isSummary(f) ? `Open the ${what === 'Clip' ? 'clip' : 'recording'}` : `${what} at ${flagMoment(f.start_sec)}`;
            return f.url && /^\/[^/]/.test(f.url)
                ? `<a class="flag-at" href="${esc(liveBase + f.url)}" target="_blank" rel="noopener"><i class="fa-solid fa-play"></i> ${esc(label)}</a>`
                : `<span class="flag-at muted">${esc(label)}${f.path ? ` <code>${esc(f.path)}</code>` : ''}</span>`;
        };
        const settled = (f) => (f.status === 'open' ? '' : ` · ${f.status === 'handled' ? 'Handled' : 'Nothing wrong'}${f.reviewed_by ? ` by @${esc(f.reviewed_by)}` : ''}${f.reviewed_at ? ` ${esc(timeAgo(f.reviewed_at.replace(' ', 'T') + (/Z$/.test(f.reviewed_at) ? '' : 'Z')))}` : ''}`);
        const acts = (f) => (f.status === 'open'
            ? `<button type="button" class="btn btn-sm btn-outline" onclick="markFlaggedSpeech(${Number(f.id)},'cleared')"><i class="fa-solid fa-check"></i> Nothing wrong</button>
               <button type="button" class="btn btn-sm btn-primary" onclick="markFlaggedSpeech(${Number(f.id)},'handled')"><i class="fa-solid fa-gavel"></i> Handled</button>`
            : `<button type="button" class="btn btn-sm btn-outline" onclick="markFlaggedSpeech(${Number(f.id)},'open')"><i class="fa-solid fa-rotate-left"></i> Reopen</button>`);
        c.innerHTML = `<ul class="ban-list">${flags.map((f) => `
            <li class="ban-card">
                <div class="ban-top">${who(f.channel)}<span class="ban-len flag-line ${f.status === 'open' ? '' : 'is-settled'}">${esc(badge(f))}</span></div>
                ${why(f)}
                ${where(f)}
                <div class="ban-meta muted">Flagged ${esc(timeAgo(String(f.created_at || '').replace(' ', 'T') + (/Z$/.test(f.created_at || '') ? '' : 'Z')))}${settled(f)}</div>
                <div class="flag-act">${acts(f)}</div>
            </li>`).join('')}</ul>`;
        if (window.OVUser && typeof window.OVUser.bind === 'function') { try { window.OVUser.bind(c); } catch (e) { /* the card is optional */ } }
    } catch (e) {
        if (seq !== flaggedSpeechSeq) return;
        if (bar && flagQueueUnavailable(e)) bar.innerHTML = '';
        c.innerHTML = e && e.status === 403
            ? '<p class="muted">Moderators and admins only.</p>'
            : flagQueueUnavailable(e)
                ? `<div class="flag-unavailable" role="status"><p class="ban-reason"><strong>Not available right now.</strong> ${Number(e.status) === 404 ? 'Live does not have this queue yet.' : 'Live\'s queue could not be reached.'} This is not an empty queue.</p><button type="button" class="btn btn-sm btn-outline" onclick="loadFlaggedSpeech()"><i class="fa-solid fa-rotate-right"></i> Try again</button></div>`
                : `<p class="muted">Live did not answer: ${esc(e && e.message)}</p>`;
    }
}

async function markFlaggedSpeech(id, status) {
    try {
        await api(`/api/admin/streamer-mod/transcript-flags/${Number(id)}`, { method: 'POST', body: { status } });
        toast(status === 'open' ? 'Back in the queue' : status === 'handled' ? 'Marked handled' : 'Marked nothing wrong', 'success');
        loadFlaggedSpeech();
    } catch (e) { toast(e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
// User reports (GET /api/v1/staff/user-reports, staff.moderation.logs): what people reported about another person with
// "Report" on the person card, and (plan 110, when NETWORK_SITE_SAFETY_REPORTS is on) safety reports about an OpenVibe
// site that OpenVibe.Help sends on from the footer's "Report a problem". The queue is read here; a decision is made with the usual tools (Bans, Chat Logs) and
// kept in the moderation log. Names come from /names, which only names people who are in reports.
// ═══════════════════════════════════════════════════════════════
const USER_REPORT_REASONS = { spam: 'Spam', harassment: 'Harassment', impersonation: 'Pretending to be someone', explicit: 'Sexual content', scam: 'Scam', other: 'Something else' };
const USER_REPORT_FILTERS = [['open', 'Open'], ['reviewed', 'Looked at'], ['dismissed', 'Dismissed']];
const USER_REPORT_SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
let userReportStatus = 'open';
let userReportTarget = null;
let userReportHash = null;
let userReportSeq = 0;

async function loadUserReports(status, options = {}) {
    if (typeof status === 'string' && status) userReportStatus = status;
    // /admin#user-reports?target=usr_… (the person card's "User reports" for staff) opens the reports about that person, once.
    const fromHash = /^#\/?user-reports\?(?:.*&)?target=(usr_[0-9A-HJKMNP-TV-Z]{26})(?:&|$)/.exec(location.hash || '');
    if (fromHash && fromHash[1] !== userReportHash) { userReportHash = fromHash[1]; userReportTarget = fromHash[1]; }
    if (Object.prototype.hasOwnProperty.call(options, 'target')) userReportTarget = USER_REPORT_SUBJECT.test(String(options.target || '')) ? options.target : null;
    const c = document.getElementById('user-reports-content');
    const bar = document.getElementById('user-reports-filter');
    if (!c) return;
    // Only the newest load may paint: a slow answer for a filter left behind is dropped.
    const seq = ++userReportSeq;
    const wanted = userReportStatus;
    const about = userReportTarget;
    if (bar) bar.innerHTML = USER_REPORT_FILTERS.map(([s, label]) => `<button type="button" role="tab" aria-selected="${s === wanted}" class="${s === wanted ? 'active' : ''}" onclick="loadUserReports('${s}')">${esc(label)}</button>`).join('');
    c.innerHTML = '<div class="loading">Loading...</div>';
    let reports;
    try {
        const q = new URLSearchParams({ status: wanted, limit: '100' });
        if (about) q.set('target', about);
        const data = await api(`/api/v1/staff/user-reports?${q}`);
        reports = Array.isArray(data && data.reports) ? data.reports : null;
        if (!reports) throw new Error('the queue answered without reports');
    } catch (e) {
        if (seq !== userReportSeq) return;
        c.innerHTML = `<p class="muted">${e && e.status === 403 ? 'Only staff who can read the moderation log see reports.' : 'The reports could not be read. Try again in a moment.'}</p>`;
        return;
    }
    if (seq !== userReportSeq) return;
    // A failed name lookup is not "gone": the page shows the account id and says the names did not load.
    let names = {};
    let namesFailed = false;
    const subjects = [...new Set(reports.flatMap((r) => [r.target, r.reporter]).concat(about ? [about] : []).filter((s) => USER_REPORT_SUBJECT.test(String(s || ''))))];
    if (subjects.length) {
        try {
            const got = await api(`/api/v1/staff/user-reports/names?subjects=${subjects.join(',')}`);
            if (!got || typeof got.names !== 'object' || !got.names) throw new Error('no names');
            names = got.names;
        } catch { namesFailed = true; }
        if (seq !== userReportSeq) return;
    }
    const person = (subject) => {
        const name = names[subject];
        if (name) return `<a class="ban-who" href="https://openvibe.network/@${encodeURIComponent(name)}" data-ov-user="${esc(name)}">@${esc(name)}</a>`;
        return `<span class="ban-who muted">${namesFailed ? esc(subject) : 'An account that is gone'}</span>`;
    };
    // A report about a site (no person) names the site.
    const reported = (r) => (USER_REPORT_SUBJECT.test(String(r.target || '')) ? person(r.target) : `<span class="ban-who">${esc(r.site || 'A site')}</span>`);
    // A site report's page is shown as text, never as a link (the service keeps it as typed and never fetches it), and
    // its Help conversation is where staff answer the person.
    const siteFacts = (r) => (r.kind === 'site' && (r.page_url || r.help_ticket)
        ? `<div class="ban-meta muted ur-site">${r.page_url ? `<span>Page: <code>${esc(r.page_url)}</code></span>` : ''}${r.help_ticket ? `<span>Help conversation: <code>${esc(r.help_ticket)}</code></span>` : ''}</div>`
        : '');
    // /names only names people who are in some report, so the person the card's link asked about, who may never have been
    // reported, has no name there without being gone: shown with the account id unless reports here prove they are in one.
    const aboutWho = () => (names[about] || namesFailed || reports.length ? person(about) : `<span class="ban-who">${esc(about)}</span>`);
    const head = about
        ? `<div class="ur-about"><span>Reports about ${aboutWho()}</span><button type="button" class="btn btn-sm btn-outline" onclick="loadUserReports(null,{target:null})"><i class="fa-solid fa-xmark"></i> Show everyone</button></div>`
        : '';
    const note = namesFailed ? '<p class="muted">Names did not load, so accounts show their id.</p>' : '';
    if (!reports.length) {
        c.innerHTML = `${head}${note}<p class="muted">${wanted === 'open' ? 'Nothing is waiting. A report appears here as soon as someone uses "Report" on a person card or reports a problem with a site.' : 'None here.'}</p>`;
        return;
    }
    c.innerHTML = `${head}${note}<ul class="ban-list">${reports.map((r) => `
        <li class="ban-card">
            <div class="ban-top">${reported(r)}<span class="ban-len">${esc(USER_REPORT_REASONS[r.reason] || r.reason)}</span></div>
            <p class="ban-reason">${r.detail ? esc(r.detail) : '<span class="muted">No words added.</span>'}</p>
            ${siteFacts(r)}
            <div class="ban-meta muted">Reported ${esc(timeAgo(r.created_at))} by ${person(r.reporter)}</div>
            ${!about && USER_REPORT_SUBJECT.test(String(r.target || '')) ? `<div class="flag-act"><button type="button" class="btn btn-sm btn-outline" onclick="loadUserReports(null,{target:'${r.target}'})"><i class="fa-solid fa-magnifying-glass"></i> All about this person</button></div>` : ''}
        </li>`).join('')}</ul>`;
    if (window.OVUser && typeof window.OVUser.bind === 'function') { try { window.OVUser.bind(c); } catch (e) { /* the card is optional */ } }
}

// ═══════════════════════════════════════════════════════════════
// Public chat archive removal requests (Live GET/POST /api/mod/archive-removal-requests through the streamer-mod proxy)
// A guest or relayed name cannot sign in to opt out, so every archived message carries "Request removal". Staff open
// the message, then remove it from the public archive only (native chat history stays) or decline with a note.
// ═══════════════════════════════════════════════════════════════
const ARCHIVE_REQ_FILTERS = [['open', 'Open'], ['removed', 'Removed'], ['declined', 'Declined']];
const ARCHIVE_REQ_REASONS = { mine: 'It is mine', about_me: 'It is about me', private: 'Contains private information', illegal: 'It is illegal' };
let archiveRequestStatus = 'open';
let archiveRequestSeq = 0;
let archiveRequestCursor = null;
let archiveRequestNextCursor = null;
let archiveRequestItems = [];

function _archiveReqWhen(value) {
    const s = String(value || '');
    if (!s) return '';
    const iso = /Z$|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s.replace(' ', 'T')}Z`;
    try { return timeAgo(iso); } catch { return s; }
}

function _archiveReqInside(parent, node) {
    return !!(parent && node && typeof parent.contains === 'function' && parent.contains(node));
}

function _archiveReqRenderFilters(bar) {
    if (!bar) return;
    const tabs = typeof bar.querySelectorAll === 'function' ? bar.querySelectorAll('button[role="tab"]') : [];
    if (!tabs || tabs.length !== ARCHIVE_REQ_FILTERS.length) {
        bar.innerHTML = ARCHIVE_REQ_FILTERS.map(([s, label]) => `<button type="button" role="tab" aria-selected="${s === archiveRequestStatus}" class="${s === archiveRequestStatus ? 'active' : ''}" onclick="loadArchiveRemovalRequests('${s}')">${esc(label)}</button>`).join('');
        return;
    }
    tabs.forEach((tab, i) => {
        const s = ARCHIVE_REQ_FILTERS[i][0];
        tab.setAttribute('aria-selected', String(s === archiveRequestStatus));
        tab.setAttribute('class', s === archiveRequestStatus ? 'active' : '');
    });
}

function _archiveReqFocusSnapshot(c) {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (!c || !active || active === (typeof document !== 'undefined' ? document.body : null) || !_archiveReqInside(c, active)) return null;
    const attr = (name) => (active.getAttribute ? active.getAttribute(name) : null);
    return { id: active.id || null, action: attr('data-archive-action'), requestId: attr('data-archive-id') };
}

function _archiveReqRestoreFocus(snapshot, c, bar) {
    if (!snapshot) return;
    const docEl = typeof document !== 'undefined' ? document.activeElement : null;
    const body = typeof document !== 'undefined' ? document.body : null;
    // Focus moved somewhere else while the refresh ran: never pull it back to the queue.
    if (docEl && docEl !== body && docEl.isConnected !== false) return;
    const q = (parent, sel) => (parent && typeof parent.querySelector === 'function' ? parent.querySelector(sel) : null);
    let target = snapshot.id && typeof document.getElementById === 'function' ? document.getElementById(snapshot.id) : null;
    if (!target && snapshot.action && snapshot.requestId) {
        target = q(c, `[data-archive-action="${snapshot.action}"][data-archive-id="${snapshot.requestId}"]`);
    }
    if (!target) target = q(c, 'input[data-archive-note], button[data-archive-action]');
    if (!target) target = q(c, 'a[href], button, input');
    if (!target) target = q(bar, 'button[role="tab"][aria-selected="true"]');
    if (target && typeof target.focus === 'function') {
        try { target.focus({ preventScroll: true }); } catch { try { target.focus(); } catch { /* old node */ } }
    }
}

async function loadArchiveRemovalRequests(status, options = {}) {
    const nextStatus = typeof status === 'string' && status ? status : archiveRequestStatus;
    const sameQueue = nextStatus === archiveRequestStatus;
    const hasCursor = Object.prototype.hasOwnProperty.call(options, 'cursor');
    // A cursor comes only from Show more; every other load (filter change, decision or 409 refresh) reads the
    // first page of the current status scope again instead of carrying a previous page's cursor.
    archiveRequestCursor = hasCursor ? options.cursor : null;
    archiveRequestStatus = nextStatus;
    const seq = ++archiveRequestSeq;
    const wanted = archiveRequestStatus;
    const cursor = archiveRequestCursor;
    const appending = sameQueue && hasCursor && !!cursor;
    const c = document.getElementById('archive-requests-content');
    const bar = document.getElementById('archive-requests-filter');
    if (!c) return;
    _archiveReqRenderFilters(bar);
    const focus = _archiveReqFocusSnapshot(c);
    if (!appending && !focus) c.innerHTML = '<div class="loading">Loading...</div>';
    try {
        const q = `status=${encodeURIComponent(wanted)}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const data = await api(`/api/admin/streamer-mod/archive-removal-requests?${q}`);
        if (seq !== archiveRequestSeq) return;
        const page = data && Array.isArray(data.requests) ? data.requests : [];
        const current = appending ? archiveRequestItems : [];
        const seen = new Set(current.map((r) => String(r && r.id)));
        const requests = appending ? current.concat(page.filter((r) => !seen.has(String(r && r.id)))) : page;
        archiveRequestItems = requests;
        archiveRequestNextCursor = data && typeof data.next_cursor === 'string' && data.next_cursor ? data.next_cursor : null;
        _archiveReqRenderFilters(bar);
        if (!requests.length) {
            c.innerHTML = `<p class="muted">${wanted === 'open' ? 'Nothing is waiting. A request appears here as soon as someone uses "Request removal" on an archived message.' : 'None here.'}</p>`;
            _archiveReqRestoreFocus(focus, c, bar);
            return;
        }
        const settled = (r) => (r.status === 'open' ? '' : ` · ${r.status === 'removed' ? 'Removed from the archive' : 'Declined'}${r.decided_by ? ` by ${esc(r.decided_by)}` : ''}${r.decided_at ? ` ${esc(_archiveReqWhen(r.decided_at))}` : ''}`);
        c.innerHTML = `<ul class="ban-list">${requests.map((r) => {
            const id = Number(r.id);
            const ref = String(r.ref || '');
            const href = `https://openvibe.chat/logs/m/${encodeURIComponent(ref)}`;
            const note = r.note ? `“${esc(r.note)}”` : '<span class="muted">No note.</span>';
            const decisionNote = r.decision_note ? `<p class="archive-req-note">Staff note: ${esc(r.decision_note)}</p>` : '';
            const who = r.requester_subject ? `signed-in requester ${esc(r.requester_subject)}` : 'guest or relayed name';
            const acts = r.status === 'open'
                ? `<input class="form-input" id="archive-decision-note-${id}" data-archive-note="${id}" type="text" maxlength="500" placeholder="Decision note (optional)" aria-label="Decision note for request ${id}">
                   <button type="button" class="btn btn-sm btn-primary" data-archive-action="remove" data-archive-id="${id}" onclick="decideArchiveRemoval(${id},'remove')"><i class="fa-solid fa-check"></i> Remove from archive</button>
                   <button type="button" class="btn btn-sm btn-outline" data-archive-action="decline" data-archive-id="${id}" onclick="decideArchiveRemoval(${id},'decline')"><i class="fa-solid fa-xmark"></i> Decline</button>`
                : '';
            return `
            <li class="ban-card">
                <div class="ban-top"><a class="ban-who" href="${esc(href)}" target="_blank" rel="noopener">${esc(ref)}</a><span class="ban-len">${esc(ARCHIVE_REQ_REASONS[r.reason] || r.reason || 'Removal request')}</span></div>
                <p class="archive-req-note">${note}</p>${decisionNote}
                <div class="ban-meta muted">Requested ${esc(_archiveReqWhen(r.created_at))} · ${who}${r.source ? ` · ${esc(r.source)}` : ''}${settled(r)}</div>
                <div class="flag-act">${acts}</div>
            </li>`;
        }).join('')}</ul>${archiveRequestNextCursor ? `<div class="flag-act"><button type="button" class="btn btn-sm" data-archive-more onclick="loadMoreArchiveRemovalRequests()"><i class="fa-solid fa-chevron-right"></i> Show more</button></div>` : ''}`;
        _archiveReqRestoreFocus(focus, c, bar);
    } catch (e) {
        if (seq !== archiveRequestSeq) return;
        if (appending && archiveRequestItems.length) {
            // Keep the page already shown and its retry cursor/button: a failed next page must not erase it.
            archiveRequestNextCursor = archiveRequestNextCursor || cursor;
        } else {
            c.innerHTML = `<p class="muted">${e && e.status === 403 ? 'Moderators and admins only.' : 'Live did not answer: ' + esc(e.message || 'error')}</p>`;
        }
        _archiveReqRestoreFocus(focus, c, bar);
    }
}

async function loadMoreArchiveRemovalRequests() {
    if (!archiveRequestNextCursor) return;
    await loadArchiveRemovalRequests(archiveRequestStatus, { cursor: archiveRequestNextCursor });
}

async function decideArchiveRemoval(id, decision) {
    const input = document.getElementById(`archive-decision-note-${Number(id)}`);
    const note = input && typeof input.value === 'string' ? input.value.trim() : '';
    try {
        await api(`/api/admin/streamer-mod/archive-removal-requests/${Number(id)}`, { method: 'POST', body: { decision, ...(note ? { note } : {}) } });
        toast(decision === 'remove' ? 'Removed from the public archive' : 'Request declined', 'success');
        await loadArchiveRemovalRequests();
    } catch (e) {
        toast(e.message || 'Could not decide the request', 'error');
        if (e && e.status === 409) await loadArchiveRemovalRequests();
    }
}
