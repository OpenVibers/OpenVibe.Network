/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — admin panel (/admin): the users tab.
   Split out of admin.html. Classic scripts, global scope: they rely on
   admin/core.js's helpers (api, esc, toast, API, token) and on the
   tabLoaders map in admin/boot.js (loaded last). No ES modules.
   ═══════════════════════════════════════════════════════════════ */
// ═══════════════════════════════════════════════════════════════
// Users (from the openvibe.network central user DB)
// ═══════════════════════════════════════════════════════════════
let usersOffset = 0;
async function loadUsers() {
    // 12-19: /admin#users?search=<name> (the person card's "In admin" for staff) opens the tab searched for that person, once.
    const fromHash = /^#\/?users\?(?:.*&)?search=([^&]+)/.exec(location.hash || '');
    const box = document.getElementById('user-search');
    if (fromHash && box && box.dataset.fromHash !== fromHash[1]) { box.dataset.fromHash = fromHash[1]; try { box.value = decodeURIComponent(fromHash[1]).slice(0, 64); } catch { /* a malformed name searches nothing */ } usersOffset = 0; }
    const c = document.getElementById('users-content');
    const pager = document.getElementById('users-pager');
    const search = document.getElementById('user-search')?.value.trim() || '';
    c.innerHTML = '<div class="loading">Loading...</div>';

    try {
        const params = new URLSearchParams({ limit: '50', offset: String(usersOffset) });
        if (search) params.set('search', search);
        const data = await api(`/api/admin/users?${params}`);
        const users = data.users || [];
        const total = data.total || 0;

        if (!users.length) { c.innerHTML = '<p class="muted">No accounts match. Clear the search or try a different username or email.</p>'; pager.innerHTML = ''; return; }

        c.innerHTML = `
            <table class="admin-table">
                <thead><tr>
                    <th>Username</th><th>Capitalization</th><th>Email</th><th>Role</th><th>Created</th><th>Last Seen</th><th>Actions</th>
                </tr></thead>
                <tbody>${users.map(u => `
                    <tr>
                        <td data-label="Username"><strong data-ov-handle data-ov-user="${esc(u.username)}">${esc(u.username)}</strong></td>
                        <td data-label="Capitalization"${u.username ? ` data-ov-user="${esc(u.username)}"` : ''}>${esc(usernameInput.label(u))}</td>
                        <td data-label="Email" style="font-size:11px">${esc(u.email || '-')}</td>
                        <td data-label="Access role"><span class="badge badge-${u.role}">${esc({user:'Member access',streamer:'Streamer access',global_mod:'Network moderator access',admin:'Administrator access'}[u.role] || adminWords(u.role))}</span>${u.is_test ? '<span class="badge badge-test" title="A test account: it is hidden from public lists and never reaches a public feed">Test account</span>' : ''}</td>
                        <td data-label="Created" style="font-size:11px">${u.created_at ? new Date(u.created_at).toLocaleDateString() : '-'}</td>
                        <td data-label="Last seen" style="font-size:11px">${u.last_seen ? timeAgo(u.last_seen) : 'Never'}</td>
                        <td data-label="Account actions" style="display:flex;gap:4px;align-items:center">
                            <select aria-label="Account role; changes immediately, select the old role to undo" onchange="changeUserRole('${u.id}',this.value)" style="padding:4px 6px;background:var(--bg-input);color:var(--text);border:1px solid var(--border);border-radius:4px;font-size:11px">
                                ${['user','streamer','global_mod','admin'].map(r =>
                                    `<option value="${r}" ${r===u.role?'selected':''}>${{user:'Member — standard account',streamer:'Streamer — broadcast access',global_mod:'Global moderator — moderate across channels',admin:'Administrator — manage the network'}[r]}</option>`
                                ).join('')}
                            </select>
                            ${u.is_banned ? (currentUser?.is_owner
                                ? `<button class="btn btn-sm btn-success" title="Restore access; ban again to restrict it" aria-label="Unban account" onclick="toggleBan('${u.id}','${esc(u.username)}',false)"><i class="fa-solid fa-user-check" aria-hidden="true"></i> Restore access</button>`
                                : '<span class="badge badge-danger" title="Only the owner can lift a network-wide ban">Banned</span>') :
                                (u.role === 'admin' && !currentUser?.is_owner) ? '' :
                                `<button class="btn btn-sm btn-danger" title="Block access; use Unban to restore it" aria-label="Ban account" onclick="toggleBan('${u.id}','${esc(u.username)}',true)"><i class="fa-solid fa-ban" aria-hidden="true"></i> Ban account</button>`
                            }
                            <details class="admin-more">
                                <summary class="btn btn-sm btn-outline" aria-label="More for ${esc(u.username)}" title="Rename, sign out everywhere${currentUser?.is_owner ? ', email' : ''}"><i class="fa-solid fa-ellipsis" aria-hidden="true"></i> More</summary>
                                <div class="admin-more-pop" role="menu">
                                    <button type="button" role="menuitem" title="Inspect, rename or protect a username" aria-haspopup="dialog" onclick="renameUser('${u.id}','${esc(u.username)}')"><i class="fa-solid fa-signature" aria-hidden="true"></i> Manage username</button>
                                    <button type="button" role="menuitem" onclick="signOutUser('${u.id}','${esc(u.username)}')"><i class="fa-solid fa-right-from-bracket" aria-hidden="true"></i> Sign out on every device</button>
                                    ${currentUser?.is_owner ? `
                                        <button type="button" role="menuitem" onclick="editUserEmail('${u.id}','${esc(u.username)}','${esc(u.email || '')}')"><i class="fa-solid fa-envelope" aria-hidden="true"></i> Edit email</button>
                                        <button type="button" role="menuitem" ${u.email ? '' : 'disabled title="No email address on file"'} onclick="sendUserReset('${u.id}','${esc(u.username)}')"><i class="fa-solid fa-key" aria-hidden="true"></i> Send reset email</button>
                                    ` : ''}
                                </div>
                            </details>
                        </td>
                    </tr>
                `).join('')}</tbody>
            </table>`;
        adminTableCards(c);

        const pages = Math.ceil(total / 50);
        const curPage = Math.floor(usersOffset / 50) + 1;
        pager.innerHTML = pages > 1 ? `
            <button class="btn btn-sm btn-outline" aria-label="Previous page" ${usersOffset <= 0 ? 'disabled' : ''} onclick="usersOffset=Math.max(0,usersOffset-50);loadUsers()"><i class="fa-solid fa-chevron-left"></i></button>
            <span class="muted">Page ${curPage} / ${pages} (${total} total)</span>
            <button class="btn btn-sm btn-outline" aria-label="Next page" ${curPage >= pages ? 'disabled' : ''} onclick="usersOffset+=50;loadUsers()"><i class="fa-solid fa-chevron-right"></i></button>
        ` : `<span class="muted">${total} account${total === 1 ? '' : 's'}</span>`;
    } catch (e) { c.innerHTML = `<p class="muted">Error: ${esc(e.message)}</p>`; pager.innerHTML = ''; }
}

