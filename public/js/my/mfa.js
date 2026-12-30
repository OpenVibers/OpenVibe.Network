/* Plain account security controls; presentation belongs to the account-hub design. */
async function loadMfaSettings() {
    const root = document.getElementById('mfa-settings');
    if (!root) return;
    // The header's account, or the card says another tab switched (security.js securityReadToken).
    const token = securityReadToken('mfa-settings', 'Authenticator');
    if (!token || isAnonSession()) return;
    try {
        const state = await apiFetch('/api/auth/mfa', { token });
        if (!state.available && !state.enabled && !state.has_factor) { root.hidden = true; return; }
        root.hidden = false;
        root.innerHTML = '<h3>Authenticator</h3><p role="status"></p><div data-controls></div><div data-recovery></div><div data-devices></div>';
        const status = root.querySelector('[role="status"]');
        const controls = root.querySelector('[data-controls]');
        const call = (path, body) => apiFetch('/api/auth/mfa/' + path, { method: 'POST', body: JSON.stringify(body) });
        const form = (markup, action) => {
            controls.innerHTML = '<form>' + markup + '<button type="submit" class="ovk-btn ovk-btn--primary">Continue</button></form>';
            controls.firstChild.addEventListener('submit', async e => {
                e.preventDefault();
                const button = e.target.querySelector('button');
                button.disabled = true;
                try { await action(new FormData(e.target)); } catch (err) { status.textContent = err.message; }
                finally { button.disabled = false; }
            });
        };
        if (state.enabled) {
            status.textContent = 'Authenticator is enabled.';
            form('<label>Current authenticator or recovery code <input name="code" autocomplete="one-time-code" required></label><p>Continue to turn off the authenticator.</p>', async data => {
                await call('disable', { code: data.get('code') });
                await loadMfaSettings();
            });
        } else if (state.available) {
            form('<label>Current password <input name="password" type="password" autocomplete="current-password" required></label><label>Recovery code (if you already have a passkey) <input name="code" autocomplete="one-time-code"></label>', async data => {
                const setup = await call('enroll', { password: data.get('password'), code: data.get('code') });
                form('<p>Scan this QR in your authenticator, or enter the key.</p><img alt="Authenticator setup QR"><p><code></code></p><label>Authenticator code <input name="code" inputmode="numeric" autocomplete="one-time-code" required></label>', async data => {
                    const result = await call('confirm', { code: data.get('code') });
                    controls.textContent = '';
                    status.textContent = 'Authenticator enabled. Save these recovery codes now; each works once and they will not be shown again.';
                    const codes = document.createElement('pre');
                    codes.textContent = result.recovery_codes.join('\n');
                    controls.append(codes);
                    const done = document.createElement('button');
                    done.className = 'ovk-btn ovk-btn--quiet'; done.textContent = 'I saved my codes';
                    done.addEventListener('click', loadMfaSettings); controls.append(done);
                });
                controls.querySelector('img').src = setup.qr;
                controls.querySelector('code').textContent = setup.secret;
            });
        }
        if (state.has_factor) showRecoveryCodes(root.querySelector('[data-recovery]'), state.recovery_codes_left);
        for (const device of state.devices) {
            const row = document.createElement('p');
            row.textContent = 'Remembered browser added ' + new Date(Number(device.created_at)).toLocaleDateString() + ' ';
            const button = document.createElement('button'); button.type = 'button'; button.className = 'ovk-btn ovk-btn--quiet'; button.textContent = 'Forget';
            // One press, one request: the button waits until the answer, so a double press sends nothing more.
            button.addEventListener('click', async () => {
                if (button.disabled) return;
                button.disabled = true; button.setAttribute('aria-busy', 'true'); button.textContent = 'Forgetting…';
                try { await call('devices/revoke', { id: device.id }); row.remove(); }
                catch (err) { status.textContent = err.message; button.disabled = false; button.removeAttribute('aria-busy'); button.textContent = 'Forget'; }
            });
            row.append(button); root.querySelector('[data-devices]').append(row);
        }
    } catch (err) {
        // Off or refused stays hidden; a busy or dropped read says so instead of looking like "no authenticator".
        if (!isRetryableLoadError(err)) { root.hidden = true; return; }
        root.hidden = false;
        const title = document.createElement('h3'); title.textContent = 'Authenticator';
        const box = document.createElement('div');
        root.replaceChildren(title, box);
        showLoadFailed(box, 'your authenticator settings', err, loadMfaSettings);
    }
}

