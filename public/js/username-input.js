'use strict';
// Shared by registration and account settings. Never trim, normalize Unicode or truncate input:
// pasting an invalid name must not silently request a different account. The server is final.
const usernameInput = {
    problem(name, policy, current = null) {
        if (!name || typeof name !== 'string') return 'Enter a username.';
        if (/[^A-Za-z0-9_]/.test(name)) return 'Use only letters (A–Z), digits and underscores. Leave out the @ sign.';
        if (current && name.toLowerCase() === current) return ''; // Re-case a legacy handle.
        if (/^anon/i.test(name)) return 'The prefix “anon” is reserved for guests.';
        // Use the shared Contracts implementation when shipped, but keep older login bundles usable.
        if (policy && (window.OVUsernames?.normalizeUsername
            ? !window.OVUsernames.normalizeUsername(name, policy)
            : name.length < policy.min_length || name.length > policy.max_length)) return this.hint(policy);
        return '';
    },
    hint(policy) {
        return 'Use ' + policy.min_length + ' to ' + policy.max_length + ' letters (A–Z), digits or underscores.';
    },
    label(account) {
        const name = String(account.username || '');
        const display = String(account.display_name || '');
        return !account.is_anon && /^[a-zA-Z0-9_]+$/.test(display) && display.toLowerCase() === name.toLowerCase() ? display : name;
    },
};