async function changeUserRole(userId, role) {
    try {
        await api(`/api/admin/users/${userId}/role`, { method: 'PUT', body: { role } });
        toast(`Role updated to ${adminWords(role)}`, 'success');
    } catch (e) { toast(e.message, 'error'); loadUsers(); }
}

// ── Owner-only account recovery ──────────────────────────────────────────────
// The server enforces owner-only on both of these (requireOwner); hiding the buttons
// for non-owners is purely so admins are not shown controls they cannot use.
async function editUserEmail(userId, username, current) {
    const next = prompt(`Email address for @${username}\n\nLeave blank to remove it, which prevents email recovery. Enter the previous address again to undo.`, current || '');
    if (next === null) return;                       // cancelled
    const email = next.trim();
    if (email === (current || '').trim()) return;    // unchanged
    try {
        const r = await api(`/api/admin/users/${userId}/email`, { method: 'PUT', body: { email } });
        toast(r.email ? `Email for @${username} set to ${r.email}` : `Email removed from @${username}`, 'success');
        loadUsers();
    } catch (e) { toast(e.message, 'error'); }
}

async function sendUserReset(userId, username) {
    // The link is emailed to the account holder and never shown here — that is what keeps
    // this a recovery tool rather than a way to take over an account.
    if (!confirm(`Send a password reset link to @${username}?\n\nIt goes to their email address on file and expires in 1 hour. Any previous reset link for this account stops working.`)) return;
    try {
        const r = await api(`/api/admin/users/${userId}/send-reset`, { method: 'POST' });
        toast(`Reset link sent to ${r.sentTo} (expires in ${r.expiresMinutes} min)`, 'success');
    } catch (e) { toast(e.message, 'error'); }
}

