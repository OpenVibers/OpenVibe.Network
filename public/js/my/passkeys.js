async function loadPasskeySettings() {
    const root = document.getElementById('passkey-settings');
    if (!root || !window.PublicKeyCredential) return;
    // The header's account, or the card says another tab switched (security.js securityReadToken).
    const token = securityReadToken('passkey-settings', 'Passkeys');
    if (!token || isAnonSession()) return;
    try {
        const state = await apiFetch('/api/auth/passkeys', { token });
        if (!state.available && !state.keys.length) { root.hidden = true; return; }
        root.hidden = false;
        // The same card as the authenticator above it: labels above full-width fields, the page's buttons in one row.
        // The fields stay open: Remove needs them too.
        const field = (id, label, attrs) => '<div class="form-field"><label for="' + id + '">' + label + '</label><input id="' + id + '" ' + attrs + '></div>';
        root.innerHTML = '<h3><span class="icon"><i data-ov-icon="user-lock" aria-hidden="true"></i></span> Passkeys</h3>'
            + '<p class="sec-what">Sign in with your phone or computer\u2019s own lock (face, finger or PIN) instead of a password.</p><p role="status"></p><form class="sec-form">'
            + field('pk-password', 'Current password', 'name="password" type="password" autocomplete="current-password" required')
            + field('pk-code', 'Authenticator or recovery code', 'name="code" autocomplete="one-time-code"')
            + field('pk-name', 'Passkey name', 'name="name" maxlength="80"')
            + '<div class="btn-row"><button type="submit" class="btn btn-primary">Add passkey</button><button type="button" data-verify class="btn btn-outline">Verify with a passkey</button></div></form><div data-keys></div>';
        const status = root.querySelector('[role="status"]');
        const form = root.querySelector('form');
        let proof;
        const call = (path, body) => apiFetch('/api/auth/passkeys/' + path, { method: 'POST', body: JSON.stringify(body) });
        const credentials = () => ({ password: form.elements.password.value, code: form.elements.code.value, proof });
        const clear = () => { proof = undefined; form.elements.password.value = ''; form.elements.code.value = ''; };
        // Waiting and every outcome in plain words (plan §Y.1 A11): networkPasskeys.explain.
        const busy = (button, text) => { const was = button.textContent; button.disabled = true; button.setAttribute('aria-busy', 'true'); button.textContent = text; return () => { button.disabled = false; button.removeAttribute('aria-busy'); button.textContent = was; }; };
        const say = (err, purpose) => { const text = networkPasskeys.explain(err, purpose); if (text) status.textContent = text; };
        root.querySelector('[data-verify]').onclick = async (e) => {
            const done = busy(e.currentTarget, 'Waiting for your passkey…');
            try { proof = (await networkPasskeys.authenticate(call, 'reauth')).proof; status.textContent = 'Passkey verified for one change.'; }
            catch (err) { say(err, 'reauth'); }
            finally { done(); }
        };
        form.querySelector('[type="submit"]').hidden = !state.available;
        form.onsubmit = async e => {
            e.preventDefault(); const done = busy(form.querySelector('[type="submit"]'), 'Waiting for your passkey…');
            try {
                const result = await networkPasskeys.register(call, credentials(), form.elements.name.value);
                // The codes first, beside the card: the refresh below may fail, be tried again or hide the card.
                if (result.recovery_codes && result.recovery_codes.length) showPasskeyRecoveryCodes(root, result.recovery_codes);
                await loadPasskeySettings();
            } catch (err) { say(err, 'register'); }
            finally { clear(); done(); }
        };
        for (const key of state.keys) {
            const row = document.createElement('p');
            row.className = 'sec-line';
            row.textContent = key.name + ' — ' + (key.backed_up ? 'Synced' : 'Device') + ' — Last used: ' + (key.last_used_at ? new Date(Number(key.last_used_at)).toLocaleString() : 'Never') + ' ';
            const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'btn btn-outline'; remove.textContent = 'Remove';
            remove.onclick = async () => {
                remove.disabled = true;
                try { await call('remove', { ...credentials(), id: key.id }); await loadPasskeySettings(); }
                catch (err) { say(err, 'reauth'); }
                finally { clear(); remove.disabled = false; }
            };
            row.append(remove); root.querySelector('[data-keys]').append(row);
        }
    } catch (err) {
        // An unavailable pilot (or another origin) stays hidden; a busy or dropped read says so and can be tried again.
        if (!isRetryableLoadError(err)) { root.hidden = true; return; }
        root.hidden = false;
        const title = document.createElement('h3'); title.textContent = 'Passkeys';
        const box = document.createElement('div');
        root.replaceChildren(title, box);
        showLoadFailed(box, 'your passkeys', err, loadPasskeySettings);
    }
}

// One-time recovery codes after the first passkey. They sit in their own box beside #passkey-settings, never inside it:
// every refresh of the card (after the save, Try again, a removal) replaces its contents or hides it, and a failed
// refresh would otherwise leave the codes next to Try again, then lose them. They stay until "I saved my codes".
function showPasskeyRecoveryCodes(root, recoveryCodes) {
    let box = document.getElementById('passkey-recovery');
    if (!box) { box = document.createElement('div'); box.id = 'passkey-recovery'; root.after(box); }
    const note = document.createElement('p');
    note.setAttribute('role', 'status');
    note.textContent = 'Save these recovery codes now. Each works once; they will not be shown again.';
    const codes = document.createElement('pre'); codes.textContent = recoveryCodes.join('\n');
    const saved = document.createElement('button');
    saved.type = 'button'; saved.className = 'btn btn-primary'; saved.textContent = 'I saved my codes';
    saved.addEventListener('click', () => { box.replaceChildren(); box.hidden = true; });
    box.replaceChildren(note, codes, saved);
    box.hidden = false;
}