// What is left of the one-time recovery codes, and a way to replace them all before they run out. The new set appears
// once and stays until "I saved my codes"; a refused try says why and keeps the old codes.
function recoveryCodesText(left) {
    const n = Number(left) || 0;
    if (n === 0) return 'No recovery codes left. Make new ones so you can still get in if you lose your authenticator or passkey.';
    if (n <= 2) return 'Only ' + n + ' recovery code' + (n === 1 ? '' : 's') + ' left. Make new ones before you run out.';
    return 'Recovery codes left: ' + n + ' of 10.';
}
function showRecoveryCodes(box, left) {
    const line = document.createElement('p');
    line.textContent = recoveryCodesText(left);
    const open = document.createElement('button');
    open.type = 'button'; open.className = 'ovk-btn ovk-btn--quiet'; open.textContent = 'Make new recovery codes';
    box.replaceChildren(line, open);
    open.addEventListener('click', () => {
        const form = document.createElement('form');
        form.innerHTML = '<p>Your old recovery codes will stop working.</p><label>Current password <input name="password" type="password" autocomplete="current-password" required></label><label>Authenticator or recovery code <input name="code" autocomplete="one-time-code"></label><p role="status"></p><button type="submit" class="ovk-btn ovk-btn--primary">Make new codes</button>';
        const status = form.querySelector('[role="status"]');
        let proof;
        if (window.PublicKeyCredential && window.networkPasskeys) {
            const verify = document.createElement('button');
            verify.type = 'button'; verify.className = 'ovk-btn ovk-btn--quiet'; verify.textContent = 'Verify with a passkey';
            verify.addEventListener('click', async () => {
                verify.disabled = true;
                const call = (path, body) => apiFetch('/api/auth/passkeys/' + path, { method: 'POST', body: JSON.stringify(body) });
                try { proof = (await window.networkPasskeys.authenticate(call, 'reauth')).proof; status.textContent = 'Passkey verified for one change.'; }
                catch (err) { status.textContent = window.networkPasskeys.explain(err, 'reauth') || ''; }
                finally { verify.disabled = false; }
            });
            form.querySelector('[type="submit"]').before(verify);
        }
        form.addEventListener('submit', async e => {
            e.preventDefault();
            const submit = form.querySelector('[type="submit"]');
            if (submit.disabled) return;
            submit.disabled = true;
            try {
                const result = await apiFetch('/api/auth/mfa/recovery-codes', { method: 'POST', body: JSON.stringify({ password: form.elements.password.value, code: form.elements.code.value, proof }) });
                const note = document.createElement('p');
                note.setAttribute('role', 'status');
                note.textContent = 'Save these new recovery codes now. Each works once; they will not be shown again. Your old codes no longer work.';
                const codes = document.createElement('pre'); codes.textContent = result.recovery_codes.join('\n');
                const saved = document.createElement('button');
                saved.type = 'button'; saved.className = 'ovk-btn ovk-btn--quiet'; saved.textContent = 'I saved my codes';
                saved.addEventListener('click', loadMfaSettings);
                box.replaceChildren(note, codes, saved);
            } catch (err) {
                proof = undefined;
                status.textContent = err.message || 'New codes were not made. Try again.';
                submit.disabled = false;
            }
        });
        box.replaceChildren(line, form);
        form.elements.password.focus();
    });
}
