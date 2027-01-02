/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): email status, notifications, linked accounts, history, sessions, blocks, anonymous identities and password.
   Split out of my.html. Classic scripts, global scope: they rely on
   my/core.js's helpers (apiFetch, getAuthToken, showSection, API) and on
   my/boot.js (loaded last), which starts the page. No ES modules.
   ═══════════════════════════════════════════════════════════════ */
// ── Email verification status (gates opt-in email like go-live alerts) ──
// A dead address (the provider refused it, or it bounced): the owner is told first on the page, with both ways out.
function paintDeadAddress(st) {
    const box = document.getElementById('mail-dead');
    if (!box) return;
    box.hidden = !(st && st.email && st.bounced);
    const why = document.getElementById('mail-dead-why');
    if (why) { why.textContent = st && st.bounce_reason ? `What the mail service said: ${st.bounce_reason}` : ''; why.hidden = !why.textContent; }
}
function changeDeadAddress() {
    showSection('emails');   // the main address's one place (Account › Email addresses)
    const field = document.getElementById('pf-email');
    if (field) { field.scrollIntoView({ block: 'center' }); field.focus(); field.select(); }
}
async function removeDeadAddress(btn) {
    const said = document.getElementById('mail-dead-said');
    if (typeof myPageAccount === 'undefined' || !myPageAccount) { if (said) said.textContent = 'Your account is still loading. Try again in a moment.'; return; }
    btn.disabled = true;
    try {
        const data = await apiFetch('/api/auth/profile', { method: 'PUT', token: myPageAccount.token, body: JSON.stringify({ expect_user_id: myPageAccount.userId, email: '' }) });
        if (typeof mergeProfileResponse === 'function') mergeProfileResponse(data.user);
        const field = document.getElementById('pf-email');
        if (field) field.value = '';
        document.getElementById('mail-dead').hidden = true;
        toast('The address is out of your account. You can add one any time in Account, Email addresses.', 'success');
        loadEmailStatus();
    } catch (e) {
        if (e.code === 'auth.sign_in_again' && window.OpenVibeReauth) return window.OpenVibeReauth.go('/my#emails');
        if (said) said.textContent = e.message || 'That did not work. Try again.';
    } finally { btn.disabled = false; }
}
document.getElementById('mail-dead-change')?.addEventListener('click', changeDeadAddress);
document.getElementById('mail-dead-remove')?.addEventListener('click', (e) => removeDeadAddress(e.currentTarget));

async function loadEmailStatus() {
    if (isAnonSession()) return;
    const card = document.getElementById('notif-verify-card'), body = document.getElementById('notif-verify-body');
    try {
        const st = await apiFetch('/api/auth/email/status');
        paintDeadAddress(st);
        if (!card || !body) return;
        card.style.display = '';
        const listed = !st.email && Array.isArray(st.addresses) ? st.addresses : [];
        if (listed.length) {
            // An address on the Email addresses card but no main one (UI note #284): name it and point at the card.
            const a = listed[0];
            body.innerHTML = a.verified
                ? `<p><strong>${esc(a.email)}</strong> is verified, but it is not your main address yet, so go-live emails have nowhere to go. Make it your main address under <a href="#account-emails-card">Email addresses</a>.</p>`
                : `<p><strong>${esc(a.email)}</strong> is on your account but not verified yet, so go-live emails can't go to it. Verify it under <a href="#account-emails-card">Email addresses</a>: we send a link to that address.</p>`;
        } else if (!st.email) {
            body.innerHTML = `<p>No email address on your account, so you can't receive go-live emails. Add one in <a href="#" onclick="showSection('profile');return false">Profile</a> — we'll send a confirmation link.</p>`;
        } else if (st.bounced) {
            body.innerHTML = `<p><span style="color:var(--danger-text, var(--danger,#ef4444))"><i class="fa-solid fa-triangle-exclamation"></i> Mail does not arrive at <strong>${esc(st.email)}</strong>.</span> No email is sent there. Change it or take it out in <a href="#" onclick="changeDeadAddress();return false">Profile</a>.</p>`;
        } else if (st.verified) {
            body.innerHTML = `<p><span style="color:var(--success-text, var(--success,#22c55e))"><i class="fa-solid fa-circle-check"></i> <strong>${esc(st.email)}</strong> is verified.</span> You'll get an email when a streamer you follow goes live (turn this off under Streams, then Email below).</p>`;
        } else {
            body.innerHTML = `<p><i class="fa-solid fa-envelope"></i> <strong>${esc(st.email)}</strong> isn't confirmed yet — go-live and other opt-in emails stay off until it is.</p>
                <button class="btn btn-primary" id="notif-verify-btn" onclick="resendVerification(this)" ${st.can_resend && st.email_enabled ? '' : 'disabled'}><i class="fa-solid fa-paper-plane"></i> ${st.email_enabled ? 'Send verification email' : 'Email delivery not configured'}</button>
                ${!st.can_resend && st.email_enabled ? '<div class="muted" style="font-size:12px;margin-top:6px">A link was sent moments ago — check your inbox and spam folder.</div>' : ''}`;
        }
    } catch (e) { if (card) card.style.display = 'none'; }
}
async function resendVerification(btn) {
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="ov-mark" data-state="busy" data-size="16" data-tone="ink" aria-hidden="true"></span> Sending…'; }
    try { const r = await apiFetch('/api/auth/email/send-verification', { method: 'POST' }); toast(r.message || 'Sent', 'success'); }
    catch (e) { toast(e.message, 'error'); }
    loadEmailStatus();
}
async function handleVerifyEmailToken() {
    const token = new URLSearchParams(window.location.search).get('token');
    if (!token) return;
    history.replaceState(null, '', '/notifications');
    try {
        const r = await fetchWithTimeout(API + '/api/auth/email/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
        const data = await r.json().catch(() => ({}));
        if (r.ok) toast(`${data.email || 'Your email'} is verified — go-live alerts will reach your inbox.`, 'success');
        else toast(data.error || 'Verification failed', 'error');
    } catch { toast('Verification failed — try again from your account page.', 'error'); }
    loadEmailStatus();
}
let _inboxRendered = false;
function renderNotifInbox() {
    if (_inboxRendered || isAnonSession() || !window.OpenVibeNotifications) return;
    const el = document.getElementById('notif-inbox'); if (!el) return;
    _inboxRendered = true;
    OpenVibeNotifications.renderInbox(el, { tab: 'all' });
}

// Notification preferences
// The account these settings belong to: the one the page's header shows (myPageAccount, set by loadUser). Every read
// and save here goes with the token of that account, taken when the read starts or the choice is made, never the one
// active when a queued save leaves: another tab switching from A to B must not put A's choice on B, nor show B's
// settings (or B's read-back) under A's name. Once another tab switched, the card asks for a reload instead.
const NOTIF_SWITCHED = 'You switched accounts in another tab. Reload this page to manage these settings.';
function notifAccountToken() {
    const owner = typeof myPageAccount !== 'undefined' ? myPageAccount : null;
    const token = getAuthToken();
    if (!owner || !token) return null;
    const active = localStorage.getItem('openvibe_active_account');
    if (String(active ?? '') !== String(owner.active ?? '')) return null;
    return active != null || token === owner.token ? token : null;   // no account list: only the very same token
}
// A save is done only when the server says so: an answer without ok (a proxy's page, which apiFetch hands back as {})
// is no save.
function savedOk(answer) {
    if (!answer || answer.ok !== true) throw new Error('Unexpected answer');
    return answer;
}

const CATEGORIES = ['social','chat','game','stream','economy','achievement','moderation','system','service','admin'];

// What one channel of a stored row means: push NULL (no explicit choice) is on; email NULL is on for go-live
// (stream) alerts and for a category with a digest (picking the digest is the opt-in, so the digest is mailed:
// the switch shows on, and turning it off stops the digest); the rest are 0/1 (numbers or numeric strings, as the
// database hands them back).
function prefOn(p, cat, field) {
    const v = p ? p[field] : undefined;
    if (field === 'push') return v === null || v === undefined || !!Number(v);
    if (field === 'email') return (v === null || v === undefined) ? (cat === 'stream' || ['hourly', 'daily', 'weekly'].includes(p && p.digest)) : !!Number(v);
    return v === undefined ? true : !!Number(v);
}

// Per switch (category:field): its saves still on their way (pending), the value last tapped (want), the value
// the server is known to hold (saved, when known), and when its last save settled (settledAt, on _prefEpoch).
const _prefSaves = new Map();
let _prefEpoch = 0;      // goes up each time a save settles
let _prefRender = 0;     // the newest render asked for; an older read never paints over a newer one

async function loadNotifPrefs() {
    if (isAnonSession()) return;
    const render = ++_prefRender;
    const epoch = _prefEpoch;
    const token = notifAccountToken();
    if (!token) {
        const grid = document.getElementById('notif-prefs');
        if (!grid) return;
        grid.querySelectorAll('.notif-load').forEach(r => r.remove());
        grid.insertAdjacentHTML('beforeend', '<div class="pref-row notif-load" style="grid-column:1/-1"></div>');
        grid.querySelector('.notif-load').textContent = NOTIF_SWITCHED;
        return;
    }
    try {
        const data = await apiFetch('/api/notifications/preferences', { token });
        if (render !== _prefRender) return;
        const prefsMap = {};
        for (const p of data.preferences) prefsMap[p.category] = p;
        const grid = document.getElementById('notif-prefs');
        // Clear existing rows
        grid.querySelectorAll('.pref-row').forEach(r => r.remove());
        for (const cat of CATEGORIES) {
            const p = prefsMap[cat] || { enabled: 1, sound: 1, toasts: 1, email: null, push: null };
            const label = { social: 'Social', chat: 'Chat', game: 'Game', stream: 'Streams (go-live)', economy: 'Economy', achievement: 'Achievements', moderation: 'Moderation', system: 'System', service: 'Services', admin: 'Announcements' }[cat] || cat;
            const digest = ['hourly', 'daily', 'weekly'].includes(p.digest) ? p.digest : 'off';
            const opt = (v, l) => `<option value="${v}"${digest === v ? ' selected' : ''}>${l}</option>`;
            // What a switch shows: the server's answer, unless this page knows better. A save still on its way shows
            // the tap, marked as not confirmed yet; a save that settled after this read began shows what it
            // confirmed (or stays marked unconfirmed); otherwise this read is the newest word and becomes the value
            // a later failed save falls back to.
            const shown = (field) => {
                const server = prefOn(p, cat, field);
                const e = _prefSaves.get(cat + ':' + field);
                if (!e) return { on: server, state: '' };
                if (e.pending > 0) return { on: e.want, state: 'pending' };
                if (e.settledAt > epoch) return e.known ? { on: e.saved, state: '' } : { on: e.want, state: 'unknown' };
                e.saved = server; e.known = true;
                return { on: server, state: '' };
            };
            // Each switch says what it is and whether it is on (role switch + aria-checked), not only by colour.
            const sw = (field, name, col = '') => {
                const s = shown(field);
                return `<button type="button" role="switch" aria-checked="${s.on ? 'true' : 'false'}" aria-label="${label}: ${name}" class="toggle pref-row${col} ${s.on ? 'on' : 'off'}" data-cat="${cat}" data-field="${field}"${s.state ? ` data-state="${s.state}" aria-busy="${s.state === 'pending' ? 'true' : 'false'}" title="${PREF_STATE_TEXT[s.state]}"` : ''} onclick="togglePref(this)"></button>`;
            };
            const html = `
                <div class="cat pref-row" title="${cat}">${label}</div>
                ${sw('enabled', 'enabled')}
                ${sw('sound', 'sound')}
                ${sw('push', 'push', ' col-push')}
                ${sw('toasts', 'toast', ' col-toast')}
                ${sw('email', 'email', ' col-email')}
                <label class="digest-cell pref-row col-digest"><span class="digest-word">Emails</span><select class="digest" data-cat="${cat}" data-was="${digest}" aria-label="${label}: how emails come" onchange="setDigest(this)">${opt('off', 'Each one')}${opt('hourly', 'Hourly')}${opt('daily', 'Daily')}${opt('weekly', 'Weekly')}</select></label>
            `;
            grid.insertAdjacentHTML('beforeend', html);
        }
        fillDigestZone(data.preferences, token);
    } catch (err) {
        console.error('Failed to load notif prefs:', err);
        // A failed read says so and offers Try again: column names over no rows looked like a page with no settings.
        if (render !== _prefRender) return;
        const grid = document.getElementById('notif-prefs');
        if (!grid) return;
        grid.querySelectorAll('.notif-load').forEach(r => r.remove());
        grid.insertAdjacentHTML('beforeend', '<div class="pref-row notif-load" style="grid-column:1/-1"></div>');
        showLoadFailed(grid.querySelector('.notif-load'), 'your notification settings', err, () => loadNotifPrefs());
    }
}

// A daily or weekly digest chosen before its zone was kept (or on a device that sent none) comes at 08:00 UTC. Send
// this device's zone once per page, as the page's account; the server fills only digests that still have none, so a
// repeat changes nothing. An answer without ok is no save: the next load tries again.
let _digestZoneSent = false;
function fillDigestZone(prefs, token) {
    if (_digestZoneSent || !token || !(prefs || []).some((p) => (p.digest === 'daily' || p.digest === 'weekly') && !p.digest_tz)) return;
    let tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* no zone: the server keeps UTC */ }
    if (!tz) return;
    _digestZoneSent = true;
    apiFetch('/api/notifications/preferences/digest-zone', { method: 'POST', token, body: JSON.stringify({ tz }) })
        .then(savedOk)
        .catch(() => { _digestZoneSent = false; });   // not saved: the next load tries again
}