// Use a fresh dialog per target. No history, reason, or idempotency keys survive dismissal.
function renameUser(userId, username) {
    const dialog = document.getElementById('username-tools').content.firstElementChild.cloneNode(true);
    const el = id => dialog.querySelector('#staff-' + id);
    const endpoint = '/api/admin/users/' + encodeURIComponent(userId) + '/username';
    const reason = el('reason'), held = el('held'), level = el('level'), suppress = el('suppress');
    let state, rows, pending, busy = false, changed = false;
    const date = at => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
    const describe = row => '@' + row.username + (row.active ? ' (active)' : row.expires_at ? ' until ' + date(row.expires_at) : ' (no expiry)');
    el('username-title').textContent = 'Manage @' + username;
    function result(text) {
        el('result').textContent = text;
        el('result').focus();
    }
    function selectName() {
        const row = rows[held.selectedIndex];
        level.value = row.protection;
        suppress.checked = !!row.suppress_redirect;
        el('release').hidden = !!row.active;
    }
    function show(next, older) {
        if (!next.subject_id || !next.policy || !Array.isArray(next.history) || !Number.isSafeInteger(next.identity_version)
            || (state && state.subject_id !== next.subject_id)) throw new Error('Missing or mismatched identity');
        state = next;
        el('username-title').textContent = 'Manage @' + state.display_name;
        el('account').textContent = 'Account ' + state.subject_id + (state.can_change ? ' · Eligible to rename now.'
            : state.next_change_at ? ' · Next standard change: ' + date(state.next_change_at) : ' · Self-service unavailable.');
        el('name').value = state.display_name;
        el('syntax').textContent = usernameInput.hint(state.policy);
        rows = [{ username: state.username, protection: state.active_protection, suppress_redirect: state.active_suppress_redirect, active: true },
            ...state.reservations];
        held.replaceChildren(...rows.map(row => new Option(describe(row), row.username)));
        selectName();
        const list = el('history');
        list.replaceChildren();
        for (const row of state.history) {
            const li = document.createElement('li');
            li.textContent = date(row.changed_at) + ' · ' + row.change_type + ': @' + row.old_username + ' → @' + row.new_username;
            list.append(li);
        }
        if (!list.childElementCount) list.textContent = older ? 'No earlier changes.' : 'No username changes.';
        el('before').hidden = state.history.length < 100;
        el('details').hidden = false;
        el('inspect').querySelector('span').textContent = 'Refresh account';
    }
    async function run(action) {
        if (busy || !dialog.open) return;
        const why = reason.value.trim();
        if (why.length < 5 || why.length > 500) {
            result('Enter an audit reason of 5 to 500 characters.');
            return reason.focus();
        }
        let suffix = '/inspect', method = 'POST', body = { reason: why };
        const write = !['inspect', 'before'].includes(action);
        if (action !== 'inspect' && !state) return;
        if (action === 'before') body.before = state.history.at(-1)?.id;
        if (write) {
            body.identity_version = state.identity_version;
            let question;
            if (action === 'rename') {
                const name = el('name').value;
                const invalid = usernameInput.problem(name, state.policy, state.username);
                if (invalid || name === state.display_name) return result(invalid || 'Choose a different username or capitalization.');
                body.username = name;
                suffix = '';
                method = 'PUT';
                question = name.toLowerCase() === state.username ? 'Change only the capitalization to @' + name + '?'
                    : 'Force @' + state.display_name + ' to @' + name + ' across OpenVibe? This overrides the cooldown, reserves the old name and starts a new '
                      + state.policy.cooldown_days + '-day cooldown without self-service recovery.';
            } else {
                const row = rows[held.selectedIndex];
                if (!row || (action === 'release' && row.active)) return;
                suffix = '/protection';
                Object.assign(body, { username: row.username, protection: level.value, suppress_redirect: suppress.checked, release: action === 'release' });
                question = body.release ? 'Release @' + row.username + ' now? The redirect stops and another account may be able to claim it.'
                    : 'Apply “' + level.selectedOptions[0].textContent + '” to @' + row.username + ' with redirects '
                      + (suppress.checked ? 'off' : 'on') + ' when reserved?' + (row.active ? '' : ' This recalculates the reservation from now.');
            }
            if (!confirm(question + '\n\nAccount: ' + state.subject_id + '\nReason: ' + why)) return;
            const request = suffix + JSON.stringify(body);
            if (pending?.request !== request) pending = { request, key: crypto.randomUUID() };
            body.idempotency_key = pending.key;
        }
        busy = true;
        el('reauth').hidden = true;
        dialog.querySelectorAll('input,select,button').forEach(node => { node.disabled = true; });
        result(write ? 'Saving…' : 'Checking access…');
        try {
            const next = await api(endpoint + suffix, { method, body });
            if (write) { pending = null; changed = true; }
            show(next, action === 'before');
            result(write ? 'Saved. The account details below are up to date.'
                : action === 'before' ? 'Showing older changes. Refresh for the latest.' : 'Verified. Review this account before making changes.');
        } catch (err) {
            el('details').hidden = true;
            state = null;
            el('history').replaceChildren();
            if (err.status === 401) {
                result('Sign in again, then reopen this account to continue.');
                el('reauth').hidden = false;
            } else if (err.status === 403) result('You do not have access to manage this account.');
            else if (err.status === 409) result('The account or username is no longer available as shown. Refresh to check.');
            else if (err.status === 400) result(err.message || 'Check the details and try again.');
            else result(write ? 'Could not confirm the result. Refresh before trying again.' : 'Could not inspect this account. Try again.');
        } finally {
            busy = false;
            dialog.querySelectorAll('input,select,button').forEach(node => { node.disabled = false; });
        }
    }
    el('close').onclick = () => dialog.close();
    held.onchange = selectName;
    for (const action of ['inspect', 'before', 'rename', 'protect', 'release']) el(action).onclick = () => run(action);
    dialog.oncancel = ev => { if (busy) ev.preventDefault(); };
    dialog.onclose = () => { dialog.remove(); if (changed) loadUsers(); };
    document.body.append(dialog);
    dialog.showModal();
}

