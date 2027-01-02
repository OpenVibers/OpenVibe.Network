'use strict';
// The same editor runs on openvibe.my and, after a real sign-in, Network itself.
// Only the account endpoint can decide ownership. No aliases or drafts go into browser storage.
const focusUsernameEditor = location.hash === '#username' || location.pathname === '/account/username';

function startUsernameEditor(user) {
    const el = (id) => document.getElementById('username-' + id);
    const section = document.getElementById('username');
    if (!section || !user?.subject_id || user.is_anon || section.dataset.started) return;
    section.dataset.started = '1';
    section.hidden = false;
    const initialAccount = localStorage.getItem('openvibe_active_account');
    const endpoint = '/api/auth/username';
    const form = el('form'), input = el('input'), submit = el('submit');
    const retry = el('retry'), reauth = el('reauth'), recover = el('recover');
    const review = el('review'), confirm = el('confirm'), cancel = el('cancel');
    const status = el('status');
    const notice = el('migration-notice'), noticeCopy = el('migration-copy');
    const noticeDismiss = el('migration-dismiss'), noticeStatus = el('migration-status');
    let noticeAcknowledged = false;

    function paintAccountNotice(next) {
        if (!notice || !sameAccount() || next.subject_id !== user.subject_id) return;
        const previous = next.account_notice?.previous_display_name;
        notice.hidden = noticeAcknowledged || typeof previous !== 'string';
        noticeCopy.textContent = notice.hidden ? '' : 'Your previous display name was “' + previous + '”.';
    }

    if (noticeDismiss) noticeDismiss.onclick = async () => {
        if (!sameAccount()) return changedAccount();
        noticeDismiss.disabled = true;
        noticeStatus.textContent = '';
        try {
            const result = await apiFetch(endpoint + '/notice/dismiss', {
                method: 'POST', body: JSON.stringify({ subject_id: user.subject_id }),
            });
            if (!sameAccount()) return changedAccount();
            if (!result.ok || result.subject_id !== user.subject_id) throw new Error('Unexpected account notice response');
            noticeAcknowledged = true;
            notice.hidden = true;
            noticeCopy.textContent = '';
            input.focus();
        } catch {
            if (!sameAccount()) return changedAccount();
            noticeStatus.textContent = 'Could not dismiss this notice. Try again.';
        } finally { noticeDismiss.disabled = false; }
    };
    // A sequence guards against late responses, including edits A → B → A.
    let sequence = 0, debounce, boundary, state, clock, plan, pending;
    let writing = false, shouldFocus = focusUsernameEditor;
    const asOf = () => clock + performance.now();
    const when = (s) => new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
    const due = (s) => s && Date.parse(s) > asOf();
    function message(text, error = false) {
        status.toggleAttribute('data-error', error);
        status.textContent = text;
    }
    function sameAccount() {
        const active = getActiveAccount();
        const id = localStorage.getItem('openvibe_active_account');
        return currentUser?.subject_id === user.subject_id && !isAnonSession()
            && (id ? String(id) === String(user.id) : !initialAccount)
            && (!active?.subject_id || active.subject_id === user.subject_id);
    }
    function changedAccount() {
        sequence++;
        clearTimeout(debounce);
        clearTimeout(boundary);
        state = plan = pending = null;
        if (notice) {
            notice.hidden = true;
            noticeCopy.textContent = noticeStatus.textContent = '';
        }
        input.value = '';
        el('reservations').replaceChildren();
        for (const node of [recover, el('review-title'), el('url'), el('terms')]) node.textContent = '';
        form.hidden = el('held').hidden = reauth.hidden = retry.hidden = true;
        el('eligibility').textContent = el('current').textContent = '';
        message('You switched accounts. Reload this page to manage your username.', true);
    }

    function applyIdentity(next, saved) {
        const { subject_id, identity_version, username, display_name } = next;
        const identity = { subject_id, identity_version, username, display_name };
        const changed = currentUser.username !== username || currentUser.display_name !== display_name;
        Object.assign(currentUser, identity);
        if (changed || saved) {
            renderHeader(currentUser);
            renderUsernameLinks(currentUser);
            const preview = document.querySelector('#public-page-preview h4');
            if (preview) preview.textContent = display_name;
            const label = document.querySelector('label[for="delete-confirm"]');
            if (label) label.textContent = 'Type your username, ' + username + ', to confirm';
            try { window.OpenVibeNavbar?.setUser?.(currentUser); } catch { /* The navbar can refresh on its own. */ }
        }
        try {
            const accounts = getStoredAccounts();
            const item = accounts.find(a => a && !a.is_anon && String(a.id) === String(user.id));
            if (item && (!item.subject_id || item.subject_id === subject_id)
                && Number(item.identity_version || 0) <= identity_version
                && (item.display_name !== display_name || item.username !== username || item.identity_version !== identity_version)) {
                Object.assign(item, identity);
                localStorage.setItem('openvibe_accounts', JSON.stringify(accounts));
                loadAccounts();
            }
        } catch { /* Storage can be disabled. Network remains authoritative. */ }
        if (saved) document.dispatchEvent(new CustomEvent('ov:username-changed', { detail: identity }));
    }

    function resetReview() {
        review.hidden = true;
        input.readOnly = false;
        recover.disabled = false;
        cancel.disabled = confirm.disabled = false;
        reauth.hidden = retry.hidden = true;
        clearTimeout(debounce);
        sequence++;
        submit.disabled = true;
        plan = null;
    }

    function cooldownDays() {
        return (state && state.policy && Number(state.policy.cooldown_days)) || 30;
    }

    function paint(next, saved = false) {
        if (!sameAccount() || (next.subject_id && next.subject_id !== user.subject_id)) return changedAccount();
        if (!next.policy || !next.subject_id || !Number.isFinite(Date.parse(next.server_now))
            || !Number.isSafeInteger(next.identity_version) || next.identity_version < Number(currentUser.identity_version || 0)
            || !next.display_name || next.display_name.toLowerCase() !== next.username) {
            throw new Error('Refresh to check your current username.');
        }
        state = next;
        clock = Date.parse(state.server_now) - performance.now();
        if (saved) pending = null;
        resetReview();
        clearTimeout(boundary);
        applyIdentity(state, saved);
        const { policy, recovery } = state;
        el('current').textContent = 'Current username: @' + state.display_name;
        el('eligibility').textContent = !state.enabled
            ? 'Right now you can only change capital letters (alex → Alex), which is always free.'
            : state.made_up ? 'We made this name up at sign-in, so you can change it once, until ' + when(state.made_up.until) + '.'
            : due(state.next_change_at) ? 'Next username change: ' + when(state.next_change_at) + '. Changing only capital letters (alex → Alex) is still free anytime.'
            : state.can_change ? 'You can change your username once every ' + cooldownDays() + ' days. Changing only capital letters (alex → Alex) is always free.'
            : 'A username change is not available for this account.';
        el('syntax').textContent = usernameInput.hint(policy);
        el('reservations').replaceChildren();
        for (const held of state.reservations || []) {
            if (held.expires_at && !due(held.expires_at)) continue;
            const li = document.createElement('li');
            li.textContent = '@' + held.username + (held.expires_at ? ' until ' + when(held.expires_at) : ' with no expiry')
                + (held.suppress_redirect ? ' (redirect off)' : '');
            el('reservations').append(li);
        }
        el('held').hidden = !el('reservations').childElementCount;
        recover.hidden = !state.enabled || !due(recovery?.expires_at);
        if (!recover.hidden) recover.textContent = 'Restore @' + recovery.username + ' by ' + when(recovery.expires_at);
        form.hidden = input.disabled = false;
        input.value = state.display_name;
        propose();
        // Refresh once at the first relevant boundary, never on an interval.
        const dates = [state.next_change_at, recovery?.expires_at, ...(state.reservations || []).map(r => r.expires_at)].filter(due);
        if (dates.length) {
            const at = Math.min(...dates.map(Date.parse));
            function schedule() {
                const wait = at - asOf();
                if (wait > 0) boundary = setTimeout(schedule, Math.min(2147483000, wait + 100));
                else if (!writing) refresh(true);
            }
            schedule();
        }
        if (shouldFocus || saved) { input.focus({ preventScroll: !shouldFocus }); shouldFocus = false; }
        if (saved) message('Saved. Your username is @' + state.display_name + ' across OpenVibe.');
        if (typeof paintMadeUp === 'function') paintMadeUp(state, { sameAccount, saved: (n) => paint(n, true) });
    }

    async function refresh(preserve = false) {
        if (writing) return;
        resetReview();
        const ticket = sequence;
        const draft = preserve && input.value !== state?.display_name ? input.value : null;
        input.disabled = recover.disabled = true;
        message('Loading username…');
        try {
            const next = await apiFetch(endpoint);
            if (ticket !== sequence) return;
            paint(next);
            paintAccountNotice(next);
            if (draft && sameAccount()) { input.value = draft; propose(); }
        } catch (err) {
            if (ticket !== sequence) return;
            message('Could not load your username. ' + (err.status === 401 ? 'Sign in again.' : 'Check your connection and try again.'), true);
            if (err.status === 401) reauth.hidden = false;
            else retry.hidden = false;
        }
    }

    function ready(kind, name) {
        const days = cooldownDays();
        plan = { kind, name };
        submit.disabled = false;
        submit.textContent = kind === 'capitalization' ? 'Save capital letters (free)' : kind === 'recovery' ? 'Review recovery' : 'Review change';
        if (kind === 'capitalization') message('Only capital letters changed: free, your profile address stays the same, and your ' + days + '-day change is not used.');
        else if (kind === 'recovery') message('You can restore @' + name + ' once without changing your next change date.');
        else message('@' + name + ' is available. Ownership is checked again when you save.');
    }

    function propose() {
        if (writing || !state) return;
        resetReview();
        if (!sameAccount()) return changedAccount();
        const name = input.value, { policy } = state;
        submit.textContent = 'Review change';
        el('url').textContent = '';
        input.removeAttribute('aria-invalid');
        const problem = usernameInput.problem(name, policy, state.username);
        if (problem) {
            input.setAttribute('aria-invalid', 'true');
            return message(problem, true);
        }
        const canonical = name.toLowerCase();
        el('url').textContent = 'Profile: openvibe.network/@' + canonical;
        // With usernames off the line above already says that only capital letters change, and that it is free: said once.
        if (name === state.display_name) return message(state.enabled ? 'Only changing capital letters? That is free anytime and does not use your ' + cooldownDays() + '-day change.' : '');
        if (canonical === state.username) return ready('capitalization', name);
        if (!recover.hidden && canonical === state.recovery.username.toLowerCase()) {
            return ready('recovery', state.recovery.username);
        }
        if (!state.enabled || !state.can_change || due(state.next_change_at)) return message(el('eligibility').textContent, true);
        const ticket = sequence;
        message('Checking availability…');
        debounce = setTimeout(async () => {
            try {
                const check = await apiFetch(endpoint + '/availability?username=' + encodeURIComponent(name));
                if (ticket !== sequence) return;
                if (!sameAccount()) return changedAccount();
                if (check.available && check.kind === 'rename') ready('rename', name);
                else {
                    input.setAttribute('aria-invalid', 'true');
                    message('That username is unavailable. Try another.', true);
                }
            } catch (err) {
                if (ticket !== sequence) return;
                message(err.status === 429 ? 'Too many checks. Wait a moment before trying again.' : 'Could not check availability.', true);
                if (err.status === 401) reauth.hidden = false;
                else retry.hidden = false;
            }
        }, 350);
    }

    function reviewChange() {
        if (writing || !plan || !review.hidden) return;
        if (!sameAccount()) return changedAccount();
        if (plan.kind === 'capitalization') return commit();
        const { policy } = state;
        const restoring = plan.kind === 'recovery';
        const button = restoring ? 'Restore' : 'Change to';
        el('review-title').textContent = button + ' @' + plan.name + ' across OpenVibe?';
        el('terms').textContent = state.made_up && !restoring
            ? 'Your current username @' + state.display_name + ' stays yours and keeps leading to you. This is your one change.'
            : 'Your current username @' + state.display_name + ' will be reserved for you for '
            + policy.reservation_days + ' days under standard protection. Old profile links may stop redirecting after that. '
            + (restoring
                ? 'This uses your one recovery. Your next change date stays ' + when(state.next_change_at) + '.'
                : 'You can undo this once within ' + policy.recovery_days + ' days. Your next standard change is in ' + policy.cooldown_days + ' days.');
        submit.disabled = recover.disabled = input.readOnly = true;
        confirm.textContent = button + ' @' + plan.name;
        review.hidden = false;
        el('review-title').focus();
    }

    async function commit() {
        if (writing || !plan || (plan.kind !== 'capitalization' && review.hidden)) return;
        if (!sameAccount()) return changedAccount();
        if (input.value !== plan.name && (plan.kind !== 'recovery' || input.value.toLowerCase() !== plan.name.toLowerCase())) return propose();
        if (plan.kind === 'recovery' && !due(state.recovery?.expires_at)) return refresh();
        const path = plan.kind === 'recovery' ? endpoint + '/recover' : endpoint;
        const body = { subject_id: state.subject_id, identity_version: state.identity_version, confirm: true };
        if (plan.kind !== 'recovery') body.username = plan.name;
        const request = path + JSON.stringify(body);
        if (pending?.request !== request) pending = { request, key: crypto.randomUUID() };
        body.idempotency_key = pending.key;
        writing = submit.disabled = recover.disabled = input.readOnly = confirm.disabled = cancel.disabled = true;
        reauth.hidden = retry.hidden = true;
        message('Saving…');
        try {
            const next = await apiFetch(path, { method: 'POST', body: JSON.stringify(body) });
            writing = false;
            paint(next, true);
        } catch (err) {
            writing = false;
            if (!sameAccount() || err.code === 'username.account_mismatch') return changedAccount();
            resetReview();
            if (err.status === 401 || err.code === 'username.reauth_required') {
                message('Sign in again to confirm it’s you, then review the change again. Nothing was saved.', true);
                reauth.hidden = false;
                reauth.focus();
            } else if (err.status === 409 || err.code === 'username.stale') {
                message('The username or its availability changed. Refresh to review the latest details.', true);
                retry.hidden = false;
                retry.focus();
            } else if (err.network || !err.status || err.status >= 500) {
                // Preserve the idempotency key for an exact retry (a dropped response can follow a commit).
                message('Could not confirm the result. Refresh to check before trying again.', true);
                retry.hidden = false;
                retry.focus();
            } else {
                message(err.status === 429 ? 'Too many changes. Wait before trying again.' : 'Could not save. Check your username and try again.', true);
                retry.hidden = false;
            }
        }
    }

    input.addEventListener('input', propose);
    form.addEventListener('submit', ev => { ev.preventDefault(); if (!submit.disabled) reviewChange(); });
    recover.onclick = () => {
        if (recover.hidden || recover.disabled || writing) return;
        input.value = state.recovery.username;
        propose();
        reviewChange();
    };
    confirm.onclick = () => { if (!review.hidden) commit(); };
    cancel.onclick = () => { if (!writing) { propose(); input.focus(); } };
    form.addEventListener('keydown', ev => {
        if (ev.key === 'Escape' && !review.hidden && !writing) { ev.preventDefault(); cancel.click(); }
    });
    retry.onclick = () => refresh(true);
    // Always use Network's own real-sign-in path, never a URL from an error payload.
    reauth.onclick = () => location.assign('https://openvibe.network/login?reauth=1&return=%2Faccount%2Fusername%23username');
    window.addEventListener('storage', event => {
        if (event.key !== 'openvibe_accounts' && event.key !== 'openvibe_active_account' && event.key !== null) return;
        if (!sameAccount()) return changedAccount();
        if (!writing && Number(getActiveAccount()?.identity_version || 0) > Number(state?.identity_version || 0)) refresh();
    });
    window.addEventListener('pageshow', ev => { if (ev.persisted && !writing) refresh(); });
    refresh();
}
