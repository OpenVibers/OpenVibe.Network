/* Browser ceremonies stay on Network; product sites continue through central SSO. */
window.networkPasskeys = {
    library: () => import('/vendor/passkeys/index.js'),
    async authenticate(call, purpose = 'login', conditional = false) {
        const lib = await this.library();
        const optionsJSON = await call(purpose + '/options', {});
        const response = await lib.startAuthentication({ optionsJSON, useBrowserAutofill: conditional });
        return call(purpose + '/verify', { response });
    },
    async register(call, credentials, name) {
        const lib = await this.library();
        const setup = await call('register/options', credentials);
        const response = await lib.startRegistration({ optionsJSON: setup.options });
        return call('register/verify', { state: setup.state, response, name });
    },
    /**
     * What a passkey outcome means, in plain words (plan §Y.1 A11; 11-29: the page showed the browser's own text, "The
     * operation either timed out or was not allowed. See: https://www.w3.org/…", or nothing at all). purpose is login,
     * reauth or register. null when there is nothing to say: a ceremony this page cancelled itself (the autofill offer
     * giving way to the button).
     */
    explain(err, purpose = 'login') {
        const name = String((err && err.name) || '');
        const code = String((err && err.code) || '');
        const text = String((err && err.message) || '');
        if (code === 'ERROR_CEREMONY_ABORTED' || name === 'AbortError') return null;
        if (code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' || name === 'InvalidStateError') return 'This device already has a passkey for your account. You can use it to sign in.';
        if (name === 'NotAllowedError') {
            if (purpose === 'register') return 'No passkey was made: the window was closed or it timed out. Try again when you are ready.';
            return 'No passkey was used. No passkey on this device? Use your password, or choose a phone or security key in the window.';
        }
        if (code === 'ERROR_INVALID_DOMAIN' || code === 'ERROR_INVALID_RP_ID' || name === 'SecurityError') return 'Passkeys work on openvibe.network only.';
        if (name === 'NotSupportedError' || code.startsWith('ERROR_AUTHENTICATOR')) return 'This device cannot use that kind of passkey. Try a phone or a security key.';
        if (name === 'TypeError' || /failed to fetch|network ?error|load failed|timed? ?out/i.test(text) && !err.status) return 'OpenVibe could not be reached. Check your connection and try again.';
        if (err && err.status === 503 || /passkey service unavailable/i.test(text)) return 'Passkeys are unavailable for a moment. Use your password for now.';
        if (/passkey or authentication state invalid|passkey_or_state_invalid/i.test(text)) {
            return purpose === 'login' ? 'That passkey is not linked to an account here. Sign in with your password, then add it in Security.' : 'That passkey was not accepted. Try again.';
        }
        return text ? text.slice(0, 200) : 'The passkey did not work. Try again.';
    },
};