// The zone sent with a digest choice (daily and weekly come around 08:00 on this clock, even with no quiet hours saved).
function digestZone(choice) {
    if (choice === 'off') return '';
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; }   // the server keeps UTC
}

// A digest choice that fails is read back: the menu shows what the server holds, and says when that is not the choice.
// Choices of one category are saved one after another (two quick choices cannot reach the server out of order), and
// only the newest choice moves the menu or speaks: an older save's late failure or read-back never undoes it.
const _digestSaves = new Map();   // category -> { chain, seq }
function setDigest(sel) {
    const cat = sel.dataset.cat;
    const chosen = sel.value;
    const token = notifAccountToken();
    if (!token) { sel.value = sel.dataset.was || 'off'; toast(NOTIF_SWITCHED, 'error'); return Promise.resolve(); }
    const entry = _digestSaves.get(cat) || { chain: Promise.resolve(), seq: 0 };
    _digestSaves.set(cat, entry);
    const seq = ++entry.seq;
    const newest = () => seq === entry.seq;
    entry.chain = entry.chain.then(async () => {
        try {
            const body = { category: cat, digest: chosen };
            const tz = digestZone(chosen);
            if (tz) body.tz = tz;
            savedOk(await apiFetch('/api/notifications/preferences', { method: 'PUT', token, body: JSON.stringify(body) }));
            sel.dataset.was = chosen;
            // The digest changes what an Email switch with no choice of its own means: show it as the server reads
            // it now (only for the newest choice; an older save that settles later does not repaint).
            if (newest()) await loadNotifPrefs();
        } catch (err) {
            let held = null;
            try {
                const data = await apiFetch('/api/notifications/preferences', { token });
                if (!data || !Array.isArray(data.preferences)) throw new Error('Unexpected answer');
                const p = data.preferences.find((r) => r.category === cat);
                held = p && ['hourly', 'daily', 'weekly'].includes(p.digest) ? p.digest : 'off';
            } catch (e) { held = null; }
            if (held !== null) sel.dataset.was = held;
            if (!newest()) return;
            if (held === null) { sel.value = sel.dataset.was || 'off'; toast('Not confirmed: reload to see how these emails come.', 'error'); return; }
            sel.value = held;
            if (held !== chosen) toast('Not saved: ' + (err && err.message ? err.message : 'try again'), 'error');
        }
    });
    return entry.chain;
}

// Quiet hours: the person's window in their own time zone (Network keeps it; the bell and email follow it).
async function loadQuietHours() {
    if (isAnonSession()) return;
    const form = document.getElementById('quiet-form');
    if (!form || form.dataset.ready) return;
    // A failed read hides the form until Try again works: showing "Off" with the default hours was not what the
    // person had, and saving that form would have replaced their window.
    // An answer without ok (a captive portal's or a proxy's page, which apiFetch hands back as {}) is no read either.
    const token = notifAccountToken();
    if (!token) {
        form.style.display = 'none';
        let box = document.getElementById('quiet-load');
        if (!box) { box = document.createElement('div'); box.id = 'quiet-load'; form.after(box); }
        box.textContent = NOTIF_SWITCHED;
        return;
    }
    let q = null;
    try {
        q = await apiFetch('/api/notifications/quiet-hours', { token });
        if (!q || q.ok !== true) throw new Error('Unexpected answer');
    } catch (e) {
        form.style.display = 'none';   // not hidden: .quiet-form's display:grid would win over it
        let box = document.getElementById('quiet-load');
        if (!box) { box = document.createElement('div'); box.id = 'quiet-load'; form.after(box); }
        showLoadFailed(box, 'your quiet hours', e, () => loadQuietHours());
        return;
    }
    document.getElementById('quiet-load')?.remove();
    form.style.display = '';
    const tzSel = document.getElementById('quiet-tz');
    const device = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { return 'UTC'; } })();
    let zones = [];
    try { zones = Intl.supportedValuesOf('timeZone'); } catch (e) { zones = [device, 'UTC']; }
    if (!zones.includes('UTC')) zones.unshift('UTC');
    const tz = q && q.enabled ? q.tz : device;
    if (!zones.includes(tz)) zones.unshift(tz);
    tzSel.textContent = '';
    for (const z of zones) { const o = document.createElement('option'); o.value = z; o.textContent = z.replace(/_/g, ' '); if (z === tz) o.selected = true; tzSel.appendChild(o); }
    document.getElementById('quiet-on').checked = !!(q && q.enabled);
    if (q && q.start) document.getElementById('quiet-start').value = q.start;
    if (q && q.end) document.getElementById('quiet-end').value = q.end;
    showQuietStatus(q);
    form.dataset.ready = '1';
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const status = document.getElementById('quiet-status');
        const saveToken = notifAccountToken();
        if (!saveToken) { status.textContent = NOTIF_SWITCHED; return; }
        status.textContent = 'Saving…';
        try {
            const saved = savedOk(await apiFetch('/api/notifications/quiet-hours', { method: 'PUT', token: saveToken, body: JSON.stringify({
                enabled: document.getElementById('quiet-on').checked, start: document.getElementById('quiet-start').value,
                end: document.getElementById('quiet-end').value, tz: tzSel.value }) }));
            showQuietStatus(saved, 'Saved. ');
        } catch (err) { status.textContent = 'Not saved: ' + (err && err.message ? err.message : 'try again'); }
    });
}
function showQuietStatus(q, prefix = '') {
    const status = document.getElementById('quiet-status');
    if (!status) return;
    if (!q || !q.enabled) { status.textContent = prefix + 'Off: notices pop up whenever they arrive.'; return; }
    status.textContent = prefix + (q.in_quiet ? `Quiet now, until ${q.end} (${q.tz.replace(/_/g, ' ')}).` : `Quiet from ${q.start} to ${q.end} (${q.tz.replace(/_/g, ' ')}).`);
}