async function signOutUser(userId, username) {
    if (!confirm(`Sign ${username} out on every device and every OpenVibe site? Existing sessions stop working; they must sign in again to restore access.`)) return;
    try {
        await api(`/api/admin/users/${userId}/sign-out`, { method: 'POST' });
        toast(`${username} signed out everywhere`, 'success');
    } catch (e) { toast(e.message, 'error'); }
}

// The users table's More menu (12-13, Codex's note #723: six buttons took 853 px of a 1,159 px table and the account's
// own columns wrapped their headings a letter at a time). One open at a time; a press elsewhere or an action closes it.
document.addEventListener('click', (e) => {
    document.querySelectorAll('details.admin-more[open]').forEach((d) => {
        if (!d.contains(e.target) || e.target.closest('.admin-more-pop button')) d.removeAttribute('open');
    });
});

async function toggleBan(userId, username, ban) {
    if (ban) {
        const reason = prompt(`Ban ${username}? This blocks account access. Use Unban to restore access. Enter the reason:`);
        if (reason === null) return;
        try {
            await api(`/api/admin/users/${userId}/ban`, { method: 'PUT', body: { banned: true, reason } });
            toast(`${username} banned`, 'success');
            loadUsers();
        } catch (e) { toast(e.message, 'error'); }
    } else {
        try {
            await api(`/api/admin/users/${userId}/ban`, { method: 'PUT', body: { banned: false } });
            toast(`${username} unbanned`, 'success');
            loadUsers();
        } catch (e) { toast(e.message, 'error'); }
    }
}
