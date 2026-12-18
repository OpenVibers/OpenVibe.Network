'use strict';
(function () {
    if (location.origin !== 'https://openvibe.my' || location.pathname !== '/sso/fanout-hop/complete') return;
    const link = document.getElementById('my-fanout-next');
    const action = document.body.dataset.action;
    if (!link || !['login', 'logout'].includes(action)) return;
    const next = new URL(link.href);
    if (!['https://openvibe.network', 'https://www.openvibe.network'].includes(next.origin) || next.pathname !== '/sso/fanout'
        || next.searchParams.get('action') !== action) return;
    try {
        // Scope to authentication, not browser-wide site data, preferences or other origins.
        for (const key of ['ov_token', 'openvibe_accounts', 'openvibe_active_account', 'openvibe_anon_token', 'openvibe_anon_tokens']) {
            localStorage.removeItem(key);
        }
        localStorage.setItem('ov_sso_hint', action === 'logout' ? 'guest' : 'account');
        next.searchParams.set('my_status', action === 'logout' ? 'signed-out' : 'signed-in');
    } catch { /* Storage could not be reconciled; carry the server's unconfirmed result. */ }
    location.replace(next.toString());
})();