// One switch's shown state, for the eye (on/off) and for a screen reader (aria-checked), and whether the server has
// confirmed it: 'pending' while its save is on its way, 'unknown' when neither the save's answer nor a read-back
// came, '' once the server's value is known.
const PREF_STATE_TEXT = { pending: 'Saving…', unknown: 'Not confirmed: reload to see what is kept' };
function setPrefSwitch(btn, on, state = '') {
    btn.classList.toggle('on', on);
    btn.classList.toggle('off', !on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    if (state) {
        btn.setAttribute('data-state', state);
        btn.setAttribute('aria-busy', state === 'pending' ? 'true' : 'false');
        btn.setAttribute('title', PREF_STATE_TEXT[state]);
    } else if (btn.removeAttribute) {
        btn.removeAttribute('data-state');
        btn.removeAttribute('aria-busy');
        btn.removeAttribute('title');
    }
}
// The switch on the page now: a fresh render (opening the section again) replaces the buttons, so the one tapped
// may be gone by the time its save settles.
function prefSwitchNow(cat, field, tapped) {
    const grid = document.getElementById('notif-prefs');
    const now = grid && grid.querySelector ? grid.querySelector(`.toggle[data-cat="${cat}"][data-field="${field}"]`) : null;
    return now || tapped;
}
// What the server holds for one channel, read back now; null when it cannot be read.
async function readPrefBack(cat, field, token) {
    try {
        const data = await apiFetch('/api/notifications/preferences', { token });
        if (!data || !Array.isArray(data.preferences)) return null;
        const p = data.preferences.find((r) => r.category === cat);
        return prefOn(p || null, cat, field);
    } catch (err) { return null; }
}
// Saves of one switch go out one after another, each with the value it shows: two quick taps can never reach
// the server out of order and leave it holding the older choice. When a save fails (a refusal, or an answer lost
// on the way back, after which the server may well have kept it), the switch is read back and shows what the
// server holds now: "Not saved" only when the server truly kept the other value, nothing when it kept the tap,
// and "not confirmed" (switch marked) when it cannot be read. Only the newest tap's outcome is shown, on the
// switch that is on the page now.
function togglePref(btn) {
    const cat = btn.dataset.cat;
    const field = btn.dataset.field;
    const key = cat + ':' + field;
    const want = !btn.classList.contains('on');
    const token = notifAccountToken();
    if (!token) { toast(NOTIF_SWITCHED, 'error'); return Promise.resolve(); }
    const entry = _prefSaves.get(key) || { chain: Promise.resolve(), seq: 0, pending: 0, want, saved: !want, known: true, settledAt: 0 };
    const seq = ++entry.seq;
    entry.want = want;
    entry.pending++;
    setPrefSwitch(btn, want, 'pending');
    entry.chain = entry.chain.then(async () => {
        let outcome = 'saved';
        let reason = '';
        try {
            savedOk(await apiFetch('/api/notifications/preferences', { method: 'PUT', token, body: JSON.stringify({ category: cat, [field]: want }) }));
            entry.saved = want; entry.known = true;
        } catch (err) {
            reason = err && err.message ? err.message : 'try again';
            if (seq === entry.seq) {
                const held = await readPrefBack(cat, field, token);
                if (held === null) { entry.known = false; outcome = 'unknown'; }
                else { entry.saved = held; entry.known = true; outcome = held === want ? 'saved' : 'refused'; }
            } else {
                outcome = 'superseded';   // a newer tap is on its way and decides what shows
            }
        }
        entry.pending--;
        entry.settledAt = ++_prefEpoch;
        if (seq !== entry.seq) return;
        const el = prefSwitchNow(cat, field, btn);
        if (outcome === 'unknown') {
            setPrefSwitch(el, want, 'unknown');
            toast('Not confirmed: the answer was lost and your setting could not be read back. Reload to see what is kept.', 'error');
            return;
        }
        setPrefSwitch(el, entry.saved);
        if (outcome === 'refused') toast('Not saved: ' + reason, 'error');
    });
    _prefSaves.set(key, entry);
    return entry.chain;
}

// ── Ways to sign in: the provider apps (plan §AB.20) ──
// GET /api/auth/connect lists the provider apps this Network offers; /:id/status says whether this account has one
// linked and whether it may be removed (can_unlink is false for the last way in). Link starts the provider's own
// page; unlink is one DELETE. The server decides both.
const SIGNIN_ICONS = {
    google: { brand: 'google' }, discord: { brand: 'discord' }, twitch: { brand: 'twitch' }, github: { brand: 'github' },
    apple: { brand: 'apple' }, steam: { brand: 'steam' }, kick: { brand: 'kick' }, x: { brand: 'x' },
    facebook: { brand: 'facebook' }, microsoft: { icon: 'window' }, roblox: { icon: 'gamepad' },
};
function signInGlyph(id, icon) {
    const g = SIGNIN_ICONS[id] || icon || { icon: 'globe' };
    return g.brand ? `<i data-ov-brand="${g.brand}" aria-hidden="true"></i>` : `<i data-ov-icon="${g.icon}" aria-hidden="true"></i>`;
}
async function loadSignInMethods() {
    const el = document.getElementById('sign-in-methods');
    if (!el || isAnonSession()) return;
    try {
        const [listed, statuses] = await Promise.all([
            apiFetch('/api/auth/connect'),
            // null: the person's link state could not be read. It stays unknown: never drawn as "not linked".
            apiFetch('/api/auth/connect/apps/status').catch(() => null),
        ]);
        const known = !!(statuses && statuses.apps);
        const apps = known ? statuses.apps : {};
        const ways = known && statuses.ways_in ? statuses.ways_in : {};
        // The offered apps, then any the person has linked that are not offered today (switched off at the provider or
        // by the owner): still theirs, shown as not working, so they know it is not a way in right now.
        const providers = (listed.providers || []).slice();
        // The places only linked (Connected accounts, below) come from the status too: offered once their keys are set.
        for (const [id, st] of Object.entries(apps)) {
            if (st && (st.linked || st.signin === false) && !providers.some((p) => p.id === id)) providers.push({ id, name: st.name || id });
        }
        drawConnectedAccounts(providers.filter((p) => (apps[p.id] || {}).signin === false), apps);
        for (let i = providers.length - 1; i >= 0; i--) if ((apps[providers[i].id] || {}).signin === false) providers.splice(i, 1);
        const unread = '<p class="muted" style="font-size:13px">Which sign-in apps are linked to your account could not be read just now. Reload the page to try again.</p>';
        if (!providers.length) {
            el.innerHTML = known ? '<p class="muted" style="font-size:13px">No sign-in apps are set up on this network yet. Your password and passkeys still work.</p>' : unread;
            return;
        }
        const rows = providers.map((p) => {
            const st = apps[p.id] || {};
            const name = esc(p.name);
            if (!known) {
                return `<div class="linked-item signin-method" data-provider="${esc(p.id)}">
                    <span class="svc-icon">${signInGlyph(p.id)}</span>
                    <div><div class="svc-name">${name}</div><div class="svc-user">could not be checked just now</div></div></div>`;
            }
            if (!st.linked) {
                return `<div class="linked-item signin-method" data-provider="${esc(p.id)}">
                    <span class="svc-icon">${signInGlyph(p.id)}</span>
                    <div><div class="svc-name">${name}</div><div class="svc-user">not linked</div></div>
                    <button class="btn" type="button" onclick="linkSignInApp('${esc(p.id)}')">Link ${name}</button></div>`;
            }
            const who = st.linked.service_username ? '@' + esc(st.linked.service_username) : 'linked';
            // usable: true, false, or null when whether it works cannot be told right now (never shown as either).
            const down = st.usable === false ? ' · not working right now' : st.usable === null ? ' · cannot be checked right now' : '';
            // Whether another linked app works cannot be read: removing waits, and the row does not call this the only way in.
            const othersUnknown = (ways.unknown_linked || []).some((id) => id !== p.id);
            // Removing it needs another way in that works today; while there is none, the row says what to add.
            const remove = st.can_unlink
                ? `<button class="btn" type="button" onclick="unlinkSignInApp('${esc(p.id)}')">Remove</button>`
                : othersUnknown ? '<span class="svc-status">Cannot be checked right now</span>'
                    : down ? '<span class="svc-status">Set a password or link another app</span>'
                        : '<span class="svc-status" title="Set a password or link another app that works first">Your only working way in</span>';
            return `<div class="linked-item signin-method" data-provider="${esc(p.id)}">
                <span class="svc-icon">${signInGlyph(p.id)}</span>
                <div class="svc-text"><div class="svc-name">${name}</div><div class="svc-user">${who}${down}</div>${inChatsSwitch(p.id, st)}</div>
                ${remove}</div>`;
        }).join('');
        el.innerHTML = rows + (known ? '' : unread);
        if (typeof lsFilter === 'function') lsFilter();
    } catch (err) {
        el.innerHTML = '<p class="muted" style="font-size:13px">Your sign-in apps could not be read just now. Reload the page to try again.</p>';
    }
}
// Places a person links but never signs in with (TikTok, Spotify, …): link and unlink, nothing about ways in.
function drawConnectedAccounts(list, apps) {
    const box = document.getElementById('connected-accounts');
    if (!box) return;
    box.dataset.apps = list.length ? '1' : '';
    box.hidden = !list.length && !box.dataset.code;
    const rows = document.getElementById('connected-accounts-list');
    rows.innerHTML = list.map((p) => {
        const st = apps[p.id] || {};
        const name = esc(p.name);
        const who = st.linked ? (st.linked.service_username ? esc(st.linked.service_username) : 'linked') : 'not linked';
        const act = st.linked
            ? `<button class="btn" type="button" onclick="unlinkSignInApp('${esc(p.id)}', true)">Unlink</button>`
            : `<button class="btn" type="button" onclick="linkSignInApp('${esc(p.id)}')">Link ${name}</button>`;
        return `<div class="linked-item signin-method" data-provider="${esc(p.id)}">
            <span class="svc-icon">${signInGlyph(p.id, st.icon)}</span>
            <div class="svc-text"><div class="svc-name">${name}</div><div class="svc-user">${who}</div>${inChatsSwitch(p.id, st)}</div>
            ${act}</div>`;
    }).join('');
}
// Known in stream chats (a linked Twitch, Kick, YouTube or Discord only; in_chats is there only for those): off until the
// person turns it on. On, a stream's chat shows what they write there as them, with their look; off, it is a name only.
function inChatsSwitch(id, st) {
    if (!st || typeof st.in_chats !== 'boolean') return '';
    return `<button type="button" role="switch" class="in-chats" aria-checked="${st.in_chats ? 'true' : 'false'}" data-provider="${esc(id)}" onclick="setInChats(this)"
        title="On: in a stream's chat, what you write with this account shows as you, with your look. Off: only its name.">
        <span class="track" aria-hidden="true"></span><span>Show as me in stream chats</span></button>`;
}
async function setInChats(btn) {
    const on = btn.getAttribute('aria-checked') !== 'true';
    btn.disabled = true;
    try {
        const out = await apiFetch('/api/auth/connect/' + encodeURIComponent(btn.dataset.provider) + '/in-chats', { method: 'PUT', body: JSON.stringify({ on }) });
        btn.setAttribute('aria-checked', out.in_chats ? 'true' : 'false');
        toast(out.in_chats ? 'Stream chats now show this account as you.' : 'Stream chats now show only its name.', 'success');
    } catch (err) {
        toast(err.message || 'That was not saved. Try again.', 'error');
    } finally { btn.disabled = false; }
}
function linkSignInApp(id) {
    // A full navigation, not a fetch: the provider's own page has to be shown, and it comes back to /my.
    window.location.href = API + '/api/auth/connect/' + encodeURIComponent(id) + '?mode=link';
}
async function unlinkSignInApp(id, linkOnly = false) {
    if (!confirm(linkOnly ? 'Unlink this account? You can link it again any time.' : 'Remove this way of signing in? You can add it again any time.')) return;
    try {
        const out = await apiFetch('/api/auth/connect/' + encodeURIComponent(id) + '/link', { method: 'DELETE' });
        toast(out.unlinked ? 'Removed.' : 'That was not linked.', 'success');
    } catch (err) {
        toast(err.status === 409 ? err.message : (err.message || 'Could not remove it.'), 'error');
    }
    loadSignInMethods();
}
// The result of a link started from this page (?linked=<id>&result=…), once.
(function reportSignInLink() {
    const q = new URLSearchParams(window.location.search);
    const linked = q.get('linked');
    if (!linked) return;
    const result = q.get('result');
    const messages = {
        success: 'Linked. You can sign in with it from now on.',
        already_yours: 'That app is already linked to your account.',
        already_linked_other: 'That app account signs in to a different OpenVibe account. Sign in to that one to use it.',
        provider_access_denied: 'You cancelled on the provider’s page, so nothing was linked.',
        state_expired: 'That link took too long (more than ten minutes) or was already used. Try again.',
        state_mismatch: 'That link was not the one this browser started. Try again.',
    };
    const text = messages[result] || 'The link did not finish. Try again.';
    setTimeout(() => toast(text, result === 'success' || result === 'already_yours' ? 'success' : 'error'), 400);
    q.delete('linked'); q.delete('result');
    const rest = q.toString();
    history.replaceState(null, '', window.location.pathname + (rest ? '?' + rest : '') + window.location.hash);
})();

// Linked services
async function loadLinked() {
    if (isAnonSession()) return;
    const list = document.getElementById('linked-list');
    const SITES = {
        live: { name: 'OpenVibe.Live', icon: 'fa-tower-broadcast', url: 'https://openvibe.live', color: '#ef4444' },
        tools: { name: 'OpenVibe.Tools', icon: 'fa-screwdriver-wrench', url: 'https://openvibe.tools', color: '#8b5cf6' },
        games: { name: 'OpenVibe.Games', icon: 'fa-gamepad', url: 'https://openvibe.games', color: '#22c55e' },
        media: { name: 'OpenVibe.Media', icon: 'fa-photo-film', url: 'https://openvibe.media', color: '#22d3ee' },
        community: { name: 'OpenVibe.Community', icon: 'fa-people-group', url: 'https://openvibe.community', color: '#f59e0b' },
        space: { name: 'OpenVibe.Space', icon: 'fa-comments', url: 'https://openvibe.space', color: '#818cf8' },
        discord: { name: 'Discord', icon: 'fa-brands fa-discord', url: 'https://discord.gg/M6MuRUaeJj', color: '#5865f2' },
        network: { name: 'OpenVibe.Network', icon: 'fa-circle-nodes', url: '/', color: '#3b82f6' },
    };
    const ago = (iso) => { if (!iso) return ''; const d = (Date.now() - new Date(String(iso).replace(' ', 'T') + (String(iso).endsWith('Z') ? '' : 'Z')).getTime()) / 1000; if (d < 90) return 'just now'; if (d < 3600) return Math.round(d / 60) + 'm ago'; if (d < 86400) return Math.round(d / 3600) + 'h ago'; return Math.round(d / 86400) + 'd ago'; };
    try {
        const card = await apiFetch('/api/auth/users/' + currentUser.id + '/card');
        // The OpenVibe sites only: a profile linked by a code is drawn with its place, under Connected accounts.
        const linked = (card.user?.linked_services || []).filter((l) => l.proof !== 'code');
        const known = new Set(linked.map(l => l.service));
        const rows = linked.map(l => {
            const site = SITES[l.service] || { name: l.service, icon: 'fa-link', url: null };
            const who = l.service_username && !String(l.service_user_id || '').startsWith('network:') ? '@' + l.service_username : (l.service_username ? '@' + l.service_username : 'this account');
            const inner = `<span class="svc-icon" style="color:${site.color || 'var(--accent-light)'}"><i class="fa-solid ${site.icon}"></i></span>
                    <div><div class="svc-name">${esc(site.name)}</div><div class="svc-user">${esc(who)}</div></div>
                    <div class="svc-meta">${l.last_used_at ? 'used ' + ago(l.last_used_at) : (l.linked_at ? 'linked ' + ago(l.linked_at) : '')}<br><span class="svc-status" style="color:var(--success-text, var(--success))"><i class="fa-solid fa-check"></i> Linked</span></div>`;
            return site.url ? `<a class="linked-item" href="${site.url}" target="_blank" rel="noopener">${inner}</a>` : `<div class="linked-item">${inner}</div>`;
        }).join('');
        const rest = Object.entries(SITES).filter(([id]) => !known.has(id) && id !== 'network' && id !== 'discord');
        list.innerHTML = (rows || '<p style="color:var(--text-muted);font-size:13px">Nothing linked yet — the first sign-in on any OpenVibe site links it here automatically.</p>') +
            (rest.length ? `<div class="linked-grid">${rest.map(([id, site]) => `<a href="${site.url}" target="_blank" rel="noopener" title="Open ${site.name}"><i class="fa-solid ${site.icon}" style="color:${site.color}"></i> ${esc(site.name.replace('OpenVibe.', ''))}<span style="margin-left:auto;font-size:10px;opacity:.7">not yet</span></a>`).join('')}</div>` : '');
    } catch (err) { console.error('Failed to load linked:', err); }
}

// ── History across the network ──
let _histOffset = 0, _histService = '', _histTimer = null, _histLoaded = false;
// The settings in view follow the newest answer only (review of #1621): a read started before a newer read, or before a
// settings change still out, never puts older settings back, and a read that fails says the settings are unknown instead
// of leaving the last ones in view. _histReadSeq numbers the reads, _histSettingsGen the settings changes sent,
// _histPutsOut the changes not answered yet.
let _histReadSeq = 0, _histSettingsGen = 0, _histPutsOut = 0, _histLastRead = null, _histForgotAt = null;
// What the newest read said about AI looks (plan 372): whether the server offers them, the person's choice and the last
// look (`ai_last_read`). A settings answer that leaves the choice out keeps the last one known.
let _histAi = { analysis: false, allowed: false, last: null };
const HIST_TOGGLES = [['hist-pause', (d) => !d.paused], ['hist-agents', (d) => !!d.agents_allowed], ['hist-private', (d) => !!d.keep_private], ['hist-mature', (d) => !!d.keep_mature], ['hist-ai', (d) => !!d.ai_allowed]];
function histShowToggles(data) {
    for (const [id, on] of HIST_TOGGLES) { const cb = document.getElementById(id); cb.checked = on(data); cb.indeterminate = false; }
}
function histSettingsUnknown() {
    for (const [id] of HIST_TOGGLES) document.getElementById(id).indeterminate = true;
    const note = document.getElementById('hist-agents-note');
    note.textContent = 'Could not check your history settings, so whether your agents may read your history is unknown. Reload the page to check.';
    note.dataset.state = 'unknown';
    note.hidden = false;
    // A past AI look that was in view is not dropped as if there were none: its record is unknown now too.
    const ai = document.getElementById('hist-ai-note');
    if (_histAi.analysis || _histAi.last) { ai.textContent = 'Could not check when AI last looked at your visits.'; ai.dataset.state = 'unknown'; ai.hidden = false; }
}
function histDebounce() { clearTimeout(_histTimer); _histTimer = setTimeout(() => loadHistory(false), 250); }
function histFilter(svc, btn) { _histService = svc; document.querySelectorAll('#hist-chips button').forEach(b => b.classList.toggle('active', b === btn)); loadHistory(false); }
async function loadHistory(more) {
    if (isAnonSession()) { document.getElementById('hist-list').innerHTML = '<div class="hist-empty">History is only kept for signed-in accounts.</div>'; return; }
    if (!more) _histOffset = 0;
    const seq = ++_histReadSeq, gen = _histPutsOut ? -1 : _histSettingsGen;
    const listEl = document.getElementById('hist-list');
    if (!more) listEl.innerHTML = '<div class="loading-spinner"><span class="ov-mark" data-state="busy" data-size="32" aria-hidden="true"></span></div>';
    try {
        const q = new URLSearchParams({ limit: '40', offset: String(_histOffset) });
        if (_histService) q.set('service', _histService);
        const term = document.getElementById('hist-q').value.trim(); if (term) q.set('q', term);
        const data = await apiFetch('/api/history?' + q);
        if (seq !== _histReadSeq) return; // a newer read owns the list and the settings
        // A settings change out when this read started or sent since: its answer, and the read after it, are newer.
        if (gen === _histSettingsGen) {
            histShowToggles(data); _histLastRead = data.agents_last_read || null; _histForgotAt = data.agents_forgot_at || null; histAgentsNote(data);
            _histAi = { analysis: data.ai_analysis === true, allowed: data.ai_allowed === true, last: data.ai_last_read || null }; histAiNote(data);
        }
        document.getElementById('hist-ai-row').hidden = !data.ai_analysis;
        if (!_histLoaded || !more) {
            const chips = document.getElementById('hist-chips');
            chips.innerHTML = `<button class="${_histService ? '' : 'active'}" onclick="histFilter('', this)">All</button>` + (data.services || []).map(s => `<button class="${_histService === s.service ? 'active' : ''}" onclick="histFilter('${esc(s.service)}', this)">${esc(s.label || s.service)} <span style="opacity:.6">${s.count}</span></button>`).join('');
            _histLoaded = true;
        }
        const items = data.items || [];
        if (!more && !items.length) { listEl.innerHTML = `<div class="hist-empty"><i class="fa-solid fa-clock-rotate-left" style="font-size:22px;display:block;margin-bottom:8px;opacity:.5"></i>${term || _histService ? 'Nothing matches.' : 'Nothing yet — open a tool, watch a stream or read a paste and it shows up here.'}</div>`; document.getElementById('hist-more-row').style.display = 'none'; return; }
        // A stored time with no zone is UTC; one that has its zone (the API sends ISO with Z since the PostgreSQL move) keeps it:
        // appending Z to it read "…ZZ", Invalid Date (UI note #645, 12-12).
        const whenOf = (iso) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(String(iso)) ? String(iso) : String(iso).replace(' ', 'T') + 'Z');
        const dayOf = (iso) => { const d = whenOf(iso); const today = new Date(); const y = new Date(); y.setDate(today.getDate() - 1); if (d.toDateString() === today.toDateString()) return 'Today'; if (d.toDateString() === y.toDateString()) return 'Yesterday'; return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }); };
        const timeOf = (iso) => whenOf(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
        let html = '', lastDay = more ? (listEl.dataset.lastDay || '') : '';
        for (const h of items) {
            const day = dayOf(h.updated_at);
            if (day !== lastDay) { html += `<div class="hist-day">${esc(day)}</div>`; lastDay = day; }
            let host = ''; try { host = new URL(h.url).hostname; } catch {}
            html += `<a class="hist-item" href="${esc(h.url)}" data-id="${h.id}"><span class="hi"><i class="fa-solid ${esc(h.icon || 'fa-file-lines')}"></i></span><div style="min-width:0"><div class="ht">${esc(h.title)}</div><div class="hs">${esc(h.service_label || host)} · ${esc(host)}${h.hits > 1 ? ` · ${h.hits}×` : ''}</div></div><div class="hx"><span>${esc(timeOf(h.updated_at))}</span><button title="Remove" onclick="removeHistoryItem(event, ${h.id})"><i class="fa-solid fa-xmark"></i></button></div></a>`;
        }
        listEl.dataset.lastDay = lastDay;
        if (more) listEl.insertAdjacentHTML('beforeend', html); else listEl.innerHTML = html;
        _histOffset += items.length;
        document.getElementById('hist-more-row').style.display = _histOffset < (data.total || 0) ? '' : 'none';
    } catch (err) {
        if (seq !== _histReadSeq) return;
        listEl.innerHTML = `<div class="hist-empty">Could not load history: ${esc(err.message)}</div>`;
        if (gen === _histSettingsGen) histSettingsUnknown();
    }
}
// One settings change: its answer (the stored settings) is shown only when no other change was sent after it or is still
// out, then the list is read again; a refused change is undone on screen and read again too, so what shows is stored.
async function histPutSettings(cb, body, done) {
    const gen = ++_histSettingsGen;
    _histPutsOut++;
    try {
        const settings = await apiFetch('/api/history/settings', { method: 'PUT', body: JSON.stringify(body) });
        _histPutsOut--;
        if (gen === _histSettingsGen && !_histPutsOut) {
            histShowToggles(settings); _histForgotAt = settings.agents_forgot_at || _histForgotAt; histAgentsNote({ ...settings, agents_last_read: _histLastRead });
            if ('ai_allowed' in settings) _histAi.allowed = settings.ai_allowed === true;
            histAiNote({ ...settings, ai_allowed: _histAi.allowed });
        }
        if (done) done();
    } catch (e) { _histPutsOut--; if (gen === _histSettingsGen) cb.checked = !cb.checked; toast(e.message, 'error'); }
    loadHistory(false);
}
function toggleHistoryPause(cb) {
    return histPutSettings(cb, { keep_history: cb.checked }, () => toast(cb.checked ? 'History recording resumed.' : 'History paused — nothing new is recorded.'));
}
// What agents did with the history (plan 372): paused means they read nothing; the last read stays in view to review.
function histAgentsNote(data) {
    const note = document.getElementById('hist-agents-note');
    const last = data.agents_last_read;
    let text = '';
    if (data.agents_allowed && data.paused) text = 'History is paused, so your agents can\'t read it.';
    else if (data.agents_allowed && !last) text = 'No agent has read your history yet.';
    if (last) {
        const when = new Date(last.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        const read = `An agent last read ${last.items} ${last.items === 1 ? 'item' : 'items'} on ${when} (${last.reads} ${last.reads === 1 ? 'read' : 'reads'} in all).`;
        text = text ? `${text} ${read}` : (data.agents_allowed ? read : `Agents are off. ${read}`);
    }
    // The forget signal: after a stop or a removal, agents drop what they kept from earlier reads.
    const forgot = data.agents_forgot_at || _histForgotAt;
    if (forgot && last) {
        const when = new Date(forgot).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        text += ` Agents were told to forget what they read on ${when}.`;
    }
    note.textContent = text;
    delete note.dataset.state;
    note.hidden = !text;
}
// The last AI look at the visits (plan 372), to review like the agents note: when it ran and how many titles it saw.
// Network keeps only those two; nothing shows when the server sends no AI look (before it, or with no look yet).
function histAiNote(data) {
    const note = document.getElementById('hist-ai-note');
    const last = _histAi.last;
    // AI may look only while the server offers it and the choice is on: with the server off, a choice still stored as
    // on is not "AI looks" (GET /api/history sends ai_allowed from the stored choice either way).
    const on = _histAi.analysis && !!data.ai_allowed;
    let text = '';
    if (on) text = data.paused ? 'History is paused, so AI can\'t look at it.' : (last ? '' : 'AI hasn\'t looked at your visits yet.');
    if (last) {
        const at = new Date(last.at), items = Number(last.items) || 0;
        const when = Number.isNaN(at.getTime()) ? 'at a time we could not read' : 'on ' + at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        const saw = `${when} and saw ${items} ${items === 1 ? 'title' : 'titles'}.`;
        text = text ? `${text} It last looked ${saw}` : (on ? `AI last looked ${saw}` : `AI can't look at your visits now. It last looked ${saw}`);
    }
    note.textContent = text;
    delete note.dataset.state;
    note.hidden = !text;
}
function toggleHistoryAgents(cb) {
    return histPutSettings(cb, { agents_allowed: cb.checked });
}
function toggleHistoryPrivacy(cb, key) {
    return histPutSettings(cb, { [key]: cb.checked });
}
async function historySummary() {
    const box = document.getElementById('hist-summary');
    try {
        const period = document.getElementById('hist-summary-period').value === 'week' ? 'week' : 'day';
        const result = await apiFetch('/api/v1/history/summary?period=' + period);
        box.textContent = result.text || 'No recent history.';
        box.hidden = false;
    } catch (e) { toast(e.message, 'error'); }
}
// AI analysis of recent visits (plan 372): only kinds and titles go; the answer shows once here. Network keeps only when
// and how many; OpenVibe.AI keeps the request (the titles and its answer) with the person's other AI runs.
function toggleHistoryAi(cb) {
    return histPutSettings(cb, { ai_allowed: cb.checked }, () => { if (!cb.checked) document.getElementById('hist-ai-out').hidden = true; });
}
async function historyAnalysis() {
    const out = document.getElementById('hist-ai-out'), btn = document.getElementById('hist-ai-go');
    const period = document.getElementById('hist-summary-period').value === 'week' ? 'week' : 'day';
    btn.disabled = true;
    try {
        const r = await apiFetch('/api/v1/history/analysis', { method: 'POST', body: JSON.stringify({ period }) });
        out.replaceChildren();
        if (!r.text) out.textContent = 'Nothing to look at in this period.';
        else {
            const note = document.createElement('small');
            note.textContent = `OpenVibe.AI saw ${r.items.length} ${r.items.length === 1 ? 'title' : 'titles'} and their kinds, no addresses, searches, private or mature pages. OpenVibe.AI keeps this request, the titles and its answer, with your other AI runs (30 days by default).`;
            out.append(r.text, note);
        }
        out.hidden = false;
    } catch (e) {
        const words = { not_allowed: 'Turn on "Let AI look at my recent visits" first.', paused: 'Your history is paused, so AI can\'t look at it.', busy: 'Still working on the last one.', forgotten: 'Your history changed while this ran, so nothing was sent. Try again.', changed: 'Your history changed while AI answered, so the answer was dropped.' };
        toast(words[e.message] || e.message, 'error');
    } finally {
        btn.disabled = false;
        // A send leaves its mark (when, how many titles) also when AI then fails: a fresh read shows it in the AI note.
        loadHistory(false);
    }
}
async function clearHistory() {
    if (!confirm('Delete your whole OpenVibe history? This cannot be undone.')) return;
    try { await apiFetch('/api/history', { method: 'DELETE' }); _histLoaded = false; document.getElementById('hist-ai-out').hidden = true; loadHistory(false); toast('History cleared.', 'success'); } catch (e) { toast(e.message, 'error'); }
}
async function removeHistoryItem(ev, id) {
    ev.preventDefault(); ev.stopPropagation();
    const el = document.querySelector(`.hist-item[data-id="${id}"]`);
    try { await apiFetch('/api/history/' + id, { method: 'DELETE' }); if (el) { el.style.transition = 'opacity .2s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 200); } } catch (e) { toast(e.message, 'error'); }
}

// The Security section's cards read the first time the section is shown, once (plan new 32), not with the page's
// fifteen other first reads: all of them at once from a phone and a desktop on one address failed some cards. Opened
// as the page loads (/security, #security), the cards wait for those reads, at most SECURITY_FIRST_WAIT_MS.
// Before they read, the active account must still be the header's (myPageAccount): another tab switching to B while
// this page sat on Profile must not list B's sessions, apps and blocks, with B's Revoke buttons, under A's name.
const SECURITY_FIRST_WAIT_MS = 3000;
let securitySectionLoad = null;
function loadSecuritySection() {
    // Signed out, an anonymous page, or this account not known yet: loadUser starts it once it is (if the section is
    // open then). A page of a full account whose tab went anonymous since is a switch, said below.
    if (securitySectionLoad || typeof myPageAccount === 'undefined' || !myPageAccount) return securitySectionLoad;
    securitySectionLoad = (async () => {
        // The authenticator's and the passkeys' scripts load with the part (my/core.js MY_PART_SCRIPTS).
        const scripts = typeof partScripts === 'function' ? partScripts('security') : null;
        if (scripts) await scripts;
        if (myPageReads) await Promise.race([myPageReads, new Promise((r) => setTimeout(r, SECURITY_FIRST_WAIT_MS))]);
        await loadSecurityCards();
    })();
    return securitySectionLoad;
}
// The Security section's cards, in page order and two reads at a time (SECURITY_READS_AT_ONCE): five at once still went
// over the request limit from a phone and a desktop on one address. A card waiting its turn would read with whichever
// account is active when it starts, so each loader checks the account itself (securityReadToken) right before its read:
// this first read, a card's Try again and the refresh after a Revoke, Block or Unblock all read as the header's account
// or not at all. The same account with a renewed token is still the same account.
function loadSecurityCards() {
    // Signed-in apps and Blocked people are their own parts now (Connections › Apps with access, Account › Blocked
    // people: my/core.js MY_PART_READS), read when they open.
    return loadInTurn([loadMfaSettings, loadPasskeySettings, loadSessions], SECURITY_READS_AT_ONCE);
}
// The token a Security card reads with: the header's account's (notifAccountToken), taken as the read leaves. Another
// tab switched to B (or to anonymous mode): null, and the card says so and offers Reload instead of drawing B's
// sessions, apps or blocks, with B's Revoke and Unblock buttons, under A's name.
function securityReadToken(id, title) {
    const token = notifAccountToken();
    if (!token) showSecuritySwitched(id, title);
    return token;
}
function showSecuritySwitched(id, title) {
    const box = document.getElementById(id);
    if (!box) return;
    const p = document.createElement('p');
    p.className = 'load-failed';
    p.setAttribute('role', 'status');
    p.textContent = 'You switched accounts in another tab. Reload this page to see this account’s settings.';
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'btn btn-outline load-again';
    again.textContent = 'Reload';
    again.addEventListener('click', () => location.reload());
    p.append(' ', again);
    const head = title ? document.createElement('h3') : null;
    if (head) head.textContent = title;
    box.hidden = false;
    box.replaceChildren(...(head ? [head, p] : [p]));
}

// Sessions
async function loadSessions() {
    const token = securityReadToken('sessions-list', '');
    if (!token) return;
    if (isAnonSession()) {
        document.getElementById('sessions-list').innerHTML = '<p style="color:var(--text-muted);font-size:13px">Anonymous mode does not create device sessions.</p>';
        return;
    }
    try {
        const data = await apiFetch('/api/auth/sessions', { token });
        const list = document.getElementById('sessions-list');
        list.replaceChildren();
        if (!(data.sessions || []).length) {
            const p = document.createElement('p'); p.style.cssText = 'color:var(--text-muted);font-size:13px'; p.textContent = 'No active sessions.';
            list.appendChild(p); return;
        }
        // Built from DOM nodes, never markup: device_name is free text from POST /api/auth/sessions (or a User-Agent),
        // and this page allows inline script, so "<img onerror=…>" as a device name ran here, beside the sign-in token.
        for (const s of data.sessions) {
            const row = document.createElement('div'); row.className = 'linked-item session-row';
            // A phone where the session says so (its name or User-Agent, as qrSetDevice reads it), else a computer: never
            // the telephone handset for every row. The smartphone is my.css's .my-i-phone (the glyph set has none yet).
            const icon = document.createElement('span'); icon.className = 'svc-icon';
            const said = String(s.device_name || '');
            const phone = /iPhone|iPod|Android|Mobile|Phone/i.test(said) && !/iPad|Tablet/i.test(said);
            const i = document.createElement('i'); i.setAttribute('aria-hidden', 'true');
            if (phone) i.className = 'my-i-phone'; else i.setAttribute('data-ov-icon', 'computer');
            icon.appendChild(i);
            const main = document.createElement('div');
            const name = document.createElement('div'); name.className = 'svc-name'; name.textContent = s.device_name || 'Unknown Device';
            const meta = document.createElement('div'); meta.className = 'svc-user';
            // Only what is known: no "IP: ?" for a session that kept none.
            const used = s.last_used ? new Date(s.last_used) : null;
            meta.textContent = [s.ip ? `IP: ${s.ip}` : '', used && !isNaN(used) ? `Last used: ${used.toLocaleDateString()}` : ''].filter(Boolean).join(' · ');
            main.append(name, meta);
            const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn btn-outline';
            btn.textContent = 'Revoke'; btn.setAttribute('aria-label', 'Revoke ' + (s.device_name || 'Unknown Device'));
            btn.addEventListener('click', () => revokeSession(s.id, btn));
            row.append(icon, main, btn);
            list.appendChild(row);
        }
    } catch (err) { showLoadFailed(document.getElementById('sessions-list'), 'your sessions', err, loadSessions); }
}

// Blocked people (platform blocks: /api/v1/me/blocks), built from DOM nodes.
async function loadBlocks() {
    const box = document.getElementById('blocks-list');
    if (!box) return;
    const token = securityReadToken('blocks-list', '');
    if (!token) return;
    if (isAnonSession()) { box.textContent = 'Anonymous identities cannot block people.'; return; }
    try {
        const data = await apiFetch('/api/v1/me/blocks', { token });
        box.replaceChildren();
        const blocked = (data.blocks || []).length;
        if (typeof myRowState === 'function') myRowState('blocks', blocked ? `${blocked} blocked` : 'Nobody blocked');
        if (!(data.blocks || []).length) {
            const p = document.createElement('p'); p.style.cssText = 'color:var(--text-muted);font-size:13px'; p.textContent = 'You have not blocked anyone.';
            box.appendChild(p); return;
        }
        for (const b of data.blocks) {
            const row = document.createElement('div'); row.className = 'module-row';
            const main = document.createElement('div'); main.className = 'module-row-main';
            const title = document.createElement('strong'); title.textContent = b.display_name || b.username || 'Deleted account';
            const bSubject = String(b.subject || b.subject_id || '');
            const bUsername = String(b.username || '');
            if (/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(bSubject)) title.setAttribute('data-ov-subject', bSubject);
            else if (/^[A-Za-z0-9_.-]{1,40}$/.test(bUsername)) title.setAttribute('data-ov-user', bUsername);
            const info = document.createElement('small');
            info.textContent = `${b.username ? '@' + b.username + ' · ' : ''}blocked ${b.blocked_at ? new Date(b.blocked_at).toLocaleDateString() : 'recently'}`;
            main.append(title, info);
            const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn btn-small';
            btn.textContent = 'Unblock'; btn.setAttribute('aria-label', 'Unblock ' + (b.username || b.subject));
            btn.addEventListener('click', () => unblockPerson(b, btn));
            row.append(main, btn);
            box.appendChild(row);
        }
    } catch (err) { showLoadFailed(box, 'the people you blocked', err, loadBlocks); }
}
async function blockPerson(e) {
    e.preventDefault();
    const input = document.getElementById('block-username');
    const status = document.getElementById('blocks-status');
    const name = input.value.trim().replace(/^@/, '');
    if (!name) return;
    // As the header's account, like the list it adds to: with B made active in another tab, A's form blocks nobody for B.
    const token = securityReadToken('blocks-list', '');
    if (!token) return;
    try {
        await apiFetch('/api/v1/me/blocks/' + encodeURIComponent(name), { method: 'PUT', token });
        if (status) status.textContent = `Blocked @${name}.`;
        input.value = '';
    } catch (err) {
        if (status) status.textContent = err.status === 404 ? 'Nobody has that username.' : err.status === 400 ? 'You cannot block that account.' : 'Could not block. Try again.';
    }
    loadBlocks();
}
async function unblockPerson(b, btn) {
    const status = document.getElementById('blocks-status');
    // The Unblock of A's list goes as A or not at all: as B (made active in another tab) it would lift B's block of the
    // same person.
    const token = securityReadToken('blocks-list', '');
    if (!token) return;
    btn.disabled = true;
    try {
        await apiFetch('/api/v1/me/blocks/' + encodeURIComponent(b.subject), { method: 'DELETE', token });
        if (status) status.textContent = `Unblocked ${b.username ? '@' + (b.display_name || b.username) : 'that account'}.`;
    } catch (e) {
        if (status) status.textContent = e.status === 404 ? 'Already unblocked.' : 'Could not unblock. Try again.';
    }
    loadBlocks();
}

async function revokeSession(id, btn) {
    const token = securityReadToken('sessions-list', '');
    if (!token) return;
    if (btn) btn.disabled = true;   // one press, one revoke
    try { await apiFetch('/api/auth/sessions/' + encodeURIComponent(id), { method: 'DELETE', token }); loadSessions(); }
    catch (err) { if (btn) btn.disabled = false; alert('Error: ' + err.message); }
}

async function revokeAllSessions() {
    if (!confirm('Sign out every other device? They will need to sign in again. You stay signed in here.')) return;
    // A's page signs out A's other devices, never those of B (made active in another tab).
    const token = securityReadToken('sessions-list', '');
    if (!token) return;
    try {
        const data = await apiFetch('/api/auth/sessions', { method: 'DELETE', token });
        keepRenewedToken(data.token);
        loadSessions();
        alert('Signed out everywhere else.');
    } catch (err) { alert('Error: ' + err.message); }
}

// A fresh token for this page's own account (Sign out other devices, a password change: every older one has ended),
// from a request sent with the header's account's token (notifAccountToken). It stays the header's account: a page
// without an account list knows its account only by that token, so the page keeps the new one too, or the next read
// of a card (the blocks list after a Block) would take the renewal for another tab's switch and offer Reload.
function keepRenewedToken(token) {
    if (!token) return;
    if (typeof myPageAccount !== 'undefined' && myPageAccount) myPageAccount = { ...myPageAccount, token };
    localStorage.setItem('ov_token', token);
    document.cookie = `ov_token=${token};path=/;max-age=${60*60*24*30};SameSite=Lax${location.protocol === 'https:' ? ';Secure' : ''}`;
}

// Signed-in apps (public OAuth clients; the extension's Dock sign-in)
async function loadApps() {
    const list = document.getElementById('apps-list');
    if (!list) return;
    const token = securityReadToken('apps-list', '');
    if (!token) return;
    if (isAnonSession()) { list.textContent = 'Anonymous mode has no app sign-ins.'; return; }
    try {
        const data = await apiFetch('/api/auth/apps', { token });
        list.replaceChildren();
        const apps = data.apps || [];
        if (!apps.length) {
            const p = document.createElement('p');
            p.style.cssText = 'color:var(--text-muted);font-size:13px';
            p.textContent = 'No apps are signed in.';
            list.appendChild(p);
            return;
        }
        const fmt = (v) => {
            if (!v) return '';
            const t = new Date(String(v).replace(' ', 'T') + (String(v).endsWith('Z') ? '' : 'Z'));
            return Number.isFinite(t.getTime()) ? t.toLocaleDateString() : '';
        };
        for (const app of apps) {
            const row = document.createElement('div'); row.className = 'linked-item';
            const icon = document.createElement('span'); icon.className = 'svc-icon';
            const i = document.createElement('i'); i.className = 'fa-solid fa-plug'; icon.appendChild(i);
            const main = document.createElement('div');
            const name = document.createElement('div'); name.className = 'svc-name'; name.textContent = app.name || app.client_id;
            const meta = document.createElement('div'); meta.className = 'svc-user';
            const scopes = String(app.scope || '').split(/\s+/).filter(Boolean).join(', ');
            meta.textContent = `Signed in ${fmt(app.first_seen) || 'recently'} · last used ${fmt(app.last_refresh) || 'recently'}${scopes ? ' · ' + scopes : ''}`;
            main.append(name, meta);
            const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn btn-danger';
            btn.textContent = 'Revoke'; btn.setAttribute('aria-label', `Revoke ${app.name || app.client_id}`);
            btn.addEventListener('click', async () => {
                btn.disabled = true;
                try { await apiFetch('/api/auth/apps/' + encodeURIComponent(app.family_id), { method: 'DELETE' }); }
                catch { /* the list reload says what is left */ }
                loadApps();
            });
            row.append(icon, main, btn);
            list.appendChild(row);
        }
    } catch (err) {
        showLoadFailed(list, 'your signed-in apps', err, loadApps);
    }
}

async function signOutEverywhere() {
    if (!confirm('Sign out on every device and every OpenVibe site, this one included?')) return;
    try { await apiFetch('/api/auth/sign-out-everywhere', { method: 'POST' }); }
    catch (err) { alert('Error: ' + err.message); return; }
    try { localStorage.removeItem('ov_token'); } catch { /* storage may be blocked */ }
    if (MY_HOST) {
        // This My-local completion clears browser auth before continuing to Network fanout.
        location.href = '/sso/fanout?action=logout&next=%2F';
        return;
    }
    location.href = '/sso/fanout?action=logout&next=%2Flogin';
}

// Anon info
async function loadAnonInfo() {
    const anonToken = localStorage.getItem('openvibe_anon_token');
    const container = document.getElementById('anon-info');
    if (!anonToken && !currentUser?.anon_number) {
        container.innerHTML = `
            <p style="color:var(--text-muted);font-size:14px"><i class="fa-solid fa-user-secret"></i></p>
            <p style="color:var(--text-muted);font-size:13px;margin-top:8px">You don't have an anonymous identity yet.</p>
            <button class="btn btn-outline" onclick="createAnon()" style="margin-top:12px">Create Anonymous Identity</button>
        `;
        return;
    }

    if (currentUser?.is_anon) {
        container.innerHTML = `
            <p style="font-size:11px;color:var(--text-muted);text-transform:uppercase;letter-spacing:1px">Current Anonymous Session</p>
            <div class="number">#${currentUser.anon_number}</div>
            <p style="font-size:12px;color:var(--text-muted)">You're currently browsing as an anonymous identity.</p>
        `;
        return;
    }

    if (currentUser?.anon_number) {
        container.innerHTML = `
            <p style="font-size:11px;color:var(--text-muted);text-transform:uppercase;letter-spacing:1px">Your Anonymous Number</p>
            <div class="number">#${currentUser.anon_number}</div>
            <p style="font-size:12px;color:var(--text-muted)">This number is permanently linked to your account.</p>
        `;
        return;
    }

    try {
        const data = await fetch(API + '/api/auth/anon/' + anonToken).then(r => r.json());
        if (data.user) {
            container.innerHTML = `
                <p style="font-size:11px;color:var(--text-muted);text-transform:uppercase;letter-spacing:1px">Your Anonymous Number</p>
                <div class="number">#${data.user.anon_number}</div>
                <div class="label">First seen ${new Date(data.user.first_seen).toLocaleDateString()}</div>
                <div class="stats">
                    <div class="stat"><div class="val">${data.user.total_messages}</div><div class="key">Messages</div></div>
                    <div class="stat"><div class="val">${data.user.total_commands}</div><div class="key">Commands</div></div>
                </div>
            `;
        }
    } catch (err) {
        container.innerHTML = '<p style="color:var(--text-muted)">Unable to load anonymous info.</p>';
    }
}

async function createAnon() {
    try {
        const res = await fetch(API + '/api/auth/anon-session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const data = await res.json();
        localStorage.setItem('openvibe_anon_token', data.token);
        const accounts = getStoredAccounts().filter(a => !a.is_anon);
        accounts.push({ id: 'anon', username: data.user.username, display_name: data.user.username, is_anon: true, anon_number: data.user.anon_number, token: data.token, avatar_url: null, email: null });
        localStorage.setItem('openvibe_accounts', JSON.stringify(accounts));
        loadAnonInfo();
    } catch (err) { alert('Error: ' + err.message); }
}

async function linkAnon() {
    if (currentUser?.is_anon) { alert('Switch to a real account before linking this anonymous identity.'); return; }
    const anonToken = localStorage.getItem('openvibe_anon_token');
    if (!anonToken) { alert('No anonymous session to link.'); return; }
    try {
        await apiFetch('/api/auth/anon/' + anonToken + '/link', { method: 'POST' });
        alert('Anonymous identity linked!');
        location.reload();
    } catch (err) { alert('Error: ' + err.message); }
}

// Password form
document.getElementById('password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isAnonSession()) { alert('Anonymous identities do not have passwords.'); return; }
    const newPw = document.getElementById('sec-new-pw').value;
    if (newPw !== document.getElementById('sec-confirm-pw').value) { alert('Passwords do not match'); return; }
    // The header's account's password: with B made active in another tab, nothing is sent.
    if (typeof myPageAccount === 'undefined' || !myPageAccount) { alert('Your account is still loading. Try again in a moment.'); return; }
    const token = notifAccountToken();
    if (!token) { alert('You switched accounts in another tab. Reload this page to change your password.'); return; }
    try {
        const data = await apiFetch('/api/auth/change-password', { method: 'POST', token, body: JSON.stringify({
            current_password: document.getElementById('sec-current-pw').value,
            new_password: newPw,
        })});
        keepRenewedToken(data.token);
        alert(data.message || 'Password changed!');
        document.getElementById('password-form').reset();
    } catch (err) { alert('Error: ' + err.message); }
});

/* ── Sign in on another device ──────────────────────────────────────────────────────────────
   The source-device half of server/auth/qr-signin.js: start a transfer, show the QR for 120 s, poll
   every 2 s, then approve the two-digit number the target device shows. The target opens /q; nothing
   here holds the QR's secret after the start response. */
const QR_PHONE_ICON = '<svg viewBox="0 0 24 24" fill="none"><rect x="7" y="2.5" width="10" height="19" rx="2.6" stroke="currentColor" stroke-width="1.8"/><path d="M10.5 18.5h3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
const QR_LAPTOP_ICON = '<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="5" width="17" height="11" rx="1.6" stroke="currentColor" stroke-width="1.8"/><path d="M2 18.5h20" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
let qrTransfer = null;
let qrPollTimer = null;
let qrTickTimer = null;
let qrExpireTimer = null;
// A code that ran out while nobody scanned it is replaced by itself, twice per opening (6 minutes in all), then the
// sheet waits for New code: the server allows 10 codes an hour, and a sheet left open must not spend them all.
const QR_AUTO_RENEWALS = 2;
let qrRenewLeft = QR_AUTO_RENEWALS;
let qrOn = false;
// openvibe.my/#phone: one short link that opens the sheet. Read now, before boot.js opens the first section; a signed-out
// visit keeps the hash through sign-in (profile.js showSignedOutHub's next) and lands back here with it.
let qrWanted = typeof location !== 'undefined' && location.hash === '#phone';

// Every way in (the front page's card, Security's card) shows only while /api/auth/me says the feature is on.
function qrShowEntries(on) {
    qrOn = !!on;
    document.querySelectorAll('[data-qr-entry]').forEach((el) => { el.hidden = !qrOn; });
}

function loadQrSignin(features) {
    qrShowEntries(features && features.qr_signin);
    if (qrOn && qrWanted) { qrWanted = false; qrSigninOpen(); }
}

if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('hashchange', () => {
        if (location.hash !== '#phone') return;
        if (qrOn) qrSigninOpen(); else qrWanted = true;
    });
}

function qrPost(path, body) {
    const headers = { 'Content-Type': 'application/json' };
    const token = getAuthToken();
    if (token) headers.Authorization = 'Bearer ' + token;
    return fetch(API + path, { method: 'POST', credentials: API_CREDENTIALS, headers, body: JSON.stringify(body || {}) })
        .then(async (res) => {
            let data = {};
            try { data = await res.json(); } catch { /* empty answer */ }
            return { ok: res.ok, status: res.status, data };
        });
}

function qrSetView(which) {
    const scan = document.getElementById('qr-scan-view');
    const confirm = document.getElementById('qr-confirm-view');
    const done = document.getElementById('qr-done-view');
    if (!scan || !confirm || !done) return;
    scan.hidden = which !== 'scan';
    confirm.hidden = which !== 'confirm';
    done.hidden = which !== 'done';
    qrSetSteps(which);
}

function qrSetSteps(phase) {
    document.querySelectorAll('#qr-steps li').forEach((li, index) => {
        const n = index + 1;
        const done = phase === 'done' || (phase === 'confirm' && n < 3);
        const current = (phase === 'scan' && n === 1) || (phase === 'confirm' && n === 3);
        li.classList.toggle('is-done', done);
        li.classList.toggle('is-current', current);
        const marker = li.querySelector('.qr-step-n');
        if (marker) { marker.textContent = done ? '✓' : String(n); marker.setAttribute('aria-hidden', 'true'); }
    });
}

function qrSetDevice(device) {
    const label = device || 'Your other device';
    const name = document.getElementById('qr-device-name');
    if (name) name.textContent = label;
    const target = String(label).split(' · ')[0];
    const phone = /iPhone|Android|Phone/i.test(target) && !/iPad|Tablet/i.test(target);
    const icon = document.getElementById('qr-device-icon');
    if (icon) icon.innerHTML = phone ? QR_PHONE_ICON : QR_LAPTOP_ICON;
}

function qrStopTimers() {
    if (qrPollTimer) { clearTimeout(qrPollTimer); qrPollTimer = null; }
    if (qrTickTimer) { clearInterval(qrTickTimer); qrTickTimer = null; }
    if (qrExpireTimer) { clearTimeout(qrExpireTimer); qrExpireTimer = null; }
}

function qrReset() {
    qrStopTimers();
    qrTransfer = null;
    const code = document.getElementById('qr-code');
    if (code) code.replaceChildren();
    const expired = document.getElementById('qr-expired');
    if (expired) { expired.hidden = true; const p = expired.querySelector('p'); if (p) p.textContent = 'This code expired'; }
    document.getElementById('qr-tile')?.classList.remove('is-expired');
    const err = document.getElementById('qr-error');
    if (err) { err.hidden = true; err.textContent = ''; }
    for (const id of ['qr-digit-1', 'qr-digit-2']) { const el = document.getElementById(id); if (el) el.value = ''; }
    const fill = document.getElementById('qr-bar-fill');
    if (fill) { fill.style.transition = 'none'; fill.style.width = '100%'; }
    const timer = document.getElementById('qr-timer');
    if (timer) timer.textContent = 'Code expires in 2:00';
    qrSetView('scan');
}

function qrSigninClose() {
    const dialog = document.getElementById('qr-dialog');
    qrStopTimers();
    if (dialog && dialog.open) dialog.close();
}

function qrSigninOpen() {
    const dialog = document.getElementById('qr-dialog');
    if (!dialog) return;
    qrReset();
    qrRenewLeft = QR_AUTO_RENEWALS;
    if (!dialog.dataset.watched) {
        dialog.dataset.watched = '1';
        // Closed by ×, Escape or That's not me: the timers stop, and the address loses #phone so a reload does not
        // start another code.
        dialog.addEventListener('close', () => {
            qrStopTimers();
            if (location.hash === '#phone') history.replaceState(null, '', location.pathname + location.search);
        });
    }
    if (!dialog.open) dialog.showModal();
    const title = document.getElementById('qr-title');
    if (title) title.focus({ preventScroll: true });
    qrSigninStart();
}

function qrSigninNewCode() { qrRenewLeft = QR_AUTO_RENEWALS; qrSigninStart(); }

let qrStartSeq = 0;

async function qrSigninStart() {
    qrReset();
    const seq = ++qrStartSeq;
    const started = await qrPost('/auth/qr/start', {}).catch(() => ({ ok: false, status: 0, data: {} }));
    // A newer code was asked for, or the sheet closed, while this one was on its way: it is not drawn.
    if (seq !== qrStartSeq || !document.getElementById('qr-dialog')?.open) return;
    if (!started.ok) {
        if (started.status === 404) { // the flag is off after all: no entry point draws a code
            qrSigninClose();
            qrShowEntries(false);
            return;
        }
        // Why, on the tile, with New code under it (a code made by itself can fail too: 10 an hour).
        qrStopped(started.status === 429
            ? (started.data && started.data.error_description) || 'Finish or cancel the code you already have first.'
            : 'Could not make a code. Try again.');
        const timer = document.getElementById('qr-timer');
        if (timer) timer.textContent = 'No code';
        return;
    }
    qrTransfer = { id: started.data.id, expiresAt: Date.parse(started.data.expires_at), device: null };
    document.getElementById('qr-code').innerHTML = started.data.qr_svg; // rendered by Network's qrcode, never a third party
    qrDrain(started.data.expires_at);
    qrPoll();
}

function qrDrain(expiresAt) {
    const left = Math.max(0, Date.parse(expiresAt) - Date.now());
    const fill = document.getElementById('qr-bar-fill');
    if (fill) {
        fill.style.transition = 'none';
        fill.style.width = '100%';
        void fill.offsetWidth; // start the drain from full
        fill.style.transition = `width ${left}ms linear`;
        fill.style.width = '0%';
    }
    const timer = document.getElementById('qr-timer');
    const tick = () => {
        if (!qrTransfer) return;
        const ms = Math.max(0, qrTransfer.expiresAt - Date.now());
        const total = Math.ceil(ms / 1000);
        if (timer) timer.textContent = ms > 0 ? `Code expires in ${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}` : 'Code expired';
    };
    tick();
    qrTickTimer = setInterval(tick, 1000);
    qrExpireTimer = setTimeout(qrExpire, left);
}

function qrExpire() {
    if (!qrTransfer) return;
    qrStopTimers();
    const dialog = document.getElementById('qr-dialog');
    const confirming = !document.getElementById('qr-confirm-view')?.hidden;
    if (dialog && dialog.open && !confirming && !qrTransfer.device && qrRenewLeft > 0) {
        qrRenewLeft -= 1;
        qrSigninStart();
        return;
    }
    qrSetView('scan');
    const expired = document.getElementById('qr-expired');
    if (expired) { expired.hidden = false; const p = expired.querySelector('p'); if (p) p.textContent = 'This code expired'; }
    document.getElementById('qr-tile')?.classList.add('is-expired');
    const timer = document.getElementById('qr-timer');
    if (timer) timer.textContent = 'Code expired';
}

function qrStopped(title) {
    qrStopTimers();
    qrSetView('scan');
    const expired = document.getElementById('qr-expired');
    if (expired) { expired.hidden = false; const p = expired.querySelector('p'); if (p) p.textContent = title; }
    document.getElementById('qr-tile')?.classList.add('is-expired');
    const timer = document.getElementById('qr-timer');
    if (timer) timer.textContent = 'Code closed';
}

async function qrPoll() {
    if (!qrTransfer) return;
    const dialog = document.getElementById('qr-dialog');
    if (!dialog || !dialog.open) return;
    try {
        const token = getAuthToken();
        const res = await fetch(`${API}/auth/qr/${encodeURIComponent(qrTransfer.id)}`, {
            credentials: API_CREDENTIALS, cache: 'no-store', headers: token ? { Authorization: 'Bearer ' + token } : {},
        });
        if (res.status === 404) { qrExpire(); return; }
        if (res.status === 403) { qrSigninClose(); return; }
        if (!res.ok) throw new Error('poll');
        const data = await res.json();
        if (!qrTransfer) return;
        if (data.state === 'scanned') {
            qrTransfer.device = data.device || null;
            qrShowConfirm();
        } else if (data.state === 'approved') {
            const timer = document.getElementById('qr-timer');
            if (timer) timer.textContent = 'Approved — finishing on your other device…';
        } else if (data.state === 'denied') {
            qrStopped('This code was denied');
            return;
        } else if (data.state === 'used') {
            qrDone(data.device || qrTransfer.device);
            return;
        }
    } catch { /* one failed poll is fine; keep waiting */ }
    qrPollTimer = setTimeout(qrPoll, 2000);
}

function qrShowConfirm() {
    if (!qrTransfer) return;
    const confirm = document.getElementById('qr-confirm-view');
    if (!confirm.hidden) return;
    qrSetView('confirm');
    qrSetDevice(qrTransfer.device);
    const err = document.getElementById('qr-error');
    if (err) { err.hidden = true; err.textContent = ''; }
    setTimeout(() => document.getElementById('qr-digit-1')?.focus(), 30);
}

function qrWrongCode(left) {
    const box = document.getElementById('qr-confirm-view');
    if (box) {
        box.classList.remove('qr-shake');
        void box.offsetWidth;
        box.classList.add('qr-shake');
        setTimeout(() => box.classList.remove('qr-shake'), 420);
    }
    const err = document.getElementById('qr-error');
    if (err) {
        err.hidden = false;
        err.textContent = left > 0
            ? `That number doesn't match. ${left} ${left === 1 ? 'try' : 'tries'} left.`
            : "That number doesn't match.";
    }
    const a = document.getElementById('qr-digit-1');
    const b = document.getElementById('qr-digit-2');
    if (a) a.value = '';
    if (b) b.value = '';
    if (a) a.focus();
}

async function qrSigninApprove() {
    if (!qrTransfer) return;
    const a = document.getElementById('qr-digit-1')?.value || '';
    const b = document.getElementById('qr-digit-2')?.value || '';
    if (!/^[0-9]$/.test(a) || !/^[0-9]$/.test(b)) { qrWrongCode(0); return; }
    const btn = document.getElementById('qr-approve');
    if (btn) btn.disabled = true;
    try {
        const res = await qrPost(`/auth/qr/${encodeURIComponent(qrTransfer.id)}/approve`, { code: a + b });
        if (res.ok) {
            const timer = document.getElementById('qr-timer');
            if (timer) timer.textContent = 'Approved — finishing on your other device…';
            return;
        }
        if (res.status === 400 && res.data.error === 'code_mismatch') { qrWrongCode(Number(res.data.attempts_left) || 0); return; }
        if (res.status === 403) { qrStopped('This code was denied'); return; }
        if (res.status === 404) { qrExpire(); return; }
        qrWrongCode(0);
    } catch {
        const err = document.getElementById('qr-error');
        if (err) { err.hidden = false; err.textContent = 'Could not check that number. Try again.'; }
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function qrSigninDeny() {
    if (qrTransfer) await qrPost(`/auth/qr/${encodeURIComponent(qrTransfer.id)}/deny`, {}).catch(() => {});
    qrSigninClose();
}

function qrDone(device) {
    qrStopTimers();
    const name = String(device || 'your other device').split(' · ')[0];
    const text = document.getElementById('qr-done-text');
    if (text) text.textContent = `Signed in on ${name}`;
    qrSetView('done');
}

function qrDigit(input, nextId) {
    const value = String(input.value || '').replace(/[^0-9]/g, '').slice(-1);
    input.value = value;
    if (value && nextId) document.getElementById(nextId)?.focus();
}

function qrDigitKey(event, input) {
    if (event.key === 'Backspace' && !input.value) {
        const previous = input.id === 'qr-digit-2' ? document.getElementById('qr-digit-1') : null;
        if (previous) { previous.focus(); previous.value = ''; event.preventDefault(); }
    }
}

loadQrSignin(null); // hidden until /api/auth/me says the feature is on (profile.js calls loadQrSignin)


document.getElementById('qr-dialog')?.addEventListener('close', qrStopTimers);
