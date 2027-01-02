/* Sign-in and security's first card (ask 152 §3): the authenticator. A card like the others, one plain line of what it is
   for, its state, then only the button of what can be done: the form opens from it (labels above full-width fields, the
   page's own buttons) and Cancel folds it again. The remembered browsers and the recovery codes stay under it. */
let mfaFieldN = 0;
function mfaField(label, attrs) {
    const id = 'mfa-f' + (++mfaFieldN);
    return '<div class="form-field"><label for="' + id + '">' + label + '</label><input id="' + id + '" ' + attrs + '></div>';
}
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
        root.innerHTML = '<h3><span class="icon"><i data-ov-icon="key" aria-hidden="true"></i></span> Authenticator</h3>'
            + '<p class="sec-what">A code from an app on your phone, asked after your password, so a stolen password alone cannot get in.</p>'
            + '<p class="sec-state" role="status"></p><div data-controls></div><div data-recovery></div><div data-devices></div>';
        const status = root.querySelector('[role="status"]');
        const controls = root.querySelector('[data-controls]');
        const call = (path, body) => apiFetch('/api/auth/mfa/' + path, { method: 'POST', body: JSON.stringify(body) });
        // Folded: the one button of what can be done now.
        const folded = (label, kind, open) => {
            controls.innerHTML = '<div class="btn-row"><button type="button" class="btn ' + kind + '">' + label + '</button></div>';
            controls.querySelector('button').addEventListener('click', open);
        };
        const form = (markup, action, label, back) => {
            controls.innerHTML = '<form class="sec-form">' + markup + '<div class="btn-row"><button type="submit" class="btn btn-primary">' + (label || 'Continue') + '</button>'
                + (back ? '<button type="button" class="btn btn-outline" data-cancel>Cancel</button>' : '') + '</div></form>';
            if (back) controls.querySelector('[data-cancel]').addEventListener('click', () => { status.textContent = status.dataset.was || ''; back(); });
            controls.firstChild.addEventListener('submit', async e => {
                e.preventDefault();
                const button = e.target.querySelector('[type="submit"]');
                button.disabled = true;
                try { await action(new FormData(e.target)); } catch (err) { status.textContent = err.message; }
                finally { button.disabled = false; }
            });
            controls.querySelector('input')?.focus?.();
        };
        if (state.enabled) {
            status.textContent = status.dataset.was = 'Authenticator is enabled.';
            const off = () => folded('Turn off', 'btn-outline', () => form(mfaField('Current authenticator or recovery code', 'name="code" autocomplete="one-time-code" required') + '<p>Continue to turn off the authenticator.</p>', async data => {
                await call('disable', { code: data.get('code') });
                await loadMfaSettings();
            }, 'Turn off', off));
            off();
        } else if (state.available) {
            status.textContent = status.dataset.was = 'Not set up.';
            const start = () => folded('Set up an authenticator', 'btn-primary', () => form(mfaField('Current password', 'name="password" type="password" autocomplete="current-password" required') + mfaField('Recovery code (if you already have a passkey)', 'name="code" autocomplete="one-time-code"'), async data => {
                const setup = await call('enroll', { password: data.get('password'), code: data.get('code') });
                form('<p>Scan this QR in your authenticator, or enter the key.</p><img class="mfa-qr" alt="Authenticator setup QR" width="180" height="180"><p><code class="mfa-key"></code></p>' + mfaField('Authenticator code', 'name="code" inputmode="numeric" autocomplete="one-time-code" required'), async data => {
                    const result = await call('confirm', { code: data.get('code') });
                    controls.textContent = '';
                    status.textContent = 'Authenticator enabled. Save these recovery codes now; each works once and they will not be shown again.';
                    const codes = document.createElement('pre');
                    codes.textContent = result.recovery_codes.join('\n');
                    controls.append(codes);
                    const done = document.createElement('button');
                    done.type = 'button'; done.className = 'btn btn-primary'; done.textContent = 'I saved my codes';
                    done.addEventListener('click', loadMfaSettings); controls.append(done);
                }, 'Turn on', start);
                controls.querySelector('img').src = setup.qr;
                controls.querySelector('code').textContent = setup.secret;
            }, 'Continue', start));
            start();
        }
        if (state.has_factor) showRecoveryCodes(root.querySelector('[data-recovery]'), state.recovery_codes_left);
        for (const device of state.devices) {
            const row = document.createElement('p');
            row.className = 'sec-line';
            row.textContent = 'Remembered browser added ' + new Date(Number(device.created_at)).toLocaleDateString() + ' ';
            const button = document.createElement('button'); button.type = 'button'; button.className = 'btn btn-outline'; button.textContent = 'Forget';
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
    line.className = 'sec-line';
    line.textContent = recoveryCodesText(left) + ' ';
    const open = document.createElement('button');
    open.type = 'button'; open.className = 'btn btn-outline'; open.textContent = 'Make new recovery codes';
    line.append(open);
    box.replaceChildren(line);
    open.addEventListener('click', () => {
        const form = document.createElement('form');
        form.className = 'sec-form';
        form.innerHTML = '<p>Your old recovery codes will stop working.</p>' + mfaField('Current password', 'name="password" type="password" autocomplete="current-password" required')
            + mfaField('Authenticator or recovery code', 'name="code" autocomplete="one-time-code"') + '<p role="status"></p><div class="btn-row"><button type="submit" class="btn btn-primary">Make new codes</button></div>';
        const status = form.querySelector('[role="status"]');
        let proof;
        if (window.PublicKeyCredential && window.networkPasskeys) {
            const verify = document.createElement('button');
            verify.type = 'button'; verify.className = 'btn btn-outline'; verify.textContent = 'Verify with a passkey';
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
                saved.type = 'button'; saved.className = 'btn btn-primary'; saved.textContent = 'I saved my codes';
                saved.addEventListener('click', loadMfaSettings);
                box.replaceChildren(note, codes, saved);
            } catch (err) {
                proof = undefined;
                status.textContent = err.message || 'New codes were not made. Try again.';
                submit.disabled = false;
            }
        });
        line.replaceChildren(recoveryCodesText(left));
        box.replaceChildren(line, form);
        form.elements.password.focus();
    });
}
